import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { Hono } from "hono"
import { createServer, type Server } from "node:http"
import type { Socket } from "node:net"

import * as autoSession from "~/services/copilot/auto-session"
import { getConfig } from "@copilot-api/runtime/config"
import { state } from "@copilot-api/runtime/state"
import { closeUsageStore } from "~/lib/token-usage"
import type { ChatCompletionsPayload } from "~/lib/types/chat-completions"
import { completionRoutes } from "~/routes/chat-completions/route"
import { delay, withBoundedTimeout } from "./fixtures/stream-lifecycle"

const SHORT_INACTIVITY_TIMEOUT_MS = 180
const SHORT_HEADERS_TIMEOUT_MS = 2_000
const DEADLINE_MS = 2_000
const PARTIAL_JSON_BODY =
  '{"error":{"message":"thinking block signature partial'

type UpstreamFailureMode = "timeout" | "reset" | "abort"

interface LocalUpstreamOptions {
  status: number
  mode: UpstreamFailureMode
  headers: Record<string, string>
  partialBody?: string
  resetDelayMs?: number
}

interface LocalUpstreamHandle {
  baseUrl: string
  getRequestCount: () => number
  partialSent: Promise<void>
  upstreamClosed: Promise<void>
  stop: () => Promise<void>
}

interface StructuredErrorResponse {
  error: {
    type: string
    message: string
  }
}

const withDeadline = <T>(value: T | Promise<T>, label: string): Promise<T> =>
  withBoundedTimeout(value, { timeoutMs: DEADLINE_MS, label })

const startLocalUpstreamServer = async ({
  status,
  mode,
  headers,
  partialBody = PARTIAL_JSON_BODY,
  resetDelayMs = 25,
}: LocalUpstreamOptions): Promise<LocalUpstreamHandle> => {
  let requestCount = 0
  const activeSockets = new Set<Socket>()
  const activeTimers = new Set<ReturnType<typeof setTimeout>>()
  const partialSent = Promise.withResolvers<void>()
  const upstreamClosed = Promise.withResolvers<void>()

  const server: Server = createServer((req, res) => {
    requestCount += 1
    const socket = req.socket
    socket.setNoDelay(true)
    socket.once("close", () => {
      upstreamClosed.resolve()
    })
    req.resume()
    if (socket.destroyed) return

    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": "4096",
      connection: "close",
      ...headers,
    })
    res.flushHeaders()
    res.write(partialBody, () => {
      partialSent.resolve()
      if (mode === "reset") {
        const timer = setTimeout(() => {
          activeTimers.delete(timer)
          socket.destroy()
        }, resetDelayMs)
        activeTimers.add(timer)
      }
    })
  })

  server.on("connection", (socket: Socket) => {
    activeSockets.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => {
      activeSockets.delete(socket)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Expected local loopback TCP address")
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getRequestCount: () => requestCount,
    partialSent: partialSent.promise,
    upstreamClosed: upstreamClosed.promise,
    stop: async () => {
      for (const timer of activeTimers) {
        clearTimeout(timer)
      }
      activeTimers.clear()
      for (const socket of activeSockets) {
        socket.destroy()
      }
      activeSockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

const createModels = () => ({
  object: "list" as const,
  data: [
    {
      capabilities: {
        family: "gpt",
        limits: {},
        object: "model_capabilities" as const,
        supports: {},
        tokenizer: "o200k_base",
        type: "chat" as const,
      },
      id: "local-model",
      model_picker_enabled: true,
      name: "local-model",
      object: "model" as const,
      preview: false,
      vendor: "openai",
      version: "1",
    },
  ],
})

const reasoningChatPayload = (): ChatCompletionsPayload => ({
  model: "local-model",
  stream: false,
  messages: [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "previous answer",
      reasoning_opaque: "sig-local",
      reasoning_text: "thought-local",
    },
    { role: "user", content: "continue" },
  ],
})

const postLocalChat = (
  payload: ChatCompletionsPayload,
  signal?: AbortSignal,
) => {
  const app = new Hono()
  app.route("/v1/chat/completions", completionRoutes)
  return app.request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  })
}

const createDiagnosticHeaders = (status: number, tag: string) => ({
  "retry-after": "17",
  "x-request-id": `req-${tag}-${status}`,
  "x-oai-request-id": `oai-${tag}-${status}`,
  "x-ratelimit-remaining": "0",
  "set-cookie": "upstream-session=secret; Path=/",
})

const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  copilotTelemetryEnabled: state.copilotTelemetryEnabled,
  copilotToken: state.copilotToken,
  forceAgent: state.forceAgent,
  interactionId: state.interactionId,
  models: state.models,
  smartAgentCacheTimestamp: state.smartAgentCacheTimestamp,
  smartAgentDecision: state.smartAgentDecision,
  vsCodeVersion: state.vsCodeVersion,
}

const originalConfig = {
  autoDiscovery: getConfig().autoDiscovery,
  telemetry: getConfig().telemetry,
  upstreamTransport: getConfig().upstreamTransport,
}

