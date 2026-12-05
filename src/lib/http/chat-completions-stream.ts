import type { ServerSentEventMessage } from "fetch-event-stream"

import { mergeCopilotUsage } from "../token-usage"
import type { ChatCompletionChunk } from "../types/chat-completions"

export interface ChatCompletionFailure {
  message: string
  type: string
  code: string | null
}

interface FailureDetails {
  message?: unknown
  type?: unknown
  code?: unknown
}

interface ChatCompletionStreamEvent {
  message: ServerSentEventMessage
  completion: ChatCompletionChunk | null
  failure?: ChatCompletionFailure
  upstreamError?: Omit<ServerSentEventMessage, "data"> & { data: unknown }
}

export function getChatCompletionFailure(
  value: unknown,
  event?: string,
): ChatCompletionFailure | null {
  if (!isRecord(value)) {
    if (event !== "error") return null
    return buildChatCompletionFailure(readFailureDetails(value), false)
  }
  return getRecordCompletionFailure(value, event)
}

function getRecordCompletionFailure(
  record: Record<string, unknown>,
  event?: string,
): ChatCompletionFailure | null {
  const hasError = hasUpstreamErrorValue(record.error)
  const finishFailedOnly = !hasError && hasErrorFinishReason(record)
  if (!hasError && !finishFailedOnly && event !== "error") return null

  const source = hasError ? record.error : record.copilot_errors
  let details = readFailureDetails(source)
  if (!details && event === "error") {
    details = readFailureDetails(record)
  }
  return buildChatCompletionFailure(details, finishFailedOnly)
}

function hasErrorFinishReason(record: Record<string, unknown>): boolean {
  if (!Array.isArray(record.choices)) return false
  for (const choice of record.choices) {
    if (isRecord(choice) && choice.finish_reason === "error") {
      return true
    }
  }
  return false
}

function hasUpstreamErrorValue(error: unknown): boolean {
  if (typeof error === "string") return error.trim().length > 0
  if (typeof error === "object" && error !== null) {
    return Object.keys(error).length > 0
  }
  return Boolean(error)
}

function buildChatCompletionFailure(
  details: FailureDetails | null,
  finishFailedOnly: boolean,
): ChatCompletionFailure {
  const fallback =
    finishFailedOnly ?
      "Provider returned error finish_reason"
    : "Upstream chat completion failed."
  return {
    message: safeErrorMessage(details?.message) ?? fallback,
    type: safeErrorIdentifier(details?.type) ?? "api_error",
    code: safeErrorIdentifier(details?.code),
  }
}

const DEFAULT_FAILURE_DRAIN_TIMEOUT_MS = 2000

interface GuardChatCompletionsStreamOptions {
  reportPostFinishErrors?: boolean
  failureDrainTimeoutMs?: number
  onFailureDrainTimeout?: () => void
}

interface GuardStreamState {
  terminalSeen: boolean
  doneSeen: boolean
  failure: ChatCompletionFailure | null
  upstreamError?: ChatCompletionStreamEvent["upstreamError"]
  usage?: ChatCompletionChunk["usage"]
  copilotUsage?: ChatCompletionChunk["copilot_usage"]
  metadata: Partial<ChatCompletionChunk>
  drainTimer: ReturnType<typeof setTimeout> | null
  drainTimedOut: boolean
  readonly failureDrainTimeoutMs: number
  readonly reportPostFinishErrors: boolean
  readonly onFailureDrainTimeout?: () => void
}

interface StreamFailureRecord {
  message: ServerSentEventMessage
  data: unknown
  completion: ChatCompletionChunk | null
  failure: ChatCompletionFailure
}

/** Drain failed streams so usage reaches clients before the single error. */
export async function* guardChatCompletionsStream(
  source: AsyncIterable<unknown>,
  options?: GuardChatCompletionsStreamOptions,
): AsyncGenerator<ChatCompletionStreamEvent> {
  const state = createGuardStreamState(options)

  try {
    for await (const value of source) {
      if (state.drainTimedOut) break
      const event = processStreamEvent(state, value)
      if (event) yield event
    }
  } catch {
    recordStreamReadFailure(state)
  } finally {
    clearFailureDrainTimer(state)
  }

  finalizeIncompleteStream(state)
  if (!state.failure) return

  const usageEvent = buildFinalUsageEvent(state)
  if (usageEvent) yield usageEvent
  yield buildFinalFailureEvent(state, state.failure)
}

function createGuardStreamState(
  options?: GuardChatCompletionsStreamOptions,
): GuardStreamState {
  return {
    terminalSeen: false,
    doneSeen: false,
    failure: null,
    metadata: {},
    drainTimer: null,
    drainTimedOut: false,
    failureDrainTimeoutMs:
      options?.failureDrainTimeoutMs ?? DEFAULT_FAILURE_DRAIN_TIMEOUT_MS,
    reportPostFinishErrors: Boolean(options?.reportPostFinishErrors),
    onFailureDrainTimeout: options?.onFailureDrainTimeout,
  }
}

