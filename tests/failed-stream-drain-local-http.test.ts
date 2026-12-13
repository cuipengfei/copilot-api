import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { events, type ServerSentEventMessage } from "fetch-event-stream"
import fs from "node:fs"
import path from "node:path"

import * as autoSession from "~/services/copilot/auto-session"
import {
  readEditableConfigFromDisk,
  reloadConfig,
  setProviderConfig,
  writeConfigToDisk,
  type AppConfig,
} from "@copilot-api/runtime/config"
import { shutdownLoggerRuntime } from "~/lib/logger"
import {
  GatewayPlugins,
  type GatewayPluginEvents,
} from "~/lib/plugins/gateway-plugins"
import { clearSmartAgentCache } from "~/lib/smart-agent"
import { state } from "@copilot-api/runtime/state"
import type { ModelsResponse } from "@copilot-api/core/types/models"
import { createServer } from "~/server"
import * as telemetryModule from "~/services/telemetry/telemetry"
import { delay, withBoundedTimeout } from "./fixtures/stream-lifecycle"

const COPILOT_CHAT_MODEL = "gpt-4o-chat-only"
const PROVIDER_NAME = "local-openai"
const PROVIDER_MODEL = "provider-chat-model"
const DEFAULT_DRAIN_BOUNDED_WAIT_MS = 6_500
const CLIENT_CANCEL_ABORT_BOUNDED_WAIT_MS = 1_500
const HEALTHY_COMPLETION_WAIT_MS = 4_000
const HEARTBEAT_INTERVAL_MS = 100
const CANCEL_HEARTBEAT_INTERVAL_MS = 30
const SERVER_IDLE_TIMEOUT_SEC = 30
const LOOPBACK_CASE_TIMEOUT_MS = 12_000

const EXPECTED_USAGE = {
  prompt_tokens: 14,
  completion_tokens: 5,
  total_tokens: 19,
}
const EXPECTED_COPILOT_USAGE = {
  total_nano_aiu: 1_234_500,
}

type FailureKind = "finish_reason" | "sse_error"
type StallMode = "heartbeat" | "silent"
type ProtocolKind = "openai-chat" | "anthropic-messages" | "openai-responses"

interface EntryCase {
  name: string
  path: string
  protocol: ProtocolKind
  isCopilot: boolean
  hasChatFailureLog: boolean
  createBody: (tag: string) => Record<string, unknown>
}

interface FailureDetails {
  type: string
  code: string
  message: string
}

const ENTRY_CASES: ReadonlyArray<EntryCase> = [
  {
    name: "copilot-chat",
    path: "/v1/chat/completions",
    protocol: "openai-chat",
    isCopilot: true,
    hasChatFailureLog: true,
    createBody: (tag) => ({
      model: COPILOT_CHAT_MODEL,
      messages: [{ role: "user", content: tag }],
      stream: true,
    }),
  },
  {
    name: "copilot-messages-to-chat",
    path: "/v1/messages",
    protocol: "anthropic-messages",
    isCopilot: true,
    hasChatFailureLog: false,
    createBody: (tag) => ({
      model: COPILOT_CHAT_MODEL,
      max_tokens: 128,
      messages: [{ role: "user", content: tag }],
      stream: true,
    }),
  },
  {
    name: "copilot-responses-to-chat",
    path: "/v1/responses",
    protocol: "openai-responses",
    isCopilot: true,
    hasChatFailureLog: false,
    createBody: (tag) => ({
      model: COPILOT_CHAT_MODEL,
      input: tag,
      stream: true,
    }),
  },
  {
    name: "provider-chat",
    path: "/v1/chat/completions",
    protocol: "openai-chat",
    isCopilot: false,
    hasChatFailureLog: false,
    createBody: (tag) => ({
      model: `${PROVIDER_NAME}/${PROVIDER_MODEL}`,
      messages: [{ role: "user", content: tag }],
      stream: true,
    }),
  },
  {
    name: "provider-messages",
    path: `/${PROVIDER_NAME}/v1/messages`,
    protocol: "anthropic-messages",
    isCopilot: false,
    hasChatFailureLog: false,
    createBody: (tag) => ({
      model: PROVIDER_MODEL,
      max_tokens: 128,
      messages: [{ role: "user", content: tag }],
      stream: true,
    }),
  },
]

interface DrainMatrixCase {
  entry: EntryCase
  stallMode: StallMode
  failureKind: FailureKind
}

