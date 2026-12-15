import fs from "node:fs/promises"
import path from "node:path"
import consola from "consola"
import { z } from "zod"

import {
  createProbeCondition,
  pairingSourceForProbe,
  type ProbeCondition,
  type ProbeDiscountSource,
} from "./auto-probe-prompts"
import { writeFileAtomically } from "@copilot-api/runtime/storage/atomic-file"
import { PATHS } from "@copilot-api/runtime/storage/paths"

export interface ProbeObservation {
  condition: ProbeCondition
  observedAt: string
  outcome: "selected" | "error"
  modelIds: Array<string>
  pairedModelIds?: Array<string>
  status?: number
  errorCode?: string
  scores?: Record<string, number>
  generation?: Array<{
    modelId: string
    accepted: boolean
    discountPercent?: number
  }>
}

export interface ProbeHistoryStore {
  conditions: Array<ProbeCondition>
  observations: Array<ProbeObservation>
  record(observation: ProbeObservation): Promise<void>
  flush(): Promise<void>
}

const ordinaryAutoConditionSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.literal("auto"),
  tier: z.enum(["efficiency", "balance", "intelligence", "fast"]),
  fusion: z.undefined().optional(),
  expectedDiscount: z.literal(10).default(10),
  prompt: z.string(),
})
const fusionStandardConditionSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.literal("auto"),
  tier: z.enum(["balance", "intelligence", "fast"]),
  fusion: z.literal(true),
  expectedDiscount: z.union([z.literal(10), z.literal(30)]).default(30),
  prompt: z.string(),
})
const fusionConditionSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  source: z.literal("fusion"),
  planVersion: z.enum(["1", "2"]),
  fusionMode: z.enum(["hydrafusion", "hydrafusion-max"]),
  expectedDiscount: z.union([z.literal(10), z.literal(30)]).default(30),
  prompt: z.string(),
})
const conditionSchema = z.union([
  ordinaryAutoConditionSchema,
  fusionStandardConditionSchema,
  fusionConditionSchema,
])
const supportsProbePlan = (condition: ProbeCondition): boolean =>
  condition.source !== "fusion"
  || condition.fusionMode !== "hydrafusion-max"
  || condition.planVersion === "1"

const modelIdSchema = z.string().refine((value) => value.trim().length > 0)
const metadataShape = {
  observedAt: z.iso.datetime({ offset: true }),
  outcome: z.enum(["selected", "error"]),
  modelIds: z.array(modelIdSchema),
  pairedModelIds: z.array(modelIdSchema).optional(),
  status: z.number().int().min(100).max(599).optional(),
  errorCode: z.string().optional(),
  scores: z.object({}).catchall(z.number()).optional(),
  generation: z
    .array(
      z.object({
        modelId: modelIdSchema,
        accepted: z.boolean(),
        discountPercent: z.number().min(0).max(100).optional(),
      }),
    )
    .optional(),
}
const observationSchema = z.object({
  condition: conditionSchema.refine(supportsProbePlan),
  ...metadataShape,
})
const runSchema = z
  .object({
    conditionId: z.string().regex(/^[a-f0-9]{64}$/),
    ...metadataShape,
  })
  .strict()
  .extend({
    generation: z
      .array(metadataShape.generation.unwrap().element.strict())
      .optional(),
  })
const conditionsFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    conditions: z.array(
      z
        .union([
          ordinaryAutoConditionSchema.strict(),
          fusionStandardConditionSchema.strict(),
          fusionConditionSchema.strict(),
        ])
        .refine(supportsProbePlan),
    ),
  })
  .strict()

const safeSegment = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const safeWriter = /^(?:runtime|tester-[A-Za-z0-9][A-Za-z0-9_-]*)$/
const RUN_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const MS_PER_DAY = 86_400_000
export const DEFAULT_PROBE_HISTORY_RETENTION_DAYS = 14
const credentialPattern =
  /(?:\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\btid=[^\s;]+;exp=\d+[^\s]*)/

