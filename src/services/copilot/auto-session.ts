import consola from "consola"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import {
  getAutoSelection,
  type AutoSelectionResponse,
  type AutoSelectionTier,
} from "~/services/copilot/get-auto-selection"
import {
  getFusionSelection,
  type FusionSelectionResponse,
} from "~/services/copilot/get-fusion-selection"

import {
  createProbeCondition,
  createProbeConditionsForPrompt,
  getProbeConditions,
  getWantedModels,
  pairingSourceForProbe,
  type ProbeCondition,
  getIntelligenceProbePrompt,
  PREWARM_PROMPT,
} from "./auto-probe-prompts"
import {
  getRankedProbeConditions,
  openProbeHistory,
  type ProbeHistoryStore,
  type ProbeObservation,
} from "./auto-probe-history"
import {
  createHardPrompt,
  getCachedSourceTaskPrompts,
  sampleHardSnippet,
  type HardSnippet,
} from "./auto-probe-source-prompts"

import { HTTPError } from "~/lib/http/error"
import { colorizeModel, shouldUseColor } from "~/lib/logger"
import { registerProcessCleanup } from "~/lib/process-cleanup"
import { state, type State } from "@copilot-api/runtime/state"

export type AutoSessionSource = "fusion" | "auto"

export interface AutoSessionSelection {
  sessionToken: string
  source: AutoSessionSource
  expectedDiscount: 30 | 10
}

type ProbeKind = "easy" | "hard" | "target"
type ProbeSource = ProbeCondition

interface DiscountPairing extends AutoSessionSelection {
  expiresAt: number
  supportedEndpoints: Array<string>
  authToken: string | undefined
  epoch: number
  probe: ProbeSource
}

interface SourceRenewal {
  probe: ProbeSource
  fromRefreshTimer: boolean
}

interface ProbeRequest {
  token: string | undefined
  epoch: number
  sequence: number
  refresh: boolean
}

const SOURCES: ReadonlyArray<AutoSessionSource> = ["fusion", "auto"]
const EXPECTED_DISCOUNT = { fusion: 30, auto: 10 } as const
const pairings = new Map<
  string,
  { fusion?: DiscountPairing; auto?: DiscountPairing }
>()
const PREWARM_TIER: AutoSelectionTier = "balance"
const STARTUP_TIERS: Array<AutoSelectionTier> = [
  "efficiency",
  "balance",
  "intelligence",
  "fast",
]
const TARGET_TIERS: Array<AutoSelectionTier> = [
  "intelligence",
  "efficiency",
  "balance",
  "fast",
]
const STANDARD_TIERS = ["balance", "intelligence", "fast"] as const
const PROBE_PATH_ORDER = [
  ...TARGET_TIERS.map((tier) => `auto:${tier}`),
  ...STANDARD_TIERS.map((tier) => `standard:${tier}`),
  "fusion:hydrafusion:1",
  "fusion:hydrafusion:2",
]
const SUPPORTED_PROBE_PATHS = new Set<string>(PROBE_PATH_ORDER)
const TARGET_PROBE_INTERVAL_MS = 3_000
const TARGET_ATTEMPTS_PER_TIER = 10
const TARGET_MISS_WAIT_MS = 2_000
const TARGET_DISCOVERY_COOLDOWN_MS = 90_000
const DEFAULT_SOURCE_ROOT = join(process.cwd(), "src")
export const STARTUP_PROBE_BUDGET_MS = 30_000
export const REFRESH_AHEAD_MS = 5 * 60 * 1000
const MAX_TIMER_MS = 2 ** 31 - 1

let authEpoch = 0
let epochToken = state.copilotToken
let requestSequence = 0
let cacheInvalidationSequence = 0
const committedSequences = new Map<string, number>()
const invalidationBarriers = new Map<string, number>()
// Rejected credentials remain blocked only until their server-provided expiry.
const rejectedTokens = new Map<string, number>()
let rejectedTokenTimer: NodeJS.Timeout | undefined

const pairingKey = (model: string, source: AutoSessionSource): string =>
  JSON.stringify([source, model])

const probeKey = (probe: ProbeSource): string => probe.id

const rejectedTokenKey = (
  model: string,
  source: AutoSessionSource,
  token: string,
): string => JSON.stringify([source, model, token])

const clearRejectedTokens = (): void => {
  rejectedTokens.clear()
  clearTimeout(rejectedTokenTimer)
  rejectedTokenTimer = undefined
}

const pruneRejectedTokens = (): void => {
  clearTimeout(rejectedTokenTimer)
  rejectedTokenTimer = undefined
  let nextExpiry = Number.POSITIVE_INFINITY
  for (const [token, expiry] of rejectedTokens) {
    if (expiry <= Date.now()) rejectedTokens.delete(token)
    else nextExpiry = Math.min(nextExpiry, expiry)
  }
  if (Number.isFinite(nextExpiry)) {
    rejectedTokenTimer = setTimeout(
      pruneRejectedTokens,
      Math.min(MAX_TIMER_MS, Math.max(0, nextExpiry - Date.now())),
    )
    rejectedTokenTimer.unref?.()
  }
}

const syncAuthEpoch = (): void => {
  if (epochToken === state.copilotToken) return
  epochToken = state.copilotToken
  authEpoch += 1
  committedSequences.clear()
  invalidationBarriers.clear()
  clearRejectedTokens()
}

const beginProbeRequest = (refresh = false): ProbeRequest => {
  syncAuthEpoch()
  return {
    token: state.copilotToken,
    epoch: authEpoch,
    sequence: ++requestSequence,
    refresh,
  }
}

const identityIsCurrent = (
  epoch: number,
  token: string | undefined,
): boolean => {
  syncAuthEpoch()
  return epoch === authEpoch && token === state.copilotToken
}

const catalogSupportsResponses = (runtime: State, model: string): boolean =>
  runtime.models?.data.some(
    (entry) =>
      entry.id === model && entry.supported_endpoints?.includes("/responses"),
  ) === true

const fusionCatalogSupportsResponses = (model: string): boolean =>
  catalogSupportsResponses(state, model)

const isPairingValid = (
  model: string,
  pairing: DiscountPairing,
  authToken = state.copilotToken,
): boolean =>
  pairing.expiresAt * 1000 > Date.now()
  && pairing.authToken === authToken
  && authToken === state.copilotToken
  && pairing.epoch === authEpoch
  && !rejectedTokens.has(
    rejectedTokenKey(model, pairing.source, pairing.sessionToken),
  )
  && (pairing.source !== "fusion" || fusionCatalogSupportsResponses(model))

const isSourceCovered = (model: string, source: AutoSessionSource): boolean => {
  const pairing = pairings.get(model)?.[source]
  return pairing !== undefined && isPairingValid(model, pairing)
}

export const isModelAutoCovered = (model: string): boolean => {
  syncAuthEpoch()
  return SOURCES.some((source) => isSourceCovered(model, source))
}

export const getMissingAutoDiscoveryModels = (
  models: ReadonlyArray<string>,
): Array<string> => models.filter((model) => !isModelAutoCovered(model))

const getMissingSourceModels = (
  models: ReadonlyArray<string>,
  source: AutoSessionSource,
): Array<string> => models.filter((model) => !isSourceCovered(model, source))

