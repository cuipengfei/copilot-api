import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import type { ReadableStreamDefaultReader as WebStreamReader } from "node:stream/web"
import { Hono } from "hono"

import type { ResolvedProviderConfig } from "@copilot-api/runtime/config"
import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"
import type { ChatCompletionResponse } from "~/lib/types/chat-completions"
import type { ResponsesPayload, ResponsesResult } from "~/lib/types/responses"
import { UpstreamStreamInactivityTimeoutError } from "~/lib/http/error"
import type { CopilotUsageTokens, UsageTokens } from "~/lib/token-usage"

const actualConfigModule = await import("@copilot-api/runtime/config")
const actualTokenUsageModule = await import("~/lib/token-usage")

let providerConfig: ResolvedProviderConfig | null = null
let upstreamResponseFactory: () => Response

const recordedUsages: Array<UsageTokens> = []
const recordedCopilotUsages: Array<CopilotUsageTokens | null | undefined> = []
const providerTokenUsageRecorder = (
  usage: UsageTokens,
  copilotUsage?: CopilotUsageTokens | null,
): void => {
  recordedUsages.push(usage)
  recordedCopilotUsages.push(copilotUsage)
}
let restoreTokenUsageRecorder = () => {}

await mock.module("@copilot-api/runtime/config", () => ({
  ...actualConfigModule,
  getProviderConfig: () => providerConfig,
}))

// Load routes after the config mock; static imports would initialize them first.
const { providerMessageRoutes } =
  await import("~/routes/provider/messages/route")
const { messageRoutes } = await import("~/routes/messages/route")

const { providerMessagesHandlerDependencies } =
  await import("~/routes/provider/messages/handler")

const originalFetch = globalThis.fetch
const fetchMock = mock((_input: string | URL | Request, _init?: RequestInit) =>
  Promise.resolve(upstreamResponseFactory()),
)

const createApp = () => {
  const app = new Hono()
  app.route("/:provider/v1/messages", providerMessageRoutes)
  return app
}

const createProviderConfig = (name = "openrouter"): ResolvedProviderConfig => ({
  apiKey: "provider-key",
  authType: "authorization",
  baseUrl: "https://openrouter.example/api",
  models: {
    "claude-sonnet-4": {},
  },
  name,
  type: "anthropic",
})

const createMessagesPayload = (overrides: Record<string, unknown> = {}) => ({
  max_tokens: 128,
  messages: [{ content: "hello", role: "user" }],
  model: "claude-sonnet-4",
  ...overrides,
})

const createThinkingResponse = () => ({
  content: [
    {
      thinking: "internal reasoning",
      type: "thinking",
    },
    {
      signature: "upstream-signature",
      thinking: "already signed reasoning",
      type: "thinking",
    },
    {
      text: "answer text",
      type: "text",
    },
  ],
  id: "msg_openrouter",
  model: "claude-sonnet-4",
  role: "assistant",
  stop_reason: "end_turn",
  stop_sequence: null,
  type: "message",
  usage: {
    input_tokens: 4,
    output_tokens: 3,
  },
})

const createThinkingStreamResponse = (
  signature?: string,
  cost?: number,
): Response => {
  const chunks: Array<string> = []
  const appendEvent = (event: string, data: unknown): void => {
    chunks.push(`event: ${event}`)
    chunks.push(
      `data: ${typeof data === "string" ? data : JSON.stringify(data)}`,
    )
    chunks.push("")
  }

  appendEvent("message_start", {
    message: {
      content: [],
      id: "msg_openrouter_stream",
      model: "claude-sonnet-4",
      role: "assistant",
      stop_reason: null,
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 4, output_tokens: 0 },
    },
    type: "message_start",
  })
  appendEvent("content_block_start", {
    content_block: { thinking: "", type: "thinking" },
    index: 0,
    type: "content_block_start",
  })
  appendEvent("content_block_delta", {
    delta: { thinking: "internal reasoning", type: "thinking_delta" },
    index: 0,
    type: "content_block_delta",
  })
  if (signature !== undefined) {
    appendEvent("content_block_delta", {
      delta: { signature, type: "signature_delta" },
      index: 0,
      type: "content_block_delta",
    })
  }
  appendEvent("content_block_stop", {
    index: 0,
    type: "content_block_stop",
  })
  appendEvent("content_block_start", {
    content_block: { text: "", type: "text" },
    index: 1,
    type: "content_block_start",
  })
  appendEvent("content_block_stop", {
    index: 1,
    type: "content_block_stop",
  })
  appendEvent("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    type: "message_delta",
    usage: { output_tokens: 3, ...(cost === undefined ? {} : { cost }) },
  })
  appendEvent("message_stop", { type: "message_stop" })
  appendEvent("message_stop", "[DONE]")

  return new Response(chunks.join("\n"), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

const createFailingResponsesStream = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new UpstreamStreamInactivityTimeoutError(25))
      },
    }),
    {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    },
  )

const parseStreamData = (text: string): Array<Record<string, unknown>> =>
  text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map(
      (line) =>
        JSON.parse(line.slice("data: ".length)) as Record<string, unknown>,
    )

beforeEach(() => {
  const recorder = spyOn(
    actualTokenUsageModule,
    "createProviderTokenUsageRecorder",
  ).mockImplementation(() => providerTokenUsageRecorder)
  restoreTokenUsageRecorder = () => recorder.mockRestore()
  providerConfig = createProviderConfig()
  recordedUsages.length = 0
  recordedCopilotUsages.length = 0
  upstreamResponseFactory = () =>
    new Response(JSON.stringify(createThinkingResponse()), {
      headers: { "content-type": "application/json" },
    })
  fetchMock.mockClear()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
    fetchMock as unknown as typeof fetch
})

afterEach(() => {
  restoreTokenUsageRecorder()
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
  providerConfig = null
})