describe("Copilot Chat error body read failures over local loopback HTTP", () => {
  beforeEach(async () => {
    await closeUsageStore()
    autoSession.invalidateAutoSession()

    const config = getConfig()
    config.autoDiscovery = undefined
    config.telemetry = false
    config.upstreamTransport = {
      ...originalConfig.upstreamTransport,
      headersTimeoutMs: SHORT_HEADERS_TIMEOUT_MS,
      streamInactivityTimeoutMs: SHORT_INACTIVITY_TIMEOUT_MS,
    }

    state.accountType = "individual"
    state.copilotToken = "local-loopback-copilot-token"
    state.copilotTelemetryEnabled = false
    state.forceAgent = false
    state.interactionId = "local-loopback-interaction"
    state.models = createModels()
    state.smartAgentDecision = undefined
    state.smartAgentCacheTimestamp = undefined
    state.vsCodeVersion = "1.0.0"

    spyOn(autoSession, "getAutoSessionForModel").mockResolvedValue(undefined)
  })

  afterEach(async () => {
    mock.restore()
    autoSession.invalidateAutoSession()
    await closeUsageStore()

    const config = getConfig()
    config.autoDiscovery = originalConfig.autoDiscovery
    config.telemetry = originalConfig.telemetry
    config.upstreamTransport = originalConfig.upstreamTransport

    state.accountType = originalState.accountType
    state.copilotApiUrl = originalState.copilotApiUrl
    state.copilotTelemetryEnabled = originalState.copilotTelemetryEnabled
    state.copilotToken = originalState.copilotToken
    state.forceAgent = originalState.forceAgent
    state.interactionId = originalState.interactionId
    state.models = originalState.models
    state.smartAgentCacheTimestamp = originalState.smartAgentCacheTimestamp
    state.smartAgentDecision = originalState.smartAgentDecision
    state.vsCodeVersion = originalState.vsCodeVersion
  })

  afterAll(async () => {
    autoSession.stopProbeScheduler()
    await autoSession.whenProbeSchedulerIdle()
    await closeUsageStore()
  })

  test.each([429, 400])(
    "HTTP %i headers + partial JSON silence returns original status and upstream_timeout in a single timeout window",
    async (status) => {
      const upstream = await startLocalUpstreamServer({
        status,
        mode: "timeout",
        headers: createDiagnosticHeaders(status, "timeout"),
      })
      state.copilotApiUrl = upstream.baseUrl
      const cloneSpy = spyOn(Response.prototype, "clone")

      try {
        const response = await withDeadline(
          postLocalChat(reasoningChatPayload()),
          `HTTP ${status} timeout request`,
        )

        expect(response.status).toBe(status)
        expect(response.headers.get("retry-after")).toBe("17")
        expect(response.headers.get("x-request-id")).toBe(
          `req-timeout-${status}`,
        )
        expect(response.headers.get("x-oai-request-id")).toBe(
          `oai-timeout-${status}`,
        )
        expect(response.headers.get("set-cookie")).toBeNull()
        if (status === 429) {
          expect(response.headers.get("x-ratelimit-remaining")).toBe("0")
          expect(cloneSpy).not.toHaveBeenCalled()
        } else {
          expect(response.headers.get("x-ratelimit-remaining")).toBeNull()
        }

        const body = (await response.json()) as StructuredErrorResponse
        expect(body).toEqual({
          error: {
            type: "upstream_timeout",
            message: `Upstream stream was inactive for ${SHORT_INACTIVITY_TIMEOUT_MS}ms`,
          },
        })
        expect(body.error.message).not.toContain(
          "thinking block signature partial",
        )
        expect(upstream.getRequestCount()).toBe(1)
        await withDeadline(
          upstream.upstreamClosed,
          `HTTP ${status} upstream close`,
        )
      } finally {
        await upstream.stop()
      }
    },
  )

  test.each([429, 400])(
    "HTTP %i headers + partial JSON transport reset returns original status and structured read error",
    async (status) => {
      const upstream = await startLocalUpstreamServer({
        status,
        mode: "reset",
        headers: createDiagnosticHeaders(status, "reset"),
      })
      state.copilotApiUrl = upstream.baseUrl

      try {
        const response = await withDeadline(
          postLocalChat(reasoningChatPayload()),
          `HTTP ${status} transport reset request`,
        )

        expect(response.status).toBe(status)
        expect(response.headers.get("retry-after")).toBe("17")
        expect(response.headers.get("x-request-id")).toBe(`req-reset-${status}`)
        expect(response.headers.get("x-oai-request-id")).toBe(
          `oai-reset-${status}`,
        )
        expect(response.headers.get("set-cookie")).toBeNull()
        if (status === 429) {
          expect(response.headers.get("x-ratelimit-remaining")).toBe("0")
        } else {
          expect(response.headers.get("x-ratelimit-remaining")).toBeNull()
        }

        const body = (await response.json()) as StructuredErrorResponse
        expect(body).toEqual({
          error: {
            type: "error",
            message: body.error.message,
          },
        })
        expect(body.error.message).toContain(
          "Failed to read upstream error body",
        )
        expect(body.error.message).not.toContain(
          "thinking block signature partial",
        )
        expect(upstream.getRequestCount()).toBe(1)
      } finally {
        await upstream.stop()
      }
    },
  )

  test.each([429, 400])(
    "client abort while reading HTTP %i partial error body returns 499 on real Hono route",
    async (status) => {
      const upstream = await startLocalUpstreamServer({
        status,
        mode: "abort",
        headers: createDiagnosticHeaders(status, "abort"),
      })
      state.copilotApiUrl = upstream.baseUrl
      const clientAbort = new AbortController()

      try {
        const responsePromise = postLocalChat(
          reasoningChatPayload(),
          clientAbort.signal,
        )
        await withDeadline(
          upstream.partialSent,
          `HTTP ${status} partial body flush`,
        )
        await delay(20)
        clientAbort.abort()

        const response = await withDeadline(
          responsePromise,
          `HTTP ${status} client abort response`,
        )

        expect(response.status).toBe(499)
        expect(response.statusText).toBe("Client Closed Request")
        expect(await response.text()).toBe("")
        expect(upstream.getRequestCount()).toBe(1)
        await withDeadline(
          upstream.upstreamClosed,
          `HTTP ${status} upstream close after client abort`,
        )
      } finally {
        clientAbort.abort()
        await upstream.stop()
      }
    },
  )
})