const DRAIN_MATRIX_CASES: ReadonlyArray<DrainMatrixCase> = ENTRY_CASES.flatMap(
  (entry) => [
    {
      entry,
      stallMode: "heartbeat" as const,
      failureKind: "finish_reason" as const,
    },
    {
      entry,
      stallMode: "silent" as const,
      failureKind: "sse_error" as const,
    },
  ],
)

const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotTelemetryEnabled: state.copilotTelemetryEnabled,
  copilotToken: state.copilotToken,
  forceAgent: state.forceAgent,
  githubToken: state.githubToken,
  interactionId: state.interactionId,
  models: state.models,
  nativeMessages: state.nativeMessages,
  tokenBasedBilling: state.tokenBasedBilling,
  vsCodeVersion: state.vsCodeVersion,
}

let originalConfig: AppConfig
let caseCounter = 0

const createTestModels = (): ModelsResponse => ({
  object: "list",
  data: [
    {
      id: COPILOT_CHAT_MODEL,
      name: COPILOT_CHAT_MODEL,
      object: "model",
      vendor: "openai",
      version: "2026-01-01",
      preview: false,
      model_picker_enabled: true,
      supported_endpoints: ["/chat/completions"],
      capabilities: {
        family: "gpt-4o",
        limits: {
          max_context_window_tokens: 128_000,
          max_output_tokens: 4096,
          max_prompt_tokens: 120_000,
        },
        object: "model_capabilities",
        supports: {
          streaming: true,
          tool_calls: true,
        },
        tokenizer: "o200k_base",
        type: "chat",
      },
    },
  ],
})

const formatChatChunkSse = (options: {
  id: string
  model?: string
  content?: string
  finishReason?: string | null
  usage?: Record<string, unknown>
  copilotUsage?: Record<string, unknown>
  copilotErrors?: Array<FailureDetails>
}): string =>
  `data: ${JSON.stringify({
    id: options.id,
    object: "chat.completion.chunk",
    created: 1,
    model: options.model ?? COPILOT_CHAT_MODEL,
    choices:
      (
        options.content !== undefined
        || options.finishReason !== undefined
        || options.copilotErrors !== undefined
      ) ?
        [
          {
            index: 0,
            delta:
              options.content !== undefined ?
                { role: "assistant", content: options.content }
              : {},
            finish_reason: options.finishReason ?? null,
          },
        ]
      : [],
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.copilotUsage ? { copilot_usage: options.copilotUsage } : {}),
    ...(options.copilotErrors ? { copilot_errors: options.copilotErrors } : {}),
  })}\n\n`

const formatFailureSse = (options: {
  id: string
  kind: FailureKind
  details: FailureDetails
}): string => {
  if (options.kind === "finish_reason") {
    return formatChatChunkSse({
      id: options.id,
      finishReason: "error",
      copilotErrors: [options.details],
    })
  }
  return `event: error\ndata: ${JSON.stringify({
    id: options.id,
    error: options.details,
  })}\n\n`
}

const parseSseText = async (
  bodyText: string,
): Promise<Array<ServerSentEventMessage>> => {
  const parsed: Array<ServerSentEventMessage> = []
  for await (const event of events(new Response(bodyText))) {
    parsed.push(event)
  }
  return parsed
}

const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1

const captureStdoutStreamLogs = (): {
  getOutput: () => string
  restore: () => void
} => {
  let captured = ""
  const spy = spyOn(process.stdout, "write").mockImplementation(
    (chunk: string | Uint8Array) => {
      captured +=
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
      return true
    },
  )
  return {
    getOutput: () => captured,
    restore: () => spy.mockRestore(),
  }
}

const readChatFailureLogEntry = async (
  traceId: string,
  timeoutMs = 1_500,
): Promise<{ clientAborted?: boolean; code?: string; message?: string }> => {
  const logDir = process.env.COPILOT_API_LOG_DIR
  if (!logDir) {
    throw new Error("Expected COPILOT_API_LOG_DIR to be configured")
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    shutdownLoggerRuntime()
    await delay(20)
    if (fs.existsSync(logDir)) {
      const files = fs
        .readdirSync(logDir)
        .filter((file) => file.startsWith("chat-completions-handler-"))
      for (const file of files) {
        const content = fs.readFileSync(path.join(logDir, file), "utf8")
        for (const line of content.split("\n")) {
          if (
            line.includes(`[${traceId}]`)
            && line.includes("Chat completion failed ")
          ) {
            const marker = "Chat completion failed "
            const jsonPart = line.slice(line.indexOf(marker) + marker.length)
            return JSON.parse(jsonPart) as {
              clientAborted?: boolean
              code?: string
              message?: string
            }
          }
        }
      }
    }
  }
  throw new Error(
    `Did not find chat-completions-handler failure log for trace ${traceId}`,
  )
}