function startFailureDrainTimer(state: GuardStreamState): void {
  state.drainTimer = setTimeout(() => {
    state.drainTimer = null
    state.drainTimedOut = true
    state.onFailureDrainTimeout?.()
  }, state.failureDrainTimeoutMs)
}

function clearFailureDrainTimer(state: GuardStreamState): void {
  if (state.drainTimer !== null) {
    clearTimeout(state.drainTimer)
    state.drainTimer = null
  }
}

function mergeStreamUsage(
  current: ChatCompletionChunk["usage"],
  incoming: NonNullable<ChatCompletionChunk["usage"]>,
): NonNullable<ChatCompletionChunk["usage"]> {
  return {
    ...current,
    ...incoming,
    prompt_tokens_details:
      incoming.prompt_tokens_details ?
        {
          ...current?.prompt_tokens_details,
          ...incoming.prompt_tokens_details,
        }
      : current?.prompt_tokens_details,
    completion_tokens_details:
      incoming.completion_tokens_details ?
        {
          ...current?.completion_tokens_details,
          ...incoming.completion_tokens_details,
        }
      : current?.completion_tokens_details,
  }
}

function accumulateChunkTelemetry(
  state: GuardStreamState,
  data: unknown,
): void {
  if (!isRecord(data)) return
  const candidate = data as Partial<ChatCompletionChunk>
  Object.assign(state.metadata, chunkMetadata(candidate))
  if (candidate.usage) {
    state.usage = mergeStreamUsage(state.usage, candidate.usage)
  }
  if (candidate.copilot_usage) {
    state.copilotUsage = mergeCopilotUsage(
      state.copilotUsage ?? {},
      candidate.copilot_usage,
    )
  }
}

function isSseEnvelope(value: unknown): value is ServerSentEventMessage {
  return (
    typeof value === "object"
    && value !== null
    && ("data" in value || "event" in value || "comment" in value)
  )
}

function hasStringFinishReason(
  completion: ChatCompletionChunk | null,
): boolean {
  if (!completion?.choices) return false
  for (const choice of completion.choices) {
    if (typeof choice.finish_reason === "string") return true
  }
  return false
}

function recordStreamFailure(
  state: GuardStreamState,
  { message, data, completion, failure }: StreamFailureRecord,
): ChatCompletionStreamEvent | null {
  state.failure = failure
  state.upstreamError = { ...message, data }
  startFailureDrainTimer(state)
  const partial = partialCompletion(completion)
  if (!partial) return null
  return {
    message: { data: JSON.stringify(partial) },
    completion: partial,
  }
}

function processStreamEvent(
  state: GuardStreamState,
  value: unknown,
): ChatCompletionStreamEvent | null {
  const envelope = isSseEnvelope(value)
  const message: ServerSentEventMessage =
    envelope ? value : { data: JSON.stringify(value) }
  const data = envelope ? parseChunkData(message.data) : value
  const completion = parseCompletion(data)
  accumulateChunkTelemetry(state, data)

  if (state.failure) return null

  const failure = getChatCompletionFailure(data, message.event)
  if (failure) {
    return recordStreamFailure(state, { message, data, completion, failure })
  }

  if (message.data?.trim() === "[DONE]") {
    state.terminalSeen = true
    state.doneSeen = true
  }
  if (hasStringFinishReason(completion)) {
    state.terminalSeen = true
  }
  return { message, completion }
}

function recordStreamReadFailure(state: GuardStreamState): void {
  if (state.failure || state.doneSeen) return
  if (state.terminalSeen && !state.reportPostFinishErrors) return
  state.failure = {
    type: "api_error",
    code: "upstream_stream_error",
    message: "Upstream chat completion stream failed, retry your request.",
  }
}

function finalizeIncompleteStream(state: GuardStreamState): void {
  if (state.failure || state.terminalSeen) return
  state.failure = {
    type: "api_error",
    code: "incomplete_stream",
    message:
      "Upstream chat completion stream ended before a terminal event, retry your request.",
  }
}

function buildFinalUsageEvent(
  state: GuardStreamState,
): ChatCompletionStreamEvent | null {
  if (!state.usage && !state.copilotUsage) return null
  const completion = {
    ...state.metadata,
    choices: [],
    ...(state.usage && { usage: state.usage }),
    ...(state.copilotUsage && { copilot_usage: state.copilotUsage }),
  } as ChatCompletionChunk
  return { message: { data: JSON.stringify(completion) }, completion }
}

