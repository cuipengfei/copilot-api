import type { ConsolaInstance } from "consola"
import { HTTPError } from "~/lib/http/error"
import { recordResponsesFirstToken } from "~/lib/http/first-token"
import { buildForwardedProviderResponseHeaders } from "~/lib/http/proxy-response"
import {
  readResponsesStreamEvent,
  type ResponsesStreamChunk,
} from "~/lib/http/responses-stream-event"
import { debugJson, writeStreamLog } from "~/lib/logger"
import { logCodexRateLimitsEvent } from "~/lib/providers/codex-rate-limit"
import {
  cloneForwardableResponseHeaders,
  getAttachedResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import {
  copilotUsageToTokens,
  mergeCopilotUsage,
  normalizeOptionalToken,
  normalizeResponsesUsage,
  type CopilotUsageTokens,
  type UsageRecorder,
  type UsageTokens,
} from "~/lib/token-usage"
import type {
  ResponsesResult,
  ResponsesStream,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import { logResponsesCompletion } from "~/services/execution/responses/local-behavior"
import {
  peekResponsesStreamForFailover,
  type EarlyStreamHttpError,
} from "~/services/upstream-failover"
import type { ResponsesExecution } from "./native"
import { createResponsesStreamTerminalTracker } from "./stream-failure"
import {
  createCopilotResponsesSseMessage,
  createStreamIdTracker,
} from "./stream-id-sync"

type RecordUsage = (...args: Parameters<UsageRecorder>) => void | Promise<void>
type Options = {
  publicModel: string
  recordUsage: RecordUsage
  logger: ConsolaInstance
  sourceHeaders?: Headers | null
  codexPlanType?: string
} & (
  | { source: "copilot"; peek: boolean; localError: boolean }
  | {
      source: "provider" | "codex"
      provider: string
      streamAbort?: AbortController
    }
)

export function settleResponsesUsage(
  record: RecordUsage,
  result: Pick<ResponsesResult, "usage" | "copilot_usage"> | undefined,
  copilot: boolean,
  codexPlanType?: string,
) {
  const usage: UsageTokens = result ? normalizeResponsesUsage(result.usage) : {}
  const copilotUsage = copilotUsageToTokens(result?.copilot_usage)
  if (copilot) {
    usage.total_nano_aiu = normalizeOptionalToken(copilotUsage.total_nano_aiu)
  }
  return record(usage, copilotUsage, codexPlanType)
}

function earlyFailure(
  error: EarlyStreamHttpError,
  sourceHeaders?: Headers | null,
) {
  const headers = cloneForwardableResponseHeaders(sourceHeaders, {
    "x-trace-id": null,
  })
  for (const [name, value] of buildForwardedProviderResponseHeaders(
    error.headers,
  )) {
    if (name !== "x-trace-id") headers.set(name, value)
  }
  return jsonWithForwardedHeaders(
    { error: { message: error.message, ...error.error } },
    headers,
    { status: error.statusCode },
  )
}

function mergeStreamCopilotUsage(
  current: CopilotUsageTokens,
  next: CopilotUsageTokens,
): CopilotUsageTokens {
  const merged = mergeCopilotUsage(current, next)
  if (!next.token_details?.length) {
    merged.token_details = current.token_details ?? next.token_details
    return merged
  }
  if (!current.token_details?.length) return merged

  // Detail frames are snapshots by billing category, not additive token deltas.
  const details = current.token_details.slice()
  for (const detail of next.token_details) {
    const index = details.findIndex(
      (existing) =>
        existing.token_type === detail.token_type
        && existing.batch_size === detail.batch_size
        && existing.cost_per_batch === detail.cost_per_batch,
    )
    if (index === -1) details.push(detail)
    else details[index] = detail
  }
  merged.token_details = details
  return merged
}

export async function streamNativeResponses(
  execution: ResponsesExecution,
  source: ResponsesStream,
  options: Options,
): Promise<Response> {
  // Read attachments before peeking or wrapping can replace the source object.
  const sourceResponse = source
  const sourceHeaders =
    options.sourceHeaders ?? getAttachedResponseHeaders(source)
  // HTTP and single-target Copilot streams must not wait for the first event.
  if (options.source === "copilot" && options.peek) {
    const prepared = await peekResponsesStreamForFailover(source)
    if ("error" in prepared) return earlyFailure(prepared.error, sourceHeaders)
    source = prepared.stream
  }
  const iterator = source[Symbol.asyncIterator]()
  let first:
    | { chunk: ResponsesStreamChunk; event: ResponseStreamEvent | null }
    | undefined
  if (options.source !== "copilot") {
    try {
      const next = await iterator.next()
      if (next.done) {
        throw new HTTPError(
          `Empty stream from ${options.provider} responses`,
          new Response("", { status: 502 }),
        )
      }
      const event = readResponsesStreamEvent(next.value)
      if (event?.type === "error") {
        return earlyFailure(
          {
            statusCode: event.status_code ?? 500,
            headers: new Headers(event.headers),
            message: event.message,
            error: event.error,
          },
          sourceHeaders,
        )
      }
      first = { chunk: next.value, event }
    } finally {
      if (!first) await iterator.return?.()
    }
  }

  if (sourceHeaders) execution.forwardHeaders(sourceHeaders)
  const { logger } = options
  const copilot = options.source === "copilot"
  return execution.stream(
    async (write) => {
      const ids = createStreamIdTracker()
      const terminal = createResponsesStreamTerminalTracker(options.publicModel)
      let responseUsage: ResponsesResult["usage"]
      let copilotUsage: CopilotUsageTokens = {}
      let chunkCount = 0
      let terminalEventType: ResponseStreamEvent["type"] | undefined
      let terminalForwarded = false
      let streamErrored = false
      let upstreamErrored = false

      const observeLocalFailure = (error: unknown) => {
        if (!streamErrored) {
          logger.warn("Responses stream failed", {
            model: options.publicModel,
            source: options.source,
            error,
          })
        }
        streamErrored = true
        terminal.observeLocalFailure(error)
      }

      const emit = async (
        chunk: ResponsesStreamChunk,
        parsed?: ResponseStreamEvent | null,
      ) => {
        debugJson(logger, "Responses stream chunk:", chunk)
        chunkCount += 1
        writeStreamLog({
          model: options.publicModel,
          chunks: chunkCount,
          done: false,
        })
        let event: ResponseStreamEvent | null
        try {
          event =
            parsed === undefined ? readResponsesStreamEvent(chunk) : parsed
        } catch (error) {
          observeLocalFailure(error)
          return
        }
        if (options.source === "codex") logCodexRateLimitsEvent(event)
        terminal.observe(event)
        recordResponsesFirstToken(event)
        if (!terminalForwarded && event?.type === "error")
          upstreamErrored = true
        if (event && "response" in event) {
          if (event.response.usage) responseUsage = event.response.usage
          if (event.response.copilot_usage) {
            copilotUsage = mergeStreamCopilotUsage(
              copilotUsage,
              copilotUsageToTokens(event.response.copilot_usage),
            )
          }
          if (!copilot && event.response.id) ids.responseId = event.response.id
        }
        if (event && "copilot_usage" in event && event.copilot_usage) {
          copilotUsage = mergeStreamCopilotUsage(
            copilotUsage,
            copilotUsageToTokens(event.copilot_usage),
          )
        }
        const terminalEvent =
          event?.type === "response.completed"
          || event?.type === "response.incomplete"
          || event?.type === "response.failed"
        // Continue draining after finish or local failure, but only for accounting.
        if (
          terminalForwarded
          || streamErrored
          || (upstreamErrored
            && terminalEvent
            && event?.type !== "response.failed")
        ) {
          return
        }

        try {
          const message =
            copilot ?
              createCopilotResponsesSseMessage(chunk, event, ids)
            : {
                data: chunk.data ?? "",
                event:
                  options.source === "codex" && event ?
                    event.type
                  : chunk.event,
              }
          const forwarded = await write(message, event?.type)
          if (forwarded && terminalEvent && event) {
            terminalForwarded = true
            terminalEventType = event.type
          }
        } catch (error) {
          observeLocalFailure(error)
        }
      }

      try {
        if (first) await emit(first.chunk, first.event)
        for (
          let next = await iterator.next();
          !next.done;
          next = await iterator.next()
        ) {
          await emit(next.value)
        }
      } catch (error) {
        observeLocalFailure(error)
      } finally {
        let iteratorClosed = false
        try {
          await iterator.return?.()
          iteratorClosed = true
        } catch (error) {
          observeLocalFailure(error)
        }
        try {
          if (!(options.source === "copilot" && options.localError)) {
            await settleResponsesUsage(
              options.recordUsage,
              { usage: responseUsage, copilot_usage: copilotUsage },
              copilot,
              options.codexPlanType,
            )
          }
        } finally {
          const failure =
            terminalForwarded ? null : terminal.finalize(ids.responseId)
          if (failure && (await write(failure.sse))) {
            if (!(options.source === "copilot" && options.localError)) {
              logger.warn(
                `Responses stream ended without a terminal event; sent response.failed (${failure.code}: ${failure.message})`,
              )
            }
            writeStreamLog(
              { model: options.publicModel, chunks: chunkCount, done: false },
              true,
            )
          } else if (
            !upstreamErrored
            && !streamErrored
            && iteratorClosed
            && terminalEventType === "response.completed"
            && !execution.signal.aborted
            && !(
              options.source !== "copilot"
              && options.streamAbort?.signal.aborted
            )
          ) {
            logResponsesCompletion({
              model: options.publicModel,
              response: sourceResponse,
              chunks: chunkCount,
            })
          } else if (chunkCount > 0) {
            writeStreamLog(
              { model: options.publicModel, chunks: chunkCount, done: false },
              true,
            )
          }
        }
      }
    },
    options.source === "copilot" ? undefined : options.streamAbort,
  )
}