interface MockUpstreamOptions {
  caseId: string
  failTag: string
  healthyTag?: string
  failureKind: FailureKind
  stallMode: StallMode
  failureDetails: FailureDetails
  heartbeatIntervalMs?: number
  resolveDrainAfterHeartbeats?: number
}

const startMockUpstreamServer = (options: MockUpstreamOptions) => {
  const encoder = new TextEncoder()
  const failAborted = Promise.withResolvers<void>()
  const drainEntered = Promise.withResolvers<void>()
  const healthyFirstSent = Promise.withResolvers<void>()
  const releaseHealthy = Promise.withResolvers<void>()
  let healthyAborted = false
  const timers = new Set<ReturnType<typeof setInterval>>()
  const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>()

  const safeClose = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    try {
      controller.close()
    } catch {
      // Ignore if stream controller is already closed.
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: SERVER_IDLE_TIMEOUT_SEC,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (
        pathname !== "/chat/completions"
        && pathname !== "/v1/chat/completions"
      ) {
        return new Response("Not Found", { status: 404 })
      }

      const rawBody = await request.text()
      const isFailRequest = rawBody.includes(options.failTag)
      const isHealthyRequest =
        options.healthyTag !== undefined && rawBody.includes(options.healthyTag)
      if (!isFailRequest && !isHealthyRequest) {
        return new Response("Unexpected upstream request tag", { status: 400 })
      }

      let currentController:
        ReadableStreamDefaultController<Uint8Array> | undefined
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined

      const cleanupHeartbeat = () => {
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer)
          timers.delete(heartbeatTimer)
          heartbeatTimer = undefined
        }
      }

      request.signal.addEventListener(
        "abort",
        () => {
          cleanupHeartbeat()
          if (isFailRequest) {
            failAborted.resolve()
          } else {
            healthyAborted = true
          }
          if (currentController) {
            safeClose(currentController)
          }
        },
        { once: true },
      )

      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            currentController = controller
            controllers.add(controller)

            if (isFailRequest) {
              const failChunkId = `chatcmpl-fail-${options.caseId}`
              controller.enqueue(
                encoder.encode(
                  formatChatChunkSse({
                    id: failChunkId,
                    content: "partial-before-failure",
                  }),
                ),
              )
              controller.enqueue(
                encoder.encode(
                  formatFailureSse({
                    id: failChunkId,
                    kind: options.failureKind,
                    details: options.failureDetails,
                  }),
                ),
              )
              controller.enqueue(
                encoder.encode(
                  formatChatChunkSse({
                    id: failChunkId,
                    usage: EXPECTED_USAGE,
                    copilotUsage: EXPECTED_COPILOT_USAGE,
                  }),
                ),
              )

              if (options.stallMode === "heartbeat") {
                let heartbeatsSent = 0
                const targetHeartbeats =
                  options.resolveDrainAfterHeartbeats ?? 1
                heartbeatTimer = setInterval(() => {
                  if (request.signal.aborted) {
                    cleanupHeartbeat()
                    return
                  }
                  try {
                    controller.enqueue(encoder.encode(": keepalive\n\n"))
                    heartbeatsSent += 1
                    if (heartbeatsSent >= targetHeartbeats) {
                      drainEntered.resolve()
                    }
                  } catch {
                    cleanupHeartbeat()
                  }
                }, options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
                timers.add(heartbeatTimer)
              } else {
                drainEntered.resolve()
              }
              return
            }

            const healthyChunkId = `chatcmpl-healthy-${options.caseId}`
            controller.enqueue(
              encoder.encode(
                formatChatChunkSse({
                  id: healthyChunkId,
                  content: "healthy-first",
                }),
              ),
            )
            healthyFirstSent.resolve()
            await releaseHealthy.promise
            if (request.signal.aborted) return
            controller.enqueue(
              encoder.encode(
                formatChatChunkSse({
                  id: healthyChunkId,
                  content: "healthy-second",
                  finishReason: "stop",
                }) + "data: [DONE]\n\n",
              ),
            )
            safeClose(controller)
          },
          cancel() {
            cleanupHeartbeat()
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-github-request-id": `gh-upstream-${options.caseId}-${isFailRequest ? "fail" : "healthy"}`,
            "x-request-id": `req-upstream-${options.caseId}-${isFailRequest ? "fail" : "healthy"}`,
          },
        },
      )
    },
  })

  return {
    origin: server.url.origin,
    waitForFailAbort: () => failAborted.promise,
    waitForDrainEntered: () => drainEntered.promise,
    waitForHealthyFirstSent: () => healthyFirstSent.promise,
    releaseHealthy: () => releaseHealthy.resolve(),
    isHealthyAborted: () => healthyAborted,
    stop: async () => {
      releaseHealthy.resolve()
      for (const timer of timers) {
        clearInterval(timer)
      }
      timers.clear()
      for (const controller of controllers) {
        safeClose(controller)
      }
      controllers.clear()
      await server.stop(true)
    },
  }
}

