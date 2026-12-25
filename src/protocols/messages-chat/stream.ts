import type { CopilotUsage } from "@copilot-api/core/types/token-usage"
import {
  type ChatCompletionChunk,
  type Choice,
  type Delta,
} from "~/lib/types/chat-completions"

import {
  type AnthropicMessageDeltaEvent,
  type AnthropicStreamEventData,
  type AnthropicStreamState,
} from "~/lib/types/anthropic"
import { mapOpenAIStopReasonToAnthropic } from "./stop-reason"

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

function readFailureDetails(value: unknown): FailureDetails | null {
  if (typeof value === "string") {
    return value.trim() ? { message: value } : null
  }
  if (Array.isArray(value)) return readFailureDetailsFromList(value)
  if (!isRecord(value)) return null
  if ("message" in value || "code" in value || "type" in value) return value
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

function safeErrorMessage(value: unknown): string | null {
  if (typeof value !== "string") return null
  const message = value
    .split(ERROR_METADATA_PATTERN)[0]
    .replace(ERROR_URL_PATTERN, "[redacted URL]")
    .replace(ERROR_CREDENTIAL_PATTERN, "[redacted]")
    .replace(/\p{Cc}/gu, " ")
    .replace(/[\s;,{"']+$/gu, "")
    .trim()
    .slice(0, 1024)
  return /[\p{L}\p{N}]/u.test(message) ? message : null
}

function mergeCopilotUsage(
  current: CopilotUsage,
  next: CopilotUsage,
): CopilotUsage {
  return {
    token_details: next.token_details ?? current.token_details,
    total_nano_aiu: next.total_nano_aiu ?? current.total_nano_aiu,
  }
}

function isToolBlockOpen(state: AnthropicStreamState): boolean {
  if (!state.contentBlockOpen) {
    return false
  }
  // Check if the current block index corresponds to any known tool call
  return Object.values(state.toolCalls).some(
    (tc) => tc.anthropicBlockIndex === state.contentBlockIndex,
  )
}

export interface TranslateChunkToAnthropicOptions {
  omitTrailingThinkingSignature?: boolean
}

export function translateChunkToAnthropicEvents(
  chunk: ChatCompletionChunk,
  state: AnthropicStreamState,
  options?: TranslateChunkToAnthropicOptions,
): Array<AnthropicStreamEventData> {
  const events: Array<AnthropicStreamEventData> = []
  if (state.failureEmitted) {
    return events
  }
  const failure = getChatCompletionFailure(chunk)

  if (chunk.copilot_usage) {
    state.latestCopilotUsage = mergeCopilotUsage(
      state.latestCopilotUsage ?? {},
      chunk.copilot_usage,
    )
  }
  if (chunk.usage) {
    state.latestUsage = getAnthropicUsageFromOpenAIChunk(chunk)
  }

  if (!chunk.choices?.length) {
    if (failure) {
      return flushPendingAnthropicStreamEvents(state, failure)
    }
    // Empty-choices chunks without usage are metadata-only events (e.g.
    // inference cost) that may arrive before the final usage chunk. Only
    // complete the pending message when usage is present; otherwise wait
    // for the usage chunk or the final stream flush.
    if (chunk.usage) {
      completePendingMessage(state, events, chunk)
    }
    return events
  }

  const choice = chunk.choices[0]
  const { delta } = choice

  handleMessageStart(state, events, chunk)

  handleThinkingText(delta, state, events)

  handleContent(delta, state, events)

  handleToolCalls(delta, state, events)

  if (failure) {
    events.push(...flushPendingAnthropicStreamEvents(state, failure))
  } else {
    handleFinish(choice, state, { events, chunk, options })
  }

  return events
}

export function flushPendingAnthropicStreamEvents(
  state: AnthropicStreamState,
  failure?: ChatCompletionFailure,
): Array<AnthropicStreamEventData> {
  const events: Array<AnthropicStreamEventData> = []
  if (state.failureEmitted) {
    return events
  }
  if (!failure) {
    completePendingMessage(state, events)
    return events
  }

  state.failureEmitted = true
  state.pendingMessageDelta = undefined
  state.messageCompleted = false
  closeThinkingBlockIfOpen(state, events)
  if (state.contentBlockOpen) {
    events.push({ type: "content_block_stop", index: state.contentBlockIndex })
    state.contentBlockOpen = false
    state.contentBlockIndex++
  }
  flushPendingToolCalls(state, events)
  flushDeferredContent(state, events)
  if (
    state.messageStartSent
    && (state.latestUsage || state.latestCopilotUsage)
  ) {
    events.push({
      type: "message_delta",
      delta: { stop_reason: null, stop_sequence: null },
      usage: state.latestUsage,
      copilot_usage: state.latestCopilotUsage,
    })
  }
  events.push(translateErrorToAnthropicErrorEvent(failure))
  return events
}

function completePendingMessage(
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
  chunk?: ChatCompletionChunk,
): void {
  if (!state.pendingMessageDelta) {
    return
  }

  if (chunk?.usage) {
    state.pendingMessageDelta.usage = getAnthropicUsageFromOpenAIChunk(chunk)
  }
  if (state.latestCopilotUsage !== undefined) {
    state.pendingMessageDelta.copilot_usage = state.latestCopilotUsage
  }

  events.push(state.pendingMessageDelta, {
    type: "message_stop",
  })
  state.pendingMessageDelta = undefined
  state.messageCompleted = true
}

function handleFinish(
  choice: Choice,
  state: AnthropicStreamState,
  context: {
    events: Array<AnthropicStreamEventData>
    chunk: ChatCompletionChunk
    options?: TranslateChunkToAnthropicOptions
  },
) {
  const { events, chunk, options } = context
  if (choice.finish_reason && choice.finish_reason.length > 0) {
    closeThinkingBlockIfOpen(state, events, choice.delta.reasoning_opaque ?? "")
    if (state.contentBlockOpen) {
      const toolBlockOpen = isToolBlockOpen(state)
      context.events.push({
        type: "content_block_stop",
        index: state.contentBlockIndex,
      })
      state.contentBlockOpen = false
      state.contentBlockIndex++
      // Keep finish-chunk reasoning_opaque by default so Gemini REST
      // (/v1beta/models/*) and interactive Anthropic clients preserve
      // thought signatures across plain-text turns. Only omit the trailing
      // signature-only thinking block when scoped to non-interactive Claude
      // Code print mode (`sdk-cli`), which reads the last block as the reply
      // and outputs an empty result if a message ends in a thinking block.
      if (!toolBlockOpen && !options?.omitTrailingThinkingSignature) {
        handleReasoningOpaque(choice.delta, events, state)
      }
    }

    flushPendingToolCalls(state, events)
    flushDeferredContent(state, events)

    state.pendingMessageDelta = {
      type: "message_delta",
      delta: {
        stop_reason: mapOpenAIStopReasonToAnthropic(choice.finish_reason),
        stop_sequence: null,
      },
      usage: getAnthropicUsageFromOpenAIChunk(chunk),
    }
    if (chunk.usage) {
      completePendingMessage(state, events, chunk)
    }
  }
}

function getAnthropicUsageFromOpenAIChunk(
  chunk: ChatCompletionChunk,
): NonNullable<AnthropicMessageDeltaEvent["usage"]> {
  const { cachedTokens, cacheCreationTokens, inputTokens } =
    getOpenAIChunkUsageTokens(chunk)

  return {
    input_tokens: inputTokens,
    output_tokens: chunk.usage?.completion_tokens ?? 0,
    ...(chunk.usage?.prompt_tokens_details?.cache_creation_input_tokens
      !== undefined && {
      cache_creation_input_tokens: cacheCreationTokens,
    }),
    ...(chunk.usage?.prompt_tokens_details?.cached_tokens !== undefined && {
      cache_read_input_tokens: cachedTokens,
    }),
  }
}

function getOpenAIChunkUsageTokens(chunk: ChatCompletionChunk): {
  cacheCreationTokens: number
  cachedTokens: number
  inputTokens: number
} {
  const promptTokens = chunk.usage?.prompt_tokens ?? 0
  const cachedTokens = chunk.usage?.prompt_tokens_details?.cached_tokens ?? 0
  const cacheCreationTokens =
    chunk.usage?.prompt_tokens_details?.cache_creation_input_tokens ?? 0

  return {
    cacheCreationTokens,
    cachedTokens,
    inputTokens: Math.max(0, promptTokens - cachedTokens - cacheCreationTokens),
  }
}

function handleToolCalls(
  delta: Delta,
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
) {
  if (delta.tool_calls && delta.tool_calls.length > 0) {
    closeThinkingBlockIfOpen(state, events)

    handleReasoningOpaqueInToolCalls(state, events, delta)

    for (const toolCall of delta.tool_calls) {
      if (toolCall.id && toolCall.function?.name) {
        // Keep the current tool open: its arguments may arrive after this call.
        if (isToolBlockOpen(state)) {
          state.toolCalls[toolCall.index] = {
            id: toolCall.id,
            name: toolCall.function.name,
            arguments: toolCall.function.arguments ?? "",
          }
          continue
        }

        // New tool call starting.
        if (state.contentBlockOpen) {
          // Close any previously open block.
          events.push({
            type: "content_block_stop",
            index: state.contentBlockIndex,
          })
          state.contentBlockIndex++
          state.contentBlockOpen = false
        }

        const anthropicBlockIndex = state.contentBlockIndex
        state.toolCalls[toolCall.index] = {
          id: toolCall.id,
          name: toolCall.function.name,
          anthropicBlockIndex,
        }

        events.push({
          type: "content_block_start",
          index: anthropicBlockIndex,
          content_block: {
            type: "tool_use",
            id: toolCall.id,
            name: toolCall.function.name,
            input: {},
          },
        })
        state.contentBlockOpen = true
      }

      if (toolCall.function?.arguments) {
        const toolCallInfo = state.toolCalls[toolCall.index]
        // Tool call can still be empty
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (toolCallInfo) {
          if (toolCallInfo.anthropicBlockIndex === undefined) {
            toolCallInfo.arguments =
              (toolCallInfo.arguments ?? "") + toolCall.function.arguments
          } else {
            events.push({
              type: "content_block_delta",
              index: toolCallInfo.anthropicBlockIndex,
              delta: {
                type: "input_json_delta",
                partial_json: toolCall.function.arguments,
              },
            })
          }
        }
      }
    }
  }
}

function flushPendingToolCalls(
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
): void {
  for (const toolCall of Object.values(state.toolCalls)) {
    if (toolCall.anthropicBlockIndex !== undefined) continue

    const index = state.contentBlockIndex++
    toolCall.anthropicBlockIndex = index
    events.push({
      type: "content_block_start",
      index,
      content_block: {
        type: "tool_use",
        id: toolCall.id,
        name: toolCall.name,
        input: {},
      },
    })
    if (toolCall.arguments) {
      events.push({
        type: "content_block_delta",
        index,
        delta: {
          type: "input_json_delta",
          partial_json: toolCall.arguments,
        },
      })
    }
    events.push({ type: "content_block_stop", index })
    toolCall.arguments = undefined
  }
}

function handleReasoningOpaqueInToolCalls(
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
  delta: Delta,
) {
  if (state.contentBlockOpen && !isToolBlockOpen(state)) {
    events.push({
      type: "content_block_stop",
      index: state.contentBlockIndex,
    })
    state.contentBlockIndex++
    state.contentBlockOpen = false
  }
  handleReasoningOpaque(delta, events, state)
}

function handleContent(
  delta: Delta,
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
) {
  if (delta.content && delta.content.length > 0) {
    closeThinkingBlockIfOpen(state, events)

    if (isToolBlockOpen(state)) {
      state.deferredContent = `${state.deferredContent ?? ""}${delta.content}`
      return
    }

    if (!state.contentBlockOpen) {
      events.push({
        type: "content_block_start",
        index: state.contentBlockIndex,
        content_block: {
          type: "text",
          text: "",
        },
      })
      state.contentBlockOpen = true
    }

    events.push({
      type: "content_block_delta",
      index: state.contentBlockIndex,
      delta: {
        type: "text_delta",
        text: delta.content,
      },
    })
  }

  // handle for claude model
  if (
    delta.content === ""
    && delta.reasoning_opaque
    && delta.reasoning_opaque.length > 0
    && state.thinkingBlockOpen
  ) {
    events.push(
      {
        type: "content_block_delta",
        index: state.contentBlockIndex,
        delta: {
          type: "signature_delta",
          signature: delta.reasoning_opaque,
        },
      },
      {
        type: "content_block_stop",
        index: state.contentBlockIndex,
      },
    )
    state.contentBlockIndex++
    state.thinkingBlockOpen = false
  }
}

function flushDeferredContent(
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
): void {
  if (!state.deferredContent) {
    return
  }

  if (!state.contentBlockOpen) {
    events.push({
      type: "content_block_start",
      index: state.contentBlockIndex,
      content_block: {
        type: "text",
        text: "",
      },
    })
    state.contentBlockOpen = true
  }

  events.push(
    {
      type: "content_block_delta",
      index: state.contentBlockIndex,
      delta: {
        type: "text_delta",
        text: state.deferredContent,
      },
    },
    {
      type: "content_block_stop",
      index: state.contentBlockIndex,
    },
  )
  state.deferredContent = undefined
  state.contentBlockOpen = false
  state.contentBlockIndex++
}

function handleMessageStart(
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
  chunk: ChatCompletionChunk,
) {
  if (!state.messageStartSent) {
    const { cachedTokens, cacheCreationTokens, inputTokens } =
      getOpenAIChunkUsageTokens(chunk)

    events.push({
      type: "message_start",
      message: {
        id: chunk.id,
        type: "message",
        role: "assistant",
        content: [],
        model: chunk.model,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: 0, // Will be updated in message_delta when finished
          ...(chunk.usage?.prompt_tokens_details?.cache_creation_input_tokens
            !== undefined && {
            cache_creation_input_tokens: cacheCreationTokens,
          }),
          ...(chunk.usage?.prompt_tokens_details?.cached_tokens
            !== undefined && {
            cache_read_input_tokens: cachedTokens,
          }),
        },
      },
    })
    state.messageStartSent = true
  }
}

function handleReasoningOpaque(
  delta: Delta,
  events: Array<AnthropicStreamEventData>,
  state: AnthropicStreamState,
) {
  if (delta.reasoning_opaque && delta.reasoning_opaque.length > 0) {
    events.push(
      {
        type: "content_block_start",
        index: state.contentBlockIndex,
        content_block: {
          type: "thinking",
          thinking: "",
        },
      },
      {
        type: "content_block_delta",
        index: state.contentBlockIndex,
        delta: {
          type: "thinking_delta",
          thinking: "",
        },
      },
      {
        type: "content_block_delta",
        index: state.contentBlockIndex,
        delta: {
          type: "signature_delta",
          signature: delta.reasoning_opaque,
        },
      },
      {
        type: "content_block_stop",
        index: state.contentBlockIndex,
      },
    )
    state.contentBlockIndex++
  }
}

function handleThinkingText(
  delta: Delta,
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
) {
  const reasoningText =
    delta.reasoning_text ?? delta.reasoning_content ?? delta.reasoning
  if (reasoningText && reasoningText.length > 0) {
    // compatible with copilot API returning content->reasoning_text->reasoning_opaque in different deltas
    // this is an extremely abnormal situation, probably a server-side bug
    // only occurs in the claude model, with a very low probability of occurrence
    if (state.contentBlockOpen) {
      delta.content = reasoningText
      delta.reasoning_text = undefined
      delta.reasoning_content = undefined
      delta.reasoning = undefined
      return
    }

    if (!state.thinkingBlockOpen) {
      events.push({
        type: "content_block_start",
        index: state.contentBlockIndex,
        content_block: {
          type: "thinking",
          thinking: "",
        },
      })
      state.thinkingBlockOpen = true
    }

    events.push({
      type: "content_block_delta",
      index: state.contentBlockIndex,
      delta: {
        type: "thinking_delta",
        thinking: reasoningText,
      },
    })
  }
}

function closeThinkingBlockIfOpen(
  state: AnthropicStreamState,
  events: Array<AnthropicStreamEventData>,
  signature = "",
): void {
  if (state.thinkingBlockOpen) {
    events.push(
      {
        type: "content_block_delta",
        index: state.contentBlockIndex,
        delta: {
          type: "signature_delta",
          signature,
        },
      },
      {
        type: "content_block_stop",
        index: state.contentBlockIndex,
      },
    )
    state.contentBlockIndex++
    state.thinkingBlockOpen = false
  }
}

export function translateErrorToAnthropicErrorEvent(
  failure?: ChatCompletionFailure,
): AnthropicStreamEventData {
  if (
    failure?.type === "api_error"
    && (failure.code === "incomplete_stream"
      || failure.code === "upstream_stream_error")
  ) {
    failure = undefined
  }
  return {
    type: "error",
    error: {
      type: "api_error",
      ...(failure?.code && { code: failure.code }),
      message:
        failure?.message
        ?? "An unexpected error occurred during streaming, retry your request.",
    },
  }
}