describe("provider Messages Anthropic forwarding", () => {
  test("passes the safeguard pair to Anthropic's own endpoint", async () => {
    const beta = "dangerous-tool-use-2026-09-03"
    const safeguards = [
      { type: "dangerous_tool_use" },
      { type: "future_safeguard" },
      { type: "dangerous_tool_use" },
    ]
    const safeguard_results = [
      {
        type: "dangerous_tool_use",
        status: { type: "available", tool_uses: {} },
      },
    ]
    providerConfig = {
      ...createProviderConfig(),
      baseUrl: "https://api.anthropic.com",
    }
    upstreamResponseFactory = () =>
      Response.json({ ...createThinkingResponse(), safeguard_results })
    const response = await createApp().request("/openrouter/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-beta": beta },
      body: JSON.stringify(createMessagesPayload({ safeguards })),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toHaveProperty(
      "safeguard_results",
      safeguard_results,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe(beta)
    expect(init?.body).toContain(JSON.stringify(safeguards))
  })

  test.each([
    { name: "unknown", safeguards: [{ type: "future_safeguard" }] },
    {
      name: "duplicate",
      safeguards: [
        { type: "dangerous_tool_use" },
        { type: "dangerous_tool_use" },
      ],
    },
  ])(
    "omits $name safeguards when forwarding to non-native upstreams",
    async ({ safeguards }) => {
      const app = createApp()
      app.route("/v1/messages", messageRoutes)
      for (const [path, model] of [
        ["/v1/messages", "openrouter/claude-sonnet-4"],
        ["/openrouter/v1/messages", "claude-sonnet-4"],
      ]) {
        const response = await app.request(path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-beta": "dangerous-tool-use-2026-09-03",
          },
          body: JSON.stringify(createMessagesPayload({ model, safeguards })),
        })
        expect(response.status).toBe(200)
      }
      expect(fetchMock).toHaveBeenCalledTimes(2)
      for (const [, init] of fetchMock.mock.calls) {
        expect(init?.body).not.toContain("safeguards")
        expect(new Headers(init?.headers).get("anthropic-beta")).toBeNull()
      }
    },
  )

  test.each([
    { path: "/v1/messages", mode: "override" },
    { path: "/openrouter/v1/messages", mode: "override" },
    { path: "/openrouter/v1/messages", mode: "small" },
    { path: "/v1/messages", mode: "fallback" },
  ])(
    "routes the $mode safeguards reviewer for $path",
    async ({ path, mode }) => {
      const beta = "dangerous-tool-use-2026-09-03"
      const extraBeta = "interleaved-thinking-2025-05-14"
      const tool = {
        id: "toolu_read",
        type: "tool_use",
        name: "Read",
        input: { file_path: "src/main.ts" },
      }
      const reviewText = JSON.stringify({
        verdicts: [{ id: tool.id, outcome: "not_flagged" }],
      })
      const config = actualConfigModule.getConfig()
      const model = spyOn(actualConfigModule, "getConfig").mockReturnValue({
        ...config,
        claudeSafeguardsModel:
          mode === "override" ? "review-provider/org/reviewer" : undefined,
        modelMappings: {
          ...config.modelMappings,
          "review-provider/org/reviewer": "openrouter/mapped-reviewer",
        },
      })
      const small = spyOn(
        actualConfigModule,
        "getSmallModelForProvider",
      ).mockImplementation((provider) =>
        provider === "openrouter" ? "org/reviewer" : undefined,
      )
      const mapping = spyOn(
        actualConfigModule,
        "resolveMappedModelTargets",
      ).mockImplementation((id) =>
        id === "virtual-team" ?
          ["first-provider/main", "openrouter/claude-sonnet-4"]
        : [id],
      )
      const resolver = spyOn(
        providerMessagesHandlerDependencies,
        "resolveProviderConfig",
      ).mockImplementation((provider) =>
        Promise.resolve(
          provider === "review-provider" ?
            {
              ...createProviderConfig(provider),
              baseUrl: "https://reviewer.example/api",
            }
          : provider === "first-provider" ?
            {
              ...createProviderConfig(provider),
              baseUrl: "https://first.example/api",
            }
          : providerConfig,
        ),
      )
      if (mode === "fallback") {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
      }
      fetchMock
        .mockResolvedValueOnce(
          Response.json({
            ...createThinkingResponse(),
            content: [tool],
            stop_reason: "tool_use",
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            ...createThinkingResponse(),
            model: "org/reviewer",
            content: [{ type: "text", text: reviewText }],
          }),
        )
      const app = createApp()
      app.route("/v1/messages", messageRoutes)
      try {
        const response = await app.request(path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-beta": [beta, extraBeta].join(","),
          },
          body: JSON.stringify(
            createMessagesPayload({
              model:
                mode === "fallback" ? "virtual-team"
                : path === "/v1/messages" ? "openrouter/claude-sonnet-4"
                : "claude-sonnet-4",
              safeguards: [
                {
                  type: "dangerous_tool_use",
                  classifier_context: {
                    v: 1,
                    permission_mode: "auto",
                    live_cwd: "/work",
                    rules: { allow: [], ask: [], deny: [] },
                    trusted_directories: {
                      primary: { path: "/work", resolved: ["/work"] },
                      additional: [],
                      network: [],
                      block_reads_outside_working_directories: false,
                    },
                  },
                },
              ],
            }),
          ),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toHaveProperty("safeguard_results", [
          {
            type: "dangerous_tool_use",
            status: {
              type: "available",
              tool_uses: {
                [tool.id]: { type: "evaluated", outcome: "not_flagged" },
              },
            },
          },
        ])
        const first = mode === "fallback" ? 1 : 0
        expect(fetchMock).toHaveBeenCalledTimes(first + 2)
        if (first) {
          expect(fetchMock.mock.calls[0][0]).toBe(
            "https://first.example/api/v1/messages",
          )
        }
        const [mainUrl, main] = fetchMock.mock.calls[first]
        const [reviewUrl, review] = fetchMock.mock.calls[first + 1]
        expect(mainUrl).toBe("https://openrouter.example/api/v1/messages")
        expect(reviewUrl).toBe(
          mode === "override" ?
            "https://reviewer.example/api/v1/messages"
          : mainUrl,
        )
        if (mode === "override") expect(small).not.toHaveBeenCalled()
        else expect(small.mock.calls).toEqual([["openrouter"]])
        expect(main?.body).not.toContain("safeguards")
        expect(new Headers(main?.headers).get("anthropic-beta")).toBe(extraBeta)
        expect(JSON.parse(review?.body as string)).toMatchObject({
          model: "org/reviewer",
          output_config: {
            effort: "low",
            format: {
              type: "json_schema",
              schema: { title: "safeguards_verdicts" },
            },
          },
        })
        expect(new Headers(review?.headers).get("anthropic-beta")).toBeNull()
      } finally {
        mapping.mockRestore()
        small.mockRestore()
        resolver.mockRestore()
        model.mockRestore()
      }
    },
  )

  test.each(["anthropic", "openai-compatible", "openai-responses"] as const)(
    "forces low effort for Claude without tools through a %s provider",
    async (type) => {
      providerConfig = { ...createProviderConfig(), type }
      if (type === "openai-compatible") {
        upstreamResponseFactory = () =>
          Response.json({
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 0,
            model: "claude-sonnet-4",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                logprobs: null,
                finish_reason: "stop",
              },
            ],
          } satisfies ChatCompletionResponse)
      } else if (type === "openai-responses") {
        upstreamResponseFactory = () =>
          Response.json({
            id: "resp-test",
            object: "response",
            created_at: 0,
            model: "claude-sonnet-4",
            output: [],
            output_text: "",
            status: "completed",
            error: null,
            incomplete_details: null,
            instructions: null,
            metadata: null,
            parallel_tool_calls: false,
            temperature: null,
            tool_choice: "auto",
            tools: [],
            top_p: null,
          } satisfies ResponsesResult)
      }
      const response = await createApp().request("/openrouter/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Claude-Code/2.1.258",
        },
        body: JSON.stringify(
          createMessagesPayload({
            tools: [],
            output_config: { effort: "max" },
          }),
        ),
      })

      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const body = fetchMock.mock.calls[0][1]?.body
      expect(typeof body).toBe("string")
      const forwardedPayload: unknown = JSON.parse(body as string)
      expect(forwardedPayload).toMatchObject(
        type === "anthropic" ? { output_config: { effort: "low" } }
        : type === "openai-compatible" ? { reasoning_effort: "low" }
        : { reasoning: { effort: "low" } },
      )
    },
  )

  test.each([
    {
      userAgent: "claude-cli/2.1.258",
      tools: [{ name: "lookup", input_schema: { type: "object" } }],
    },
    { userAgent: "curl/8.0", tools: [] },
  ])(
    "preserves max effort for provider requests with $userAgent and tools $tools",
    async ({ userAgent, tools }) => {
      const response = await createApp().request("/openrouter/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
        },
        body: JSON.stringify(
          createMessagesPayload({
            tools,
            output_config: { effort: "max" },
          }),
        ),
      })

      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const body = fetchMock.mock.calls[0][1]?.body
      expect(typeof body).toBe("string")
      const forwardedPayload = JSON.parse(
        body as string,
      ) as AnthropicMessagesPayload
      expect(forwardedPayload.output_config?.effort).toBe("max")
    },
  )

  test.each([
    { provider: "openrouter", model: "claude-sonnet-4" },
    { provider: "anthropic", model: "claude-sonnet-4" },
    { provider: "openrouter", model: "anthropic/claude-sonnet-4" },
    { provider: "openrouter", model: "vendor-claude-sonnet-4" },
  ])(
    "forwards a user continuation after a trailing Claude assistant message: %j",
    async ({ provider, model }) => {
      providerConfig = {
        ...createProviderConfig(provider),
        models: { [model]: {} },
      }
      const messages: AnthropicMessagesPayload["messages"] = [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: [{ type: "text", text: "partial answer" }],
        },
      ]
      const response = await createApp().request(`/${provider}/v1/messages`, {
        body: JSON.stringify(createMessagesPayload({ model, messages })),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const body = fetchMock.mock.calls[0][1]?.body
      if (typeof body !== "string") throw new Error("Expected a JSON body")
      const forwarded = JSON.parse(body) as AnthropicMessagesPayload
      expect(forwarded.model).toBe(model)
      expect(forwarded.messages).toEqual([
        ...messages,
        {
          role: "user",
          content: [{ type: "text", text: "Please continue." }],
        },
      ])
    },
  )

  test("preserves trailing assistant messages for non-Claude provider models", async () => {
    providerConfig = {
      ...createProviderConfig(),
      models: { "gpt-5.4": { type: "anthropic" } },
    }
    const messages: AnthropicMessagesPayload["messages"] = [
      { role: "assistant", content: "partial answer" },
    ]
    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(
        createMessagesPayload({ model: "gpt-5.4", messages }),
      ),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = fetchMock.mock.calls[0][1]?.body
    if (typeof body !== "string") throw new Error("Expected a JSON body")
    const forwarded = JSON.parse(body) as AnthropicMessagesPayload
    expect(forwarded.messages).toEqual(messages)
  })

  test("adds an empty thinking signature for OpenRouter JSON responses", async () => {
    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload()),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const json = (await response.json()) as {
      content: Array<Record<string, unknown>>
    }
    expect(json.content).toEqual([
      {
        signature: "",
        thinking: "internal reasoning",
        type: "thinking",
      },
      {
        signature: "upstream-signature",
        thinking: "already signed reasoning",
        type: "thinking",
      },
      {
        text: "answer text",
        type: "text",
      },
    ])
  })

  test("adds an empty signature_delta before an unsigned thinking block stops", async () => {
    upstreamResponseFactory = () => createThinkingStreamResponse()

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const events = parseStreamData(await response.text())
    const signatureIndex = events.findIndex(
      (event) =>
        event.type === "content_block_delta"
        && (event.delta as { type?: string } | undefined)?.type
          === "signature_delta",
    )
    const stopIndex = events.findIndex(
      (event) => event.type === "content_block_stop",
    )

    expect(signatureIndex).toBeGreaterThan(-1)
    expect(signatureIndex).toBeLessThan(stopIndex)
    expect(events[signatureIndex]).toEqual({
      delta: { signature: "", type: "signature_delta" },
      index: 0,
      type: "content_block_delta",
    })
  })

  test("preserves an existing OpenRouter streaming signature", async () => {
    upstreamResponseFactory = () => createThinkingStreamResponse("signed")

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const events = parseStreamData(await response.text())
    const signatureEvents = events.filter(
      (event) =>
        event.type === "content_block_delta"
        && (event.delta as { type?: string } | undefined)?.type
          === "signature_delta",
    )
    expect(signatureEvents).toEqual([
      {
        delta: { signature: "signed", type: "signature_delta" },
        index: 0,
        type: "content_block_delta",
      },
    ])
  })

  test("records the cost reported in an OpenRouter message delta", async () => {
    const cost = 0.0002928408
    upstreamResponseFactory = () =>
      createThinkingStreamResponse(undefined, cost)

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    await response.text()

    expect(recordedUsages).toHaveLength(1)
    expect(recordedUsages[0]).toMatchObject({
      cost,
      input_tokens: 4,
      output_tokens: 3,
    })
  })

  test("emits an Anthropic error event when the stream ends without message_stop", async () => {
    upstreamResponseFactory = () => {
      const chunks: Array<string> = []
      const appendEvent = (event: string, data: unknown): void => {
        chunks.push(`event: ${event}`)
        chunks.push(
          `data: ${typeof data === "string" ? data : JSON.stringify(data)}`,
        )
        chunks.push("")
      }
      appendEvent("message_start", {
        message: {
          content: [],
          id: "msg_cut",
          model: "claude-sonnet-4",
          role: "assistant",
          stop_reason: null,
          stop_sequence: null,
          type: "message",
          usage: { input_tokens: 4, output_tokens: 0 },
        },
        type: "message_start",
      })
      appendEvent("content_block_delta", {
        delta: { text: "partial", type: "text_delta" },
        index: 0,
        type: "content_block_delta",
      })
      // The upstream connection drops here: no message_stop, no [DONE].
      return new Response(chunks.join("\n"), {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })
    }

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const events = parseStreamData(await response.text())
    const eventTypes = events.map((event) => event.type)

    expect(eventTypes).toContain("message_start")
    expect(eventTypes).not.toContain("message_stop")
    expect(events.at(-1)).toEqual({
      error: {
        message:
          "An unexpected error occurred during streaming, retry your request.",
        type: "api_error",
      },
      type: "error",
    })
  })

  test("emits an Anthropic error event when the upstream connection fails", async () => {
    upstreamResponseFactory = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("upstream connection reset"))
          },
        }),
        {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        },
      )

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(parseStreamData(await response.text())).toEqual([
      {
        error: {
          message:
            "An unexpected error occurred during streaming, retry your request.",
          type: "api_error",
        },
        type: "error",
      },
    ])
  })

  test("forwards an upstream error event without appending another", async () => {
    const upstreamError = {
      error: { message: "overloaded", type: "overloaded_error" },
      type: "error",
    }
    upstreamResponseFactory = () =>
      new Response(`event: error\ndata: ${JSON.stringify(upstreamError)}\n\n`, {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(parseStreamData(await response.text())).toEqual([upstreamError])
  })

  test("does not append an error event after a normal completion", async () => {
    upstreamResponseFactory = () => createThinkingStreamResponse("signed")

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const eventTypes = parseStreamData(await response.text()).map(
      (event) => event.type,
    )

    expect(eventTypes).toContain("message_stop")
    expect(eventTypes).not.toContain("error")
  })
})