const startGatewayFixture = async () => {
  const plugins = new GatewayPlugins(0)
  const requestEnds = new Map<string, GatewayPluginEvents["request.end"]>()
  const requestEndWaiters = new Map<
    string,
    Array<(event: GatewayPluginEvents["request.end"]) => void>
  >()
  const recordedUsages = new Map<
    string,
    Array<GatewayPluginEvents["usage.recorded"]>
  >()

  await plugins.register("failed-stream-drain-observer", (api) => {
    api.on("request.end", (event) => {
      requestEnds.set(event.traceId, event)
      const waiters = requestEndWaiters.get(event.traceId)
      if (waiters) {
        requestEndWaiters.delete(event.traceId)
        for (const resolve of waiters) {
          resolve(event)
        }
      }
    })
    api.on("usage.recorded", (event) => {
      const list = recordedUsages.get(event.trace_id) ?? []
      list.push(event)
      recordedUsages.set(event.trace_id, list)
    })
  })

  const app = createServer({ plugins })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: SERVER_IDLE_TIMEOUT_SEC,
    fetch: app.fetch,
  })

  return {
    origin: server.url.origin,
    waitForRequestEnd: (
      traceId: string,
    ): Promise<GatewayPluginEvents["request.end"]> => {
      const existing = requestEnds.get(traceId)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve) => {
        const waiters = requestEndWaiters.get(traceId) ?? []
        waiters.push(resolve)
        requestEndWaiters.set(traceId, waiters)
      })
    },
    flushPlugins: () => plugins.flush(),
    getRecordedUsages: (traceId: string) => recordedUsages.get(traceId) ?? [],
    stop: async () => {
      await plugins.close(1000)
      await server.stop(true)
    },
  }
}