const assertNoSecrets = (
  text: string,
  secrets: ReadonlyArray<string>,
  includesPrompt = false,
): void => {
  if (
    credentialPattern.test(text)
    || (!includesPrompt && /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/.test(text))
    || secrets.some((secret) => secret && text.includes(secret))
  ) {
    throw new TypeError("Probe history refuses credential material")
  }
}

const validateCondition = (
  condition: ProbeCondition,
  secrets: ReadonlyArray<string>,
): void => {
  if (createProbeCondition(condition).id !== condition.id) {
    throw new TypeError("Probe history condition hash mismatch")
  }
  assertNoSecrets(condition.prompt, secrets, true)
}

const optionalRead = async (filePath: string): Promise<string | undefined> => {
  try {
    return await fs.readFile(filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

const optionalEntries = async (directory: string) => {
  try {
    return await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

const utcDateString = (timestampMs: number): string => {
  if (!Number.isFinite(timestampMs)) {
    throw new TypeError("Probe history clock must return a finite timestamp")
  }
  return new Date(timestampMs).toISOString().slice(0, 10)
}

const retentionCutoffDate = (
  timestampMs: number,
  retentionDays: number,
): string => {
  const todayStartMs = Date.parse(`${utcDateString(timestampMs)}T00:00:00.000Z`)
  return utcDateString(todayStartMs - (retentionDays - 1) * MS_PER_DAY)
}

const validateRetentionDays = (
  retentionDays: number | null | undefined,
): number | null => {
  if (retentionDays === undefined) return DEFAULT_PROBE_HISTORY_RETENTION_DAYS
  if (retentionDays === null) return null
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new TypeError(
      "Probe history retentionDays must be a positive integer",
    )
  }
  return retentionDays
}

const serializeConditionsFile = (
  conditions: ReadonlyMap<string, ProbeCondition>,
): string =>
  `${JSON.stringify(
    {
      schemaVersion: 1,
      conditions: [...conditions.values()],
    },
    null,
    2,
  )}\n`

const unlinkOptional = async (filePath: string): Promise<boolean> => {
  try {
    await fs.unlink(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

const removeExpiredRunFiles = async (
  runsDirectory: string,
  runPaths: ReadonlyArray<string>,
): Promise<number> => {
  let removed = 0
  for (const runPath of runPaths) {
    if (await unlinkOptional(runPath)) removed += 1
  }
  // Persist directory deletions before removing their condition references.
  if (process.platform !== "win32") {
    let handle
    try {
      handle = await fs.open(runsDirectory, "r")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return removed
      throw error
    }
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
  return removed
}

const pruneUnusedConditions = ({
  ownedConditions,
  referencedIds,
  conditionsPath,
}: {
  ownedConditions: Map<string, ProbeCondition>
  referencedIds: ReadonlySet<string>
  conditionsPath: string
}): { nextFile: string; removedIds: Array<string> } => {
  const removedIds: Array<string> = []
  for (const id of ownedConditions.keys()) {
    if (!referencedIds.has(id)) {
      ownedConditions.delete(id)
      removedIds.push(id)
    }
  }
  const nextFile = serializeConditionsFile(ownedConditions)
  writeFileAtomically(conditionsPath, nextFile)
  return { nextFile, removedIds }
}

const collectReferencedIds = (
  conditionsByDate: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> => {
  const referenced = new Set<string>()
  for (const ids of conditionsByDate.values()) {
    for (const id of ids) referenced.add(id)
  }
  return referenced
}

const recordOwnedConditionDate = (
  conditionsByDate: Map<string, Set<string>>,
  date: string,
  conditionId: string,
): void => {
  let ids = conditionsByDate.get(date)
  if (ids === undefined) {
    ids = new Set<string>()
    conditionsByDate.set(date, ids)
  }
  ids.add(conditionId)
}

const parseFile = <T>(
  text: string,
  schema: z.ZodType<T>,
  filePath: string,
): T => {
  try {
    const parsed = schema.safeParse(JSON.parse(text) as unknown)
    if (parsed.success) return parsed.data
  } catch {
    // Parser errors may contain credential material from the input.
  }
  throw new Error(`Invalid probe history file: ${filePath}`)
}

const observationKey = (observation: ProbeObservation): string => {
  const { condition, scores, ...metadata } = observation
  return JSON.stringify({
    conditionId: condition.id,
    ...metadata,
    scores:
      scores === undefined ? undefined : (
        Object.fromEntries(
          Object.entries(scores).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        )
      ),
  })
}

const readWriterConditions = async (
  filePath: string,
  secrets: ReadonlyArray<string>,
) => {
  const text = await optionalRead(filePath)
  const conditions = new Map<string, ProbeCondition>()
  if (text === undefined) return { conditions, text }
  const file = parseFile(text, conditionsFileSchema, filePath)
  for (const condition of file.conditions) {
    validateCondition(condition, secrets)
    Object.freeze(condition)
    conditions.set(condition.id, condition)
  }
  return { conditions, text }
}

const parseRunLine = ({
  line,
  runPath,
  isLastNonEmpty,
  hasTrailingNewline,
}: {
  line: string
  runPath: string
  isLastNonEmpty: boolean
  hasTrailingNewline: boolean
}): unknown => {
  if (line.includes("\0")) {
    throw new Error(`Invalid probe history file: ${runPath}`)
  }
  try {
    return JSON.parse(line) as unknown
  } catch {
    if (isLastNonEmpty && !hasTrailingNewline) return undefined
    throw new Error(`Invalid probe history file: ${runPath}`)
  }
}

const parseRunObservation = ({
  value,
  runPath,
  runName,
  conditions,
  secrets,
}: {
  value: unknown
  runPath: string
  runName: string
  conditions: ReadonlyMap<string, ProbeCondition>
  secrets: ReadonlyArray<string>
}): ProbeObservation => {
  const parsed = runSchema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`Invalid probe history file: ${runPath}`)
  }
  const record = parsed.data
  const { conditionId, ...metadata } = record
  const condition = conditions.get(conditionId)
  if (
    condition === undefined
    || !record.observedAt.endsWith("Z")
    || record.observedAt.slice(0, 10) !== runName.slice(0, 10)
  ) {
    throw new Error(`Invalid probe history file: ${runPath}`)
  }
  assertNoSecrets(JSON.stringify(record), secrets)
  return { condition, ...metadata }
}

const healRunFile = ({
  runPath,
  runName,
  canHeal,
  validLines,
  hasTrailingNewline,
  healed,
}: {
  runPath: string
  runName: string
  canHeal: boolean
  validLines: Array<string>
  hasTrailingNewline: boolean
  healed: boolean
}): void => {
  if (canHeal && (healed || (validLines.length > 0 && !hasTrailingNewline))) {
    const nextContent =
      validLines.length > 0 ? `${validLines.join("\n")}\n` : ""
    writeFileAtomically(runPath, nextContent)
    if (healed) {
      consola.warn(
        `[probe-history] healed truncated trailing record in ${runName}`,
      )
    }
  }
}

const readRunFile = async ({
  runPath,
  runName,
  canHeal,
  conditions,
  observations,
  secrets,
  onObservation,
}: {
  runPath: string
  runName: string
  canHeal: boolean
  conditions: ReadonlyMap<string, ProbeCondition>
  observations: Map<string, ProbeObservation>
  secrets: ReadonlyArray<string>
  onObservation?: (observation: ProbeObservation, key: string) => void
}): Promise<void> => {
  if (!RUN_FILE_PATTERN.test(runName)) {
    throw new Error(`Invalid probe history file: ${runPath}`)
  }
  const lines = await optionalRead(runPath)
  if (lines === undefined) return
  const segments = lines.split("\n")
  const lastNonEmptyIndex = segments.findLastIndex((line) => line.length > 0)
  const tail = segments[lastNonEmptyIndex] ?? ""
  const cleanTail = tail.replace(/\0+$/, "")
  const hasNulTail = cleanTail !== tail
  if (hasNulTail) segments[lastNonEmptyIndex] = cleanTail
  const hasTrailingNewline = !hasNulTail && lines.endsWith("\n")
  const validLines: Array<string> = []
  let healed = hasNulTail
  for (const [index, line] of segments.entries()) {
    if (!line) continue
    const record = parseRunLine({
      line,
      runPath,
      isLastNonEmpty: index === lastNonEmptyIndex,
      hasTrailingNewline,
    })
    if (record === undefined) {
      healed = true
      continue
    }
    const observation = parseRunObservation({
      value: record,
      runPath,
      runName,
      conditions,
      secrets,
    })
    validLines.push(line)
    const key = observationKey(observation)
    observations.set(key, observation)
    onObservation?.(observation, key)
  }
  healRunFile({
    runPath,
    runName,
    canHeal,
    validLines,
    hasTrailingNewline,
    healed,
  })
}

const readWriterRuns = async ({
  directory,
  canHeal,
  conditions,
  observations,
  secrets,
  cutoffDate,
  ownedConditionsByDate,
  externalObservationKeys,
}: {
  directory: string
  canHeal: boolean
  conditions: ReadonlyMap<string, ProbeCondition>
  observations: Map<string, ProbeObservation>
  secrets: ReadonlyArray<string>
  cutoffDate: string | undefined
  ownedConditionsByDate: Map<string, Set<string>>
  externalObservationKeys: Set<string>
}): Promise<Array<string>> => {
  const runsDirectory = path.join(directory, "runs")
  const runs = (await optionalEntries(runsDirectory))
    .filter((run) => run.isFile() && run.name.endsWith(".jsonl"))
    .sort((left, right) => left.name.localeCompare(right.name))
  const expiredRunPaths: Array<string> = []
  const retainedRuns: Array<string> = []
  for (const run of runs) {
    if (
      canHeal
      && cutoffDate !== undefined
      && RUN_FILE_PATTERN.test(run.name)
      && run.name.slice(0, 10) < cutoffDate
    ) {
      expiredRunPaths.push(path.join(runsDirectory, run.name))
    } else {
      retainedRuns.push(run.name)
    }
  }
  for (const runName of retainedRuns) {
    const runDate = runName.slice(0, 10)
    await readRunFile({
      runPath: path.join(runsDirectory, runName),
      runName,
      canHeal,
      conditions,
      observations,
      secrets,
      onObservation: (observation, key) => {
        if (canHeal) {
          recordOwnedConditionDate(
            ownedConditionsByDate,
            runDate,
            observation.condition.id,
          )
        } else {
          externalObservationKeys.add(key)
        }
      },
    })
  }
  return expiredRunPaths
}

const readHistory = async ({
  instanceDirectory,
  writer,
  secrets,
  cutoffDate,
}: {
  instanceDirectory: string
  writer: string
  secrets: ReadonlyArray<string>
  cutoffDate: string | undefined
}) => {
  const conditions = new Map<string, ProbeCondition>()
  const observations = new Map<string, ProbeObservation>()
  const externalConditionIds = new Set<string>()
  const externalObservationKeys = new Set<string>()
  const ownedConditionsByDate = new Map<string, Set<string>>()
  let ownedConditions = new Map<string, ProbeCondition>()
  let ownedFile: string | undefined
  const writers = (await optionalEntries(instanceDirectory))
    .filter((entry) => entry.isDirectory() && safeWriter.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of writers) {
    const directory = path.join(instanceDirectory, entry.name)
    const conditionsPath = path.join(directory, "conditions.json")
    const isOwner = entry.name === writer
    const loaded = await readWriterConditions(conditionsPath, secrets)
    if (isOwner) {
      ownedFile = loaded.text
      ownedConditions = loaded.conditions
    }
    const expiredRunPaths = await readWriterRuns({
      directory,
      canHeal: isOwner,
      conditions: loaded.conditions,
      observations,
      secrets,
      cutoffDate,
      ownedConditionsByDate,
      externalObservationKeys,
    })
    if (isOwner && cutoffDate !== undefined) {
      const referencedIds = collectReferencedIds(ownedConditionsByDate)
      const hasUnused =
        ownedFile !== undefined && ownedConditions.size > referencedIds.size
      const shouldPrune = expiredRunPaths.length > 0 || hasUnused
      if (shouldPrune) {
        const removedFiles = await removeExpiredRunFiles(
          path.join(directory, "runs"),
          expiredRunPaths,
        )
        let prunedCount = 0
        if (hasUnused) {
          const pruned = pruneUnusedConditions({
            ownedConditions,
            referencedIds,
            conditionsPath,
          })
          ownedFile = pruned.nextFile
          prunedCount = pruned.removedIds.length
        }
        if (removedFiles > 0 || prunedCount > 0) {
          consola.info(
            `[probe-history] pruned ${removedFiles} expired run file(s) and ${prunedCount} unused condition(s)`,
          )
        }
      }
    }
    for (const condition of loaded.conditions.values()) {
      conditions.set(condition.id, condition)
      if (!isOwner) externalConditionIds.add(condition.id)
    }
  }
  return {
    conditions,
    observations,
    ownedConditions,
    ownedFile,
    ownedConditionsByDate,
    externalConditionIds,
    externalObservationKeys,
  }
}

const pruneOpenWriterOnRollover = async ({
  runsDirectory,
  conditionsPath,
  cutoffDate,
  ownedConditions,
  ownedConditionsByDate,
  conditions,
  observations,
  externalConditionIds,
  externalObservationKeys,
  store,
  ownedFile,
}: {
  runsDirectory: string
  conditionsPath: string
  cutoffDate: string
  ownedConditions: Map<string, ProbeCondition>
  ownedConditionsByDate: Map<string, Set<string>>
  conditions: Map<string, ProbeCondition>
  observations: Map<string, ProbeObservation>
  externalConditionIds: ReadonlySet<string>
  externalObservationKeys: ReadonlySet<string>
  store: ProbeHistoryStore
  ownedFile: string | undefined
}): Promise<string | undefined> => {
  const expiredPaths = (await optionalEntries(runsDirectory))
    .filter(
      (run) =>
        run.isFile()
        && RUN_FILE_PATTERN.test(run.name)
        && run.name.slice(0, 10) < cutoffDate,
    )
    .map((run) => path.join(runsDirectory, run.name))
  const removedFiles = await removeExpiredRunFiles(runsDirectory, expiredPaths)
  for (const date of ownedConditionsByDate.keys()) {
    if (date < cutoffDate) ownedConditionsByDate.delete(date)
  }
  const referencedIds = collectReferencedIds(ownedConditionsByDate)
  const hasUnused =
    ownedFile !== undefined && ownedConditions.size > referencedIds.size
  let nextOwnedFile = ownedFile
  let removedIds: Array<string> = []
  if (hasUnused) {
    const pruned = pruneUnusedConditions({
      ownedConditions,
      referencedIds,
      conditionsPath,
    })
    nextOwnedFile = pruned.nextFile
    removedIds = pruned.removedIds
  }
  if (removedIds.length > 0) {
    for (const id of removedIds) {
      if (!externalConditionIds.has(id)) conditions.delete(id)
    }
    store.conditions.length = 0
    for (const condition of conditions.values())
      store.conditions.push(condition)
  }
  let removedObservations = false
  for (const [key, observation] of observations) {
    if (
      observation.observedAt.slice(0, 10) < cutoffDate
      && !externalObservationKeys.has(key)
    ) {
      observations.delete(key)
      removedObservations = true
    }
  }
  if (removedObservations) {
    store.observations.length = 0
    for (const observation of observations.values())
      store.observations.push(observation)
    store.observations.sort((left, right) =>
      left.observedAt.localeCompare(right.observedAt),
    )
  }
  if (removedFiles > 0 || removedIds.length > 0) {
    consola.info(
      `[probe-history] pruned ${removedFiles} expired run file(s) and ${removedIds.length} unused condition(s)`,
    )
  }
  return nextOwnedFile
}

export const openProbeHistory = async ({
  instanceId,
  writer = "runtime",
  root = PATHS.PROBE_HISTORY_DIR,
  secrets = [],
  retentionDays = DEFAULT_PROBE_HISTORY_RETENTION_DAYS,
  now = () => Date.now(),
}: {
  instanceId: string
  writer?: string
  root?: string
  secrets?: ReadonlyArray<string>
  retentionDays?: number | null
  now?: () => number
}): Promise<ProbeHistoryStore> => {
  if (!safeSegment.test(instanceId) || !safeWriter.test(writer)) {
    throw new TypeError(
      "Probe history instance and writer must be safe path segments",
    )
  }
  const validatedRetentionDays = validateRetentionDays(retentionDays)
  const initialNow = now()
  const cutoffDate =
    validatedRetentionDays === null ? undefined : (
      retentionCutoffDate(initialNow, validatedRetentionDays)
    )
  let lastPrunedDate =
    validatedRetentionDays === null ? undefined : utcDateString(initialNow)
  const instanceDirectory = path.join(root, instanceId)
  const writerDirectory = path.join(instanceDirectory, writer)
  const conditionsPath = path.join(writerDirectory, "conditions.json")
  const history = await readHistory({
    instanceDirectory,
    writer,
    secrets,
    cutoffDate,
  })
  const {
    conditions,
    observations,
    ownedConditions,
    ownedConditionsByDate,
    externalConditionIds,
    externalObservationKeys,
  } = history
  let ownedFile = history.ownedFile

  let queue: Promise<void> = Promise.resolve()
  const store: ProbeHistoryStore = {
    conditions: [...conditions.values()],
    observations: [...observations.values()].sort((left, right) =>
      left.observedAt.localeCompare(right.observedAt),
    ),
    async record(input): Promise<void> {
      const parsed = observationSchema.safeParse(input)
      if (!parsed.success) throw new TypeError("Invalid probe observation")
      const observation: ProbeObservation = {
        ...parsed.data,
        observedAt: new Date(parsed.data.observedAt).toISOString(),
      }
      const { condition, ...metadata } = observation
      const run = { conditionId: condition.id, ...metadata }
      validateCondition(condition, secrets)
      assertNoSecrets(JSON.stringify(run), secrets)
      Object.freeze(condition)
      const publication = queue.then(async () => {
        validateCondition(condition, secrets)
        assertNoSecrets(JSON.stringify(run), secrets)
        if ((await optionalRead(conditionsPath)) !== ownedFile) {
          throw new Error(
            `Probe history writer file changed: ${conditionsPath}`,
          )
        }
        await fs.mkdir(writerDirectory, { recursive: true, mode: 0o700 })
        await fs.chmod(writerDirectory, 0o700)
        if (!ownedConditions.has(condition.id)) {
          ownedConditions.set(condition.id, condition)
          const nextFile = serializeConditionsFile(ownedConditions)
          writeFileAtomically(conditionsPath, nextFile)
          ownedFile = nextFile
        }
        if (!conditions.has(condition.id)) {
          conditions.set(condition.id, condition)
          store.conditions.push(condition)
        }
        const runsDirectory = path.join(writerDirectory, "runs")
        await fs.mkdir(runsDirectory, { recursive: true, mode: 0o700 })
        await fs.chmod(runsDirectory, 0o700)
        const runDate = observation.observedAt.slice(0, 10)
        await fs.appendFile(
          path.join(runsDirectory, `${runDate}.jsonl`),
          `${JSON.stringify(run)}\n`,
          { mode: 0o600 },
        )
        recordOwnedConditionDate(ownedConditionsByDate, runDate, condition.id)
        const key = observationKey(observation)
        if (!observations.has(key)) {
          observations.set(key, observation)
          store.observations.push(observation)
        }
        if (validatedRetentionDays !== null) {
          const currentNow = now()
          const currentDate = utcDateString(currentNow)
          if (lastPrunedDate !== undefined && currentDate > lastPrunedDate) {
            ownedFile = await pruneOpenWriterOnRollover({
              runsDirectory,
              conditionsPath,
              cutoffDate: retentionCutoffDate(
                currentNow,
                validatedRetentionDays,
              ),
              ownedConditions,
              ownedConditionsByDate,
              conditions,
              observations,
              externalConditionIds,
              externalObservationKeys,
              store,
              ownedFile,
            })
            lastPrunedDate = currentDate
          }
        }
      })
      queue = publication.catch((error: unknown) => {
        if (error instanceof TypeError) return
        throw error
      })
      void queue.catch(() => undefined)
      return publication
    },
    flush: () => queue,
  }
  return store
}

const collectObservedConditions = ({
  source,
  observations,
  missing,
  candidates,
}: {
  source: ProbeDiscountSource
  observations: ReadonlyArray<ProbeObservation>
  missing: ReadonlySet<string>
  candidates: Map<string, ProbeCondition>
}) => {
  const relevant = new Set<string>()
  const observed = new Set<string>()
  for (const observation of observations) {
    const condition = observation.condition
    if (pairingSourceForProbe(condition) !== source) continue
    observed.add(condition.id)
    if (!candidates.has(condition.id)) candidates.set(condition.id, condition)
    if (
      observation.outcome === "selected"
      && observation.modelIds.some((model) => missing.has(model))
    ) {
      relevant.add(condition.id)
    }
  }
  return { relevant, observed }
}

const interleaveProbeConditions = (
  historical: ReadonlyArray<ProbeCondition>,
  ordinary: ReadonlyArray<ProbeCondition>,
): Array<ProbeCondition> => {
  const ranked: Array<ProbeCondition> = []
  for (
    let index = 0;
    index < Math.max(historical.length, ordinary.length);
    index += 1
  ) {
    if (historical[index]) ranked.push(historical[index])
    if (ordinary[index]) ranked.push(ordinary[index])
  }
  return ranked
}

export const getRankedProbeConditions = ({
  source,
  conditions,
  observations,
  missingModels,
}: {
  source: ProbeDiscountSource
  conditions: ReadonlyArray<ProbeCondition>
  observations: ReadonlyArray<ProbeObservation>
  missingModels: ReadonlyArray<string>
}): Array<ProbeCondition> => {
  const missing = new Set(missingModels)
  const candidates = new Map<string, ProbeCondition>()
  for (const condition of conditions) {
    if (pairingSourceForProbe(condition) === source)
      candidates.set(condition.id, condition)
  }
  const { relevant, observed } = collectObservedConditions({
    source,
    observations,
    missing,
    candidates,
  })
  const historical: Array<ProbeCondition> = []
  const novel: Array<ProbeCondition> = []
  const previous: Array<ProbeCondition> = []
  for (const condition of candidates.values()) {
    if (relevant.has(condition.id)) historical.push(condition)
    else (observed.has(condition.id) ? previous : novel).push(condition)
  }
  return interleaveProbeConditions(historical, [...novel, ...previous])
}