function buildFinalFailureEvent(
  state: GuardStreamState,
  failure: ChatCompletionFailure,
): ChatCompletionStreamEvent {
  return {
    message: { event: "error", data: JSON.stringify({ error: failure }) },
    completion: null,
    failure,
    ...(state.upstreamError && { upstreamError: state.upstreamError }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readFailureDetailsFromList(
  items: ReadonlyArray<unknown>,
): FailureDetails | null {
  for (const item of items) {
    const details = readFailureDetails(item)
    if (details) return details
  }
  return null
}

function hasFailureDetailField(record: Record<string, unknown>): boolean {
  return "message" in record || "code" in record || "type" in record
}

function readFailureDetails(value: unknown): FailureDetails | null {
  if (typeof value === "string") {
    return value.trim() ? { message: value } : null
  }
  if (Array.isArray(value)) return readFailureDetailsFromList(value)
  if (!isRecord(value)) return null
  if (hasFailureDetailField(value)) return value
  return "error" in value ? readFailureDetails(value.error) : null
}

function safeErrorIdentifier(value: unknown): string | null {
  if (typeof value !== "string") return null
  const identifier = value.trim()
  return (
      /^[a-z\d][a-z\d_.-]{0,63}$/iu.test(identifier)
        && !/^(?:sk-|gh[pousr]_|github_pat_|eyJ)/u.test(identifier)
    ) ?
      identifier
    : null
}

const ERROR_METADATA_PATTERN =
  /\b(?:authorization|proxy-authorization|copilot[-_ ]edits[-_ ]session|session(?:[-_ ](?:id|token))?|(?:x[-_])?api[-_ ]key|access[-_ ]token|refresh[-_ ]token|cookie|set-cookie|headers?|request(?:[-_ ]body)?)\b["']?\s*[:={[]/iu
const ERROR_URL_PATTERN = /https?:\/\/[^\s]+/giu
const ERROR_CREDENTIAL_PATTERN =
  /\b(?:Bearer\s+\S+|sk-[a-z\d_-]+|gh[pousr]_[a-z\d_]+|github_pat_[a-z\d_]+|eyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+)/giu
const SENSITIVE_ERROR_KEY_PATTERN =
  /^(?:auth|authorization|proxy[-_ ]?authorization|headers?|cookies?|set[-_ ]?cookie|request(?:[-_ ]?body)?|body|messages|prompt|input|content|tool[-_]?calls?|function[-_]?call|arguments|credentials?|.*(?:api[-_ ]?key|token|secret|password)|(?:copilot[-_ ]?edits[-_ ]?)?session(?:[-_ ]?(?:id|token))?)$/iu

function redactErrorText(value: string): string {
  // Error text sometimes appends a serialized request or credential headers.
  return value
    .split(ERROR_METADATA_PATTERN)[0]
    .replace(ERROR_URL_PATTERN, "[redacted URL]")
    .replace(ERROR_CREDENTIAL_PATTERN, "[redacted]")
}

export function serializeChatCompletionFailureLog(
  value: Record<string, unknown>,
): string {
  return JSON.stringify(value, (key: string, item: unknown): unknown => {
    if (SENSITIVE_ERROR_KEY_PATTERN.test(key)) {
      return "[redacted]"
    }
    return typeof item === "string" ? redactErrorText(item) : item
  })
}

function safeErrorMessage(value: unknown): string | null {
  if (typeof value !== "string") return null
  const message = redactErrorText(value)
    .replace(/\p{Cc}/gu, " ")
    .replace(/[\s;,{"']+$/gu, "")
    .trim()
    .slice(0, 1024)
  return /[\p{L}\p{N}]/u.test(message) ? message : null
}

function parseChunkData(data: string | undefined): unknown {
  if (!data || data.trim() === "[DONE]") return null
  try {
    return JSON.parse(data) as unknown
  } catch {
    return data
  }
}

function parseCompletion(data: unknown): ChatCompletionChunk | null {
  return (
      typeof data === "object"
        && data !== null
        && !Array.isArray(data)
        && (!("choices" in data)
          || data.choices === null
          || (Array.isArray(data.choices)
            && data.choices.every(
              (choice: unknown) =>
                typeof choice === "object" && choice !== null,
            )))
    ) ?
      (data as ChatCompletionChunk)
    : null
}

function chunkMetadata(
  chunk: Partial<ChatCompletionChunk>,
): Partial<ChatCompletionChunk> {
  return {
    ...(chunk.id !== undefined && { id: chunk.id }),
    ...(chunk.object !== undefined && { object: chunk.object }),
    ...(chunk.created !== undefined && { created: chunk.created }),
    ...(chunk.model !== undefined && { model: chunk.model }),
    ...(chunk.system_fingerprint !== undefined && {
      system_fingerprint: chunk.system_fingerprint,
    }),
  }
}

const PARTIAL_DELTA_TEXT_FIELDS = [
  "content",
  "role",
  "reasoning",
  "reasoning_text",
  "reasoning_content",
  "reasoning_opaque",
] as const

function hasPartialDeltaContent(
  choice: ChatCompletionChunk["choices"][number],
): boolean {
  const delta = choice.delta
  if (!delta) return false
  if (delta.tool_calls?.length) return true
  for (const field of PARTIAL_DELTA_TEXT_FIELDS) {
    if (delta[field]) return true
  }
  return false
}

function partialCompletion(
  chunk: ChatCompletionChunk | null,
): ChatCompletionChunk | null {
  if (!chunk?.choices?.length) return null
  const choices: Array<ChatCompletionChunk["choices"][number]> = []
  for (const choice of chunk.choices) {
    if (!hasPartialDeltaContent(choice)) continue
    choices.push({
      index: choice.index,
      delta: choice.delta,
      finish_reason: null,
      logprobs: null,
    })
  }
  if (choices.length === 0) return null
  return {
    ...chunkMetadata(chunk),
    choices,
  } as ChatCompletionChunk
}