const assertFailedProtocolResponse = async (
  bodyText: string,
  {
    protocol,
    expectedFailure,
  }: { protocol: ProtocolKind; expectedFailure: FailureDetails },
): Promise<void> => {
  const sseEvents = await parseSseText(bodyText)

  if (protocol === "openai-chat") {
    expect(sseEvents.some((event) => event.data?.trim() === "[DONE]")).toBe(
      false,
    )
    const errorIndex = sseEvents.findIndex((event) => event.event === "error")
    expect(errorIndex).toBeGreaterThan(0)
    const errorEvents = sseEvents.filter((event) => event.event === "error")
    expect(errorEvents).toHaveLength(1)
    expect(JSON.parse(errorEvents[0]?.data ?? "{}")).toEqual({
      error: expectedFailure,
    })

    const usageChunk = sseEvents
      .slice(0, errorIndex)
      .map((event) => {
        try {
          return JSON.parse(event.data ?? "") as {
            usage?: Record<string, unknown>
            copilot_usage?: Record<string, unknown>
          }
        } catch {
          return null
        }
      })
      .findLast((chunk) => chunk?.usage !== undefined)
    expect(usageChunk).toMatchObject({
      usage: EXPECTED_USAGE,
      copilot_usage: EXPECTED_COPILOT_USAGE,
    })
    return
  }

  if (protocol === "anthropic-messages") {
    expect(sseEvents.some((event) => event.event === "message_stop")).toBe(
      false,
    )
    const errorIndex = sseEvents.findIndex((event) => event.event === "error")
    expect(errorIndex).toBeGreaterThan(0)
    const errorEvents = sseEvents.filter((event) => event.event === "error")
    expect(errorEvents).toHaveLength(1)
    expect(JSON.parse(errorEvents[0]?.data ?? "{}")).toEqual({
      type: "error",
      error: {
        type: "api_error",
        code: expectedFailure.code,
        message: expectedFailure.message,
      },
    })

    const messageDelta = sseEvents
      .slice(0, errorIndex)
      .findLast((event) => event.event === "message_delta")
    expect(messageDelta).toBeDefined()
    expect(JSON.parse(messageDelta?.data ?? "{}")).toMatchObject({
      type: "message_delta",
      delta: { stop_reason: null, stop_sequence: null },
      usage: {
        input_tokens: EXPECTED_USAGE.prompt_tokens,
        output_tokens: EXPECTED_USAGE.completion_tokens,
      },
      copilot_usage: EXPECTED_COPILOT_USAGE,
    })
    return
  }

  expect(sseEvents.some((event) => event.event === "response.completed")).toBe(
    false,
  )
  expect(sseEvents.some((event) => event.event === "response.incomplete")).toBe(
    false,
  )
  const failedEvents = sseEvents.filter(
    (event) => event.event === "response.failed",
  )
  expect(failedEvents).toHaveLength(1)
  expect(JSON.parse(failedEvents[0]?.data ?? "{}")).toMatchObject({
    type: "response.failed",
    response: {
      status: "failed",
      error: expectedFailure,
      usage: {
        input_tokens: EXPECTED_USAGE.prompt_tokens,
        output_tokens: EXPECTED_USAGE.completion_tokens,
        total_tokens: EXPECTED_USAGE.total_tokens,
      },
      copilot_usage: EXPECTED_COPILOT_USAGE,
    },
  })
}

const assertHealthyProtocolResponse = async (
  protocol: ProtocolKind,
  bodyText: string,
): Promise<void> => {
  const sseEvents = await parseSseText(bodyText)
  expect(bodyText).toContain("healthy-first")
  expect(bodyText).toContain("healthy-second")

  if (protocol === "openai-chat") {
    expect(sseEvents.some((event) => event.event === "error")).toBe(false)
    expect(sseEvents.some((event) => event.data?.trim() === "[DONE]")).toBe(
      true,
    )
    return
  }

  if (protocol === "anthropic-messages") {
    expect(sseEvents.some((event) => event.event === "error")).toBe(false)
    expect(sseEvents.some((event) => event.event === "message_stop")).toBe(true)
    return
  }

  expect(sseEvents.some((event) => event.event === "response.failed")).toBe(
    false,
  )
  expect(sseEvents.some((event) => event.event === "response.completed")).toBe(
    true,
  )
}

beforeEach(() => {
  originalConfig = readEditableConfigFromDisk()
  writeConfigToDisk({
    ...originalConfig,
    telemetry: false,
  })
  reloadConfig()

  state.copilotToken = "test-copilot-token"
  state.githubToken = "test-github-token"
  state.copilotApiUrl = undefined
  state.accountType = "individual"
  state.vsCodeVersion = "1.0.0"
  state.interactionId = "test-interaction-id"
  state.forceAgent = false
  state.nativeMessages = false
  state.tokenBasedBilling = false
  state.copilotTelemetryEnabled = false
  state.models = createTestModels()
  clearSmartAgentCache()

  spyOn(autoSession, "getAutoSessionForModel").mockResolvedValue(undefined)
  spyOn(telemetryModule, "trackRequestSent").mockImplementation(() => {})
  spyOn(telemetryModule, "trackResponseError").mockImplementation(() => {})
  spyOn(telemetryModule, "trackResponseSuccess").mockImplementation(() => {})
  spyOn(telemetryModule, "trackPanelRequest").mockImplementation(() => {})
  spyOn(telemetryModule, "trackGhostTextShown").mockImplementation(() => {})
  spyOn(telemetryModule, "scheduleFeedbackEvents").mockImplementation(() => {})
  spyOn(telemetryModule, "schedulePostResponseEvents").mockImplementation(
    () => {},
  )
})