describe("provider Messages OpenAI-compatible failures", () => {
  const chunkMetadata = {
    id: "chatcmpl-provider-failure",
    object: "chat.completion.chunk",
    created: 0,
    model: "claude-sonnet-4",
  }
  const upstreamError = {
    message:
      "Model capacity exhausted; authorization: Bearer sk-provider-secret; request_body: private",
    code: "provider_overloaded",
    type: "overloaded_error",
  }
  const expectedError = {
    type: "error",
    error: {
      type: "api_error",
      message: "Model capacity exhausted",
      code: "provider_overloaded",
    },
  }
  const failureUsage = {
    prompt_tokens: 5,
    completion_tokens: 2,
    total_tokens: 7,
  }
  const finalUsage = {
    prompt_tokens: 11,
    completion_tokens: 7,
    total_tokens: 18,
    prompt_tokens_details: {
      cached_tokens: 3,
      cache_creation_input_tokens: 2,
    },
  }
  const finalCopilotUsage: CopilotUsageTokens = { total_nano_aiu: 9000 }
  const expectedRecordedUsage: UsageTokens = {
    cache_creation_input_tokens: 2,
    cache_read_input_tokens: 3,
    input_tokens: 6,
    output_tokens: 7,
    total_tokens: 18,
  }

  beforeEach(() => {
    providerConfig = { ...createProviderConfig(), type: "openai-compatible" }
  })

  test.each([
    {
      name: "finish_reason:error retaining its text delta",
      delta: { content: "partial answer" },
      failure: {
        ...chunkMetadata,
        choices: [
          {
            index: 0,
            delta: { content: "last fragment" },
            finish_reason: "error",
          },
        ],
        copilot_errors: [upstreamError],
      },
      failureEvent: "message",
      finishFirst: false,
      expectedBlock: { type: "text", text: "" },
      expectedDeltas: [
        { type: "text_delta", text: "partial answer" },
        { type: "text_delta", text: "last fragment" },
      ],
    },
    {
      name: "SSE error after tool content",
      delta: {
        tool_calls: [
          {
            index: 0,
            id: "call_weather",
            type: "function",
            function: { name: "weather", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      failure: upstreamError,
      failureEvent: "error",
      finishFirst: false,
      expectedBlock: {
        type: "tool_use",
        id: "call_weather",
        name: "weather",
        input: {},
      },
      expectedDeltas: [
        { type: "input_json_delta", partial_json: '{"city":"Paris"}' },
      ],
    },
    {
      name: "top-level error after a finish with usage",
      delta: { content: "partial answer" },
      failure: { error: upstreamError },
      failureEvent: "message",
      finishFirst: true,
      expectedBlock: { type: "text", text: "" },
      expectedDeltas: [{ type: "text_delta", text: "partial answer" }],
    },
  ])(
    "emits one error and final usage for $name",
    async ({
      delta,
      failure,
      failureEvent,
      finishFirst,
      expectedBlock,
      expectedDeltas,
    }) => {
      const frames = [
        `data: ${JSON.stringify({
          ...chunkMetadata,
          choices: [{ index: 0, delta, finish_reason: null }],
        })}`,
        ...(finishFirst ?
          [
            `data: ${JSON.stringify({
              ...chunkMetadata,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: failureUsage,
            })}`,
          ]
        : []),
        `event: ${failureEvent}\ndata: ${JSON.stringify({
          ...failure,
          usage: failureUsage,
          copilot_usage: { total_nano_aiu: 1000 },
        })}`,
        `data: ${JSON.stringify({
          ...chunkMetadata,
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
          copilot_usage: { total_nano_aiu: 2000 },
        })}`,
        "data: [DONE]",
        `data: ${JSON.stringify({
          ...chunkMetadata,
          choices: [],
          usage: finalUsage,
          copilot_usage: finalCopilotUsage,
        })}`,
      ]
      upstreamResponseFactory = () =>
        new Response(`${frames.join("\n\n")}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })

      const response = await createApp().request("/openrouter/v1/messages", {
        body: JSON.stringify(createMessagesPayload({ stream: true })),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      const events = parseStreamData(await response.text())
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(
        events.filter((event) => event.type === "message_start"),
      ).toHaveLength(1)
      expect(events.filter((event) => event.type === "error")).toEqual([
        expectedError,
      ])
      expect(events.at(-1)).toEqual(expectedError)
      expect(events.map((event) => event.type)).not.toContain("message_stop")
      const blockStarts = events.filter(
        (event) => event.type === "content_block_start",
      )
      expect(blockStarts.map((event) => event.index)).toEqual([0])
      expect(blockStarts[0]?.content_block).toEqual(expectedBlock)
      expect(
        events
          .filter((event) => event.type === "content_block_delta")
          .map((event) => event.delta),
      ).toEqual([...expectedDeltas])
      expect(
        events
          .filter((event) => event.type === "content_block_stop")
          .map((event) => event.index),
      ).toEqual([0])
      expect(events.filter((event) => event.type === "message_delta")).toEqual([
        {
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: {
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
            input_tokens: 6,
            output_tokens: 7,
          },
          copilot_usage: finalCopilotUsage,
        },
      ])
      const usageIndex = events.findIndex(
        (event) => event.type === "message_delta",
      )
      expect(
        events.findIndex((event) => event.type === "content_block_stop"),
      ).toBeLessThan(usageIndex)
      expect(usageIndex).toBeLessThan(
        events.findIndex((event) => event.type === "error"),
      )
      expect(recordedUsages).toEqual([expectedRecordedUsage])
      expect(recordedCopilotUsages).toEqual([finalCopilotUsage])
    },
  )

  test("emits only error before message_start while recording drained usage", async () => {
    const frames = [
      {
        error: upstreamError,
        usage: failureUsage,
        copilot_usage: { total_nano_aiu: 1000 },
      },
      { ...chunkMetadata, choices: [], usage: finalUsage },
      "[DONE]",
      { ...chunkMetadata, choices: [], copilot_usage: finalCopilotUsage },
    ]
    upstreamResponseFactory = () =>
      new Response(
        frames
          .map(
            (frame) =>
              `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`,
          )
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      )

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(parseStreamData(await response.text())).toEqual([expectedError])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(recordedUsages).toEqual([expectedRecordedUsage])
    expect(recordedCopilotUsages).toEqual([finalCopilotUsage])
  })

  test.each([
    {
      name: "finish_reason:error",
      body: {
        ...chunkMetadata,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "partial answer" },
            finish_reason: "error",
            logprobs: null,
          },
        ],
        copilot_errors: [upstreamError],
      },
    },
    { name: "top-level error without choices", body: { error: upstreamError } },
  ])("returns Anthropic 502 with quota headers for $name", async ({ body }) => {
    upstreamResponseFactory = () =>
      Response.json(
        { ...body, usage: finalUsage, copilot_usage: finalCopilotUsage },
        {
          headers: {
            "x-ratelimit-remaining-tokens": "17",
            "retry-after": "3",
            "x-request-id": "provider-failure",
          },
        },
      )

    const response = await createApp().request("/openrouter/v1/messages", {
      body: JSON.stringify(createMessagesPayload()),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual(expectedError)
    expect(response.headers.get("x-ratelimit-remaining-tokens")).toBe("17")
    expect(response.headers.get("retry-after")).toBe("3")
    expect(response.headers.get("x-request-id")).toBe("provider-failure")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(recordedUsages).toEqual([expectedRecordedUsage])
    expect(recordedCopilotUsages).toEqual([finalCopilotUsage])
  })
})

describe("provider Messages Responses forwarding", () => {
  test.each([false, true])(
    "translates native ToolSearch through the Responses provider with stream=%s",
    async (stream) => {
      providerConfig = {
        ...createProviderConfig("responses"),
        type: "openai-responses",
        models: { "gpt-6.1-sol": {} },
      }
      const args = { query: "select:mcp__probe__get_issue", max_results: 5 }
      const call = {
        type: "tool_search_call" as const,
        call_id: "call-native-provider",
        arguments: args,
      }
      const result = {
        id: "resp-native",
        object: "response",
        created_at: 0,
        model: "gpt-6.1-sol",
        output: [call],
        output_text: "",
        status: "completed",
        error: null,
        incomplete_details: null,
        instructions: null,
        metadata: null,
        parallel_tool_calls: false,
        temperature: null,
        tool_choice: "auto",
        tools: [],
        top_p: null,
      } satisfies ResponsesResult
      upstreamResponseFactory = () => {
        if (!stream) return Response.json(result)
        const events = [
          {
            type: "response.created",
            response: { ...result, status: "in_progress" },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...call, arguments: {} },
          },
          { type: "response.output_item.done", output_index: 0, item: call },
          { type: "response.completed", response: result },
        ]
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "content-type": "text/event-stream" },
          },
        )
      }
      const response = await createApp().request("/responses/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          createMessagesPayload({
            model: "gpt-6.1-sol",
            stream,
            tools: [
              {
                name: "ToolSearch",
                input_schema: {
                  type: "object",
                  properties: {
                    query: { type: "string" },
                    max_results: { type: "number" },
                  },
                },
              },
              {
                name: "DeferredToolPlaceholder",
                defer_loading: true,
                input_schema: { type: "object" },
              },
            ],
          }),
        ),
      })
      expect(response.status).toBe(200)
      const body = fetchMock.mock.calls[0][1]?.body
      if (typeof body !== "string") throw new Error("Expected a JSON body")
      const forwarded = JSON.parse(body) as ResponsesPayload
      expect(forwarded.tools).toHaveLength(1)
      expect(forwarded.tools?.[0]).toMatchObject({
        type: "tool_search",
        execution: "client",
      })
      if (!stream) {
        expect(await response.json()).toMatchObject({
          content: [
            {
              type: "tool_use",
              id: call.call_id,
              name: "ToolSearch",
              input: args,
            },
          ],
        })
      } else {
        const events = parseStreamData(await response.text())
        expect(
          events.find((event) => event.type === "content_block_start"),
        ).toMatchObject({
          type: "content_block_start",
          content_block: {
            type: "tool_use",
            id: call.call_id,
            name: "ToolSearch",
            input: {},
          },
        })
        expect(
          events.find((event) => event.type === "content_block_delta"),
        ).toMatchObject({
          type: "content_block_delta",
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify(args),
          },
        })
        expect(events.at(-1)?.type).toBe("message_stop")
      }
    },
  )

  test("preserves PDF data when xAI Messages requests use the Responses adapter", async () => {
    providerConfig = {
      ...createProviderConfig("xai"),
      type: "openai-responses",
      models: {},
    }
    upstreamResponseFactory = () =>
      Response.json({
        id: "resp-pdf-test",
        object: "response",
        created_at: 0,
        model: "grok-4.7",
        output: [],
        output_text: "",
        status: "completed",
        error: null,
        incomplete_details: null,
        instructions: null,
        metadata: null,
        parallel_tool_calls: false,
        temperature: null,
        tool_choice: "auto",
        tools: [],
        top_p: null,
      } satisfies ResponsesResult)
    const payload: AnthropicMessagesPayload = {
      model: "grok-4.7",
      max_tokens: 128,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: "pdf-data",
              },
              title: "report.pdf",
            },
          ],
        },
      ],
    }
    const response = await createApp().request("/xai/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = fetchMock.mock.calls[0][1]?.body
    if (typeof body !== "string") throw new Error("Expected a JSON body")
    const forwarded = JSON.parse(body) as ResponsesPayload
    expect(forwarded.input).toContainEqual({
      type: "message",
      role: "user",
      content: [
        {
          type: "input_file",
          file_data: "data:application/pdf;base64,pdf-data",
          filename: "report.pdf",
        },
      ],
    })
  })

  test("emits an Anthropic error event and records usage when the upstream stream fails", async () => {
    providerConfig = {
      ...createProviderConfig("responses"),
      type: "openai-responses",
    }
    upstreamResponseFactory = createFailingResponsesStream

    const response = await createApp().request("/responses/v1/messages", {
      body: JSON.stringify(createMessagesPayload({ stream: true })),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(parseStreamData(await response.text())).toEqual([
      {
        error: {
          message: "Upstream stream was inactive for 25ms",
          type: "api_error",
        },
        type: "error",
      },
    ])
    expect(recordedUsages).toEqual([{}])
  })
})

describe("provider Messages per-model type override auth", () => {
  const originalResolveProviderConfig =
    providerMessagesHandlerDependencies.resolveProviderConfig

  afterEach(() => {
    providerMessagesHandlerDependencies.resolveProviderConfig =
      originalResolveProviderConfig
  })

  const stubResolvedConfig = (config: ResolvedProviderConfig): void => {
    providerMessagesHandlerDependencies.resolveProviderConfig = () =>
      Promise.resolve(config)
  }

  const lastUpstreamHeaders = (): Record<string, string> => {
    const lastCall = fetchMock.mock.calls.at(-1) as unknown as [
      unknown,
      { headers: Record<string, string> },
    ]
    return lastCall[1].headers
  }

  test("preserves azure-entra auth when a model overrides the provider type", async () => {
    stubResolvedConfig({
      apiKey: "entra-access-token",
      authType: "azure-entra",
      baseUrl: "https://foundry.example/openai",
      models: { "claude-sonnet-4": { type: "anthropic" } },
      name: "foundry",
      type: "openai-compatible",
    })

    const response = await createApp().request("/foundry/v1/messages", {
      body: JSON.stringify(createMessagesPayload()),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const headers = lastUpstreamHeaders()
    expect(headers.authorization).toBe("Bearer entra-access-token")
    expect(headers["x-api-key"]).toBeUndefined()
  })

  test("falls back to the override type default for regular auth types", async () => {
    stubResolvedConfig({
      apiKey: "provider-key",
      authType: "authorization",
      baseUrl: "https://mixed.example",
      models: { "claude-sonnet-4": { type: "anthropic" } },
      name: "mixed",
      type: "openai-compatible",
    })

    const response = await createApp().request("/mixed/v1/messages", {
      body: JSON.stringify(createMessagesPayload()),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const headers = lastUpstreamHeaders()
    expect(headers["x-api-key"]).toBe("provider-key")
    expect(headers.authorization).toBeUndefined()
  })

  test.each([
    {
      userAgent: "claude-cli/2.1.258 (external, sdk-cli)",
      expectedBlocks: ["text"],
    },
    {
      userAgent: "claude-cli/2.1.258 (external, cli)",
      expectedBlocks: ["text", "thinking"],
    },
    {
      userAgent: "vscode_claude_code/2.1.258 (external, sdk-ts)",
      expectedBlocks: ["text", "thinking"],
    },
  ])(
    "openai-compatible stream emits $expectedBlocks for user-agent $userAgent",
    async ({ userAgent, expectedBlocks }) => {
      stubResolvedConfig({
        apiKey: "provider-key",
        authType: "authorization",
        baseUrl: "https://compat.example/v1",
        name: "compat",
        type: "openai-compatible",
      })
      upstreamResponseFactory = () => {
        const chunks = [
          {
            id: "cmpl-compat-gemini",
            object: "chat.completion.chunk",
            created: 0,
            model: "gemini-4-argon",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Pong!" },
                finish_reason: null,
                logprobs: null,
              },
            ],
          },
          {
            id: "cmpl-compat-gemini",
            object: "chat.completion.chunk",
            created: 0,
            model: "gemini-4-argon",
            choices: [
              {
                index: 0,
                delta: {
                  content: null,
                  reasoning_opaque: "gemini-signature",
                },
                finish_reason: "stop",
                logprobs: null,
              },
            ],
          },
        ]
        return new Response(
          `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
          {
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          },
        )
      }

      const response = await createApp().request("/compat/v1/messages", {
        body: JSON.stringify(
          createMessagesPayload({ model: "gemini-4-argon", stream: true }),
        ),
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      const events = parseStreamData(await response.text())
      const blockTypes = events
        .filter((event) => event.type === "content_block_start")
        .map(
          (event) =>
            (event as { content_block?: { type?: string } }).content_block
              ?.type,
        )
      expect<ReadonlyArray<string | undefined>>(blockTypes).toEqual(
        expectedBlocks,
      )
      expect(events.at(-1)).toEqual({ type: "message_stop" })
    },
  )
})

describe("provider Messages Responses early-error header forwarding", () => {
  test("merges sourceHeaders and error headers without polluting Hono context on early websocket error", async () => {
    const { streamResponsesProviderMessages } =
      await import("~/routes/provider/messages/handlers/openai-responses")
    const config: ResolvedProviderConfig = {
      ...createProviderConfig("codex"),
      authType: "oauth2",
      type: "openai-responses",
    }
    let contextHasSourceHeaderAfterCall = false
    const app = new Hono()
    app.post("/test", async (c) => {
      const errorStream = (async function* () {
        await Promise.resolve()
        yield {
          event: "error",
          data: JSON.stringify({
            type: "error",
            status_code: 429,
            message: "rate limited",
            headers: {
              "retry-after": "12",
              "x-ratelimit-remaining-requests": "0",
            },
          }),
        }
      })()
      const response = await streamResponsesProviderMessages({
        c,
        modelConfig: undefined,
        payload: createMessagesPayload({
          model: "gpt-5.4",
          stream: true,
        }) as AnthropicMessagesPayload,
        peekEarlyWebSocketError: true,
        pricingCurrency: undefined,
        provider: "codex",
        providerConfig: config,
        sourceHeaders: new Headers({
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "50",
        }),
        upstreamResponse: errorStream,
      })
      contextHasSourceHeaderAfterCall = c.res.headers.has(
        "x-ratelimit-limit-requests",
      )
      return response
    })

    const res = await app.request("/test", { method: "POST" })
    expect(res.status).toBe(429)
    expect(contextHasSourceHeaderAfterCall).toBe(false)
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(res.headers.get("x-ratelimit-limit-requests")).toBe("100")
    expect(res.headers.get("x-ratelimit-remaining-requests")).toBe("0")
    expect(res.headers.get("retry-after")).toBe("12")
    expect(await res.json()).toEqual({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "rate limited",
      },
    })
  })

  test("forwards sourceHeaders on successful streamResponsesProviderMessages SSE response", async () => {
    const { streamResponsesProviderMessages } =
      await import("~/routes/provider/messages/handlers/openai-responses")
    const config: ResolvedProviderConfig = {
      ...createProviderConfig("codex"),
      authType: "oauth2",
      type: "openai-responses",
    }
    const app = new Hono()
    app.post("/test", async (c) => {
      const okStream = (async function* () {
        await Promise.resolve()
        yield {
          event: "response.completed",
          data: JSON.stringify({
            type: "response.completed",
            sequence_number: 1,
            response: {
              id: "resp-ok",
              object: "response",
              created_at: 0,
              model: "gpt-5.4",
              output: [
                {
                  id: "msg-1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    { type: "output_text", text: "ok", annotations: [] },
                  ],
                },
              ],
              output_text: "ok",
              status: "completed",
              error: null,
              incomplete_details: null,
              instructions: null,
              metadata: null,
              parallel_tool_calls: false,
              temperature: null,
              tool_choice: "auto",
              tools: [],
              top_p: null,
              usage: null,
            } satisfies ResponsesResult,
          }),
        }
      })()
      return await streamResponsesProviderMessages({
        c,
        modelConfig: undefined,
        payload: createMessagesPayload({
          model: "gpt-5.4",
          stream: true,
        }) as AnthropicMessagesPayload,
        peekEarlyWebSocketError: true,
        pricingCurrency: undefined,
        provider: "codex",
        providerConfig: config,
        sourceHeaders: new Headers({
          "x-ratelimit-remaining-requests": "77",
        }),
        upstreamResponse: okStream,
      })
    })

    const res = await app.request("/test", { method: "POST" })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    expect(res.headers.get("x-ratelimit-remaining-requests")).toBe("77")
    expect(await res.text()).toContain("message_stop")
  })
})

describe("provider Messages Responses stream lifecycle cleanup", () => {
  const readStreamToEnd = async (response: Response): Promise<string> => {
    const reader = response.body!.getReader() as WebStreamReader<Uint8Array>
    const decoder = new TextDecoder()
    let text = ""
    while (true) {
      const result = await reader.read()
      if (result.done) break
      text += decoder.decode(result.value, { stream: true })
    }
    text += decoder.decode()
    return text
  }

  test("closes SSE stream and records usage on normal completion", async () => {
    const { streamResponsesProviderMessages } =
      await import("~/routes/provider/messages/handlers/openai-responses")
    const config: ResolvedProviderConfig = {
      ...createProviderConfig("codex"),
      authType: "oauth2",
      type: "openai-responses",
    }
    const app = new Hono()
    app.post("/test", async (c) => {
      const okStream = (async function* () {
        await Promise.resolve()
        yield {
          event: "response.output_text.delta",
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "hello",
            item_id: "msg-1",
            output_index: 0,
            content_index: 0,
            sequence_number: 1,
          }),
        }
        yield {
          event: "response.completed",
          data: JSON.stringify({
            type: "response.completed",
            sequence_number: 2,
            response: {
              id: "resp-done",
              object: "response",
              created_at: 0,
              model: "gpt-5.4",
              output: [
                {
                  id: "msg-1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [
                    { type: "output_text", text: "hello", annotations: [] },
                  ],
                },
              ],
              output_text: "hello",
              status: "completed",
              error: null,
              incomplete_details: null,
              instructions: null,
              metadata: null,
              parallel_tool_calls: false,
              temperature: null,
              tool_choice: "auto",
              tools: [],
              top_p: null,
              usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
            } satisfies ResponsesResult,
          }),
        }
      })()
      return await streamResponsesProviderMessages({
        c,
        modelConfig: undefined,
        payload: createMessagesPayload({
          model: "gpt-5.4",
          stream: true,
        }) as AnthropicMessagesPayload,
        pricingCurrency: undefined,
        provider: "codex",
        providerConfig: config,
        upstreamResponse: okStream,
      })
    })

    const res = await app.request("/test", { method: "POST" })
    const text = await readStreamToEnd(res)
    const events = parseStreamData(text)
    expect(events.at(-1)).toEqual({ type: "message_stop" })
    expect(recordedUsages).toHaveLength(1)
    expect(recordedUsages[0]).toMatchObject({
      input_tokens: 12,
      output_tokens: 5,
    })
  })

  test("emits error event, closes stream, and records usage when upstream stream throws mid-flight", async () => {
    const { streamResponsesProviderMessages } =
      await import("~/routes/provider/messages/handlers/openai-responses")
    const config: ResolvedProviderConfig = {
      ...createProviderConfig("codex"),
      authType: "oauth2",
      type: "openai-responses",
    }
    const app = new Hono()
    app.post("/test", async (c) => {
      const brokenStream = (async function* () {
        await Promise.resolve()
        yield {
          event: "response.output_text.delta",
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "partial",
            item_id: "msg-1",
            output_index: 0,
            content_index: 0,
            sequence_number: 1,
          }),
        }
        throw new Error("upstream socket reset")
      })()
      return await streamResponsesProviderMessages({
        c,
        modelConfig: undefined,
        payload: createMessagesPayload({
          model: "gpt-5.4",
          stream: true,
        }) as AnthropicMessagesPayload,
        pricingCurrency: undefined,
        provider: "codex",
        providerConfig: config,
        upstreamResponse: brokenStream,
      })
    })

    const res = await app.request("/test", { method: "POST" })
    const text = await readStreamToEnd(res)
    const events = parseStreamData(text)
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { message: "upstream socket reset" },
    })
    expect(recordedUsages).toHaveLength(1)
  })

  test("emits terminal error event, closes stream, and records usage on premature EOF without completion", async () => {
    const { streamResponsesProviderMessages } =
      await import("~/routes/provider/messages/handlers/openai-responses")
    const config: ResolvedProviderConfig = {
      ...createProviderConfig("codex"),
      authType: "oauth2",
      type: "openai-responses",
    }
    const app = new Hono()
    app.post("/test", async (c) => {
      const truncatedStream = (async function* () {
        await Promise.resolve()
        yield {
          event: "response.output_text.delta",
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "half",
            item_id: "msg-1",
            output_index: 0,
            content_index: 0,
            sequence_number: 1,
          }),
        }
      })()
      return await streamResponsesProviderMessages({
        c,
        modelConfig: undefined,
        payload: createMessagesPayload({
          model: "gpt-5.4",
          stream: true,
        }) as AnthropicMessagesPayload,
        pricingCurrency: undefined,
        provider: "codex",
        providerConfig: config,
        upstreamResponse: truncatedStream,
      })
    })

    const res = await app.request("/test", { method: "POST" })
    const text = await readStreamToEnd(res)
    const events = parseStreamData(text)
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: {
        message:
          "codex stream ended without a completion event, retry your request.",
      },
    })
    expect(recordedUsages).toHaveLength(1)
  })

  test("closes stream and records usage without synthetic error event on client abort", async () => {
    const { streamResponsesProviderMessages } =
      await import("~/routes/provider/messages/handlers/openai-responses")
    const config: ResolvedProviderConfig = {
      ...createProviderConfig("codex"),
      authType: "oauth2",
      type: "openai-responses",
    }
    const abortController = new AbortController()
    let upstreamAborted = false
    let resolveUpstreamReady!: () => void
    const upstreamReady = new Promise<void>((resolve) => {
      resolveUpstreamReady = resolve
    })
    const app = new Hono()
    app.post("/test", async (c) => {
      const cancellableStream = (async function* () {
        await Promise.resolve()
        yield {
          event: "response.created",
          data: JSON.stringify({
            type: "response.created",
            sequence_number: 0,
            response: {
              id: "resp-abort",
              object: "response",
              created_at: 0,
              model: "gpt-5.4",
              output: [],
              output_text: "",
              status: "in_progress",
              error: null,
              incomplete_details: null,
              instructions: null,
              metadata: null,
              parallel_tool_calls: false,
              temperature: null,
              tool_choice: "auto",
              tools: [],
              top_p: null,
              usage: null,
            } satisfies ResponsesResult,
          }),
        }
        yield {
          event: "response.output_text.delta",
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "first",
            item_id: "msg-1",
            output_index: 0,
            content_index: 0,
            sequence_number: 1,
          }),
        }
        await new Promise<void>((resolve) => {
          const onAbort = (): void => {
            upstreamAborted = true
            resolve()
          }
          if (c.req.raw.signal.aborted) {
            onAbort()
            resolveUpstreamReady()
            return
          }
          c.req.raw.signal.addEventListener("abort", onAbort, { once: true })
          resolveUpstreamReady()
        })
      })()
      return await streamResponsesProviderMessages({
        c,
        modelConfig: undefined,
        payload: createMessagesPayload({
          model: "gpt-5.4",
          stream: true,
        }) as AnthropicMessagesPayload,
        pricingCurrency: undefined,
        provider: "codex",
        providerConfig: config,
        upstreamResponse: cancellableStream,
      })
    })

    const res = await app.request("/test", {
      method: "POST",
      signal: abortController.signal,
    })
    const bodyPromise = readStreamToEnd(res)
    await upstreamReady
    abortController.abort(new Error("client cancelled"))
    const text = await bodyPromise

    const events = parseStreamData(text)
    expect(upstreamAborted).toBe(true)
    expect(events.some((event) => event.type === "message_start")).toBe(true)
    expect(
      events.find((event) => event.type === "content_block_delta"),
    ).toMatchObject({
      delta: { type: "text_delta", text: "first" },
      type: "content_block_delta",
    })
    expect(events.some((event) => event.type === "error")).toBe(false)
    expect(recordedUsages).toHaveLength(1)
  })
})