const formatLogValue = (value: string): string =>
  /^[\w./:-]+$/u.test(value) ? value : (
    JSON.stringify(value).replace(
      /[\u007f-\u009f\u2028\u2029]/gu,
      (character) =>
        `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    )
  )

const formatAutoSessionModel = (model: string): string => {
  const display = formatLogValue(model)
  return shouldUseColor() ? colorizeModel(display) : display
}

// Secondary accounts serve only pairings from an isolated store keyed by
// their copilot token; every global below stays owned by the startup account.
interface SecondaryAccountStore {
  authToken: string
  pairings: Map<string, { fusion?: DiscountPairing; auto?: DiscountPairing }>
  rejectedTokens: Map<string, number>
  probes: Partial<Record<AutoSessionSource, Promise<void>>>
  probeNotBefore: Map<string, number>
  pruneTimer?: NodeJS.Timeout
  pruneAt?: number
  fusionUnavailable: boolean
}
const secondaryAccountStores = new Map<string, SecondaryAccountStore>()

const scheduleSecondaryPrune = (store: SecondaryAccountStore): void => {
  const now = Date.now()
  let nextExpiry = Number.POSITIVE_INFINITY
  for (const [model, slots] of store.pairings) {
    for (const source of SOURCES) {
      const pairing = slots[source]
      if (pairing === undefined) continue
      const expiry = pairing.expiresAt * 1000
      if (expiry <= now) delete slots[source]
      else nextExpiry = Math.min(nextExpiry, expiry)
    }
    if (!slots.fusion && !slots.auto) store.pairings.delete(model)
  }
  for (const [key, expiry] of store.rejectedTokens) {
    if (expiry <= now) store.rejectedTokens.delete(key)
    else nextExpiry = Math.min(nextExpiry, expiry)
  }
  for (const [key, expiry] of store.probeNotBefore) {
    if (expiry <= now) store.probeNotBefore.delete(key)
    else nextExpiry = Math.min(nextExpiry, expiry)
  }
  const pruneAt =
    Number.isFinite(nextExpiry) ? nextExpiry : (
      Date.now() + TARGET_DISCOVERY_COOLDOWN_MS
    )
  if (store.pruneTimer !== undefined && store.pruneAt === pruneAt) return
  clearTimeout(store.pruneTimer)
  store.pruneAt = pruneAt
  store.pruneTimer = setTimeout(
    () => {
      store.pruneTimer = undefined
      scheduleSecondaryPrune(store)
      if (
        store.pairings.size === 0
        && store.rejectedTokens.size === 0
        && store.probeNotBefore.size === 0
        && store.probes.fusion === undefined
        && store.probes.auto === undefined
      ) {
        clearTimeout(store.pruneTimer)
        store.pruneTimer = undefined
        if (secondaryAccountStores.get(store.authToken) === store)
          secondaryAccountStores.delete(store.authToken)
      }
    },
    Math.min(MAX_TIMER_MS, Math.max(0, pruneAt - Date.now())),
  )
  store.pruneTimer.unref?.()
}

const secondaryAccountStoreFor = (
  runtime: State,
): SecondaryAccountStore | undefined => {
  if (runtime === state || runtime.copilotToken === state.copilotToken)
    return undefined
  const account = runtime.copilotToken
  if (account === undefined) return undefined
  let store = secondaryAccountStores.get(account)
  if (store === undefined) {
    store = {
      authToken: account,
      pairings: new Map(),
      rejectedTokens: new Map(),
      probes: {},
      probeNotBefore: new Map(),
      fusionUnavailable: false,
    }
    secondaryAccountStores.set(account, store)
    scheduleSecondaryPrune(store)
  }
  return store
}

const isSecondaryPairingValid = (
  model: string,
  pairing: DiscountPairing,
  runtime: State,
  authToken: string | undefined,
): boolean =>
  pairing.expiresAt * 1000 > Date.now()
  && pairing.authToken === authToken
  && authToken === runtime.copilotToken
  && (pairing.source !== "fusion" || catalogSupportsResponses(runtime, model))

const selectSecondaryPairing = (
  store: SecondaryAccountStore,
  runtime: State,
  model: string,
  endpoint: string | undefined,
  authToken: string | undefined,
  excludedSources: ReadonlySet<AutoSessionSource> | undefined,
): AutoSessionSelection | undefined => {
  const slots = store.pairings.get(model)
  for (const source of SOURCES) {
    const pairing = slots?.[source]
    if (
      !pairing
      || excludedSources?.has(source)
      || (store.rejectedTokens.get(pairing.sessionToken) ?? 0) > Date.now()
      || !isSecondaryPairingValid(model, pairing, runtime, authToken)
    )
      continue
    if (
      endpoint !== undefined
      && !pairing.supportedEndpoints.includes(endpoint)
    )
      continue
    return {
      sessionToken: pairing.sessionToken,
      source,
      expectedDiscount: pairing.expectedDiscount,
    }
  }
  return undefined
}

const invalidateSecondaryPairing = (
  store: SecondaryAccountStore,
  runtime: State,
  model: string,
  sessionToken: string,
): boolean => {
  const slots = store.pairings.get(model)
  if (slots === undefined) return false
  for (const source of SOURCES) {
    const pairing = slots[source]
    if (!pairing || pairing.sessionToken !== sessionToken) continue
    if (pairing.authToken !== runtime.copilotToken) return false
    delete slots[source]
    if (!slots.fusion && !slots.auto) store.pairings.delete(model)
    store.rejectedTokens.set(sessionToken, pairing.expiresAt * 1000)
    scheduleSecondaryPrune(store)
    consola.info(
      `[auto-session] rejected model=${formatAutoSessionModel(model)} source=${source} expected_discount=${EXPECTED_DISCOUNT[source]}% reason=token_rejected`,
    )
    return true
  }
  return false
}

const SECONDARY_FUSION_PROBE = createProbeCondition({
  source: "fusion",
  planVersion: "2",
  fusionMode: "hydrafusion",
  prompt: PREWARM_PROMPT,
})

const commitSecondaryPairing = (
  store: SecondaryAccountStore,
  runtime: State,
  model: string,
  pairing: IncomingPairing,
): boolean => {
  if (
    runtime.copilotToken !== store.authToken
    || secondaryAccountStores.get(store.authToken) !== store
  )
    return false
  if (!isSelectionPayloadValid(model, pairing)) return false
  if ((store.rejectedTokens.get(pairing.sessionToken) ?? 0) > Date.now())
    return false
  const slots = store.pairings.get(model) ?? {}
  slots[pairing.source] = {
    ...pairing,
    expectedDiscount: EXPECTED_DISCOUNT[pairing.source],
    authToken: store.authToken,
    // Secondary pairings carry no global epoch; authToken is the guard.
    epoch: 0,
  }
  store.pairings.set(model, slots)
  scheduleSecondaryPrune(store)
  consola.info(
    `[auto-session] acquired model=${formatAutoSessionModel(model)} source=${pairing.source} expected_discount=${EXPECTED_DISCOUNT[pairing.source]}%`,
  )
  return true
}

const probeSecondaryFusion = async (
  store: SecondaryAccountStore,
  runtime: State,
): Promise<void> => {
  try {
    const selection = await getFusionSelection(PREWARM_PROMPT, {
      fusionMode: "hydrafusion",
      planVersion: "2",
      runtime,
    })
    for (const step of selection.steps) {
      commitSecondaryPairing(store, runtime, step.modelId, {
        sessionToken: selection.sessionToken,
        expiresAt: selection.expiresAt,
        supportedEndpoints: ["/responses"],
        source: "fusion",
        probe: SECONDARY_FUSION_PROBE,
      })
    }
  } catch (error) {
    if (runtime.copilotToken !== store.authToken) return
    if (
      error instanceof HTTPError
      && (await isFusionUnavailable(error.response))
      && runtime.copilotToken === store.authToken
    ) {
      store.fusionUnavailable = true
      consola.info(
        "[auto-session] secondary fusion paused reason=source_unavailable",
      )
    } else {
      consola.warn(
        `[auto-session] secondary probe failed source=fusion: ${probeFailureKind(error)}`,
      )
    }
  }
}

const probeSecondaryAuto = async (
  store: SecondaryAccountStore,
  runtime: State,
): Promise<void> => {
  try {
    const selection = await getAutoSelection(PREWARM_PROMPT, {
      tier: PREWARM_TIER,
      runtime,
    })
    const model = selection.selected_model?.id
    if (typeof model !== "string" || model.trim().length === 0) return
    const endpoints = selection.selected_model?.supported_endpoints
    if (
      endpoints !== undefined
      && (!Array.isArray(endpoints)
        || endpoints.some((endpoint) => typeof endpoint !== "string"))
    )
      return
    commitSecondaryPairing(store, runtime, model, {
      sessionToken: selection.session_token,
      expiresAt: selection.expires_at,
      supportedEndpoints: endpoints ?? [],
      source: "auto",
      probe: PREWARM_AUTO_PROBE,
    })
  } catch (error) {
    consola.warn(
      `[auto-session] secondary probe failed source=auto: ${probeFailureKind(error)}`,
    )
  }
}

const runSecondaryProbe = (
  store: SecondaryAccountStore,
  runtime: State,
  source: AutoSessionSource,
): Promise<void> => {
  const inflight = store.probes[source]
  if (inflight !== undefined) return inflight
  const probe = (
    source === "fusion" ?
      probeSecondaryFusion(store, runtime)
    : probeSecondaryAuto(store, runtime)).finally(() => {
    delete store.probes[source]
    scheduleSecondaryPrune(store)
  })
  store.probes[source] = probe
  return probe
}

const probeSecondaryAccount = async (
  store: SecondaryAccountStore,
  runtime: State,
  model: string,
  endpoint: string | undefined,
  excludedSources: ReadonlySet<AutoSessionSource> | undefined,
): Promise<void> => {
  if (runtime.copilotToken !== store.authToken) return
  if (
    endpoint === "/responses"
    && !excludedSources?.has("fusion")
    && !store.fusionUnavailable
    && catalogSupportsResponses(runtime, model)
  )
    await runSecondaryProbe(store, runtime, "fusion")
  if (
    runtime.copilotToken === store.authToken
    && !excludedSources?.has("auto")
    && selectSecondaryPairing(
      store,
      runtime,
      model,
      endpoint,
      store.authToken,
      excludedSources,
    ) === undefined
  )
    await runSecondaryProbe(store, runtime, "auto")
}

// Share each source probe, but decide fallback and cooldown for this target only.
const awaitSecondaryProbe = async (
  store: SecondaryAccountStore,
  runtime: State,
  model: string,
  endpoint: string | undefined,
  excludedSources: ReadonlySet<AutoSessionSource> | undefined,
): Promise<void> => {
  const key = JSON.stringify([
    model,
    endpoint ?? null,
    excludedSources?.has("fusion") ?? false,
    excludedSources?.has("auto") ?? false,
  ])
  if (Date.now() < (store.probeNotBefore.get(key) ?? 0)) return
  const probe = (async () => {
    try {
      await probeSecondaryAccount(
        store,
        runtime,
        model,
        endpoint,
        excludedSources,
      )
    } catch (error) {
      consola.warn(
        `[auto-session] secondary probe error: ${probeFailureKind(error)}`,
      )
    } finally {
      if (
        runtime.copilotToken === store.authToken
        && selectSecondaryPairing(
          store,
          runtime,
          model,
          endpoint,
          store.authToken,
          excludedSources,
        ) === undefined
      )
        store.probeNotBefore.set(key, Date.now() + TARGET_DISCOVERY_COOLDOWN_MS)
      scheduleSecondaryPrune(store)
    }
  })()
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, TARGET_MISS_WAIT_MS)
  void probe.then(() => {
    clearTimeout(timer)
    resolve()
  })
  await promise
}

const discoverySnapshot = (wanted = getWantedModels()): string => {
  syncAuthEpoch()
  const obtained = [...pairings.keys()].filter(isModelAutoCovered)
  const fusionObtained = obtained.filter((model) =>
    isSourceCovered(model, "fusion"),
  )
  const autoObtained = obtained.filter((model) =>
    isSourceCovered(model, "auto"),
  )
  return `obtained=${JSON.stringify(obtained)} missing=${JSON.stringify(getMissingAutoDiscoveryModels(wanted))} fusion_obtained=${JSON.stringify(fusionObtained)} auto_obtained=${JSON.stringify(autoObtained)} fusion_missing=${JSON.stringify(getMissingSourceModels(wanted, "fusion"))} auto_missing=${JSON.stringify(getMissingSourceModels(wanted, "auto"))}`
}

const logAutoDiscovery = (phase: string, wanted = getWantedModels()): void => {
  consola.info(`[auto-session] ${phase} ${discoverySnapshot(wanted)}`)
}

const PREWARM_AUTO_PROBE = createProbeCondition({
  source: "auto",
  tier: PREWARM_TIER,
  prompt: PREWARM_PROMPT,
})

type IncomingPairing = Omit<
  DiscountPairing,
  "authToken" | "epoch" | "expectedDiscount"
>

const isSelectionPayloadValid = (
  model: string,
  pairing: IncomingPairing,
): boolean =>
  typeof model === "string"
  && model.trim().length > 0
  && typeof pairing.sessionToken === "string"
  && pairing.sessionToken.trim().length > 0
  && Number.isFinite(pairing.expiresAt)
  && pairing.expiresAt * 1000 > Date.now()

const isPairingSelectionValid = (
  model: string,
  pairing: IncomingPairing,
  request: ProbeRequest,
): boolean =>
  isSelectionPayloadValid(model, pairing)
  && identityIsCurrent(request.epoch, request.token)
  && (pairing.source !== "fusion" || fusionCatalogSupportsResponses(model))

const canCommitPairing = (
  model: string,
  pairing: IncomingPairing,
  request: ProbeRequest,
  key: string,
): boolean =>
  !rejectedTokens.has(
    rejectedTokenKey(model, pairing.source, pairing.sessionToken),
  )
  && request.sequence >= cacheInvalidationSequence
  && request.sequence >= (committedSequences.get(key) ?? 0)
  && request.sequence >= (invalidationBarriers.get(key) ?? 0)

const getModelDiscount = (model: string): 0 | 10 | 30 => {
  for (const source of SOURCES) {
    const pairing = pairings.get(model)?.[source]
    if (pairing !== undefined && isPairingValid(model, pairing))
      return pairing.expectedDiscount
  }
  return 0
}

const logPairingRegistration = (
  model: string,
  candidate: DiscountPairing,
  request: ProbeRequest,
  oldDiscount: number,
  refreshed: boolean,
): void => {
  const event =
    oldDiscount > 0 && candidate.expectedDiscount > oldDiscount ? "upgraded"
    : refreshed ? "refresh"
    : "acquired"
  const message = `[auto-session] ${event} model=${formatAutoSessionModel(model)} source=${candidate.source} expected_discount=${candidate.expectedDiscount}%${event === "upgraded" ? ` previous_discount=${oldDiscount}%` : ""}`
  if (event === "refresh" && !request.refresh) consola.debug(message)
  else consola.info(message)
}

const registerPairing = (
  model: string,
  pairing: IncomingPairing,
  request: ProbeRequest,
  fromRefreshTimer = false,
): boolean => {
  if (!isPairingSelectionValid(model, pairing, request)) {
    consola.warn(
      `[auto-session] ignored invalid selection source=${pairing.source}`,
    )
    return false
  }
  pruneRejectedTokens()
  const key = pairingKey(model, pairing.source)
  if (!canCommitPairing(model, pairing, request, key)) return false
  const previous = pairings.get(model)
  const oldDiscount = getModelDiscount(model)
  const previousSource = previous?.[pairing.source]
  const refreshed =
    previousSource !== undefined && isPairingValid(model, previousSource)
  const gainsAutoCoverage =
    pairing.source === "auto"
    && getWantedModels().includes(model)
    && !isSourceCovered(model, "auto")
  const candidate: DiscountPairing = {
    ...pairing,
    expectedDiscount: EXPECTED_DISCOUNT[pairing.source],
    authToken: request.token,
    epoch: request.epoch,
  }
  const slots = previous ?? {}
  slots[pairing.source] = candidate
  pairings.set(model, slots)
  committedSequences.set(key, request.sequence)
  pairingSources.set(key, pairing.probe)
  lastSuccessPrompts.set(key, pairing.probe)
  scheduleRefresh(model, candidate, fromRefreshTimer)
  wakeTargetWaiters(model, request.token)
  logPairingRegistration(model, candidate, request, oldDiscount, refreshed)
  if (gainsAutoCoverage && identityReady(request.token)) {
    startFusionDiscovery(fusionSeedRound)
  }
  return true
}

const registerAutoResponse = (
  selection: AutoSelectionResponse,
  probe: ProbeSource,
  request: ProbeRequest,
  fromRefreshTimer = false,
): boolean => {
  const endpoints = selection.selected_model?.supported_endpoints
  if (
    endpoints !== undefined
    && (!Array.isArray(endpoints)
      || endpoints.some((endpoint) => typeof endpoint !== "string"))
  ) {
    consola.warn("[auto-session] ignored invalid selection source=auto")
    return false
  }
  return registerPairing(
    selection.selected_model?.id,
    {
      sessionToken: selection.session_token,
      expiresAt: selection.expires_at,
      supportedEndpoints:
        pairingSourceForProbe(probe) === "fusion" ?
          ["/responses"]
        : (endpoints ?? []),
      source: pairingSourceForProbe(probe),
      probe,
    },
    request,
    fromRefreshTimer,
  )
}

export const registerAutoSelection = (
  selection: AutoSelectionResponse,
  probe: Extract<ProbeCondition, { source: "auto" }>,
): boolean => {
  const request = beginProbeRequest()
  const accepted = registerAutoResponse(selection, probe, request)
  recordSelection(
    probe,
    request,
    selection,
    accepted ? [selection.selected_model.id] : [],
  )
  return accepted
}

const registerFusionResponse = (
  selection: FusionSelectionResponse,
  probe: ProbeSource,
  request: ProbeRequest,
  fromRefreshTimer = false,
): Array<string> => {
  const paired: Array<string> = []
  const modelIds = new Set(selection.steps.map((step) => step.modelId))
  for (const model of modelIds) {
    if (
      registerPairing(
        model,
        {
          sessionToken: selection.sessionToken,
          expiresAt: selection.expiresAt,
          supportedEndpoints: ["/responses"],
          source: pairingSourceForProbe(probe),
          probe,
        },
        request,
        fromRefreshTimer,
      )
    )
      paired.push(model)
  }
  return paired
}

export const registerFusionSelection = (
  selection: FusionSelectionResponse,
  probe: Extract<ProbeCondition, { source: "fusion" }>,
): boolean => {
  const request = beginProbeRequest()
  const paired = registerFusionResponse(selection, probe, request)
  recordSelection(probe, request, selection, paired)
  return paired.length > 0
}

const explicitRefreshes = new Set<Promise<void>>()
export const refreshAutoSession = (): Promise<void> => {
  const refresh = (async () => {
    for (;;) {
      const request = beginProbeRequest(true)
      const selection = await getAutoSelection(PREWARM_PROMPT, {
        tier: PREWARM_TIER,
      })
      if (state.copilotToken !== request.token) continue
      if (!registerAutoResponse(selection, PREWARM_AUTO_PROBE, request)) {
        throw new Error("invalid auto selection response")
      }
      recordSelection(PREWARM_AUTO_PROBE, request, selection, [
        selection.selected_model.id,
      ])
      return
    }
  })()
  explicitRefreshes.add(refresh)
  void refresh.then(
    () => explicitRefreshes.delete(refresh),
    () => explicitRefreshes.delete(refresh),
  )
  return refresh
}

export const invalidateAutoSession = (): void => {
  syncAuthEpoch()
  // Cache clears block old successes without invalidating retry/backoff identity.
  cacheInvalidationSequence = requestSequence + 1
  pairings.clear()
  committedSequences.clear()
  invalidationBarriers.clear()
  clearRejectedTokens()
  clearAllRefreshTimers()
  for (const source of SOURCES) {
    renewalModels[source].clear()
    runtimes[source].cooldownUntil = 0
    clearTimeout(runtimes[source].cooldownTimer)
    runtimes[source].cooldownTimer = undefined
  }
  // Clearing a cache is not an identity change and must not interrupt backoff.
  for (const source of SOURCES) wakeAll(runtimes[source].haltWaiters)
  wakeAllTargetWaiters()
}

export const invalidateAutoSessionPairing = (
  model: string,
  sessionToken: string,
  runtime: State = state,
): boolean => {
  const secondary = secondaryAccountStoreFor(runtime)
  if (secondary !== undefined)
    return invalidateSecondaryPairing(secondary, runtime, model, sessionToken)
  syncAuthEpoch()
  const slots = pairings.get(model)
  if (slots === undefined) return false
  for (const source of SOURCES) {
    const pairing = slots[source]
    if (!pairing || pairing.sessionToken !== sessionToken) continue
    if (
      pairing.epoch !== authEpoch
      || pairing.authToken !== state.copilotToken
    ) {
      return false
    }
    delete slots[source]
    if (!slots.fusion && !slots.auto) pairings.delete(model)
    clearRefreshTimer(model, source)
    invalidationBarriers.set(pairingKey(model, source), requestSequence + 1)
    rejectedTokens.set(
      rejectedTokenKey(model, source, sessionToken),
      pairing.expiresAt * 1000,
    )
    pruneRejectedTokens()
    consola.info(
      `[auto-session] rejected model=${formatAutoSessionModel(model)} source=${source} expected_discount=${EXPECTED_DISCOUNT[source]}% reason=token_rejected`,
    )
    reacquireSource(model, pairing.probe, "rejected")
    return true
  }
  return false
}

export const resumeAutoSessionDiscoveryAfterRotation = (): void => {
  syncAuthEpoch()
  if (probeSchedulerStopped || state.copilotToken === discoveryToken) return
  discoveryToken = state.copilotToken
  for (const source of SOURCES) {
    runtimes[source].retryUntil = 0
    runtimes[source].cooldownUntil = 0
    clearTimeout(runtimes[source].cooldownTimer)
    runtimes[source].cooldownTimer = undefined
    wakeAll(runtimes[source].haltWaiters)
    wakeAll(runtimes[source].sleepWaiters)
  }
  wakeAll(identityWaiters)
  if (!discoveryRan) return
  for (const probe of lastSuccessPrompts.values()) {
    if (pairingSourceForProbe(probe) === "auto") void runSourceProbe(probe)
  }
  const fusionConditions = [
    ...fusionSeedProbes(),
    ...[...lastSuccessPrompts.values()].filter(
      (probe) => pairingSourceForProbe(probe) === "fusion",
    ),
  ]
  fusionSeedRound = Promise.all(
    fusionConditions.map((probe) => runSourceProbe(probe)),
  )
  startTargetDiscovery(getWantedModels(), Promise.resolve(), "rotation")
  startFusionDiscovery(fusionSeedRound, "rotation", undefined, fusionConditions)
}

type Rng = (maxExclusive: number) => number
const defaultRng: Rng = (maxExclusive) =>
  Math.floor(Math.random() * maxExclusive)

const probeFailureKind = (error: unknown): string => {
  if (error instanceof HTTPError) return `http ${error.response.status}`
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return error.name
    if (error.name === "TypeError") return "network"
    return "error"
  }
  return "unknown"
}

const RETRY_BASE_MS = 1_000
const RETRY_CAP_MS = 30_000
export const nextBackoffMs = (failures: number): number => {
  const exponential = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** failures)
  return Math.min(
    RETRY_CAP_MS,
    exponential + defaultRng(Math.ceil(exponential / 2)),
  )
}

const parseRetryAfterMs = (header: string | null): number | undefined => {
  if (header === null) return undefined
  const trimmed = header.trim()
  if (trimmed !== "") {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0) {
      const ms = seconds * 1000
      if (Number.isSafeInteger(ms)) return ms
      return undefined
    }
  }
  const dateMs = Date.parse(trimmed)
  if (trimmed !== "" && !Number.isNaN(dateMs))
    return Math.max(0, dateMs - Date.now())
  return undefined
}

interface SourceRuntime {
  haltActive: boolean
  haltToken: string | undefined
  haltWaiters: Set<() => void>
  sleepWaiters: Set<() => void>
  cooldownUntil: number
  cooldownTimer: NodeJS.Timeout | undefined
  cursor: number
  retryUntil: number
  round: Promise<void> | undefined
}

const newSourceRuntime = (): SourceRuntime => ({
  haltActive: false,
  haltToken: undefined,
  haltWaiters: new Set(),
  sleepWaiters: new Set(),
  cooldownUntil: 0,
  retryUntil: 0,
  cooldownTimer: undefined,
  cursor: 0,
  round: undefined,
})
const runtimes: Record<AutoSessionSource, SourceRuntime> = {
  auto: newSourceRuntime(),
  fusion: newSourceRuntime(),
}
let probeSchedulerStopped = false
let discoveryRan = false
let discoveryToken: string | undefined
const pairingSources = new Map<string, ProbeSource>()
const lastSuccessPrompts = new Map<string, ProbeSource>()
const renewalModels: Record<AutoSessionSource, Set<string>> = {
  auto: new Set(),
  fusion: new Set(),
}
const identityWaiters = new Set<() => void>()
const inflightProbePoints = new Map<string, Promise<string | undefined>>()
let fusionSeedRound: Promise<unknown> = Promise.resolve()
let latestProbeRound: Promise<unknown> = Promise.resolve()
let historyStore: ProbeHistoryStore | undefined
let historyOpening: Promise<void> | undefined
let isolatedHistoryRoot: string | undefined
let historyDisabled = false
const historySecrets: Array<string> = []
const pendingObservations: Array<ProbeObservation> = []
const historyWrites = new Set<Promise<void>>()
const observedConditions = new Map<string, ProbeCondition>()

const saveObservation = (observation: ProbeObservation): void => {
  if (historyDisabled) return
  observedConditions.set(observation.condition.id, observation.condition)
  if (historyStore === undefined) {
    pendingObservations.push(observation)
    return
  }
  for (const token of [state.copilotToken, state.githubToken]) {
    if (typeof token === "string" && !historySecrets.includes(token))
      historySecrets.push(token)
  }
  const write = historyStore
    .record(observation)
    .then(() => {
      observedConditions.delete(observation.condition.id)
    })
    .catch((error: unknown) => {
      if (error instanceof TypeError) {
        observedConditions.delete(observation.condition.id)
        consola.warn("[auto-session] probe history observation rejected")
        return
      }
      historyDisabled = true
      pendingObservations.length = 0
      observedConditions.clear()
      consola.warn(
        "[auto-session] probe history write failed; persistence paused",
      )
    })
  historyWrites.add(write)
  void write.finally(() => historyWrites.delete(write))
}

const getSelectionModelIds = (
  selection: AutoSelectionResponse | FusionSelectionResponse,
): Array<string> =>
  ("steps" in selection ?
    [...new Set(selection.steps.map((step) => step.modelId))]
  : [selection.selected_model?.id]
  ).filter(
    (model): model is string =>
      typeof model === "string" && model.trim().length > 0,
  )

const getSelectionScores = (
  selection: AutoSelectionResponse | FusionSelectionResponse,
): Record<string, number> | undefined => {
  const scores =
    "steps" in selection ? selection.scores : selection.hydra_scores
  if (
    scores === null
    || typeof scores !== "object"
    || Array.isArray(scores)
    || !Object.values(scores).every(
      (score) => typeof score === "number" && Number.isFinite(score),
    )
  )
    return undefined
  return scores
}

const recordSelection = (
  condition: ProbeCondition,
  request: ProbeRequest,
  selection: AutoSelectionResponse | FusionSelectionResponse,
  pairedModelIds: Array<string>,
): void => {
  if (!identityIsCurrent(request.epoch, request.token)) return
  const scores = getSelectionScores(selection)
  saveObservation({
    condition,
    observedAt: new Date(Date.now()).toISOString(),
    outcome: "selected",
    modelIds: getSelectionModelIds(selection),
    pairedModelIds,
    ...(scores !== undefined ? { scores } : {}),
  })
}

const initializeHistory = ({
  instanceId,
  sourceRoot,
}: PrewarmOptions = {}): Promise<void> => {
  if (historyOpening !== undefined) return historyOpening
  historyOpening = (async () => {
    historySecrets.push(
      ...[state.copilotToken, state.githubToken].filter(
        (token): token is string => typeof token === "string",
      ),
    )
    const root =
      sourceRoot !== undefined ? join(sourceRoot, ".probe-history")
      : instanceId === undefined ?
        await mkdtemp(join(tmpdir(), "auto-probe-history-"))
      : undefined
    if (sourceRoot === undefined && instanceId === undefined)
      isolatedHistoryRoot = root
    historyStore = await openProbeHistory({
      instanceId: instanceId ?? "isolated",
      root,
      secrets: historySecrets,
    })
    for (const observation of pendingObservations.splice(0))
      saveObservation(observation)
    if (instanceId !== undefined)
      registerProcessCleanup(async () => {
        stopProbeScheduler()
        await whenProbeSchedulerIdle()
      })
  })().catch(() => {
    historyDisabled = true
    pendingObservations.length = 0
    observedConditions.clear()
    consola.warn("[auto-session] probe history load failed")
  })
  return historyOpening
}

const wakeAll = (waiters: Set<() => void>): void => {
  const pending = [...waiters]
  waiters.clear()
  for (const wake of pending) wake()
}

const probeIdentityReady = (): boolean =>
  (!discoveryRan && discoveryToken === undefined)
  || discoveryToken === state.copilotToken

const waitForProbeIdentity = async (): Promise<void> => {
  while (!probeSchedulerStopped && !probeIdentityReady()) {
    const { promise, resolve } = Promise.withResolvers<void>()
    identityWaiters.add(resolve)
    try {
      await promise
    } finally {
      identityWaiters.delete(resolve)
    }
  }
}

const parkProbe = async (runtime: SourceRuntime): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  runtime.haltWaiters.add(resolve)
  try {
    await promise
  } finally {
    runtime.haltWaiters.delete(resolve)
  }
}

interface TargetWaiter {
  token: string | undefined
  wake: () => void
}
const targetWaiters = new Map<string, Set<TargetWaiter>>()

const waitForTarget = (
  model: string,
  token: string | undefined,
): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  let set = targetWaiters.get(model)
  if (set === undefined) {
    set = new Set()
    targetWaiters.set(model, set)
  }
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    set.delete(entry)
    if (set.size === 0 && targetWaiters.get(model) === set)
      targetWaiters.delete(model)
    resolve()
  }
  const entry: TargetWaiter = { token, wake: finish }
  const timer = setTimeout(finish, TARGET_MISS_WAIT_MS)
  set.add(entry)
  return promise
}

const wakeTargetWaiters = (model: string, token: string | undefined): void => {
  const set = targetWaiters.get(model)
  if (set === undefined) return
  for (const waiter of set) {
    if (waiter.token === token) waiter.wake()
  }
}

const wakeAllTargetWaiters = (): void => {
  for (const set of targetWaiters.values()) {
    for (const waiter of set) waiter.wake()
  }
}

const probeSleep = async (
  ms: number,
  source: AutoSessionSource,
): Promise<void> => {
  if (probeSchedulerStopped) return
  const runtime = runtimes[source]
  const timer = new AbortController()
  const { promise: woken, resolve } = Promise.withResolvers<void>()
  let woke = false
  const wake = (): void => {
    woke = true
    resolve()
  }
  runtime.sleepWaiters.add(wake)
  const deadline = Date.now() + Math.max(0, ms)
  try {
    while (!woke && deadline - Date.now() > 0) {
      const slice = Math.min(deadline - Date.now(), MAX_TIMER_MS)
      await Promise.race([
        delay(slice, undefined, { signal: timer.signal }),
        woken,
      ])
    }
  } finally {
    runtime.sleepWaiters.delete(wake)
    timer.abort()
  }
}

const waitOutHalt = async (source: AutoSessionSource): Promise<void> => {
  const runtime = runtimes[source]
  while (
    !probeSchedulerStopped
    && runtime.haltActive
    && state.copilotToken === runtime.haltToken
  ) {
    await parkProbe(runtime)
  }
  if (state.copilotToken !== runtime.haltToken) {
    runtime.haltActive = false
  }
}

const haltSource = (
  source: AutoSessionSource,
  token: string | undefined,
): void => {
  if (state.copilotToken !== token) return
  const runtime = runtimes[source]
  runtime.haltActive = true
  runtime.haltToken = token
  wakeAll(runtime.sleepWaiters)
  wakeAll(runtime.haltWaiters)
}

export const stopProbeScheduler = (): void => {
  probeSchedulerStopped = true
  clearAllRefreshTimers()
  clearRejectedTokens()
  for (const source of SOURCES) {
    clearTimeout(runtimes[source].cooldownTimer)
    runtimes[source].cooldownTimer = undefined
    wakeAll(runtimes[source].haltWaiters)
    wakeAll(runtimes[source].sleepWaiters)
  }
  wakeAllTargetWaiters()
  wakeAll(identityWaiters)
}
export const whenProbeSchedulerIdle = async (): Promise<void> => {
  await latestProbeRound
  const pending = [
    ...SOURCES.flatMap((source) =>
      runtimes[source].round ? [runtimes[source].round] : [],
    ),
    ...inflightProbePoints.values(),
    ...explicitRefreshes,
  ]
  await Promise.all(pending)
  await initializeHistory()
  await Promise.all(historyWrites)
  await historyStore?.flush()
  if (probeSchedulerStopped && isolatedHistoryRoot !== undefined)
    await rm(isolatedHistoryRoot, { recursive: true, force: true })
}

const isRetriableNetworkError = (error: Error): boolean =>
  error.name === "TypeError"
  || error.name === "TimeoutError"
  || error.name === "AbortError"

export const nextRefreshDelayMs = (expiresAtMs: number, now: number): number =>
  Math.min(MAX_TIMER_MS, Math.max(expiresAtMs - REFRESH_AHEAD_MS - now, 0))

const refreshTimers = new Map<string, NodeJS.Timeout>()
const clearRefreshTimer = (model: string, source: AutoSessionSource): void => {
  const key = pairingKey(model, source)
  const timer = refreshTimers.get(key)
  if (timer !== undefined) {
    clearTimeout(timer)
    refreshTimers.delete(key)
  }
}
const clearAllRefreshTimers = (): void => {
  for (const timer of refreshTimers.values()) clearTimeout(timer)
  refreshTimers.clear()
}

const scheduleRefresh = (
  model: string,
  pairing: DiscountPairing,
  fromRefreshTimer = false,
): void => {
  clearRefreshTimer(model, pairing.source)
  if (probeSchedulerStopped) return
  const fireIn = pairing.expiresAt * 1000 - REFRESH_AHEAD_MS - Date.now()
  // An upstream token still inside the refresh window must not create a 0ms loop.
  const expiryOnly = fromRefreshTimer && fireIn <= 0
  const key = pairingKey(model, pairing.source)
  const timer = setTimeout(
    () => {
      refreshTimers.delete(key)
      if (
        probeSchedulerStopped
        || pairings.get(model)?.[pairing.source] !== pairing
        || !identityIsCurrent(pairing.epoch, pairing.authToken)
      )
        return
      if (pairing.expiresAt * 1000 - REFRESH_AHEAD_MS - Date.now() > 0) {
        scheduleRefresh(model, pairing)
        return
      }
      reacquireSource(model, pairing.probe, "expired", true)
    },
    expiryOnly ?
      Math.max(1, pairing.expiresAt * 1000 - Date.now())
    : nextRefreshDelayMs(pairing.expiresAt * 1000, Date.now()),
  )
  timer.unref?.()
  refreshTimers.set(key, timer)
}

const isFusionUnavailableBody = (body: unknown): boolean => {
  if (body === null || typeof body !== "object") return false
  const error = "error" in body ? body.error : body
  if (error === null || typeof error !== "object") return false
  const code = "code" in error ? error.code : undefined
  return (
    code === "model_pool_not_eligible"
    || code === "unsupported_api_for_model"
    || code === "unsupported_endpoint"
  )
}

const isFusionUnavailable = async (response: Response): Promise<boolean> => {
  if (response.status === 404 || response.status === 405) return true
  if (response.status !== 400 && response.status !== 403) return false
  try {
    return isFusionUnavailableBody(await response.clone().json())
  } catch {
    return false
  }
}

const pausedProbePaths = new Map<string, string | undefined>()

const probePathKey = (probe: ProbeSource): string =>
  probe.source === "fusion" ? `fusion:${probe.fusionMode}:${probe.planVersion}`
  : probe.fusion === true ? `standard:${probe.tier}`
  : `auto:${probe.tier}`

const groupProbeConditions = (
  conditions: ReadonlyArray<ProbeCondition>,
  seen?: ReadonlySet<string>,
): Map<string, Array<ProbeCondition>> => {
  const buckets = new Map<string, Array<ProbeCondition>>()
  for (const condition of conditions) {
    if (seen?.has(condition.id)) continue
    const path = probePathKey(condition)
    const bucket = buckets.get(path)
    if (bucket) bucket.push(condition)
    else buckets.set(path, [condition])
  }
  return buckets
}

const isProbePathPaused = (probe: ProbeSource): boolean => {
  const path = probePathKey(probe)
  return (
    pausedProbePaths.has(path)
    && pausedProbePaths.get(path) === state.copilotToken
  )
}

const RETRY_PROBE = Symbol("retry-probe")
type ProbeAttemptResult = string | undefined | typeof RETRY_PROBE

interface ProbeProgress {
  requests: number
  failures: number
  lastNetworkFailure: string | undefined
  budgetToken: string | undefined
}

const waitForProbeTurn = async (
  source: AutoSessionSource,
  attempted: boolean,
): Promise<void> => {
  if (!probeIdentityReady()) await waitForProbeIdentity()
  if (probeSchedulerStopped) return
  if (attempted) await waitOutHalt(source)
}

const adoptCurrentProbeFlight = (
  probe: ProbeSource,
  flightKey: string,
): string | Promise<string | undefined> | undefined => {
  syncAuthEpoch()
  const nextKey = JSON.stringify([authEpoch, probe.id])
  const own = inflightProbePoints.get(flightKey)
  const current = inflightProbePoints.get(nextKey)
  if (current !== undefined && current !== own) return current
  for (const [model, slots] of pairings) {
    const pairing = slots[pairingSourceForProbe(probe)]
    if (pairing?.probe.id === probe.id && isPairingValid(model, pairing))
      return model
  }
  if (own !== undefined) inflightProbePoints.set(nextKey, own)
  return undefined
}

const backoffProbe = async (
  source: AutoSessionSource,
  ms: number,
): Promise<void> => {
  if (source === "fusion") {
    runtimes.fusion.retryUntil = Math.max(
      runtimes.fusion.retryUntil,
      Date.now() + ms,
    )
  } else {
    await probeSleep(ms, source)
  }
}

const pauseUnavailableProbe = async (
  probe: ProbeSource,
  request: ProbeRequest,
  error: HTTPError,
): Promise<typeof RETRY_PROBE | false | undefined> => {
  const status = error.response.status
  const fusionUnavailable =
    (probe.source === "fusion" || probe.fusion === true)
    && (await isFusionUnavailable(error.response))
  if (!identityIsCurrent(request.epoch, request.token))
    return state.copilotToken !== request.token ? RETRY_PROBE : false
  if (status !== 403 && (status === 401 || !fusionUnavailable)) return undefined
  const source = pairingSourceForProbe(probe)
  const path = probePathKey(probe)
  pausedProbePaths.set(path, request.token)
  consola.info(
    `[auto-session] probe paused source=${source} path=${path} reason=source_unavailable`,
  )
  return false
}

const retryProbeHttp = async (
  error: HTTPError,
  source: AutoSessionSource,
  progress: ProbeProgress,
): Promise<void> => {
  const retryAfterMs =
    error.response.status === 429 || source === "fusion" ?
      parseRetryAfterMs(error.response.headers.get("retry-after"))
    : undefined
  await backoffProbe(
    source,
    retryAfterMs !== undefined && retryAfterMs > 0 ?
      retryAfterMs
    : nextBackoffMs(progress.failures),
  )
  progress.failures += 1
}

const handleProbeHttpFailure = async (
  probe: ProbeSource,
  request: ProbeRequest,
  error: HTTPError,
  progress: ProbeProgress,
): Promise<typeof RETRY_PROBE | undefined> => {
  const paused = await pauseUnavailableProbe(probe, request, error)
  if (paused !== undefined) return paused === false ? undefined : paused
  if (!identityIsCurrent(request.epoch, request.token))
    return state.copilotToken !== request.token ? RETRY_PROBE : undefined
  const status = error.response.status
  if (status === 401) {
    for (const source of SOURCES) haltSource(source, request.token)
    return RETRY_PROBE
  }
  const source = pairingSourceForProbe(probe)
  if (status === 429 || status >= 500) {
    await retryProbeHttp(error, source, progress)
    return RETRY_PROBE
  }
  consola.warn(`[auto-session] probe pending source=${source}: http ${status}`)
  return undefined
}

const handleProbeFailure = async (
  probe: ProbeSource,
  request: ProbeRequest,
  error: unknown,
  progress: ProbeProgress,
): Promise<typeof RETRY_PROBE | undefined> => {
  if (error instanceof HTTPError)
    return handleProbeHttpFailure(probe, request, error, progress)
  const source = pairingSourceForProbe(probe)
  if (error instanceof Error && isRetriableNetworkError(error)) {
    const failure = probeFailureKind(error)
    const message = `[auto-session] probe retry source=${source}: ${failure}`
    if (failure === progress.lastNetworkFailure) consola.debug(message)
    else consola.warn(message)
    progress.lastNetworkFailure = failure
    await backoffProbe(source, nextBackoffMs(progress.failures))
    progress.failures += 1
    return RETRY_PROBE
  }
  consola.warn(
    `[auto-session] probe failed source=${source}: ${probeFailureKind(error)}`,
  )
  return undefined
}

const fetchProbeSelection = (
  probe: ProbeSource,
): Promise<AutoSelectionResponse | FusionSelectionResponse> => {
  if (probe.source === "auto")
    return probe.fusion ?
        getAutoSelection(probe.prompt, { tier: probe.tier, fusion: true })
      : getAutoSelection(probe.prompt, { tier: probe.tier })
  return getFusionSelection(probe.prompt, {
    fusionMode: probe.fusionMode,
    planVersion: probe.planVersion,
  })
}

const commitProbeSelection = (
  probe: ProbeSource,
  request: ProbeRequest,
  selection: AutoSelectionResponse | FusionSelectionResponse,
  fromRefreshTimer: boolean,
): string | undefined => {
  if (probe.source === "auto") {
    const autoSelection = selection as AutoSelectionResponse
    const accepted = registerAutoResponse(
      autoSelection,
      probe,
      request,
      fromRefreshTimer,
    )
    recordSelection(
      probe,
      request,
      autoSelection,
      accepted ? [autoSelection.selected_model.id] : [],
    )
    return accepted ? autoSelection.selected_model.id : undefined
  }
  const fusionSelection = selection as FusionSelectionResponse
  const paired = registerFusionResponse(
    fusionSelection,
    probe,
    request,
    fromRefreshTimer,
  )
  recordSelection(probe, request, fusionSelection, paired)
  return paired[0]
}

const performProbeAttempt = async (
  probe: ProbeSource,
  request: ProbeRequest,
  progress: ProbeProgress,
  fromRefreshTimer: boolean,
): Promise<ProbeAttemptResult> => {
  try {
    const selection = await fetchProbeSelection(probe)
    if (!identityIsCurrent(request.epoch, request.token))
      return state.copilotToken !== request.token ? RETRY_PROBE : undefined
    const model = commitProbeSelection(
      probe,
      request,
      selection,
      fromRefreshTimer,
    )
    if (model !== undefined && progress.lastNetworkFailure !== undefined)
      consola.info(
        `[auto-session] probe recovered source=${pairingSourceForProbe(probe)}`,
      )
    return model
  } catch (error) {
    if (!identityIsCurrent(request.epoch, request.token))
      return state.copilotToken !== request.token ? RETRY_PROBE : undefined
    saveObservation({
      condition: probe,
      observedAt: new Date(Date.now()).toISOString(),
      outcome: "error",
      modelIds: [],
      ...(error instanceof HTTPError ? { status: error.response.status } : {}),
      errorCode: probeFailureKind(error),
    })
    return handleProbeFailure(probe, request, error, progress)
  }
}

const probePointAttempt = async (
  probe: ProbeSource,
  fromRefreshTimer: boolean,
  flightKey: string,
  progress: ProbeProgress,
): Promise<ProbeAttemptResult> => {
  const source = pairingSourceForProbe(probe)
  if (progress.requests > 0 || !probeIdentityReady())
    await waitForProbeTurn(source, progress.requests > 0)
  if (probeSchedulerStopped) return undefined
  if (!probeIdentityReady()) return RETRY_PROBE
  if (progress.budgetToken !== state.copilotToken) {
    const current = adoptCurrentProbeFlight(probe, flightKey)
    if (current !== undefined) return current
  }
  if (source === "fusion" && runtimes.fusion.retryUntil > Date.now()) {
    await probeSleep(runtimes.fusion.retryUntil - Date.now(), source)
    return RETRY_PROBE
  }
  if (isProbePathPaused(probe)) return undefined
  const request = beginProbeRequest(fromRefreshTimer)
  progress.budgetToken = request.token
  progress.requests += 1
  return performProbeAttempt(probe, request, progress, fromRefreshTimer)
}

const probePointLoop = async (
  probe: ProbeSource,
  fromRefreshTimer: boolean,
  maxRequests: number,
  flightKey: string,
): Promise<string | undefined> => {
  const progress: ProbeProgress = {
    requests: 0,
    failures: 0,
    lastNetworkFailure: undefined,
    budgetToken: state.copilotToken,
  }
  for (;;) {
    if (probeSchedulerStopped || progress.requests >= maxRequests)
      return undefined
    const result = await probePointAttempt(
      probe,
      fromRefreshTimer,
      flightKey,
      progress,
    )
    if (result !== RETRY_PROBE) return result
  }
}

const clearProbeFlight = (attempt: Promise<string | undefined>): void => {
  for (const [flightKey, pending] of inflightProbePoints) {
    if (pending === attempt) inflightProbePoints.delete(flightKey)
  }
}
const runSourceProbe = (
  probe: ProbeSource,
  fromRefreshTimer = false,
  maxRequests = pairingSourceForProbe(probe) === "fusion" ? 1 : (
    Number.POSITIVE_INFINITY
  ),
): Promise<string | undefined> => {
  syncAuthEpoch()
  const source = pairingSourceForProbe(probe)
  const runtime = runtimes[source]
  if (
    probeSchedulerStopped
    || isProbePathPaused(probe)
    || (source === "fusion"
      && runtime.haltActive
      && runtime.haltToken === state.copilotToken)
  ) {
    return Promise.resolve(undefined)
  }
  const key = JSON.stringify([authEpoch, probeKey(probe)])
  const existing = inflightProbePoints.get(key)
  if (existing !== undefined) return existing
  const attempt = probePointLoop(
    probe,
    fromRefreshTimer,
    source === "fusion" ? 1 : maxRequests,
    key,
  ).finally(() => clearProbeFlight(attempt))
  inflightProbePoints.set(key, attempt)
  return attempt
}

export const runProbePoint = (
  tier: AutoSelectionTier,
  kind: ProbeKind,
  prompt: string,
  fromRefreshTimer = false,
  maxRequests = kind === "target" ? 1 : Number.POSITIVE_INFINITY,
): Promise<string | undefined> =>
  runSourceProbe(
    createProbeCondition({ source: "auto", tier, prompt }),
    fromRefreshTimer,
    maxRequests,
  )

interface RuntimeSourceRound {
  conditions: Array<ProbeCondition>
  hard: ReadonlyMap<AutoSelectionTier, { snippet: HardSnippet; prompt: string }>
}

const createRuntimeSourceRound = async (
  sourceRoot?: string,
): Promise<RuntimeSourceRound> => {
  const root = sourceRoot ?? DEFAULT_SOURCE_ROOT
  const [tasks, samples] = await Promise.all([
    getCachedSourceTaskPrompts(root),
    Promise.all(
      STARTUP_TIERS.map(async (tier) => ({
        tier,
        snippet: await sampleHardSnippet(root),
      })),
    ),
  ])
  const hard = new Map<
    AutoSelectionTier,
    { snippet: HardSnippet; prompt: string }
  >()
  for (const { tier, snippet } of samples) {
    if (snippet !== undefined)
      hard.set(tier, {
        snippet,
        prompt: createHardPrompt(snippet),
      })
  }
  const prompts = [
    ...tasks.map((task) => ({
      prompt: task.prompt,
      tiers: [task.tier],
    })),
    ...[...hard].map(([tier, sample]) => ({
      prompt: sample.prompt,
      tiers: [tier],
    })),
  ]
  const conditions = prompts.flatMap(({ prompt, tiers }) =>
    createProbeConditionsForPrompt(prompt, tiers),
  )
  return { conditions, hard }
}

let currentSourceRound: Promise<RuntimeSourceRound> | undefined
let discoverySourceRoot: string | undefined

const fusionSeedProbes = (round?: RuntimeSourceRound): Array<ProbeSource> => {
  const seeds =
    groupProbeConditions(getProbeConditions()).get("fusion:hydrafusion:1") ?? []
  const staticProbes = seeds.slice(0, 4).map((seed, index) =>
    createProbeCondition({
      source: "fusion",
      planVersion: index % 2 === 0 ? "1" : "2",
      fusionMode: "hydrafusion",
      prompt: seed.prompt,
    }),
  )
  if (round === undefined) return staticProbes
  const hardPrompts = new Set(
    [...round.hard.values()].map(({ prompt }) => prompt),
  )
  const dynamic = round.conditions.filter(
    (condition) =>
      probePathKey(condition) === "fusion:hydrafusion:2"
      && hardPrompts.has(condition.prompt),
  )
  return [
    ...new Map(
      [...staticProbes, ...dynamic].map((probe) => [probe.id, probe]),
    ).values(),
  ]
}

const getSourceTargetModels = (source: AutoSessionSource): Array<string> => [
  ...new Set([...getWantedModels(), ...renewalModels[source]]),
]

const sourceRoundIsCurrent = (token: string | undefined): boolean =>
  !probeSchedulerStopped && state.copilotToken === token && probeIdentityReady()

const interleaveProbeCandidates = (
  buckets: ReadonlyMap<string, ReadonlyArray<ProbeCondition>>,
): Array<ProbeCondition> => {
  const candidates: Array<ProbeCondition> = []
  const longest = Math.max(
    0,
    ...PROBE_PATH_ORDER.map((path) => buckets.get(path)?.length ?? 0),
  )
  for (let index = 0; index < longest; index++) {
    for (const path of PROBE_PATH_ORDER) {
      const candidate = buckets.get(path)?.[index]
      if (candidate !== undefined) candidates.push(candidate)
    }
  }
  return candidates
}

const getSourceProbeCandidates = (
  source: AutoSessionSource,
  seen: ReadonlySet<string>,
  roundConditions: ReadonlyArray<ProbeCondition>,
): Array<ProbeCondition> => {
  const conditions = [
    ...new Map(
      [
        ...getProbeConditions(),
        ...roundConditions,
        ...(historyStore?.conditions ?? []),
        ...observedConditions.values(),
      ].map((condition) => [condition.id, condition]),
    ).values(),
  ]
  const ranked = getRankedProbeConditions({
    source,
    conditions,
    observations: historyStore?.observations ?? pendingObservations,
    missingModels: getMissingSourceModels(
      getSourceTargetModels(source),
      source,
    ),
  })
  const buckets = groupProbeConditions(ranked, seen)
  return interleaveProbeCandidates(buckets)
}

interface SourceDiscoveryRound {
  source: AutoSessionSource
  token: string | undefined
  candidates: Array<ProbeCondition>
  seen: Set<string>
  tierRequests: Record<AutoSelectionTier, number>
  budget: number
  requests: number
  visited: number
  start: number
  renewal: SourceRenewal | undefined
}

const createSourceDiscoveryRound = (
  source: AutoSessionSource,
  token: string | undefined,
  renewal: SourceRenewal | undefined,
  priorProbes: ReadonlyArray<ProbeSource>,
  roundConditions: ReadonlyArray<ProbeCondition>,
): SourceDiscoveryRound => {
  const seen = new Set(priorProbes.map((probe) => probe.id))
  const candidates = getSourceProbeCandidates(source, seen, roundConditions)
  return {
    source,
    token,
    candidates,
    seen,
    tierRequests: { intelligence: 0, efficiency: 0, balance: 0, fast: 0 },
    budget:
      source === "auto" ?
        TARGET_ATTEMPTS_PER_TIER * TARGET_TIERS.length
      : candidates.length + (renewal === undefined ? 0 : 1),
    requests: 0,
    visited: 0,
    start: runtimes[source].cursor++,
    renewal,
  }
}

const takeSourceRoundProbe = (
  round: SourceDiscoveryRound,
): ProbeSource | undefined => {
  const saved = round.renewal
  round.renewal = undefined
  if (
    (!saved || !saved.fromRefreshTimer)
    && getMissingSourceModels(getSourceTargetModels(round.source), round.source)
      .length === 0
  )
    return undefined
  if (saved !== undefined) return saved.probe
  return round.candidates[
    (round.start + round.visited++) % round.candidates.length
  ]
}

const canRunRoundProbe = (
  round: SourceDiscoveryRound,
  probe: ProbeSource,
): boolean =>
  !round.seen.has(probe.id)
  && !isProbePathPaused(probe)
  && !(
    round.source === "auto"
    && probe.source === "auto"
    && round.tierRequests[probe.tier] >= TARGET_ATTEMPTS_PER_TIER
  )

const runRoundProbe = async (
  round: SourceDiscoveryRound,
  probe: ProbeSource,
  fromRefreshTimer: boolean,
): Promise<boolean> => {
  await waitOutHalt(round.source)
  if (!sourceRoundIsCurrent(round.token)) return false
  round.seen.add(probe.id)
  if (!inflightProbePoints.has(JSON.stringify([authEpoch, probe.id]))) {
    round.requests += 1
    if (round.source === "auto" && probe.source === "auto")
      round.tierRequests[probe.tier] += 1
  }
  await runSourceProbe(probe, fromRefreshTimer, 1)
  if (!sourceRoundIsCurrent(round.token)) return false
  if (
    getMissingSourceModels(getSourceTargetModels(round.source), round.source)
      .length === 0
  )
    return false
  if (round.requests < round.budget && round.visited < round.candidates.length)
    await probeSleep(TARGET_PROBE_INTERVAL_MS, round.source)
  return true
}

const discoverSourceTargets = async (
  source: AutoSessionSource,
  token: string | undefined,
  renewal?: SourceRenewal,
  priorProbes: ReadonlyArray<ProbeSource> = [],
  roundConditions: ReadonlyArray<ProbeCondition> = [],
): Promise<void> => {
  const round = createSourceDiscoveryRound(
    source,
    token,
    renewal,
    priorProbes,
    roundConditions,
  )
  while (
    round.requests < round.budget
    && (round.renewal !== undefined || round.visited < round.candidates.length)
  ) {
    if (!sourceRoundIsCurrent(token)) return
    const fromRefreshTimer = round.renewal?.fromRefreshTimer ?? false
    const probe = takeSourceRoundProbe(round)
    if (probe === undefined) return
    if (!canRunRoundProbe(round, probe)) continue
    if (!(await runRoundProbe(round, probe, fromRefreshTimer))) return
  }
}

type DiscoveryReason = "startup" | "miss" | "expired" | "rotation" | "rejected"

const canStartDiscoveryRound = (
  source: AutoSessionSource,
  models: Array<string>,
  reason: DiscoveryReason,
  renewal: SourceRenewal | undefined,
): boolean => {
  const runtime = runtimes[source]
  if (models.length === 0 || probeSchedulerStopped || runtime.round)
    return false
  if (!probeIdentityReady()) return false
  if (!renewal && getMissingSourceModels(models, source).length === 0)
    return false
  if (reason !== "rotation" && Date.now() < runtime.cooldownUntil) return false
  return true
}

const prepareRuntimeSourceRound = (
  reason: DiscoveryReason,
): Promise<RuntimeSourceRound> => {
  if (
    currentSourceRound === undefined
    || (reason !== "startup" && !runtimes.auto.round && !runtimes.fusion.round)
  )
    currentSourceRound = createRuntimeSourceRound(discoverySourceRoot)
  return currentSourceRound
}

const logDiscoveryRoundResult = (
  source: AutoSessionSource,
  startedToken: string | undefined,
  previous: ReadonlySet<string>,
): void => {
  const missing = getMissingSourceModels(getSourceTargetModels(source), source)
  const outcome =
    probeSchedulerStopped ? "stopped"
    : state.copilotToken !== startedToken ? "rotated"
    : missing.length > 0 ? "exhausted"
    : "result"
  const added = [...pairings.keys()].filter(
    (model) => isSourceCovered(model, source) && !previous.has(model),
  )
  consola.info(
    `[auto-session] target discovery ${outcome} source=${source} added=${JSON.stringify(added)} missing=${JSON.stringify(missing)}`,
  )
}

const restoreRenewalRefresh = (
  model: string,
  source: AutoSessionSource,
): void => {
  const pairing = pairings.get(model)?.[source]
  if (
    pairing
    && identityIsCurrent(pairing.epoch, pairing.authToken)
    && !refreshTimers.has(pairingKey(model, source))
  )
    scheduleRefresh(model, pairing, true)
}

const finishDiscoveryRound = (
  source: AutoSessionSource,
  startedToken: string | undefined,
  round: Promise<void>,
): void => {
  const runtime = runtimes[source]
  if (runtime.round === round) runtime.round = undefined
  for (const model of renewalModels[source])
    restoreRenewalRefresh(model, source)
  if (probeSchedulerStopped) return
  if (state.copilotToken !== startedToken) {
    if (probeIdentityReady()) {
      if (source === "auto")
        startTargetDiscovery(getWantedModels(), Promise.resolve(), "rotation")
      else
        startFusionDiscovery(
          fusionSeedRound,
          "rotation",
          undefined,
          fusionSeedProbes(),
        )
    }
    return
  }
  if (
    getMissingSourceModels(getSourceTargetModels(source), source).length > 0
  ) {
    runtime.cooldownUntil = Date.now() + TARGET_DISCOVERY_COOLDOWN_MS
    scheduleDiscoveryCooldown(source)
  }
}

const startDiscoveryRound = (
  source: AutoSessionSource,
  models: Array<string>,
  after: Promise<unknown>,
  reason: DiscoveryReason,
  renewal?: SourceRenewal,
  priorProbes: ReadonlyArray<ProbeSource> = [],
): void => {
  const runtime = runtimes[source]
  if (!canStartDiscoveryRound(source, models, reason, renewal)) return
  const sourceRoundPromise = prepareRuntimeSourceRound(reason)
  const startedToken = state.copilotToken
  discoveryToken ??= startedToken
  discoveryRan = true
  const previous = new Set(
    [...pairings.keys()].filter((model) => isSourceCovered(model, source)),
  )
  consola.info(
    `[auto-session] target discovery start source=${source} reason=${reason} missing=${JSON.stringify(getMissingSourceModels(models, source))}`,
  )
  const round = Promise.all([after, sourceRoundPromise])
    .then(([, sourceRound]) => {
      if (state.copilotToken !== startedToken || !probeIdentityReady()) return
      return discoverSourceTargets(
        source,
        startedToken,
        renewal,
        priorProbes,
        sourceRound.conditions,
      )
    })
    .then(() => logDiscoveryRoundResult(source, startedToken, previous))
    .finally(() => finishDiscoveryRound(source, startedToken, round))
  runtime.round = round
}

const scheduleDiscoveryCooldown = (source: AutoSessionSource): void => {
  const runtime = runtimes[source]
  clearTimeout(runtime.cooldownTimer)
  runtime.cooldownTimer = undefined
  if (probeSchedulerStopped || !probeIdentityReady() || runtime.haltActive)
    return
  if (
    getMissingSourceModels(getSourceTargetModels(source), source).length === 0
  )
    return
  const token = state.copilotToken
  runtime.cooldownTimer = setTimeout(
    () => {
      runtime.cooldownTimer = undefined
      if (
        probeSchedulerStopped
        || state.copilotToken !== token
        || !probeIdentityReady()
      )
        return
      startDiscoveryRound(
        source,
        getSourceTargetModels(source),
        Promise.resolve(),
        "miss",
      )
    },
    Math.min(MAX_TIMER_MS, Math.max(1, runtime.cooldownUntil - Date.now())),
  )
  runtime.cooldownTimer.unref?.()
}

const startTargetDiscovery = (
  models: Array<string>,
  after: Promise<unknown> = Promise.resolve(),
  reason: DiscoveryReason = "miss",
  renewal?: SourceRenewal,
): void => startDiscoveryRound("auto", models, after, reason, renewal)

const startFusionDiscovery = (
  after: Promise<unknown> = fusionSeedRound,
  reason: DiscoveryReason = "miss",
  renewal?: SourceRenewal,
  priorProbes: ReadonlyArray<ProbeSource> = [],
): void =>
  startDiscoveryRound(
    "fusion",
    getSourceTargetModels("fusion"),
    after,
    reason,
    renewal,
    priorProbes,
  )

interface PrewarmOptions {
  sourceRoot?: string
  startupBudgetMs?: number
  instanceId?: string
}

const shouldRepeatStartupTier = (
  tier: AutoSelectionTier,
  targetModels: ReadonlyArray<string>,
  easyModel: string | undefined,
  hardModel: string | undefined,
): boolean => {
  if (
    tier === "intelligence"
    && getMissingSourceModels(targetModels, "auto").length > 0
  )
    return true
  return (
    easyModel !== undefined
    && hardModel !== undefined
    && easyModel === hardModel
  )
}

const probeStartupTier = async (
  tier: AutoSelectionTier,
  sourceRoundPromise: Promise<RuntimeSourceRound>,
  targetModels: ReadonlyArray<string>,
  sourceRoot: string | undefined,
): Promise<void> => {
  const easyPromise = runProbePoint(tier, "easy", PREWARM_PROMPT)
  const sourceRound = await sourceRoundPromise
  const hard = sourceRound.hard.get(tier)
  const hardPrompt =
    hard?.prompt
    ?? (tier === "intelligence" ? getIntelligenceProbePrompt() : undefined)
  const hardPromise =
    hardPrompt === undefined ?
      Promise.resolve(undefined)
    : runProbePoint(tier, "hard", hardPrompt)
  const [easyModel, hardModel] = await Promise.all([easyPromise, hardPromise])
  if (!shouldRepeatStartupTier(tier, targetModels, easyModel, hardModel)) return
  if (tier === "intelligence") {
    await runProbePoint(tier, "hard", getIntelligenceProbePrompt(1))
    return
  }
  const resample = await sampleHardSnippet(
    sourceRoot,
    defaultRng,
    hard?.snippet,
  )
  if (resample === undefined) return
  await runProbePoint(tier, "hard", createHardPrompt(resample))
}

const getStartupReplays = (
  targetModels: ReadonlyArray<string>,
): Array<ProbeCondition> => {
  const replayConditions = (historyStore?.observations ?? [])
    .filter(
      (observation) =>
        observation.outcome === "selected"
        && SUPPORTED_PROBE_PATHS.has(probePathKey(observation.condition))
        && observation.modelIds.some((model) => targetModels.includes(model)),
    )
    .map((observation) => observation.condition)
  return [
    ...new Map(
      replayConditions.map((condition) => [condition.id, condition]),
    ).values(),
  ]
}

const startFusionSeedProbes = (
  sourceRoundPromise: Promise<RuntimeSourceRound>,
  fusionConditions: Array<ProbeSource>,
): Promise<unknown> =>
  Promise.all([
    ...fusionConditions.map((probe) => runSourceProbe(probe)),
    sourceRoundPromise.then((round) => {
      const existing = new Set(fusionConditions.map((probe) => probe.id))
      const dynamic = fusionSeedProbes(round).filter(
        (probe) => !existing.has(probe.id),
      )
      fusionConditions.push(...dynamic)
      return Promise.all(dynamic.map((probe) => runSourceProbe(probe)))
    }),
  ])

const awaitStartupProbes = async (
  probes: Promise<unknown>,
  targetModels: Array<string>,
  startupBudgetMs: number | undefined,
): Promise<void> => {
  let snapshot: string | undefined
  const reportResult = (): void => {
    const current = discoverySnapshot(targetModels)
    if (current !== snapshot) {
      logAutoDiscovery("discovery result", targetModels)
      snapshot = current
    }
  }
  if (startupBudgetMs === undefined) {
    await probes
    reportResult()
  } else {
    const timer = new AbortController()
    try {
      const winner = await Promise.race([
        probes.then(() => "probes" as const),
        delay(startupBudgetMs, undefined, { signal: timer.signal }).then(
          () => "budget" as const,
        ),
      ])
      if (winner === "probes") reportResult()
      else {
        logAutoDiscovery("discovery snapshot", targetModels)
        snapshot = discoverySnapshot(targetModels)
        void probes.then(reportResult, () => undefined)
      }
    } finally {
      timer.abort()
    }
  }
}

export const prewarmAutoSession = async ({
  sourceRoot,
  startupBudgetMs,
  instanceId,
}: PrewarmOptions = {}): Promise<void> => {
  await initializeHistory({ sourceRoot, instanceId })
  const targetModels = getWantedModels()
  discoverySourceRoot = sourceRoot
  currentSourceRound = createRuntimeSourceRound(sourceRoot)
  const sourceRoundPromise = currentSourceRound
  consola.info(
    `[auto-session] discovery start wanted=${JSON.stringify(targetModels)}`,
  )
  syncAuthEpoch()
  discoveryRan = true
  discoveryToken = state.copilotToken
  const replays = getStartupReplays(targetModels)
  const autoProbes = Promise.all([
    ...STARTUP_TIERS.map((tier) =>
      probeStartupTier(tier, sourceRoundPromise, targetModels, sourceRoot),
    ),
    ...replays
      .filter((condition) => pairingSourceForProbe(condition) === "auto")
      .slice(0, 4)
      .map((probe) => runSourceProbe(probe, false, 1)),
  ])
  const fusionConditions = [
    ...fusionSeedProbes(),
    ...replays
      .filter((condition) => pairingSourceForProbe(condition) === "fusion")
      .slice(0, 4),
  ]
  const fusionProbes = startFusionSeedProbes(
    sourceRoundPromise,
    fusionConditions,
  )
  fusionSeedRound = fusionProbes
  latestProbeRound = Promise.all([autoProbes, fusionProbes])
  const probes = latestProbeRound
  startTargetDiscovery(targetModels, autoProbes, "startup")
  // Fusion retries do not wait for a stalled Auto source, but never precede its seeds.
  startFusionDiscovery(fusionProbes, "startup", undefined, fusionConditions)
  await awaitStartupProbes(probes, targetModels, startupBudgetMs)
}

const colorAutoSessionEvent = (event: "hit" | "miss"): string => {
  if (!shouldUseColor()) return event
  return `\x1b[1;${event === "hit" ? 92 : 93}m${event}\x1b[0m`
}

export const logAutoSessionSelection = ({
  model,
  endpoint,
  selection,
  transport,
}: {
  model: string
  endpoint?: string
  selection?: AutoSessionSelection
  transport?: "websocket"
}): void => {
  consola.info(
    `[auto-session] ${colorAutoSessionEvent(selection ? "hit" : "miss")} model=${formatAutoSessionModel(model)} source=${selection?.source ?? "none"} expected_discount=${selection?.expectedDiscount ?? 0}%${endpoint === undefined ? "" : ` endpoint=${formatLogValue(endpoint)}`}${transport === undefined ? "" : ` transport=${transport}`}`,
  )
}

const identityReady = (authToken: string | undefined): boolean =>
  !probeSchedulerStopped
  && authToken !== undefined
  && authToken === state.copilotToken
  && discoveryToken === authToken

const renewAutoPairing = (
  model: string,
  probe: ProbeSource,
  reason: "expired" | "rejected",
  fromRefreshTimer: boolean,
): void => {
  const source = pairingSourceForProbe(probe)
  const existing = inflightProbePoints.get(
    JSON.stringify([authEpoch, probeKey(probe)]),
  )
  if (existing !== undefined) {
    // Invalidation makes an already-running result inadmissible. Reacquire only
    // after that single flight settles, never in parallel with the old request.
    if (reason === "rejected") {
      void existing.then(() => {
        if (!isSourceCovered(model, source))
          reacquireSource(model, probe, "expired")
      })
    }
    return
  }
  consola.info(
    `[auto-session] probe start reason=${reason} model=${formatAutoSessionModel(model)} source=${source} expected_discount=${probe.expectedDiscount}%`,
  )
  void runSourceProbe(probe, fromRefreshTimer).then(() => {
    restoreRenewalRefresh(model, source)
    if (!isSourceCovered(model, source)) {
      runtimes[source].cooldownUntil = Date.now() + TARGET_DISCOVERY_COOLDOWN_MS
      scheduleDiscoveryCooldown(source)
    }
    consola.info(
      `[auto-session] probe result reason=${reason} source=${source} missing=${JSON.stringify(getMissingSourceModels([model], source))}`,
    )
  })
}

const reacquireSource = (
  model: string,
  probe: ProbeSource,
  reason: "expired" | "rejected",
  fromRefreshTimer = false,
): void => {
  if (probeSchedulerStopped) return
  // Explicit Auto probes/refreshes also establish a renewable source before
  // startup discovery; they must not turn an expired known model into a cold miss.
  if (
    !identityReady(state.copilotToken)
    && (discoveryRan || discoveryToken !== undefined)
  )
    return
  const source = pairingSourceForProbe(probe)
  renewalModels[source].add(model)
  if (Date.now() < runtimes[source].cooldownUntil) {
    scheduleDiscoveryCooldown(source)
    return
  }
  if (source === "fusion") {
    startFusionDiscovery(fusionSeedRound, reason, { probe, fromRefreshTimer })
    return
  }
  renewAutoPairing(model, probe, reason, fromRefreshTimer)
}

const selectPairing = (
  model: string,
  endpoint: string | undefined,
  authToken: string | undefined,
  excludedSources: ReadonlySet<AutoSessionSource> | undefined,
): AutoSessionSelection | undefined => {
  const slots = pairings.get(model)
  for (const source of SOURCES) {
    const pairing = slots?.[source]
    if (
      !pairing
      || excludedSources?.has(source)
      || !isPairingValid(model, pairing, authToken)
    )
      continue
    if (
      endpoint !== undefined
      && !pairing.supportedEndpoints.includes(endpoint)
    )
      continue
    return {
      sessionToken: pairing.sessionToken,
      source,
      expectedDiscount: pairing.expectedDiscount,
    }
  }
  return undefined
}

const expireModelPairings = (
  model: string,
  authToken: string | undefined,
): boolean => {
  const slots = pairings.get(model)
  let expired = false
  if (slots !== undefined) {
    for (const source of SOURCES) {
      const pairing = slots[source]
      if (pairing === undefined) continue
      if (pairing.authToken !== authToken || pairing.epoch !== authEpoch) {
        continue
      }
      if (pairing.expiresAt * 1000 <= Date.now()) {
        delete slots[source]
        clearRefreshTimer(model, source)
        expired = true
        consola.info(
          `[auto-session] expired model=${formatAutoSessionModel(model)} source=${source} expected_discount=${pairing.expectedDiscount}% reason=expired`,
        )
        reacquireSource(model, pairing.probe, "expired")
      }
    }
    if (!slots.fusion && !slots.auto) pairings.delete(model)
  }
  return expired
}

const discoverModelSources = (model: string, expired: boolean): boolean => {
  const targets = getWantedModels()
  if (!targets.includes(model)) return false
  if (!isSourceCovered(model, "auto")) {
    const probe = pairingSources.get(pairingKey(model, "auto"))
    startTargetDiscovery(
      targets,
      Promise.resolve(),
      expired ? "expired" : "miss",
      probe === undefined ? undefined : { probe, fromRefreshTimer: false },
    )
  }
  // An Auto hit must remain immediate while Fusion is acquired in the background.
  if (!isSourceCovered(model, "fusion")) {
    const source = pairingSources.get(pairingKey(model, "fusion"))
    if (source !== undefined) reacquireSource(model, source, "expired")
    else startFusionDiscovery()
  }
  return true
}

export const getAutoSessionForModel = async ({
  model,
  endpoint,
  runtime = state,
  authToken = runtime.copilotToken,
  excludedSources,
  waitForDiscovery = true,
}: {
  model: string
  endpoint?: string
  runtime?: State
  authToken?: string
  excludedSources?: ReadonlySet<AutoSessionSource>
  waitForDiscovery?: boolean
}): Promise<AutoSessionSelection | undefined> => {
  const secondary = secondaryAccountStoreFor(runtime)
  if (secondary !== undefined) {
    let selected = selectSecondaryPairing(
      secondary,
      runtime,
      model,
      endpoint,
      authToken,
      excludedSources,
    )
    if (
      selected === undefined
      && waitForDiscovery
      && authToken === runtime.copilotToken
    ) {
      await awaitSecondaryProbe(
        secondary,
        runtime,
        model,
        endpoint,
        excludedSources,
      )
      selected = selectSecondaryPairing(
        secondary,
        runtime,
        model,
        endpoint,
        authToken,
        excludedSources,
      )
    }
    logAutoSessionSelection({ model, endpoint, selection: selected })
    return selected
  }
  syncAuthEpoch()
  pruneRejectedTokens()
  const requestEpoch = authEpoch
  const expired = expireModelPairings(model, authToken)
  let selected = selectPairing(model, endpoint, authToken, excludedSources)
  if (identityReady(authToken) && discoverModelSources(model, expired)) {
    if (
      selected === undefined
      && waitForDiscovery
      && (SOURCES.some((source) => runtimes[source].round !== undefined)
        || inflightProbePoints.size > 0)
    ) {
      await waitForTarget(model, authToken)
      if (authEpoch === requestEpoch && authToken === state.copilotToken) {
        selected = selectPairing(model, endpoint, authToken, excludedSources)
      }
    }
  }
  logAutoSessionSelection({ model, endpoint, selection: selected })
  return selected
}