afterEach(() => {
  shutdownLoggerRuntime()
  mock.restore()
  state.accountType = originalState.accountType
  state.copilotApiUrl = originalState.copilotApiUrl
  state.copilotTelemetryEnabled = originalState.copilotTelemetryEnabled
  state.copilotToken = originalState.copilotToken
  state.forceAgent = originalState.forceAgent
  state.githubToken = originalState.githubToken
  state.interactionId = originalState.interactionId
  state.models = originalState.models
  state.nativeMessages = originalState.nativeMessages
  state.tokenBasedBilling = originalState.tokenBasedBilling
  state.vsCodeVersion = originalState.vsCodeVersion
  clearSmartAgentCache()
  writeConfigToDisk(originalConfig)
  reloadConfig()
})

describe("local loopback failed stream drain deadline", () => {
  test.each(DRAIN_MATRIX_CASES)(
    "$entry.name ($stallMode / $failureKind): delivers initial error and trailing usage within bounded deadline, aborts only failed upstream request, and does not mark as clientAborted or completed",
    async ({ entry, stallMode, failureKind }) => {
      caseCounter += 1
      const caseId = `${entry.name}-${stallMode}-${caseCounter}`
      const failTag = `fail-req-${caseId}`
      const healthyTag = `healthy-req-${caseId}`
      const failTraceId = `trace-fail-${caseId}`
      const healthyTraceId = `trace-healthy-${caseId}`
      const expectedFailure: FailureDetails = {
        type: "server_error",
        code: `upstream_${failureKind}_${stallMode}`,
        message: `Upstream failure for ${caseId}`,
      }

      const upstream = startMockUpstreamServer({
        caseId,
        failTag,
        healthyTag,
        failureKind,
        stallMode,
        failureDetails: expectedFailure,
      })
      state.copilotApiUrl = upstream.origin
      setProviderConfig(PROVIDER_NAME, {
        type: "openai-compatible",
        baseUrl: upstream.origin,
        apiKey: "test-provider-key",
        authType: "authorization",
        enabled: true,
      })

      const gateway = await startGatewayFixture()
      const stdoutLogs = captureStdoutStreamLogs()
      let failBodyPromise: Promise<string> | undefined
      let healthyBodyPromise: Promise<string> | undefined

      try {
        const [failResponse, healthyResponse] = await Promise.all([
          fetch(`${gateway.origin}${entry.path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": "failed-stream-test-client/1.0",
              "x-trace-id": failTraceId,
            },
            body: JSON.stringify(entry.createBody(failTag)),
          }),
          fetch(`${gateway.origin}${entry.path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": "failed-stream-test-client/1.0",
              "x-trace-id": healthyTraceId,
            },
            body: JSON.stringify(entry.createBody(healthyTag)),
          }),
        ])

        expect(failResponse.status).toBe(200)
        expect(healthyResponse.status).toBe(200)

        failBodyPromise = failResponse.text()
        healthyBodyPromise = healthyResponse.text()

        await withBoundedTimeout(upstream.waitForHealthyFirstSent(), {
          timeoutMs: HEALTHY_COMPLETION_WAIT_MS,
          label: `${caseId} healthy first chunk`,
        })

        const [failBodyText, , failRequestEnd] = await withBoundedTimeout(
          Promise.all([
            failBodyPromise,
            upstream.waitForFailAbort(),
            gateway.waitForRequestEnd(failTraceId),
          ]),
          {
            timeoutMs: DEFAULT_DRAIN_BOUNDED_WAIT_MS,
            label: `${caseId} failed stream drain deadline`,
          },
        )

        expect(upstream.isHealthyAborted()).toBe(false)
        upstream.releaseHealthy()

        const [healthyBodyText, healthyRequestEnd] = await withBoundedTimeout(
          Promise.all([
            healthyBodyPromise,
            gateway.waitForRequestEnd(healthyTraceId),
          ]),
          {
            timeoutMs: HEALTHY_COMPLETION_WAIT_MS,
            label: `${caseId} concurrent healthy completion`,
          },
        )

        await gateway.flushPlugins()

        await assertFailedProtocolResponse(failBodyText, {
          protocol: entry.protocol,
          expectedFailure,
        })
        await assertHealthyProtocolResponse(entry.protocol, healthyBodyText)
        expect(upstream.isHealthyAborted()).toBe(false)

        expect(failRequestEnd.outcome).toBe("error")
        expect(healthyRequestEnd.outcome).toBe("completed")

        const failUsageRecords = gateway.getRecordedUsages(failTraceId)
        expect(failUsageRecords).toHaveLength(1)
        expect(failUsageRecords[0]).toMatchObject({
          input_tokens: EXPECTED_USAGE.prompt_tokens,
          output_tokens: EXPECTED_USAGE.completion_tokens,
          total_nano_aiu: EXPECTED_COPILOT_USAGE.total_nano_aiu,
        })

        if (entry.isCopilot) {
          expect(countOccurrences(stdoutLogs.getOutput(), "✓")).toBe(1)
        }

        if (entry.hasChatFailureLog) {
          const failureLog = await readChatFailureLogEntry(failTraceId)
          expect(failureLog.clientAborted).toBe(false)
          expect(failureLog.code).toBe(expectedFailure.code)
        }
      } finally {
        stdoutLogs.restore()
        await gateway.stop()
        await upstream.stop()
        await Promise.allSettled(
          [failBodyPromise, healthyBodyPromise].filter(
            (pending): pending is Promise<string> => pending !== undefined,
          ),
        )
      }
    },
    LOOPBACK_CASE_TIMEOUT_MS,
  )

  test.each(ENTRY_CASES)(
    "$name: real client abort during failure drain immediately aborts upstream and records cancellation instead of completion",
    async (entry) => {
      caseCounter += 1
      const caseId = `${entry.name}-client-cancel-${caseCounter}`
      const failTag = `cancel-req-${caseId}`
      const traceId = `trace-cancel-${caseId}`
      const expectedFailure: FailureDetails = {
        type: "server_error",
        code: "cancel_during_drain",
        message: `Drain failure before client cancel for ${caseId}`,
      }

      const upstream = startMockUpstreamServer({
        caseId,
        failTag,
        failureKind: "finish_reason",
        stallMode: "heartbeat",
        failureDetails: expectedFailure,
        heartbeatIntervalMs: CANCEL_HEARTBEAT_INTERVAL_MS,
        resolveDrainAfterHeartbeats: 2,
      })
      state.copilotApiUrl = upstream.origin
      setProviderConfig(PROVIDER_NAME, {
        type: "openai-compatible",
        baseUrl: upstream.origin,
        apiKey: "test-provider-key",
        authType: "authorization",
        enabled: true,
      })

      const gateway = await startGatewayFixture()
      const stdoutLogs = captureStdoutStreamLogs()
      const clientController = new AbortController()

      try {
        const response = await fetch(`${gateway.origin}${entry.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "failed-stream-test-client/1.0",
            "x-trace-id": traceId,
          },
          body: JSON.stringify(entry.createBody(failTag)),
          signal: clientController.signal,
        })
        expect(response.status).toBe(200)
        if (!response.body) {
          throw new Error("Expected streaming response body")
        }

        const reader = response.body.getReader()
        const firstRead = await withBoundedTimeout(reader.read(), {
          timeoutMs: HEALTHY_COMPLETION_WAIT_MS,
          label: `${caseId} initial client SSE chunk`,
        })
        expect(firstRead.done).toBe(false)

        await withBoundedTimeout(upstream.waitForDrainEntered(), {
          timeoutMs: HEALTHY_COMPLETION_WAIT_MS,
          label: `${caseId} enter drain phase`,
        })

        clientController.abort()
        await reader.cancel().catch((error: unknown) => {
          if (!(error instanceof Error) || error.name !== "AbortError") {
            throw error
          }
        })

        await withBoundedTimeout(upstream.waitForFailAbort(), {
          timeoutMs: CLIENT_CANCEL_ABORT_BOUNDED_WAIT_MS,
          label: `${caseId} immediate upstream abort after client cancel`,
        })

        const requestEnd = await withBoundedTimeout(
          gateway.waitForRequestEnd(traceId),
          {
            timeoutMs: HEALTHY_COMPLETION_WAIT_MS,
            label: `${caseId} cancelled request end event`,
          },
        )
        await gateway.flushPlugins()

        expect(requestEnd.outcome).toBe("cancelled")
        if (entry.isCopilot) {
          expect(countOccurrences(stdoutLogs.getOutput(), "✓")).toBe(0)
        }
        if (entry.hasChatFailureLog) {
          const failureLog = await readChatFailureLogEntry(traceId)
          expect(failureLog.clientAborted).toBe(true)
          expect(failureLog.code).toBe(expectedFailure.code)
        }
      } finally {
        stdoutLogs.restore()
        await gateway.stop()
        await upstream.stop()
      }
    },
    LOOPBACK_CASE_TIMEOUT_MS,
  )
})
