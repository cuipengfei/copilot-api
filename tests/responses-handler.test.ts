import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import { Hono, type Context } from "hono"
import { SSEStreamingApi } from "hono/streaming"

import { attachResponseHeaders } from "../src/lib/response-headers"
import * as autoSession from "~/services/copilot/auto-session"
import * as configModule from "@copilot-api/runtime/config"
import { createAuthMiddleware } from "~/lib/auth/request-auth"
import { HTTPError } from "~/lib/http/error"
import { requestEventsMiddleware } from "~/lib/http/request-events"
import { resetStreamLogThrottle } from "~/lib/logger"
import type { TokenUsageEventRecord } from "~/lib/token-usage"
import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"
import type {
  ChatCompletionChunk,
  ChatCompletionsPayload,
  ChatCompletionResponse,
  Choice,
} from "~/lib/types/chat-completions"
import type {
  ResponseInputReasoning,
  ResponsesPayload,
  ResponsesResult,
  ResponsesStream,
  ResponseStreamEvent,
} from "~/lib/types/responses"
import type { MessagesTargetOptions } from "~/services/execution/messages"
import {
  encodeMessagesCompaction,
  MESSAGES_TOOL_CALL_TIPS,
} from "~/protocols/messages-responses/messages-adapter"
import { COMPACTION_REPLAY_PROMPT } from "~/protocols/messages-responses/messages-adapter/constants"
import { CopilotChatCompletionsContextLengthError } from "~/services/copilot/create-chat-completions"
import {
  createResponsesWebSocketStreamChunk,
  type createResponses as createCopilotResponses,
} from "~/services/copilot/create-responses"
import * as telemetryModule from "~/services/telemetry/telemetry"

import { createResponsesResult } from "./fixtures/responses"

let responsesApiWebSocketEnabled = true

const createResponses = mock<typeof createCopilotResponses>(() =>
  Promise.resolve(streamChunks([])),
)

const createReasoningResult = (
  model: string,
  id: string,
  encryptedContent: string,
): ResponsesResult => ({
  ...createResponsesResult(model),
  output: [
    {
      id,
      type: "reasoning",
      status: "completed",
      summary: [],
      encrypted_content: encryptedContent,
    },
    {
      id: `msg-${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: `Answer from ${model}`, annotations: [] },
      ],
    },
  ],
})

const getMessageBlocks = (
  payload: AnthropicMessagesPayload | undefined,
): Array<Record<string, unknown>> =>
  payload?.messages.flatMap((message): Array<Record<string, unknown>> =>
    Array.isArray(message.content) ?
      (message.content as unknown as Array<Record<string, unknown>>)
    : [],
  ) ?? []

const getThinkingSignatures = (
  payload: AnthropicMessagesPayload | undefined,
): Array<unknown> =>
  getMessageBlocks(payload)
    .filter((block) => block.type === "thinking")
    .map((block) => block.signature)

const createMessagesResponse = (
  content: AnthropicResponse["content"],
): Response =>
  Response.json({
    content,
    id: "msg-switch",
    model: "claude-test",
    role: "assistant",
    stop_reason: "end_turn",
    stop_sequence: null,
    type: "message",
    usage: { input_tokens: 8, output_tokens: 2 },
  })

const { state } = await import("@copilot-api/runtime/state")
const { closeUsageStore, getTokenUsageEventsPage } =
  await import("~/lib/token-usage")
const { traceIdMiddleware } = await import("~/lib/http/trace")
const { tokenUsageRoute } = await import("~/routes/token-usage/route")
const { handleResponses, responsesHandlerDependencies } =
  await import("~/routes/responses/handler")
const { responsesMessagesDependencies } =
  await import("~/routes/responses/messages-handler")
const { responsesChatDependencies } =
  await import("~/routes/responses/chat-handler")
const { responsesRoutes } = await import("~/routes/responses/route")
const { taskTitleDependencies } =
  await import("~/services/execution/responses/task-title")
const { normalizeResponsesReasoningContext, responsesUtilsDependencies } =
  await import("~/services/execution/responses/utils")
const { generateRequestIdFromPayload, getUUID } = await import("~/lib/utils")

const defaultResponsesHandlerDependencies = {
  ...responsesHandlerDependencies,
}
const defaultResponsesMessagesDependencies = {
  ...responsesMessagesDependencies,
}
const defaultResponsesChatDependencies = { ...responsesChatDependencies }
const defaultResponsesUtilsDependencies = { ...responsesUtilsDependencies }
const defaultTaskTitleDependencies = { ...taskTitleDependencies }

const DB_PATH_ENV = "COPILOT_API_SQLITE_DB_PATH"

const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  macMachineId: state.macMachineId,
  models: state.models,
  verbose: state.verbose,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  vsCodeVersion: state.vsCodeVersion,
}

function createApp(): Hono {
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.route("/v1/responses", responsesRoutes)
  app.route("/token-usage", tokenUsageRoute)
  return app
}

const modelEntry = (id: string) =>
  state.models!.data.find((candidate) => candidate.id === id)!

async function* streamChunks(items: Array<Record<string, unknown>>) {
  await Promise.resolve()
  for (const item of items) {
    yield item
  }
}

const captureStreamLogs = () => {
  const writes: Array<string> = []
  const originalNoColor = process.env.NO_COLOR
  process.env.NO_COLOR = "1"
  const spy = spyOn(process.stdout, "write").mockImplementation(
    (chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
      )
      return true
    },
  )
  return {
    entries: () =>
      writes
        .join("")
        .split("\x1b[2K\r")
        .filter((entry) => entry.includes("↪")),
    restore: () => {
      spy.mockRestore()
      if (originalNoColor === undefined) {
        Reflect.deleteProperty(process.env, "NO_COLOR")
      } else {
        process.env.NO_COLOR = originalNoColor
      }
    },
  }
}

beforeEach(async () => {
  resetStreamLogThrottle()
  process.env[DB_PATH_ENV] = ":memory:"
  await closeUsageStore()

  state.copilotToken = "test-token"
  state.accountType = "individual"
  state.macMachineId = "machine-1"
  state.verbose = false
  state.vsCodeDeviceId = "device-1"
  state.vsCodeSessionId = "session-1"
  state.vsCodeVersion = "1.120.0"
  state.models = {
    object: "list",
    data: [
      {
        capabilities: {
          limits: {
            max_prompt_tokens: 128000,
          },
          supports: {},
        },
        id: "gpt-responses-test",
        supported_endpoints: ["/responses"],
      },
      {
        capabilities: {
          limits: {
            max_prompt_tokens: 128000,
          },
        },
        id: "gpt-test",
        supported_endpoints: ["/responses"],
      },
    ],
  } as typeof state.models

  responsesApiWebSocketEnabled = true
  responsesHandlerDependencies.findEndpointModel = (model) =>
    state.models?.data.find((candidate) => candidate.id === model)
  responsesHandlerDependencies.createResponses = createResponses
  responsesHandlerDependencies.getResponsesImageSoftLimit = () => 45
  responsesHandlerDependencies.isResponsesApiWebSearchEnabled = () => true
  responsesHandlerDependencies.resolveMappedModelTargets = (model) => [model]
  responsesUtilsDependencies.getModelResponsesApiCompactThreshold = () =>
    undefined
  responsesUtilsDependencies.isContextManagementEnabledForMessages = () => true
  responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
    false
  responsesUtilsDependencies.isResponsesApiWebSocketEnabled = () =>
    responsesApiWebSocketEnabled
  responsesMessagesDependencies.executeMessagesTarget = mock(
    (_context: Context, payload: AnthropicMessagesPayload) =>
      Promise.resolve(
        Response.json({
          content: [{ text: "hi", type: "text" }],
          id: "msg_fallback",
          model: payload.model,
          role: "assistant",
          stop_reason: "end_turn",
          stop_sequence: null,
          type: "message",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      ),
  )
  createResponses.mockReset()
})

afterEach(async () => {
  await closeUsageStore()
  Reflect.deleteProperty(process.env, DB_PATH_ENV)

  state.copilotToken = originalState.copilotToken
  state.accountType = originalState.accountType
  state.macMachineId = originalState.macMachineId
  state.verbose = originalState.verbose
  state.vsCodeDeviceId = originalState.vsCodeDeviceId
  state.vsCodeSessionId = originalState.vsCodeSessionId
  state.vsCodeVersion = originalState.vsCodeVersion
  state.models = originalState.models
  Object.assign(
    responsesHandlerDependencies,
    defaultResponsesHandlerDependencies,
  )
  Object.assign(
    responsesMessagesDependencies,
    defaultResponsesMessagesDependencies,
  )
  Object.assign(responsesChatDependencies, defaultResponsesChatDependencies)
  Object.assign(responsesUtilsDependencies, defaultResponsesUtilsDependencies)
  Object.assign(taskTitleDependencies, defaultTaskTitleDependencies)
})

test("rejects a pre-aborted HTTP request before resolving or sending Responses", async () => {
  const controller = new AbortController()
  const reason = new Error("client cancelled before routing")
  controller.abort(reason)
  let failure: Error | undefined
  const app = new Hono()
  app.use(traceIdMiddleware)
  app.onError((error) => {
    failure = error
    return new Response(null, { status: 499 })
  })
  app.post("/v1/responses", handleResponses)

  const response = await app.request("/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-responses-test", input: "hello" }),
    signal: controller.signal,
  })

  expect(response.status).toBe(499)
  expect(failure).toBe(reason)
  expect(createResponses).not.toHaveBeenCalled()
  expect(
    responsesMessagesDependencies.executeMessagesTarget,
  ).not.toHaveBeenCalled()
})

test.each([
  { model: "gpt-test", status: 200 },
  { model: "gpt-missing", status: 400 },
])(
  "preserves middleware headers on Responses JSON $status",
  async ({ model, status }) => {
    const setting = spyOn(configModule, "getConfig").mockReturnValue({
      auth: {
        apiKeyConfigs: [{ id: "client", key: "regular-key" }],
        isolateApiKeyUsage: true,
      },
    })
    try {
      createResponses.mockResolvedValue(createResponsesResult(model))
      const app = new Hono()
      app.use(traceIdMiddleware)
      app.use(createAuthMiddleware())
      app.route("/v1/responses", responsesRoutes)
      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "regular-key",
          "x-trace-id": "responses-trace",
        },
        body: JSON.stringify({ input: "hello", model, stream: false }),
      })
      expect(response.status).toBe(status)
      expect(response.headers.get("x-trace-id")).toBe("responses-trace")
      expect(response.headers.get("X-API-Key-Usage-Isolated")).toBe("true")
    } finally {
      setting.mockRestore()
    }
  },
)

describe("Responses over Copilot Chat Completions", () => {
  const model = "chat-adapter-test"
  beforeEach(() => {
    const selected = modelEntry("gpt-test")
    selected.id = model
    selected.supported_endpoints = ["/chat/completions"]
    responsesMessagesDependencies.executeMessagesTarget =
      defaultResponsesMessagesDependencies.executeMessagesTarget
  })
  const chatChunk = (
    delta: Choice["delta"],
    finishReason: Choice["finish_reason"] = null,
  ): ChatCompletionChunk => ({
    id: "chatcmpl-adapter",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
  })
  const sse = (chunk: ChatCompletionChunk | "[DONE]") =>
    `data: ${chunk === "[DONE]" ? chunk : JSON.stringify(chunk)}\n\n`
  const requestStream = () => {
    return createApp().request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
        "x-trace-id": "chat-adapter-test",
      },
      body: JSON.stringify({
        input: "hello",
        model,
        stream: true,
        tools: ["read", "write"].map((name) => ({
          type: "function",
          name,
          parameters: { type: "object" },
        })),
      }),
    })
  }

  test.each(["tools", "interrupted", "empty"] as const)(
    "matches the SSE adapter for a %s stream",
    async (scenario) => {
      const content =
        scenario === "tools" ?
          [
            chatChunk({
              tool_calls: [
                { index: 0, id: "call_a", function: { name: "read" } },
                { index: 1, id: "call_b", function: { name: "write" } },
              ],
            }),
            chatChunk({
              tool_calls: [
                { index: 0, function: { arguments: '{"path":' } },
                { index: 1, function: { arguments: '{"text":' } },
              ],
            }),
            chatChunk(
              {
                tool_calls: [
                  { index: 1, function: { arguments: '"b"}' } },
                  { index: 0, function: { arguments: '"a"}' } },
                ],
              },
              "tool_calls",
            ),
          ]
        : scenario === "interrupted" ? [chatChunk({ content: "partial" })]
        : []
      const upstreamResponse = () =>
        new Response(content.map(sse).join("") + sse("[DONE]"), {
          headers: { "content-type": "text/event-stream" },
        })
      const fetchMock = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(upstreamResponse())
        .mockResolvedValueOnce(upstreamResponse())
      const { executeMessagesTarget } = responsesMessagesDependencies
      let rendered = 0
      responsesMessagesDependencies.executeMessagesTarget = (
        c,
        payload,
        options,
      ) => {
        const render = options?.renderChatMessagesStream
        return executeMessagesTarget(c, payload, {
          ...options,
          renderChatMessagesStream:
            render
            && ((produce) => {
              rendered++
              return render(produce)
            }),
        })
      }
      const readEvents = (text: string) =>
        text
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
          .map((event) =>
            "response" in event ?
              {
                ...event,
                response: {
                  ...event.response,
                  created_at: 0,
                  id: scenario === "empty" ? "resp_empty" : event.response.id,
                },
              }
            : event,
          )

      try {
        const direct = await requestStream()
        const directEvents = readEvents(await direct.text())
        responsesMessagesDependencies.executeMessagesTarget = (
          c,
          payload,
          options,
        ) =>
          executeMessagesTarget(c, payload, {
            ...options,
            renderChatMessagesStream: undefined,
          })
        const throughSse = await requestStream()
        expect(rendered).toBe(1)
        expect(direct.status).toBe(throughSse.status)
        expect(direct.headers).toEqual(throughSse.headers)
        expect(directEvents).toEqual(readEvents(await throughSse.text()))
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(directEvents.at(-1)?.type).toBe(
          scenario === "tools" ? "response.completed" : "response.failed",
        )
        if (scenario === "tools") {
          const tools = directEvents.flatMap((event) =>
            event.type === "response.output_item.done" ? [event.item] : [],
          )
          expect(tools).toMatchObject([
            {
              type: "function_call",
              call_id: "call_a",
              arguments: '{"path":"a"}',
            },
            {
              type: "function_call",
              call_id: "call_b",
              arguments: '{"text":"b"}',
            },
          ])
        }
      } finally {
        fetchMock.mockRestore()
      }
    },
  )

  test.each([{ cancelled: false }, { cancelled: true }])(
    "streams promptly and records late usage once with client cancellation=$cancelled",
    async ({ cancelled }) => {
      const { readable, writable } = new TransformStream<Uint8Array>()
      const producer = writable.getWriter()
      const encoder = new TextEncoder()
      const send = (chunk: ChatCompletionChunk | "[DONE]") =>
        producer.write(encoder.encode(sse(chunk)))
      const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(readable, {
          headers: { "content-type": "text/event-stream" },
        }),
      )
      try {
        const response = await requestStream()
        expect(response.status).toBe(200)
        const reader = (response.body as ReadableStream<Uint8Array>).getReader()
        const first = reader.read()
        await send(chatChunk({ content: "hello" }))
        const decoder = new TextDecoder()
        expect(decoder.decode((await first).value)).toContain(
          "response.created",
        )
        // Release downstream backpressure before sending the final Chat chunk.
        const drainClient = async () => {
          let body = ""
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) return body
            body += decoder.decode(chunk.value, { stream: true })
          }
        }
        const tail = cancelled ? undefined : drainClient()
        if (cancelled) await reader.cancel()
        await send({
          ...chatChunk({}, "stop"),
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        })
        if (tail) {
          const body = await tail
          expect(body).toContain('"delta":"hello"')
          expect(body.match(/event: response\.completed/g)).toHaveLength(1)
          expect(body).not.toContain("response.failed")
        }
        await send({
          ...chatChunk({}),
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
          copilot_usage: { total_nano_aiu: 4321 },
        })
        await send("[DONE]")
        await producer.close()
        const readUsage = () =>
          getTokenUsageEventsPage({
            page: 1,
            pageSize: 10,
            period: "today",
          })
        // The upstream drain can complete after the client has finished reading.
        let page = await readUsage()
        for (let i = 0; page.items.length === 0 && i < 20; i++) {
          await Bun.sleep(5)
          page = await readUsage()
        }
        expect(page.items).toHaveLength(1)
        expect(page.items[0]).toMatchObject({
          endpoint: "responses",
          model,
          input_tokens: 9,
          output_tokens: 3,
          total_nano_aiu: 4321,
        })
      } finally {
        void producer.abort().catch(() => undefined)
        fetchMock.mockRestore()
      }
    },
  )
})

describe("Responses reasoning summary defaults", () => {
  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    for (const [scenario, reasoning, expectedReasoning] of [
      [
        "effort is set",
        { effort: "high", context: "current_turn" },
        { effort: "high", context: "current_turn", summary: "auto" },
      ],
      [
        "effort is none",
        { effort: "none" },
        { effort: "none", summary: "auto" },
      ],
      [
        "summary is auto",
        { effort: "high", summary: "auto" },
        { effort: "high", summary: "auto" },
      ],
      [
        "summary is concise",
        { effort: "high", summary: "concise" },
        { effort: "high", summary: "concise" },
      ],
      [
        "summary is detailed",
        { effort: "high", summary: "detailed" },
        { effort: "high", summary: "detailed" },
      ],
      [
        "summary is null",
        { effort: "high", summary: null },
        { effort: "high", summary: null },
      ],
      ["effort is empty", { effort: "" }, { effort: "high", summary: "auto" }],
      ["effort is null", { effort: null }, { effort: "high", summary: "auto" }],
      ["effort is omitted", {}, { effort: "high", summary: "auto" }],
      ["reasoning is null", null, { effort: "high", summary: "auto" }],
      ["reasoning is omitted", undefined, { effort: "high", summary: "auto" }],
    ] as const) {
      test(`forwards reasoning when ${scenario} over ${transport}`, async () => {
        modelEntry("gpt-test").supported_endpoints = [...supportedEndpoints]
        createResponses.mockImplementation((payload) =>
          Promise.resolve(
            payload.stream ?
              streamChunks([])
            : createResponsesResult(payload.model),
          ),
        )

        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({
            input: "hello",
            model: "gpt-test",
            reasoning,
            stream: transport === "websocket",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
        await response.text()

        expect(response.status).toBe(200)
        expect(createResponses).toHaveBeenCalledTimes(1)
        expect<unknown>(createResponses.mock.calls[0][0].reasoning).toEqual(
          expectedReasoning,
        )
        expect(createResponses.mock.calls[0][1].transport).toBe(transport)
      })
    }
  }
})

describe("Responses reasoning context normalization", () => {
  test.each([
    "gpt-5.3-codex",
    "gpt-5.2-codex",
    "gpt-5-mini",
    "gpt-5.4-nano",
    "mai-code-2",
    "grok-code-fast-1",
  ])("downgrades all_turns to auto for unsupported model %s", (model) => {
    const payload: ResponsesPayload = {
      input: "hello",
      model,
      reasoning: {
        context: "all_turns",
        effort: "high",
      },
    }

    expect(normalizeResponsesReasoningContext(payload)).toEqual({
      from: "all_turns",
      to: "auto",
    })
    expect(payload.reasoning).toEqual({
      context: "auto",
      effort: "high",
    })
  })

  test.each([
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "gpt-5.6",
    "gpt-5.6-codex",
    "gpt-5.6-sol",
    "gpt-5.7",
    "gpt-6",
    "gpt-6-luna",
    "codex-auto-review",
    "gpt-reserve",
  ])("preserves all_turns for supported model %s", (model) => {
    const payload: ResponsesPayload = {
      input: "hello",
      model,
      reasoning: {
        context: "all_turns",
        effort: "high",
      },
    }

    expect(normalizeResponsesReasoningContext(payload)).toBeUndefined()
    expect(payload.reasoning).toEqual({
      context: "all_turns",
      effort: "high",
    })
  })

  test.each<{
    label: string
    reasoning: ResponsesPayload["reasoning"]
  }>([
    {
      label: "current_turn",
      reasoning: { effort: "high", context: "current_turn" },
    },
    { label: "auto", reasoning: { effort: "high", context: "auto" } },
    { label: "null context", reasoning: { effort: "high", context: null } },
    { label: "omitted context", reasoning: { effort: "high" } },
    { label: "null reasoning", reasoning: null },
    { label: "omitted reasoning", reasoning: undefined },
  ])("leaves $label unchanged on unsupported models", ({ reasoning }) => {
    const payload: ResponsesPayload = {
      input: "hello",
      model: "gpt-5.3-codex",
      reasoning:
        reasoning && typeof reasoning === "object" ?
          { ...reasoning }
        : reasoning,
    }

    expect(normalizeResponsesReasoningContext(payload)).toBeUndefined()
    expect(payload.reasoning).toEqual(reasoning)
  })

  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    test.each([
      {
        label: "gpt-5.3-codex downgrades all_turns to auto",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label:
          "mapped mai-code-2 -> gpt-5.3-codex downgrades all_turns to auto",
        requestedModel: "mai-code-2",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label:
          "endpoint alias mai-code-2 -> gpt-5.3-codex downgrades all_turns to auto",
        requestedModel: "mai-code-2",
        mappedModel: "mai-code-2",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label:
          "mapped gpt-5.4 -> gpt-5.3-codex uses final mapped model and downgrades",
        requestedModel: "gpt-5.4",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label: "gpt-5.4 preserves all_turns",
        requestedModel: "gpt-5.4",
        mappedModel: "gpt-5.4",
        endpointModelId: "gpt-5.4",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.4-mini preserves all_turns",
        requestedModel: "gpt-5.4-mini",
        mappedModel: "gpt-5.4-mini",
        endpointModelId: "gpt-5.4-mini",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.5 preserves all_turns",
        requestedModel: "gpt-5.5",
        mappedModel: "gpt-5.5",
        endpointModelId: "gpt-5.5",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.6 preserves all_turns",
        requestedModel: "gpt-5.6",
        mappedModel: "gpt-5.6",
        endpointModelId: "gpt-5.6",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "mapped alias -> gpt-5.6-codex preserves all_turns",
        requestedModel: "custom-codex",
        mappedModel: "gpt-5.6-codex",
        endpointModelId: "gpt-5.6-codex",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-6 preserves all_turns",
        requestedModel: "gpt-6",
        mappedModel: "gpt-6",
        endpointModelId: "gpt-6",
        reasoning: { effort: "high", context: "all_turns" },
        expectedReasoning: {
          effort: "high",
          context: "all_turns",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.3-codex preserves current_turn",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "current_turn" },
        expectedReasoning: {
          effort: "high",
          context: "current_turn",
          summary: "auto",
        },
      },
      {
        label: "gpt-5.3-codex preserves auto",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high", context: "auto" },
        expectedReasoning: { effort: "high", context: "auto", summary: "auto" },
      },
      {
        label: "gpt-5.3-codex preserves omitted context",
        requestedModel: "gpt-5.3-codex",
        mappedModel: "gpt-5.3-codex",
        endpointModelId: "gpt-5.3-codex",
        reasoning: { effort: "high" },
        expectedReasoning: { effort: "high", summary: "auto" },
      },
    ])(`$label over ${transport}`, async (scenario) => {
      const endpointModel = {
        capabilities: { limits: { max_prompt_tokens: 128000 } },
        id: scenario.endpointModelId,
        supported_endpoints: [...supportedEndpoints],
      }
      state.models = {
        object: "list",
        data: [endpointModel],
      } as typeof state.models
      responsesHandlerDependencies.resolveMappedModelTargets = (model) => [
        model === scenario.requestedModel ? scenario.mappedModel : model,
      ]
      responsesHandlerDependencies.findEndpointModel = (model) =>
        model === scenario.mappedModel ?
          (endpointModel as NonNullable<typeof state.models>["data"][number])
        : undefined
      createResponses.mockImplementation((payload) =>
        Promise.resolve(
          payload.stream ?
            streamChunks([])
          : createResponsesResult(payload.model),
        ),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: scenario.requestedModel,
          reasoning: scenario.reasoning,
          stream: transport === "websocket",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      await response.text()

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][0].model).toBe(
        scenario.endpointModelId,
      )
      expect<unknown>(createResponses.mock.calls[0][0].reasoning).toEqual(
        scenario.expectedReasoning,
      )
      expect(createResponses.mock.calls[0][1].transport).toBe(transport)
    })
  }
})

describe("Codex task title model routing on Responses", () => {
  const taskTitlePrompt =
    "Generate a concise, single-line task title of at most 36 characters and under five words where possible."
  const titleInput = [
    { role: "user", content: [{ type: "input_text", text: taskTitlePrompt }] },
  ]

  beforeEach(() => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "gpt-test",
          supported_endpoints: ["/responses"],
        },
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "gpt-small",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    taskTitleDependencies.getSmallModelForProvider = (provider) =>
      provider === "copilot" ? "gpt-small" : undefined
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )
  })

  for (const [name, input, userAgent, expectedModel, marker] of [
    ["the final input item matches", titleInput, "codex/1.0", "gpt-small"],
    [
      "the penultimate input item matches",
      [
        ...titleInput,
        { role: "user", content: [{ type: "input_text", text: "Continue" }] },
      ],
      "codex/1.0",
      "gpt-small",
    ],
    [
      "only an earlier input item matches",
      [
        ...titleInput,
        { role: "user", content: [{ type: "input_text", text: "Continue" }] },
        { role: "user", content: [{ type: "input_text", text: "Again" }] },
      ],
      "codex/1.0",
      "gpt-test",
    ],
    [
      "the client explicitly identifies as Codex",
      titleInput,
      "other-client/1.0",
      "gpt-small",
      "codex",
    ],
    [
      "the marker is unknown",
      titleInput,
      "other-client/1.0",
      "gpt-test",
      "other",
    ],
    ["the client is not Codex", titleInput, "other-client/1.0", "gpt-test"],
  ] as const) {
    test(`selects ${expectedModel} when ${name}`, async () => {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({ model: "gpt-test", input }),
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
          ...(marker ? { "x-codex-client": marker } : {}),
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0]?.[0].model).toBe(expectedModel)
    })
  }

  test("keeps the requested model when the Copilot small model is disabled", async () => {
    taskTitleDependencies.getSmallModelForProvider = () => undefined

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ model: "gpt-test", input: titleInput }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex/1.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses.mock.calls[0]?.[0].model).toBe("gpt-test")
  })

  test("keeps request tools without remapping the configured small model", async () => {
    taskTitleDependencies.getSmallModelForProvider = () => "gpt-small"
    responsesHandlerDependencies.resolveMappedModelTargets = (model) => [
      model === "gpt-small" ? "gpt-test" : model,
    ]
    const tools = [
      {
        type: "function",
        name: "list_files",
        parameters: { type: "object" },
        strict: false,
      },
    ]

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "gpt-test",
        input: [
          { role: "developer", type: "additional_tools", tools },
          ...titleInput,
        ],
        tools,
        tool_choice: "required",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex/1.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const forwarded = createResponses.mock.calls[0]?.[0]
    expect(forwarded.model).toBe("gpt-small")
    expect(forwarded.tools).toEqual(tools)
    expect(forwarded.tool_choice).toBe("required")
    expect(forwarded.input).toEqual([
      { role: "developer", type: "additional_tools", tools },
      ...titleInput,
    ])
  })
})

describe("Codex Responses via Copilot Chat Completions request size", () => {
  test.each([
    {
      imageMiB: 3,
      stream: false,
      compaction: false,
      forwarded: true,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: false,
      compaction: false,
      forwarded: false,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: true,
      compaction: false,
      forwarded: false,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: false,
      compaction: true,
      forwarded: true,
      nonCodex: false,
    },
    {
      imageMiB: 5,
      stream: false,
      compaction: true,
      forwarded: false,
      nonCodex: false,
    },
    {
      imageMiB: 4,
      stream: false,
      compaction: false,
      forwarded: true,
      nonCodex: true,
    },
  ])(
    "handles $imageMiB MiB image (stream: $stream, compact: $compaction, non-Codex: $nonCodex)",
    async ({ imageMiB, stream, compaction, forwarded, nonCodex }) => {
      responsesMessagesDependencies.executeMessagesTarget =
        defaultResponsesMessagesDependencies.executeMessagesTarget
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: {}, supports: {} },
            id: "gemini-test",
            supported_endpoints:
              nonCodex ?
                ["/v1/messages", "/chat/completions"]
              : ["/chat/completions"],
          },
        ],
      } as typeof state.models
      const autoSessionSpy = spyOn(
        autoSession,
        "getAutoSessionForModel",
      ).mockResolvedValue(undefined)
      const messagesApiSpy =
        nonCodex ?
          spyOn(configModule, "isMessagesApiEnabled").mockReturnValue(false)
        : undefined
      const telemetrySpies = [
        spyOn(telemetryModule, "trackRequestSent").mockImplementation(() => {}),
        spyOn(telemetryModule, "trackResponseSuccess").mockImplementation(
          () => {},
        ),
        spyOn(telemetryModule, "trackResponseError").mockImplementation(
          () => {},
        ),
        spyOn(telemetryModule, "scheduleFeedbackEvents").mockImplementation(
          () => {},
        ),
        spyOn(telemetryModule, "schedulePostResponseEvents").mockImplementation(
          () => {},
        ),
      ]
      const upstream = spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json({
          id: "chatcmpl-test",
          object: "chat.completion",
          created: 0,
          model: "gemini-test",
          choices: [
            {
              index: 0,
              message: { content: "Summary", role: "assistant" },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 1,
            total_tokens: 11,
          },
        }),
      )
      try {
        const imageUrl = `data:image/png;base64,${"A".repeat(imageMiB * 1024 * 1024)}`
        const response = await createApp().request("/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": nonCodex ? "test-client" : "Codex/0.173.0",
          },
          body: JSON.stringify({
            model: "gemini-test",
            stream,
            input: [
              {
                role: "user",
                content: [{ type: "input_image", image_url: imageUrl }],
              },
              ...(compaction ? [{ type: "compaction_trigger" }] : []),
            ],
          }),
        })
        if (forwarded) {
          expect(response.status).toBe(200)
          expect(upstream).toHaveBeenCalledTimes(1)
          const [url, init] = upstream.mock.calls[0]
          expect(
            typeof url === "string" && url.endsWith("/chat/completions"),
          ).toBe(true)
          expect(typeof init?.body).toBe("string")
          const forwardedPayload = JSON.parse(
            init?.body as string,
          ) as ChatCompletionsPayload
          const imageUrls = forwardedPayload.messages.flatMap((message) =>
            Array.isArray(message.content) ?
              message.content.flatMap((part) =>
                part.type === "image_url" ? [part.image_url.url] : [],
              )
            : [],
          )
          expect(imageUrls).toEqual([imageUrl])
        } else if (stream) {
          expect(response.status).toBe(200)
          const events = (await response.text())
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
          expect(events.map((event) => event.type)).toEqual([
            "error",
            "response.failed",
          ])
          expect(events[1]).toMatchObject({
            response: { error: { code: "context_length_exceeded" } },
          })
          expect(upstream).not.toHaveBeenCalled()
        } else {
          expect(response.status).toBe(400)
          const body = (await response.json()) as {
            error: { message: string }
          }
          expect(body).toMatchObject({
            error: { code: "context_length_exceeded", param: "input" },
          })
          expect(body.error.message).toContain(compaction ? "5 MiB" : "4 MiB")
          expect(upstream).not.toHaveBeenCalled()
        }
      } finally {
        upstream.mockRestore()
        autoSessionSpy.mockRestore()
        messagesApiSpy?.mockRestore()
        for (const spy of telemetrySpies) {
          spy.mockRestore()
        }
      }
    },
  )
})

describe("responses injected page context", () => {
  test.each([false, true])(
    "accepts page context with stream=%s",
    async (stream) => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gemini-test",
            supported_endpoints: ["/v1/messages"],
          },
        ],
      } as typeof state.models
      const handleMessages = mock(
        (_context: Context, _payload: AnthropicMessagesPayload) =>
          Promise.resolve(
            createMessagesResponse([{ type: "text", text: "Hi!" }]),
          ),
      )
      responsesMessagesDependencies.executeMessagesTarget = handleMessages

      const response = await createApp().request("/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Codex/0.167.0",
        },
        body: JSON.stringify({
          model: "gemini-test",
          stream,
          input: [
            {
              type: "function_call_output",
              namespace: "agent",
              name: "codex_apps_open_page",
              output: '{"page_id":null}',
            },
            {
              type: "function_call_output",
              namespace: "agent",
              name: "codex_apps_selected_page_part_1_of_1",
              output:
                'Companion Page snapshot part 1 of 1:\n{"page_id":null,"document_view":null}',
            },
            {
              type: "function_call_output",
              namespace: "codex_app",
              name: "send_message_to_thread",
              output:
                "<codex_delegation>\n  <source_thread_id>t-1</source_thread_id>\n  <input>hi</input>\n</codex_delegation>",
            },
            { type: "message", role: "user", content: "hi" },
          ],
        }),
      })

      expect(response.status).toBe(200)
      expect(handleMessages).toHaveBeenCalledTimes(1)
      const forwarded = handleMessages.mock.calls[0]?.[1]
      expect(forwarded?.stream).toBe(stream)
      const blocks = getMessageBlocks(forwarded)
      expect(blocks).toContainEqual({ type: "text", text: '{"page_id":null}' })
      expect(blocks).toContainEqual({
        type: "text",
        text: "codex_app.send_message_to_thread:",
      })
      expect(blocks.some((block) => block.type === "tool_result")).toBe(false)
      if (stream) {
        const body = await response.text()
        expect(body).toContain("event: response.completed")
        expect(body).toContain("Hi!")
      } else {
        expect(await response.json()).toMatchObject({
          status: "completed",
          output_text: "Hi!",
        })
      }
    },
  )
})

describe("Responses Messages compaction replay", () => {
  test.each([false, true])(
    "restores handoff text for Copilot with stream=%s",
    async (stream) => {
      const summary =
        "DeepSeek prepared the change; preserve this context for review."
      const action = { role: "user", content: "Review the next command" }
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          model: "gpt-test",
          stream,
          input: [
            {
              type: "compaction",
              id: "cmp-deepseek",
              encrypted_content: encodeMessagesCompaction(summary),
            },
            action,
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses.mock.calls[0][0].input).toEqual([
        {
          type: "message",
          role: "user",
          content: `${COMPACTION_REPLAY_PROMPT}${summary}`,
        },
        action,
      ])
    },
  )
})

describe("responses reasoning transport isolation", () => {
  test("keeps only Messages reasoning when switching to a Messages model", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "claude-test",
          supported_endpoints: ["/v1/messages"],
        },
      ],
    } as typeof state.models
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          createMessagesResponse([{ type: "text", text: "done" }]),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-test",
        input: [
          {
            id: "rs_native",
            type: "reasoning",
            summary: [],
            encrypted_content: "native-reasoning",
          },
          {
            role: "assistant",
            type: "message",
            content: "Visible answer",
          },
          {
            id: "rs_messages__a1",
            type: "reasoning",
            summary: [],
            encrypted_content: "messages-reasoning",
          },
          {
            type: "function_call",
            call_id: "call-1",
            name: "read_file",
            arguments: '{"path":"README.md"}',
          },
          {
            type: "function_call_output",
            call_id: "call-1",
            output: "file contents",
          },
          { role: "user", type: "message", content: "Continue" },
        ],
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object" },
            strict: false,
          },
        ],
      }),
      headers: {
        "content-type": "application/json",
        "session-id": "switch-session",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const forwarded = handleMessages.mock.calls[0]?.[1]
    const blocks = getMessageBlocks(forwarded)
    expect(getThinkingSignatures(forwarded)).toEqual(["messages-reasoning"])
    expect(blocks).toContainEqual({ type: "text", text: "Visible answer" })
    expect(
      blocks.some(
        (block) => block.type === "tool_use" && block.id === "call-1",
      ),
    ).toBe(true)
    expect(
      blocks.some(
        (block) =>
          block.type === "tool_result" && block.content === "file contents",
      ),
    ).toBe(true)
  })

  for (const [name, models] of [
    [
      "Responses to Messages to Responses",
      ["gpt-test", "claude-test", "gpt-test"],
    ],
    [
      "Messages to Responses to Messages",
      ["claude-test", "gpt-test", "claude-test"],
    ],
  ] as const) {
    test(`round-trips retained client history from ${name}`, async () => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gpt-test",
            supported_endpoints: ["/responses"],
          },
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "claude-test",
            supported_endpoints: ["/v1/messages"],
          },
        ],
      } as typeof state.models
      createResponses.mockImplementation((payload) =>
        Promise.resolve(
          createReasoningResult(payload.model, "rs_native", "native-reasoning"),
        ),
      )
      const handleMessages = mock(
        (_context: Context, _payload: AnthropicMessagesPayload) =>
          Promise.resolve(
            createMessagesResponse([
              {
                type: "thinking",
                thinking: "Messages reasoning",
                signature: "messages-reasoning",
              },
              { type: "text", text: "Answer from claude-test" },
            ]),
          ),
      )
      responsesMessagesDependencies.executeMessagesTarget = handleMessages

      const history: Array<unknown> = []
      for (const [index, model] of models.entries()) {
        history.push({
          role: "user",
          type: "message",
          content: `Turn ${index + 1}`,
        })
        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({ model, input: history }),
          headers: {
            "content-type": "application/json",
            "session-id": "round-trip-session",
          },
          method: "POST",
        })

        expect(response.status).toBe(200)
        const result = (await response.json()) as ResponsesResult
        history.push(...result.output)
      }
      if (models[0] === "gpt-test") {
        const replayedInput = createResponses.mock.calls[1]?.[0].input
        const reasoningItems =
          Array.isArray(replayedInput) ?
            replayedInput.filter(
              (item): item is ResponseInputReasoning =>
                item.type === "reasoning",
            )
          : []
        expect(
          reasoningItems.map(({ encrypted_content }) => encrypted_content),
        ).toEqual(["native-reasoning"])
        expect(
          getThinkingSignatures(handleMessages.mock.calls[0]?.[1]),
        ).toEqual([])
      } else {
        const switchedInput = createResponses.mock.calls[0]?.[0].input
        expect(
          Array.isArray(switchedInput)
            && switchedInput.some((item) => item.type === "reasoning"),
        ).toBe(false)
        expect(
          getThinkingSignatures(handleMessages.mock.calls[1]?.[1]),
        ).toEqual(["messages-reasoning"])
      }
    })
  }
})

describe("responses handler token usage", () => {
  test("routes a Messages-only Copilot model through the Responses Lite adapter", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-test",
          model_picker_enabled: true,
          name: "Claude Test",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
        {
          capabilities: {
            family: "deepseek",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "deepseek-v4.1-flash",
          model_picker_enabled: true,
          name: "DeepSeek V4.1 Flash",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "deepseek",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [
              {
                type: "tool_use",
                id: "call-patch",
                name: "apply_patch",
                input: { input: "*** Begin Patch" },
              },
            ],
            id: "msg-lite",
            model: "claude-test",
            role: "assistant",
            stop_reason: "tool_use",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 8, output_tokens: 4 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-test",
        input: [
          {
            role: "developer",
            type: "additional_tools",
            tools: [{ type: "custom", name: "apply_patch" }],
          },
          { role: "user", type: "message", content: "Patch it" },
        ],
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
    expect(handleMessages.mock.calls[0]?.[1].tools?.[0]?.name).toBe(
      "apply_patch",
    )
    const body = (await response.json()) as { output: Array<unknown> }
    expect(body.output[0]).toEqual(
      expect.objectContaining({
        type: "custom_tool_call",
        call_id: "call-patch",
        name: "apply_patch",
        input: "*** Begin Patch",
      }),
    )
  })

  test("forwards session, request, and subagent context to the Messages adapter", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-test",
          model_picker_enabled: true,
          name: "Claude Test",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (
        _context: Context,
        _payload: AnthropicMessagesPayload,
        _options?: MessagesTargetOptions,
      ) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-context",
            model: "claude-test",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const payload = {
      input: [{ content: "Patch it", role: "user", type: "message" }],
      model: "claude-test",
    }

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "thread-id": "child-thread",
        "x-openai-subagent": "collab_spawn",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(handleMessages).toHaveBeenCalledTimes(1)

    const dispatchOptions = handleMessages.mock.calls[0]?.[2]
    const expectedSessionId = getUUID("root-session")
    expect(dispatchOptions?.sessionId).toBe(expectedSessionId)
    expect(dispatchOptions?.requestId).toBe(getUUID("child-thread_"))
    expect(dispatchOptions?.subagentMarker).toEqual({
      agent_id: "child-thread",
      agent_type: "collab_spawn",
      session_id: "root-session",
    })
  })

  test("rejects gpt-prefixed models without Responses endpoint support for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "gpt",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-messages-only",
          model_picker_enabled: true,
          name: "GPT Messages Only",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages", "/chat/completions"],
          vendor: "openai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(Response.json({})),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "gpt-messages-only",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).not.toHaveBeenCalled()
    const body = (await response.json()) as {
      error: { message: string; type: string }
    }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain(
      "This model does not support the responses endpoint",
    )
  })

  test("routes codex-prefixed models through the native Responses API for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "codex",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "codex-mini-latest",
          model_picker_enabled: true,
          name: "Codex Mini Latest",
          object: "model",
          preview: false,
          supported_endpoints: ["/responses"],
          vendor: "openai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(Response.json({})),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "codex-mini-latest",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(handleMessages).not.toHaveBeenCalled()
  })

  test("routes non-gpt models without fallback endpoints through the Messages adapter for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-no-endpoints",
          model_picker_enabled: true,
          name: "Claude No Endpoints",
          object: "model",
          preview: false,
          supported_endpoints: [],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-codex",
            model: "claude-no-endpoints",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-no-endpoints",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
  })

  test("routes non-gpt models with native Responses support through the Messages adapter for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-responses",
          model_picker_enabled: true,
          name: "Claude Responses",
          object: "model",
          preview: false,
          supported_endpoints: ["/responses"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-codex-native",
            model: "claude-responses",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-responses",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
  })

  test("routes non-gpt models with native Responses support through the Messages adapter for OpenCode clients without Codex tool tips", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "grok",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "grok-code-fast-1",
          model_picker_enabled: true,
          name: "Grok Code Fast 1",
          object: "model",
          preview: false,
          supported_endpoints: ["/responses"],
          vendor: "xai",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-opencode-native",
            model: "grok-code-fast-1",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "grok-code-fast-1",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "opencode/2.0.24",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
    expect(handleMessages.mock.calls[0]?.[1].system).toEqual([
      {
        type: "text",
        text: "Base instructions",
        cache_control: { type: "ephemeral" },
      },
    ])
  })

  test("keeps gpt-prefixed chat fallback working for OpenCode clients when Responses endpoint is unavailable", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "gpt",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "gpt-4.1",
          model_picker_enabled: true,
          name: "GPT 4.1",
          object: "model",
          preview: false,
          supported_endpoints: ["/chat/completions"],
          vendor: "openai",
          version: "test",
        },
      ],
    }
    const handleChat = mock((payload: ChatCompletionsPayload) =>
      Promise.resolve({
        id: "chatcmpl-opencode-gpt41",
        object: "chat.completion",
        created: 0,
        model: payload.model,
        choices: [
          {
            index: 0,
            message: { content: "hi", role: "assistant" },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      } satisfies ChatCompletionResponse),
    )
    responsesChatDependencies.createChatCompletions = handleChat

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "gpt-4.1",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "opencode/2.0.24",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleChat).toHaveBeenCalledTimes(1)
    expect(
      responsesMessagesDependencies.executeMessagesTarget,
    ).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({
      model: "gpt-4.1",
      output_text: "hi",
      status: "completed",
    })
  })

  test("routes an OpenCode GPT fallback through the Messages adapter when Messages is advertised", async () => {
    const model = "gpt-4.1"
    const selected = modelEntry("gpt-test")
    selected.id = model
    selected.supported_endpoints = ["/v1/messages", "/chat/completions"]
    const handleMessages = mock(() =>
      Promise.resolve(createMessagesResponse([{ type: "text", text: "hi" }])),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ model, input: "hello" }),
      headers: {
        "content-type": "application/json",
        "user-agent": "opencode/2.0.24",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).toHaveBeenCalledTimes(1)
    expect(await response.json()).toMatchObject({
      model,
      output_text: "hi",
      status: "completed",
    })
  })

  test("injects tool call tips into the Messages adapter only for Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-tips",
          model_picker_enabled: true,
          name: "Claude Tips",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          Response.json({
            content: [{ type: "text", text: "hi" }],
            id: "msg-tips",
            model: "claude-tips",
            role: "assistant",
            stop_reason: "end_turn",
            stop_sequence: null,
            type: "message",
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const app = createApp()
    const codexResponse = await app.request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-tips",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })
    const codexDeepSeekResponse = await app.request("/v1/responses", {
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: {
        "content-type": "application/json",
        "user-agent": "codex-cli/1.0.0",
      },
      method: "POST",
    })
    const otherResponse = await app.request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-tips",
        instructions: "Base instructions",
        input: "hello",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(codexResponse.status).toBe(200)
    expect(codexDeepSeekResponse.status).toBe(200)
    expect(otherResponse.status).toBe(200)
    expect(handleMessages).toHaveBeenCalledTimes(3)
    expect(MESSAGES_TOOL_CALL_TIPS).toContain(
      "Do not call `notify()` in `functions.exec` scripts.",
    )
    expect(handleMessages.mock.calls[0]?.[1].system).toEqual([
      {
        type: "text",
        text: `Base instructions\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: "ephemeral" },
      },
    ])
    expect(handleMessages.mock.calls[1]?.[1].system).toEqual([
      {
        type: "text",
        text: `Base instructions\n\n${MESSAGES_TOOL_CALL_TIPS}`,
        cache_control: { type: "ephemeral" },
      },
    ])
    expect(handleMessages.mock.calls[2]?.[1].system).toEqual([
      {
        type: "text",
        text: "Base instructions",
        cache_control: { type: "ephemeral" },
      },
    ])
  })

  test("rejects models without fallback endpoints for non-Codex clients", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-no-endpoints",
          model_picker_enabled: true,
          name: "Claude No Endpoints",
          object: "model",
          preview: false,
          supported_endpoints: [],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(Response.json({})),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-no-endpoints",
        input: "hello",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(createResponses).not.toHaveBeenCalled()
    expect(handleMessages).not.toHaveBeenCalled()
    const body = (await response.json()) as {
      error: { message: string; type: string }
    }
    expect(body.error.type).toBe("invalid_request_error")
    expect(body.error.message).toContain(
      "This model does not support the responses endpoint",
    )
  })

  test("uses websocket transport by default for dual-endpoint models", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "gpt-responses-test",
          supported_endpoints: ["/responses", "ws:/responses"],
        },
      ],
    } as typeof state.models
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.transport).toBe("websocket")
    expect(createResponses.mock.calls[0][1]?.initiator).toBe("user")
    expect(createResponses.mock.calls[0][1]?.subagentMarker).toBeNull()
  })

  test("keeps HTTP transport for dual-endpoint models when websocket is disabled", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "gpt-responses-test",
          supported_endpoints: ["/responses", "ws:/responses"],
        },
      ],
    } as typeof state.models
    responsesApiWebSocketEnabled = false
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.transport).toBe("http")
  })

  test.each([
    [true, true, true],
    [false, true, false],
    [true, false, false],
  ])(
    "enables compaction HTTP fallback with HTTP support %s and final trigger %s",
    async (supportsHttp, triggerLast, expected) => {
      const model = state.models?.data.find(
        (candidate) => candidate.id === "gpt-test",
      )
      if (!model) throw new Error("Missing test model")
      model.supported_endpoints =
        supportsHttp ? ["/responses", "ws:/responses"] : ["ws:/responses"]
      createResponses.mockClear()
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )
      const trigger = { type: "compaction_trigger" }
      const message = { role: "user", content: "hello" }
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: triggerLast ? [message, trigger] : [trigger, message],
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][1]).toMatchObject({
        allowCompactionHttpFallback: expected,
        transport: "websocket",
      })
    },
  )

  test("keeps HTTP transport when the selected model only supports /responses", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.transport).toBe("http")
  })

  const reasoningEffortCases: Array<
    [string, string, Array<string> | undefined, string]
  > = [
    ["unsupported max", "max", ["low", "medium", "high", "xhigh"], "xhigh"],
    [
      "supported ultra alias",
      "ultra",
      ["none", "low", "medium", "high", "xhigh", "max"],
      "max",
    ],
    ["max without capabilities", "max", undefined, "max"],
    ["ultra without capabilities", "ultra", undefined, "max"],
    ["unknown effort", "turbo", undefined, "turbo"],
    [
      "supported max",
      "max",
      ["none", "low", "medium", "high", "xhigh", "max"],
      "max",
    ],
  ]
  test.each(reasoningEffortCases)(
    "forwards %s reasoning effort to native Responses",
    async (_scenario, effort, supportedEfforts, expectedEffort) => {
      if (supportedEfforts) {
        modelEntry("gpt-responses-test").capabilities.supports = {
          reasoning_effort: supportedEfforts,
        }
      }
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "gpt-responses-test",
          reasoning: { effort },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(
        createResponses.mock.calls[0][0].reasoning as
          { effort?: string; summary?: string | null } | null | undefined,
      ).toEqual({
        effort: expectedEffort,
        summary: "auto",
      })
    },
  )

  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    test(`translates Guardian agent messages before the ${transport} transport`, async () => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gpt-test",
            supported_endpoints: [...supportedEndpoints],
          },
        ],
      } as typeof state.models
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          model: "gpt-test",
          prompt_cache_key: "guardian:01a12870-03e0-7331-8eec-2b0677454fba",
          text: {
            format: {
              type: "json_schema",
              name: "guardian_decision",
              schema: { type: "object" },
            },
          },
          input: [
            { type: "message", role: "developer", content: "Review action" },
            {
              id: "amsg-1",
              type: "agent_message",
              author: "agent-a",
              recipient: "agent-b",
              content: [
                { type: "input_text", text: "Planned action" },
                {
                  type: "encrypted_content",
                  encrypted_content: "encrypted-handoff",
                },
              ],
            },
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      const [payload, options] = createResponses.mock.calls[0]
      expect(options.transport).toBe(transport)
      expect(options.initiator).toBe("user")
      expect(payload.input).toEqual([
        { type: "message", role: "developer", content: "Review action" },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Planned action" }],
        },
      ])
      expect(payload.prompt_cache_key).toBe(
        "guardian:01a12870-03e0-7331-8eec-2b0677454fba",
      )
      expect(payload.text?.format?.type).toBe("json_schema")
    })

    test(`sanitizes unsupported Copilot input fields before the ${transport} transport`, async () => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 128000 } },
            id: "gpt-test",
            supported_endpoints: [...supportedEndpoints],
          },
        ],
      } as typeof state.models
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: [
            {
              content: "hello",
              internal_chat_message_metadata_passthrough: {
                private: "must-not-be-forwarded",
              },
              role: "user",
            },
          ],
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][1]?.transport).toBe(transport)
      expect(createResponses.mock.calls[0][1]?.clientSignal).toBeInstanceOf(
        AbortSignal,
      )
      expect(createResponses.mock.calls[0][0].input).toEqual([
        { content: "hello", role: "user" },
      ])
    })
  }

  test("does not add context management to native Responses API by default", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].context_management).toBeUndefined()
  })

  test("uses model Responses API compact threshold before max token fallback", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "gpt-responses-threshold-test",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    responsesUtilsDependencies.getModelResponsesApiCompactThreshold = (
      model,
    ) => (model === "gpt-responses-threshold-test" ? 272_000 * 0.8 : undefined)
    responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
      true
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-responses-threshold-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].context_management).toEqual([
      {
        type: "compaction",
        compact_threshold: 217600,
      },
    ])
  })

  test("does not add context management when input ends with compaction trigger", async () => {
    responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
      true
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const latestInput = {
      content: "Continue after the latest compaction.",
      role: "user",
    }
    const compactionTrigger = {
      type: "compaction_trigger",
    }
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: "old content before compaction",
            role: "user",
          },
          {
            encrypted_content: "cipher",
            id: "compaction-1",
            type: "compaction",
          },
          {
            content: [
              {
                text: "Completed the review for the latest two commits.",
                type: "output_text",
              },
            ],
            phase: "final_answer",
            role: "assistant",
            type: "message",
          },
          latestInput,
          compactionTrigger,
        ],
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].context_management).toBeUndefined()
    expect(createResponses.mock.calls[0][0].input).toEqual([
      {
        encrypted_content: "cipher",
        id: "compaction-1",
        type: "compaction",
      },
      {
        content: [
          {
            text: "Completed the review for the latest two commits.",
            type: "output_text",
          },
        ],
        phase: "final_answer",
        role: "assistant",
        type: "message",
      },
      latestInput,
      compactionTrigger,
    ])
  })

  test.each(["other-client/1.0", "opencode/2.0.24"])(
    "preserves compaction trigger input with context management disabled for %s",
    async (userAgent) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const input = [
        {
          content: "old content before compaction",
          role: "user",
        },
        {
          encrypted_content: "cipher",
          id: "compaction-1",
          type: "compaction",
        },
        {
          content: "Continue after the latest compaction.",
          role: "user",
        },
        {
          type: "compaction_trigger",
        },
      ]

      const app = createApp()
      const response = await app.request("/v1/responses", {
        body: JSON.stringify({
          input,
          model: "gpt-responses-test",
        }),
        headers: {
          "content-type": "application/json",
          "user-agent": userAgent,
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(
        createResponses.mock.calls[0][0].context_management,
      ).toBeUndefined()
      expect(createResponses.mock.calls[0][0].input).toEqual(input)
    },
  )

  test("preserves custom apply_patch tools for Copilot Responses", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )
    const applyPatchTool = {
      type: "custom",
      name: "apply_patch",
      description: "Edit files with a patch",
      format: {
        type: "grammar",
        syntax: "lark",
        definition: "start: /.+/",
      },
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "gpt-responses-test",
        tools: [applyPatchTool],
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].tools?.[0]).toEqual(applyPatchTool)
  })

  test("fills empty namespace descriptions before forwarding to Copilot Responses", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            call_id: "call-search",
            type: "tool_search_output",
            tools: [
              {
                description: "",
                name: "workspace",
                tools: [],
                type: "namespace",
              },
            ],
          },
        ],
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(
      (
        createResponses.mock.calls[0][0].input?.[0] as {
          tools: Array<{ description: string }>
        }
      )?.tools[0]?.description,
    ).toBe("workspace")
  })

  test.each(["gpt-5.6-sol", "gpt-6"])(
    "disables context management for %s even when enabled",
    async (model) => {
      state.models = {
        object: "list",
        data: [
          {
            capabilities: { limits: { max_prompt_tokens: 272000 } },
            id: model,
            supported_endpoints: ["/responses"],
          },
        ],
      } as typeof state.models
      responsesUtilsDependencies.isContextManagementEnabledForResponses = () =>
        true
      responsesUtilsDependencies.getModelResponsesApiCompactThreshold = () =>
        231200
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({ input: "hello", model }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(
        createResponses.mock.calls[0][0].context_management,
      ).toBeUndefined()
    },
  )

  test("uses root and current sessions for Responses request attribution", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const payload = {
      input: [
        {
          content: [{ text: "SUBAGENT_PROBE", type: "input_text" }],
          role: "user",
        },
      ],
      model: "gpt-responses-test",
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "thread-id": "child-thread",
        "x-codex-parent-thread-id": "parent-thread",
        "x-openai-subagent": "collab_spawn",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)

    const options = createResponses.mock.calls[0][1]
    const expectedSessionId = getUUID("root-session")
    expect(options?.initiator).toBe("agent")
    expect(options?.sessionId).toBe(expectedSessionId)
    expect(options?.requestId).toBe(getUUID("child-thread_"))
    expect(options?.subagentMarker).toEqual({
      agent_id: "child-thread",
      agent_type: "collab_spawn",
      session_id: "root-session",
    })
  })

  test("does not use Codex parent thread header as Responses session", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const payload = {
      input: [
        {
          content: [{ text: "SUBAGENT_PROBE", type: "input_text" }],
          role: "user",
        },
      ],
      model: "gpt-responses-test",
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "x-codex-parent-thread-id": "parent-thread",
        "x-openai-subagent": "collab_spawn",
        "x-session-id": "alternate-session",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)

    const options = createResponses.mock.calls[0][1]
    const expectedSessionId = getUUID("root-session")
    expect(options?.initiator).toBe("user")
    expect(options?.sessionId).toBe(expectedSessionId)
    expect(options?.requestId).toBe(
      generateRequestIdFromPayload(
        { messages: payload.input },
        expectedSessionId,
      ),
    )
    expect(options?.subagentMarker).toBeNull()
  })

  test("uses session affinity for the Responses request id before the codex thread", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [{ text: "hello", type: "input_text" }],
            role: "user",
          },
        ],
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "x-opencode-session-id": " affinity-1 ",
        "thread-id": "child-thread",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)

    const options = createResponses.mock.calls[0][1]
    expect(options?.sessionId).toBe(getUUID("root-session"))
    expect(options?.requestId).toBe(getUUID("affinity-1_"))
  })

  test.each([
    new Headers({
      "session-id": "root-session",
      "x-root-session-id": "plugin-root",
      "x-session-id": "child-session",
    }),
    new Headers({
      "x-root-session-id": "root-session",
      "x-session-id": "child-session",
    }),
    new Headers({ "x-session-id": "root-session" }),
    new Headers({
      "session-id": " ",
      "x-root-session-id": " root-session ",
      "x-session-id": "child-session",
    }),
    new Headers({
      "x-root-session-id": " ",
      "x-session-id": "root-session",
    }),
  ])(
    "attributes differing sessions without a Codex subagent header (%#)",
    async (headers) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const payload = {
        input: [
          {
            content: [{ text: "hello", type: "input_text" }],
            role: "user",
          },
        ],
        model: "gpt-responses-test",
      }

      headers.set("content-type", "application/json")
      headers.set("thread-id", "child-thread")
      headers.set("x-codex-parent-thread-id", "parent-thread")
      const app = createApp()
      const response = await app.request("/v1/responses", {
        body: JSON.stringify(payload),
        headers,
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)

      const options = createResponses.mock.calls[0][1]
      const expectedSessionId = getUUID("root-session")
      expect(options?.initiator).toBe("user")
      expect(options?.requestId).toBe(getUUID("child-thread_"))
      expect(options?.sessionId).toBe(expectedSessionId)
      expect(options?.subagentMarker).toBeNull()
    },
  )

  test("attributes differing sessions independently of x-openai-subagent values", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const payload = {
      input: [
        {
          content: [{ text: "hello", type: "input_text" }],
          role: "user",
        },
      ],
      model: "gpt-responses-test",
    }

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify(payload),
      headers: {
        "content-type": "application/json",
        "session-id": "root-session",
        "thread-id": "child-thread",
        "x-openai-subagent": "unexpected",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]?.initiator).toBe("user")
    expect(createResponses.mock.calls[0][1]?.subagentMarker).toBeNull()
  })

  test.each(
    ["collab_spawn", "compact", "memory_consolidation", "review"].flatMap(
      (agentType) =>
        [false, true].map((withParent) => ({ agentType, withParent })),
    ),
  )(
    "attributes differing sessions regardless of hint $agentType or parent=$withParent",
    async ({ agentType, withParent }) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const app = createApp()
      const response = await app.request("/v1/responses", {
        body: JSON.stringify({
          input: [
            {
              content: [{ text: "hello", type: "input_text" }],
              role: "user",
            },
          ],
          model: "gpt-responses-test",
        }),
        headers: {
          "content-type": "application/json",
          "session-id": "root-session",
          "thread-id": "child-thread",
          ...(withParent ?
            { "x-codex-parent-thread-id": "parent-thread" }
          : {}),
          "x-openai-subagent": agentType,
        },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
      expect(createResponses.mock.calls[0][1]?.initiator).toBe("agent")
      expect(createResponses.mock.calls[0][1]?.subagentMarker).toEqual({
        agent_id: "child-thread",
        agent_type: agentType,
        session_id: "root-session",
      })
    },
  )

  test("omits oversized input images before forwarding to Copilot Responses", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
              vision: {
                max_prompt_image_size: 8,
              },
            },
          },
          id: "gpt-responses-test",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [
              { text: "look", type: "input_text" },
              {
                image_url: `data:image/png;base64,${"A".repeat(16)}`,
                type: "input_image",
              },
            ],
            role: "user",
          },
        ],
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    const image = (
      createResponses.mock.calls[0][0].input as Array<{
        content: Array<{
          detail?: string
          image_url?: string
          text?: string
          type: string
        }>
      }>
    )[0].content[1]
    expect(image.type).toBe("input_image")
    expect(image.detail).toBe("low")
    expect(image.image_url?.startsWith("data:image/png;base64,")).toBe(true)
    expect(image.text).toBeUndefined()
  })

  test("preserves multiple input images before forwarding to Copilot Responses", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
              vision: {
                max_prompt_image_size: 1024,
                max_prompt_images: 1,
              },
            },
          },
          id: "gpt-responses-test",
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const firstImageUrl = `data:image/png;base64,${"A".repeat(8)}`
    const secondImageUrl = `data:image/png;base64,${"B".repeat(8)}`

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [
              { text: "look", type: "input_text" },
              {
                detail: "low",
                image_url: firstImageUrl,
                type: "input_image",
              },
              {
                detail: "low",
                image_url: secondImageUrl,
                type: "input_image",
              },
            ],
            role: "user",
          },
        ],
        model: "gpt-responses-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][0].input).toEqual([
      {
        content: [
          { text: "look", type: "input_text" },
          { detail: "low", image_url: firstImageUrl, type: "input_image" },
          { detail: "low", image_url: secondImageUrl, type: "input_image" },
        ],
        role: "user",
      },
    ])
  })

  const imageInput = (count: number, compaction = false) => {
    const image = {
      image_url: `data:image/png;base64,${"A".repeat(8)}`,
      type: "input_image",
    }
    return [
      { content: [image, image], role: "user" },
      {
        call_id: "call_1",
        output: Array.from({ length: count - 2 }, () => image),
        type: "custom_tool_call_output",
      },
      ...(compaction ? [{ type: "compaction_trigger" }] : []),
    ]
  }

  test("fails a streamed request with 45 input images as context_length_exceeded", async () => {
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: imageInput(45),
        model: "gpt-test",
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
    expect(events.map((event) => event.type)).toEqual([
      "error",
      "response.failed",
    ])
    const failed = events[1]
    expect(failed.type === "response.failed" && failed.response.error).toEqual({
      code: "context_length_exceeded",
      message: expect.stringContaining("has 45 images") as unknown as string,
    })
    expect(createResponses).not.toHaveBeenCalled()
  })

  test("rejects a non-streaming request with 45 input images with HTTP 400", async () => {
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ input: imageInput(45), model: "gpt-test" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: "context_length_exceeded", type: "invalid_request_error" },
    })
    expect(createResponses).not.toHaveBeenCalled()
  })

  test("applies the configured image threshold inclusively and exempts compaction", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )
    const app = createApp()
    const send = (images: number, compact = false) =>
      app.request("/v1/responses", {
        body: JSON.stringify({
          input: imageInput(images, compact),
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

    responsesHandlerDependencies.getResponsesImageSoftLimit = () => 52
    expect((await send(51)).status).toBe(200)
    responsesHandlerDependencies.getResponsesImageSoftLimit = () => 3
    const blocked = await send(3)
    expect(blocked.status).toBe(400)
    expect(blocked.headers.has("x-trace-id")).toBe(true)
    expect(await blocked.text()).toContain("responsesImageSoftLimit: 3")
    expect((await send(4)).status).toBe(400)
    expect((await send(4, true)).status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(2)
  })

  test.each([
    { compaction: false, images: 44 },
    { compaction: true, images: 49 },
  ])(
    "forwards $images input images (compaction trigger: $compaction)",
    async ({ compaction, images }) => {
      createResponses.mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: imageInput(images, compaction),
          model: "gpt-test",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })

      expect(response.status).toBe(200)
      expect(createResponses).toHaveBeenCalledTimes(1)
    },
  )

  test("enables vision header option when input images appear only in tool call outputs", async () => {
    createResponses.mockImplementation((payload) =>
      Promise.resolve(createResponsesResult(payload.model)),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            content: [{ text: "take a screenshot", type: "input_text" }],
            role: "user",
          },
          {
            call_id: "call_vision_1",
            output: [
              {
                detail: "low",
                image_url: `data:image/png;base64,${"A".repeat(8)}`,
                type: "input_image",
              },
            ],
            status: "completed",
            type: "function_call_output",
          },
        ],
        model: "gpt-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(1)
    expect(createResponses.mock.calls[0][1]).toMatchObject({
      initiator: "agent",
      vision: true,
    })
  })

  test("records usage from failed streaming responses and falls back to interaction id", async () => {
    createResponses.mockImplementation(() =>
      Promise.resolve(
        streamChunks([
          {
            data: JSON.stringify({
              response: {
                copilot_usage: {
                  total_nano_aiu: 1234,
                },
                created_at: 0,
                error: {
                  message: "request failed",
                },
                id: "resp_123",
                incomplete_details: null,
                instructions: null,
                metadata: null,
                model: "gpt-responses-test",
                object: "response",
                output: [],
                output_text: "",
                parallel_tool_calls: false,
                status: "failed",
                temperature: null,
                tool_choice: "auto",
                tools: [],
                top_p: null,
                usage: {
                  input_tokens: 5,
                  input_tokens_details: {
                    cached_tokens: 1,
                  },
                  output_tokens: 2,
                  total_tokens: 7,
                },
              },
              sequence_number: 1,
              type: "response.failed",
            }),
            event: "response.failed",
            id: "event_1",
          },
        ]),
      ),
    )

    const app = createApp()
    const payload = {
      input: "hello",
      model: "gpt-responses-test",
      stream: true,
    }

    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    })

    expect(response.status).toBe(200)
    await response.text()

    const eventsResponse = await app.request(
      "/token-usage/events?period=day&page=1&page_size=10",
    )
    expect(eventsResponse.status).toBe(200)

    const page = (await eventsResponse.json()) as {
      items: Array<{
        cache_read_input_tokens: number
        cost: {
          amount: number
          currency: string
          source: string
          total_cost_nanos: number
        } | null
        input_tokens: number
        output_tokens: number
        session_id: string
        total_nano_aiu: number | null
        total_tokens: number
      }>
    }
    expect(page.items).toHaveLength(1)

    const expectedRequestId = generateRequestIdFromPayload({
      messages: payload.input,
    })
    const expectedInteractionId = getUUID(expectedRequestId)

    expect(page.items[0]?.session_id).toBe(expectedInteractionId)
    expect(page.items[0]?.cache_read_input_tokens).toBe(1)
    expect(page.items[0]?.input_tokens).toBe(4)
    expect(page.items[0]?.output_tokens).toBe(2)
    expect(page.items[0]?.total_nano_aiu).toBe(1234)
    expect(page.items[0]?.total_tokens).toBe(7)
    expect(page.items[0]?.cost).toEqual({
      amount: 0.000000012,
      currency: "USD",
      source: "copilot_aiu",
      total_cost_nanos: 12,
    })
  })
})

describe("responses handler upstream header forwarding across fallbacks", () => {
  const createMessagesResponse = (
    model: string,
    headers: Record<string, string> = {},
  ) =>
    new Response(
      JSON.stringify({
        content: [{ text: "hi", type: "text" }],
        id: "msg_123",
        model,
        role: "assistant",
        stop_reason: "end_turn",
        stop_sequence: null,
        type: "message",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "application/json", ...headers } },
    )

  const createChatResponse = (model: string): ChatCompletionResponse => ({
    choices: [
      {
        finish_reason: "stop",
        index: 0,
        logprobs: null,
        message: { content: "hi", role: "assistant" },
      },
    ],
    created: 0,
    id: "chatcmpl_1",
    model,
    object: "chat.completion",
    usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
  })

  async function* createChatStream(
    model: string,
    includeUsage = true,
  ): AsyncGenerator<ChatCompletionChunk> {
    await Promise.resolve()
    yield {
      choices: [
        {
          delta: { content: "hi" },
          finish_reason: null,
          index: 0,
          logprobs: null,
        },
      ],
      created: 0,
      id: "chatcmpl_1",
      model,
      object: "chat.completion.chunk",
    }
    if (includeUsage) {
      yield {
        choices: [],
        created: 0,
        id: "chatcmpl_1",
        model,
        object: "chat.completion.chunk",
        copilot_usage: {
          token_details: [
            {
              batch_size: 1,
              cost_per_batch: 2,
              token_count: 3,
              token_type: "input",
            },
          ],
          total_nano_aiu: 1_500_000,
        },
      }
    }
    yield {
      choices: [
        {
          delta: {},
          finish_reason: "stop",
          index: 0,
          logprobs: null,
        },
      ],
      created: 0,
      id: "chatcmpl_1",
      model,
      object: "chat.completion.chunk",
      ...(includeUsage ?
        {
          usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
          copilot_usage: { total_nano_aiu: 1_500_000 },
        }
      : {}),
    }
  }

  test("forwards upstream quota headers for messages fallback non-stream", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "claude-fallback-test",
          supported_endpoints: ["/v1/messages"],
        },
      ],
    } as typeof state.models

    responsesMessagesDependencies.executeMessagesTarget = mock(
      (_context: Context, payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          createMessagesResponse(payload.model, {
            "x-quota-snapshot-premium_interactions": "ent=300;rem=60",
            "x-usage-ratelimit-weekly":
              "remaining=6;resetAt=2026-07-07T12:00:00.000Z",
          }),
        ),
    )

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "claude-fallback-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("x-quota-snapshot-premium_interactions")).toBe(
      "ent=300;rem=60",
    )
    expect(response.headers.get("x-usage-ratelimit-weekly")).toBe(
      "remaining=6;resetAt=2026-07-07T12:00:00.000Z",
    )
  })

  test("compacts replay input before messages fallback translation", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "claude-fallback-test",
          supported_endpoints: ["/v1/messages"],
        },
      ],
    } as typeof state.models

    let capturedMessages: unknown[] = []
    const handleMessages = mock(
      (_context: Context, payload: AnthropicMessagesPayload) => {
        capturedMessages = payload.messages
        return Promise.resolve(createMessagesResponse(payload.model))
      },
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          { type: "message", role: "user", content: "old" },
          {
            type: "compaction",
            id: "cmp_1",
            encrypted_content: encodeMessagesCompaction("summary"),
          },
          { type: "message", role: "user", content: "fresh" },
        ],
        model: "claude-fallback-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(handleMessages).toHaveBeenCalledTimes(1)
    const [firstMessage] = capturedMessages
    if (
      !firstMessage
      || typeof firstMessage !== "object"
      || !("content" in firstMessage)
      || typeof firstMessage.content !== "string"
    ) {
      throw new Error("Expected compacted user message")
    }
    expect(firstMessage).toMatchObject({ role: "user" })
    expect(firstMessage.content).toContain("summary")
    expect(capturedMessages[1]).toMatchObject({ role: "user" })
  })

  test("forwards upstream quota headers for chat fallback stream", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(
          attachResponseHeaders(
            createChatStream(payload.model),
            new Headers({
              "x-quota-snapshot-premium_interactions": "ent=400;rem=80",
              "x-usage-ratelimit-session":
                "remaining=4;resetAt=2026-07-05T14:00:00.000Z",
            }),
          ),
        ),
    ) as typeof responsesChatDependencies.createChatCompletions

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
        stream: true,
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("x-quota-snapshot-premium_interactions")).toBe(
      "ent=400;rem=80",
    )
    expect(response.headers.get("x-usage-ratelimit-session")).toBe(
      "remaining=4;resetAt=2026-07-05T14:00:00.000Z",
    )
    const body = await response.text()
    const completedEvents = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>)
      .filter((event) => event.type === "response.completed")

    expect(completedEvents).toHaveLength(1)
    expect(completedEvents[0]).toMatchObject({
      response: {
        copilot_usage: {
          total_nano_aiu: 1_500_000,
        },
        output_text: "hi",
        status: "completed",
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        },
      },
    })

    const eventsResponse = await app.request(
      "/token-usage/events?period=day&page=1&page_size=10",
    )
    const page = (await eventsResponse.json()) as {
      items: Array<{
        nano_cost_input: number | null
        total_nano_aiu: number | null
      }>
    }
    expect(page.items[0]).toMatchObject({
      nano_cost_input: 6,
      total_nano_aiu: 1_500_000,
    })
  })

  test("passes the client signal to chat fallback requests", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    let clientSignal: AbortSignal | undefined
    responsesChatDependencies.createChatCompletions = mock(
      (_payload, options: { clientSignal?: AbortSignal } | undefined) => {
        clientSignal = options?.clientSignal
        return Promise.resolve(createChatResponse("chat-fallback-test"))
      },
    ) as typeof responsesChatDependencies.createChatCompletions

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(clientSignal).toBeInstanceOf(AbortSignal)
  })

  test("flushes a completed chat fallback stream without a final usage chunk", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(createChatStream(payload.model, false)),
    ) as typeof responsesChatDependencies.createChatCompletions

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
        stream: true,
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })
    const body = await response.text()
    const completedEvents = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>)
      .filter((event) => event.type === "response.completed")

    expect(completedEvents).toHaveLength(1)
    expect(completedEvents[0]).toMatchObject({
      response: {
        output_text: "hi",
        status: "completed",
        usage: null,
      },
    })
  })

  test("emits failure when the upstream throws after stop and usage", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    async function* completedThenFailed(
      model: string,
    ): AsyncGenerator<ChatCompletionChunk> {
      yield* createChatStream(model)
      throw new Error("upstream failed after completion")
    }

    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(completedThenFailed(payload.model)),
    ) as typeof responsesChatDependencies.createChatCompletions

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
        stream: true,
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })
    const body = await response.text()
    const terminalTypes = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>)
      .map((event) => event.type)
      .filter((type) =>
        [
          "response.completed",
          "response.incomplete",
          "response.failed",
        ].includes(String(type)),
      )

    expect(terminalTypes).toEqual(["response.failed"])
  })

  test("compacts replay input before chat fallback translation", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: {
              max_prompt_tokens: 128000,
            },
          },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    let capturedMessages: unknown[] = []
    const createChatCompletions = mock((payload: ChatCompletionsPayload) => {
      capturedMessages = payload.messages
      return Promise.resolve(createChatResponse(payload.model))
    })
    responsesChatDependencies.createChatCompletions = createChatCompletions

    const app = createApp()
    const response = await app.request("/v1/responses", {
      body: JSON.stringify({
        input: [
          { type: "message", role: "user", content: "old" },
          {
            type: "compaction",
            id: "cmp_1",
            encrypted_content: encodeMessagesCompaction("summary"),
          },
          { type: "message", role: "user", content: "fresh" },
        ],
        model: "chat-fallback-test",
      }),
      headers: {
        "content-type": "application/json",
      },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createChatCompletions).toHaveBeenCalledTimes(1)
    expect(capturedMessages).toEqual([{ role: "user", content: "fresh" }])
  })
  test("tolerates upstream stream events shaped as SSE envelopes (no direct choices)", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            limits: { max_prompt_tokens: 128000 },
          },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    // 真实 createChatCompletions 流式返回 fetch-event-stream 的 envelope
    // （{ data: "<json string>" }），不是裸 ChatCompletionChunk。
    // 复现线上 bug：chat-handler 直接 for-await envelope 当 chunk，
    // 读 chunk.choices.length 时崩（envelope 无 choices 字段）。
    async function* createEnvelopeStream(
      model: string,
    ): AsyncGenerator<{ data: string; event?: string }> {
      await Promise.resolve()
      yield {
        data: JSON.stringify({
          choices: [
            {
              delta: { content: "hi" },
              finish_reason: null,
              index: 0,
              logprobs: null,
            },
          ],
          created: 0,
          id: "chatcmpl_1",
          model,
        }),
      }
      yield {
        data: JSON.stringify({
          choices: [
            {
              delta: {},
              finish_reason: "stop",
              index: 0,
              logprobs: null,
            },
          ],
          created: 0,
          id: "chatcmpl_1",
          model,
          usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
        }),
      }
      yield { data: "[DONE]" }
    }

    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(createEnvelopeStream(payload.model)),
    )

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    const body = await response.text()
    const types = body
      .split("\n")
      .filter((line) => line.startsWith("event:"))
      .map((line) => line.slice(6).trim())

    // 红→绿判据：envelope 流应被解包成 chunk 后正常完成，
    // 而不是因 chunk.choices 为 undefined 抛错发 response.failed。
    expect(types).toContain("response.completed")
    expect(types).not.toContain("response.failed")
  })

  test("streams chunk progress and a final check for a completed chat fallback", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models
    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(createChatStream(payload.model)),
    ) as typeof responsesChatDependencies.createChatCompletions
    const stdout = captureStreamLogs()

    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "chat-fallback-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      const body = await response.text()
      expect(body).toContain("response.completed")
    } finally {
      stdout.restore()
    }

    const entries = stdout.entries().map((entry) => entry.trim())
    expect(entries[0]).toBe("↪ chat-fallback-test 1")
    expect(entries.at(-1)?.startsWith("↪ chat-fallback-test 3 ✓")).toBe(true)
    expect(entries.filter((entry) => entry.includes("✓"))).toHaveLength(1)
  })

  test("omits the completion check when a chat fallback stream fails", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models
    async function* failingChatStream(
      model: string,
    ): AsyncGenerator<ChatCompletionChunk> {
      yield* createChatStream(model, false)
      throw new Error("upstream interrupted")
    }
    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(failingChatStream(payload.model)),
    ) as typeof responsesChatDependencies.createChatCompletions
    const stdout = captureStreamLogs()
    let body: string

    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "chat-fallback-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      body = await response.text()
    } finally {
      stdout.restore()
    }

    expect(body).toContain("response.failed")
    const entries = stdout.entries().map((entry) => entry.trim())
    expect(entries).toContain("↪ chat-fallback-test 1")
    expect(entries.some((entry) => entry.includes("✓"))).toBe(false)
    expect(stdout.entries().at(-1)?.endsWith("\n")).toBe(true)
  })

  test("returns 502 when a streaming chat fallback request receives a non-streaming response", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models
    responsesChatDependencies.createChatCompletions = mock(() =>
      Promise.resolve({
        id: "chatcmpl-nonstream",
        object: "chat.completion",
        created: 1,
        model: "chat-fallback-test",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "unexpected json" },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
      } as ChatCompletionResponse),
    )

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: {
        message: "Chat Completions fallback did not return a completion",
        type: "invalid_request_error",
      },
    })
  })

  test("returns 502 when a non-streaming chat fallback request receives a stream", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models
    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(createChatStream(payload.model)),
    ) as typeof responsesChatDependencies.createChatCompletions

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: "hello",
        model: "chat-fallback-test",
        stream: false,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: {
        message: "Chat Completions fallback returned a stream",
        type: "invalid_request_error",
      },
    })
  })

  test("emits response.failed without completion check when SSE writing fails during chat fallback", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models
    responsesChatDependencies.createChatCompletions = mock(
      (payload: ChatCompletionsPayload) =>
        Promise.resolve(createChatStream(payload.model)),
    ) as typeof responsesChatDependencies.createChatCompletions
    const writeSpy = spyOn(
      SSEStreamingApi.prototype,
      "writeSSE",
    ).mockRejectedValueOnce(new Error("downstream write failed"))
    const stdout = captureStreamLogs()
    let body: string

    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "chat-fallback-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(response.status).toBe(200)
      body = await response.text()
    } finally {
      writeSpy.mockRestore()
      stdout.restore()
    }

    expect(body).toContain("event: response.failed")
    expect(body).toContain("downstream write failed")
    expect(body).not.toContain("event: response.completed")
    expect(stdout.entries().some((entry) => entry.includes("✓"))).toBe(false)
  })
})

describe("Responses compaction stream IDs", () => {
  for (const [transport, supportedEndpoints] of [
    ["http", ["/responses"]],
    ["websocket", ["/responses", "ws:/responses"]],
  ] as const) {
    test.each([true, false])(
      `keeps one response and checkpoint over ${transport} with SSE event names=%s`,
      async (includeEventName) => {
        modelEntry("gpt-test").supported_endpoints = [...supportedEndpoints]
        const checkpoint = {
          id: "checkpoint-added",
          type: "compaction",
          encrypted_content: "final-checkpoint",
        } as const
        const events: Array<ResponseStreamEvent> = [
          {
            type: "response.created",
            sequence_number: 0,
            response: {
              ...createResponsesResult("gpt-test"),
              id: "response-created",
              status: "in_progress",
            },
          },
          {
            type: "response.in_progress",
            sequence_number: 1,
            response: {
              ...createResponsesResult("gpt-test"),
              id: "response-in-progress",
              status: "in_progress",
            },
          },
          {
            type: "response.output_item.added",
            sequence_number: 2,
            output_index: 0,
            item: { ...checkpoint, encrypted_content: "initial-checkpoint" },
          },
          {
            type: "response.output_item.done",
            sequence_number: 3,
            output_index: 0,
            item: { ...checkpoint, id: "checkpoint-done" },
          },
          {
            type: "response.completed",
            sequence_number: 4,
            response: {
              ...createResponsesResult("gpt-test"),
              id: "response-completed",
              output: [
                {
                  ...checkpoint,
                  id: "checkpoint-completed",
                  encrypted_content: "rewrapped-checkpoint",
                },
              ],
            },
          },
        ]
        const instructions = "x".repeat(256 * 1024)
        const rawFrames = events.map((event) => {
          const frame =
            "response" in event ?
              { ...event, response: { ...event.response, instructions } }
            : event
          return ` ${JSON.stringify(frame)} `
        })
        createResponses.mockImplementation(() =>
          Promise.resolve(
            streamChunks(
              rawFrames.map((data, index) => {
                const chunk =
                  transport === "websocket" ?
                    createResponsesWebSocketStreamChunk(data)
                  : { data, event: events[index].type }
                return {
                  ...chunk,
                  event: includeEventName ? chunk.event : undefined,
                }
              }),
            ),
          ),
        )

        const parseSpy = spyOn(JSON, "parse")
        let body: string
        try {
          const response = await createApp().request("/v1/responses", {
            body: JSON.stringify({
              input: [
                { role: "user", content: "Compact this conversation." },
                { type: "compaction_trigger" },
              ],
              model: "gpt-test",
              stream: true,
            }),
            headers: { "content-type": "application/json" },
            method: "POST",
          })
          expect(response.status).toBe(200)
          body = await response.text()
          for (const data of rawFrames) {
            expect(
              parseSpy.mock.calls.filter(([input]) => input === data),
            ).toHaveLength(1)
          }
        } finally {
          parseSpy.mockRestore()
        }
        expect(body).toContain(`data: ${rawFrames[0]}\n`)
        const forwarded = body
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)

        expect(createResponses.mock.calls[0][1].transport).toBe(transport)
        expect(forwarded.map((event) => event.type)).toEqual(
          events.map((event) => event.type),
        )
        const checkpointIds = new Set<string | undefined>()
        for (const event of forwarded) {
          if ("response" in event) {
            expect(event.response.id).toBe("response-created")
          }
          if (event.type === "response.output_item.done") {
            expect(event.item).toEqual(checkpoint)
            checkpointIds.add(event.item.id)
          }
          if (event.type === "response.completed") {
            expect(event.response.output).toEqual([checkpoint])
            for (const item of event.response.output) checkpointIds.add(item.id)
          }
        }
        expect([...checkpointIds]).toEqual([checkpoint.id])
      },
    )
  }
})

describe("responses handler interrupted streams", () => {
  test("delivers failure events when the Messages stream ends before initialization", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "claude",
            limits: { max_prompt_tokens: 128000 },
            object: "model_capabilities",
            supports: { tool_calls: true },
            tokenizer: "o200k_base",
            type: "chat",
          },
          id: "claude-test",
          model_picker_enabled: true,
          name: "Claude Test",
          object: "model",
          preview: false,
          supported_endpoints: ["/v1/messages"],
          vendor: "anthropic",
          version: "test",
        },
      ],
    }
    const handleMessages = mock(
      (_context: Context, _payload: AnthropicMessagesPayload) =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close()
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        ),
    )
    responsesMessagesDependencies.executeMessagesTarget = handleMessages

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        model: "claude-test",
        input: [{ role: "user", type: "message", content: "hi" }],
        stream: true,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type") ?? "").toContain(
      "text/event-stream",
    )

    const body = await response.text()
    const events = body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as { type: string })

    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.in_progress",
      "error",
      "response.failed",
    ])
  })
})

describe("responses handler native stream logging", () => {
  const completedResponse = {
    created_at: 0,
    error: null,
    id: "resp_stream_test",
    incomplete_details: null,
    instructions: null,
    metadata: null,
    model: "gpt-responses-test",
    object: "response",
    output: [],
    output_text: "hi",
    parallel_tool_calls: false,
    status: "completed",
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  }

  test("logs prompt-visible progress for a completed native Responses stream", async () => {
    createResponses.mockImplementation(() =>
      Promise.resolve(
        streamChunks([
          {
            data: JSON.stringify({
              response: { ...completedResponse, usage: null },
              type: "response.created",
            }),
            event: "response.created",
          },
          {
            data: JSON.stringify({
              delta: "hi",
              type: "response.output_text.delta",
            }),
            event: "response.output_text.delta",
          },
          {
            data: JSON.stringify({
              response: completedResponse,
              type: "response.completed",
            }),
            event: "response.completed",
          },
        ]),
      ),
    )
    const stdout = captureStreamLogs()

    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "gpt-responses-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(response.headers.get("content-type") ?? "").toContain(
        "text/event-stream",
      )
      await response.text()
    } finally {
      stdout.restore()
    }

    const entries = stdout.entries().map((entry) => entry.trim())
    expect(entries[0]).toBe("↪ gpt-responses-test 1")
    expect(entries.at(-1)?.startsWith("↪ gpt-responses-test 3 ✓")).toBe(true)
    expect(entries.filter((entry) => entry.includes("✓"))).toHaveLength(1)
  })

  for (const terminalType of ["response.failed", "response.incomplete"]) {
    test(`omits the completion check for ${terminalType}`, async () => {
      createResponses.mockImplementation(() =>
        Promise.resolve(
          streamChunks([
            {
              data: JSON.stringify({
                response: {
                  ...completedResponse,
                  status:
                    terminalType === "response.failed" ? "failed" : (
                      "incomplete"
                    ),
                },
                type: terminalType,
              }),
              event: terminalType,
            },
          ]),
        ),
      )
      const stdout = captureStreamLogs()

      try {
        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({
            input: "hello",
            model: "gpt-responses-test",
            stream: true,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
        await response.text()
      } finally {
        stdout.restore()
      }

      const entries = stdout.entries().map((entry) => entry.trim())
      expect(entries).toContain("↪ gpt-responses-test 1")
      expect(entries.some((entry) => entry.includes("✓"))).toBe(false)
      expect(stdout.entries().at(-1)?.endsWith("\n")).toBe(true)
    })
  }

  test("omits the completion check when the upstream stream throws", async () => {
    createResponses.mockImplementation(() =>
      Promise.resolve(
        (async function* () {
          await Promise.resolve()
          yield {
            data: JSON.stringify({
              response: { ...completedResponse, usage: null },
              type: "response.created",
            }),
            event: "response.created",
          }
          throw new Error("upstream interrupted")
        })(),
      ),
    )
    const stdout = captureStreamLogs()

    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "gpt-responses-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      const body = await response.text()
      expect(body).toContain("response.failed")
    } finally {
      stdout.restore()
    }

    const entries = stdout.entries().map((entry) => entry.trim())
    expect(entries).toContain("↪ gpt-responses-test 1")
    expect(entries.some((entry) => entry.includes("✓"))).toBe(false)
    expect(stdout.entries().at(-1)?.endsWith("\n")).toBe(true)
  })
})

describe("Responses 取消请求后的完成日志", () => {
  test.each(["native", "chat"] as const)(
    "%s 上游取消后继续完成时不打印成功标记",
    async (backend) => {
      const release = Promise.withResolvers<void>()
      const finished = Promise.withResolvers<void>()
      const model =
        backend === "native" ? "gpt-responses-test" : "chat-fallback-test"
      state.models!.data[0].id = model
      state.models!.data[0].supported_endpoints = [
        backend === "native" ? "/responses" : "/v1/chat/completions",
      ]
      if (backend === "native") {
        createResponses.mockImplementation(() =>
          Promise.resolve(
            (async function* () {
              yield {
                event: "response.created",
                data: JSON.stringify({
                  type: "response.created",
                  response: createResponsesResult(model),
                }),
              }
              await release.promise
              yield {
                event: "response.completed",
                data: JSON.stringify({
                  type: "response.completed",
                  response: {
                    ...createResponsesResult(model),
                    usage: {
                      input_tokens: 2,
                      output_tokens: 1,
                      total_tokens: 3,
                    },
                  },
                }),
              }
            })(),
          ),
        )
      } else {
        responsesChatDependencies.createChatCompletions = mock(() =>
          Promise.resolve(
            (async function* () {
              yield {
                choices: [
                  {
                    index: 0,
                    delta: { content: "hi" },
                    finish_reason: null,
                    logprobs: null,
                  },
                ],
                created: 0,
                id: "chat-aborted",
                model,
              }
              await release.promise
              yield {
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: "stop" as const,
                    logprobs: null,
                  },
                ],
                created: 0,
                id: "chat-aborted",
                model,
                usage: {
                  prompt_tokens: 2,
                  completion_tokens: 1,
                  total_tokens: 3,
                },
              }
            })(),
          ),
        )
      }
      const close = Reflect.get(SSEStreamingApi.prototype, "close")
      const closed = spyOn(
        SSEStreamingApi.prototype,
        "close",
      ).mockImplementation(async function (this: SSEStreamingApi) {
        await close.call(this)
        finished.resolve()
      })
      const stdout = captureStreamLogs()
      const controller = new AbortController()
      try {
        const response = await createApp().request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: "hello", stream: true }),
          signal: controller.signal,
        })
        const reader = response.body!.getReader()
        expect((await reader.read()).done).toBe(false)
        controller.abort()
        await reader.cancel()
        release.resolve()
        await finished.promise
        expect(stdout.entries().some((entry) => entry.includes("✓"))).toBe(
          false,
        )
        expect(stdout.entries().at(-1)?.endsWith("\n")).toBe(true)
      } finally {
        release.resolve()
        stdout.restore()
        closed.mockRestore()
      }
    },
  )
})

describe("Responses Chat fallback 带内错误", () => {
  test.each([
    { event: "error", data: JSON.stringify({ message: "upstream failed" }) },
    { data: JSON.stringify({ error: { message: "upstream failed" } }) },
    { error: { message: "upstream failed" } },
    { event: "error", data: "upstream failed" },
    { event: "error", data: "{invalid" },
    { event: "error", data: "" },
  ])("保留错误前输出及尾用量，仅发送 failed：%p", async (failure) => {
    const model = "chat-fallback-test"
    state.models!.data[0].id = model
    state.models!.data[0].supported_endpoints = ["/chat/completions"]
    const makeChunk = (
      choices: ChatCompletionChunk["choices"],
      usage?: ChatCompletionChunk["usage"],
    ) => ({
      id: "chatcmpl-inband-error",
      object: "chat.completion.chunk",
      model,
      created: 0,
      choices,
      usage,
    })
    const before = makeChunk(
      [
        {
          index: 0,
          delta: { content: "partial" },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
      { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    )
    const after = makeChunk(
      [
        {
          index: 0,
          delta: { content: "hidden" },
          finish_reason: null,
          logprobs: null,
        },
      ],
      { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    )
    const upstream = streamChunks([
      { data: JSON.stringify(before) },
      failure,
      {
        data: JSON.stringify({
          ...after,
          copilot_usage: { total_nano_aiu: 7_000_000 },
        }),
      },
    ])
    attachResponseHeaders(
      upstream,
      new Headers({ "x-usage-ratelimit-session": "review-rate" }),
    )
    responsesChatDependencies.createChatCompletions = mock(() =>
      Promise.resolve(upstream),
    )
    const close = Reflect.get(SSEStreamingApi.prototype, "close")
    const closed = Promise.withResolvers<boolean>()
    const cleanup = spyOn(
      SSEStreamingApi.prototype,
      "close",
    ).mockImplementation(async function (this: SSEStreamingApi) {
      await close.call(this)
      closed.resolve(this.closed)
    })
    const stdout = captureStreamLogs()
    try {
      const response = await createApp().request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "hello", stream: true }),
      })
      const body = await response.text()
      const events = body
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map(
          (line) =>
            JSON.parse(line.slice(6)) as {
              type: string
              sequence_number: number
              response?: ResponsesResult
            },
        )
      expect(
        events
          .filter((event) =>
            [
              "response.completed",
              "response.incomplete",
              "response.failed",
            ].includes(event.type),
          )
          .map((event) => event.type),
      ).toEqual(["response.failed"])
      expect(events.at(-1)?.response).toMatchObject({
        status: "failed",
        output_text: "partial",
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
        copilot_usage: { total_nano_aiu: 7_000_000 },
      })
      expect(typeof events.at(-1)?.response?.error?.message).toBe("string")
      expect(body).not.toContain("hidden")
      expect(events.map((event) => event.sequence_number)).toEqual(
        events.map((_, index) => index),
      )
      expect(response.headers.get("x-usage-ratelimit-session")).toBe(
        "review-rate",
      )
      expect(await closed.promise).toBe(true)
      expect(stdout.entries().some((entry) => entry.includes("✓"))).toBe(false)
      expect(stdout.entries().at(-1)?.endsWith("\n")).toBe(true)
    } finally {
      stdout.restore()
      cleanup.mockRestore()
    }
  })
})

describe("Responses Chat fallback generation failures", () => {
  const model = "chat-fallback-test"
  const metadata = {
    id: "chatcmpl-generation-failure",
    object: "chat.completion.chunk",
    model,
    created: 0,
  }
  const upstreamError = {
    code: "generation_failed",
    message: "The upstream generator could not finish this completion.",
    type: "server_error",
  }
  const errorUsage = {
    prompt_tokens: 11,
    completion_tokens: 2,
    total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 3 },
  }
  const errorCost = {
    total_nano_aiu: 1_500_000,
    token_details: [
      { batch_size: 1, cost_per_batch: 2, token_count: 8, token_type: "input" },
      {
        batch_size: 1,
        cost_per_batch: 3,
        token_count: 2,
        token_type: "output",
      },
    ],
  }
  let app: Hono

  beforeEach(() => {
    state.models!.data[0].id = model
    state.models!.data[0].supported_endpoints = ["/chat/completions"]
    app = new Hono()
    app.use(traceIdMiddleware)
    app.use(requestEventsMiddleware(undefined, 0))
    app.route("/v1/responses", responsesRoutes)
    app.route("/token-usage", tokenUsageRoute)
  })

  test.each([
    { signal: "finish_reason:error", trailingUsage: false },
    { signal: "finish_reason:error", trailingUsage: true },
    { signal: "top-level error", trailingUsage: false },
    { signal: "top-level error", trailingUsage: true },
  ])(
    "streams one failed terminal and records error usage once for %p",
    async (failure) => {
      const failurePayload = {
        ...(failure.signal === "finish_reason:error" ?
          {
            ...metadata,
            choices: [
              { index: 0, delta: {}, finish_reason: "error", logprobs: null },
            ],
          }
        : { error: upstreamError }),
        usage: errorUsage,
        copilot_usage: errorCost,
      }
      const payloads: Array<Record<string, unknown>> = [
        {
          ...metadata,
          choices: [
            {
              index: 0,
              delta: { content: "Partial answer" },
              finish_reason: null,
              logprobs: null,
            },
          ],
        },
        failurePayload,
        failurePayload,
      ]
      if (failure.trailingUsage) {
        payloads.push({
          ...metadata,
          choices: [],
          usage: {
            prompt_tokens: 17,
            completion_tokens: 4,
            total_tokens: 21,
            prompt_tokens_details: { cached_tokens: 5 },
          },
          copilot_usage: {
            total_nano_aiu: 2_500_000,
            token_details: [
              {
                batch_size: 1,
                cost_per_batch: 2,
                token_count: 12,
                token_type: "input",
              },
              {
                batch_size: 1,
                cost_per_batch: 3,
                token_count: 4,
                token_type: "output",
              },
            ],
          },
        })
      }
      payloads.push({
        ...metadata,
        choices: [
          {
            index: 0,
            delta: { content: "hidden after failure" },
            finish_reason: "stop",
            logprobs: null,
          },
        ],
      })
      responsesChatDependencies.createChatCompletions = mock(() =>
        Promise.resolve(
          streamChunks([
            ...payloads.map((payload) => ({ data: JSON.stringify(payload) })),
            { data: "[DONE]" },
          ]),
        ),
      )
      const stdout = captureStreamLogs()
      try {
        const response = await app.request("/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: "hello", stream: true }),
        })
        expect(response.status).toBe(200)
        const body = await response.text()
        const events = body
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
        expect(
          events
            .filter((event) =>
              [
                "response.completed",
                "response.incomplete",
                "response.failed",
              ].includes(event.type),
            )
            .map((event) => event.type),
        ).toEqual(["response.failed"])
        const terminal = events.find(
          (event) => event.type === "response.failed",
        )
        expect(terminal?.response).toMatchObject({
          status: "failed",
          output_text: "Partial answer",
          usage: {
            input_tokens: failure.trailingUsage ? 17 : 11,
            output_tokens: failure.trailingUsage ? 4 : 2,
            total_tokens: failure.trailingUsage ? 21 : 13,
            input_tokens_details: {
              cached_tokens: failure.trailingUsage ? 5 : 3,
            },
          },
          copilot_usage: {
            total_nano_aiu: failure.trailingUsage ? 2_500_000 : 1_500_000,
          },
        })
        expect(typeof terminal?.response.error?.message).toBe("string")
        expect(terminal?.response.error?.message.length).toBeGreaterThan(0)
        if (failure.signal === "top-level error") {
          expect(terminal?.response.error).toMatchObject({
            code: upstreamError.code,
            message: upstreamError.message,
          })
        }
        expect(body).not.toContain("hidden after failure")
        expect(stdout.entries().some((entry) => entry.includes("✓"))).toBe(
          false,
        )

        const pageResponse = await app.request(
          "/token-usage/events?period=day&page=1&page_size=10",
        )
        const page = (await pageResponse.json()) as {
          items: Array<TokenUsageEventRecord>
        }
        expect(page.items).toHaveLength(1)
        expect(page.items[0]).toMatchObject({
          endpoint: "responses",
          model,
          request_outcome: "error",
          input_tokens: failure.trailingUsage ? 12 : 8,
          cache_read_input_tokens: failure.trailingUsage ? 5 : 3,
          output_tokens: failure.trailingUsage ? 4 : 2,
          total_tokens: failure.trailingUsage ? 21 : 13,
          total_nano_aiu: failure.trailingUsage ? 2_500_000 : 1_500_000,
          nano_cost_input: failure.trailingUsage ? 24 : 16,
          nano_cost_output: failure.trailingUsage ? 12 : 6,
        })
      } finally {
        stdout.restore()
      }
    },
  )

  test.each(["finish_reason:error", "top-level error"])(
    "returns an HTTP failure and records usage once for nonstream %s",
    async (signal) => {
      const upstream = {
        ...(signal === "finish_reason:error" ?
          {
            ...metadata,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Partial answer" },
                finish_reason: "error",
                logprobs: null,
              },
            ],
          }
        : { error: upstreamError }),
        usage: errorUsage,
        copilot_usage: errorCost,
      }
      responsesChatDependencies.createChatCompletions = mock(() =>
        Promise.resolve(upstream),
      ) as typeof responsesChatDependencies.createChatCompletions

      const response = await app.request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "hello", stream: false }),
      })
      expect(response.status).toBeGreaterThanOrEqual(500)
      expect(response.status).toBeLessThan(600)
      const body = (await response.json()) as {
        status?: string
        error?: { code?: string; message?: string }
      }
      expect(body.status).not.toBe("completed")
      expect(typeof body.error?.message).toBe("string")
      expect(body.error?.message?.length).toBeGreaterThan(0)
      if (signal === "top-level error") {
        expect(body.error).toMatchObject({
          code: upstreamError.code,
          message: upstreamError.message,
        })
      }

      const pageResponse = await app.request(
        "/token-usage/events?period=day&page=1&page_size=10",
      )
      const page = (await pageResponse.json()) as {
        items: Array<TokenUsageEventRecord>
      }
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({
        endpoint: "responses",
        model,
        request_outcome: "error",
        input_tokens: 8,
        cache_read_input_tokens: 3,
        output_tokens: 2,
        total_tokens: 13,
        total_nano_aiu: 1_500_000,
        nano_cost_input: 16,
        nano_cost_output: 6,
      })
    },
  )
})

describe("responses handler native stream termination", () => {
  const createdChunk = (model: string) => ({
    data: JSON.stringify({
      response: { ...createResponsesResult(model), status: "in_progress" },
      sequence_number: 0,
      type: "response.created",
    }),
    event: "response.created",
  })

  const completedChunk = (model: string) => ({
    data: JSON.stringify({
      response: createResponsesResult(model),
      sequence_number: 1,
      type: "response.completed",
    }),
    event: "response.completed",
  })

  const streamRequest = async (
    chunks: () => AsyncGenerator<Record<string, unknown>>,
  ) => {
    createResponses.mockImplementation(() => Promise.resolve(chunks()))
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ input: "hello", model: "gpt-test", stream: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    expect(response.status).toBe(200)
    return (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
  }

  test("closes a stream that ended without a terminal event with response.failed", async () => {
    const events = await streamRequest(async function* () {
      await Promise.resolve()
      yield createdChunk("gpt-test")
    })

    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.failed",
    ])
    const failed = events.at(-1)
    expect(failed?.type === "response.failed" && failed.response).toMatchObject(
      {
        error: { code: "server_error" },
        id: "resp-test",
        model: "gpt-test",
        status: "failed",
      },
    )
  })

  test("follows a bare upstream error event with a classified response.failed", async () => {
    const events = await streamRequest(async function* () {
      await Promise.resolve()
      yield {
        data: JSON.stringify({
          code: null,
          message: "Upstream connection lost",
          param: null,
          sequence_number: 0,
          type: "error",
        }),
        event: "error",
      }
    })

    expect(events.map((event) => event.type)).toEqual([
      "error",
      "response.failed",
    ])
    const failed = events[1]
    expect(failed.type === "response.failed" && failed.response.error).toEqual({
      code: "server_error",
      message: "Upstream connection lost",
    })
  })

  test("still sends response.failed when an undecodable event aborts the loop", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {})
    try {
      const events = await streamRequest(async function* () {
        await Promise.resolve()
        yield createdChunk("gpt-test")
        yield { data: "{not json", event: "response.output_text.delta" }
      })

      expect(events.map((event) => event.type)).toEqual([
        "response.created",
        "response.failed",
      ])
    } finally {
      errorSpy.mockRestore()
    }
  })

  test("does not add events when the upstream sent its own terminal event", async () => {
    const events = await streamRequest(async function* () {
      await Promise.resolve()
      yield createdChunk("gpt-test")
      yield completedChunk("gpt-test")
    })

    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.completed",
    ])
  })
})

describe("responses handler native stream failure exits", () => {
  const terminalUsage = { input_tokens: 2, output_tokens: 1, total_tokens: 3 }
  const completedChunk = (model: string) => ({
    data: JSON.stringify({
      response: { ...createResponsesResult(model), usage: terminalUsage },
      sequence_number: 1,
      type: "response.completed",
    }),
    event: "response.completed",
  })

  test.each(["response.completed", "response.incomplete"] as const)(
    "filters %s after an error and closes with one failed",
    async (terminalType) => {
      const model = "gpt-responses-test"
      createResponses.mockImplementation(() =>
        Promise.resolve(
          streamChunks([
            {
              data: JSON.stringify({
                code: null,
                message: "Upstream connection lost",
                param: null,
                sequence_number: 0,
                type: "error",
              }),
              event: "error",
            },
            {
              data: JSON.stringify({
                response: {
                  ...createResponsesResult(model),
                  status:
                    terminalType === "response.completed" ? "completed" : (
                      "incomplete"
                    ),
                  usage: terminalUsage,
                },
                sequence_number: 1,
                type: terminalType,
              }),
              event: terminalType,
            },
          ]),
        ),
      )
      const stdout = captureStreamLogs()
      try {
        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({ input: "hello", model, stream: true }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
        const body = await response.text()
        const events = body
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)
        expect(events.map((event) => event.type)).toEqual([
          "error",
          "response.failed",
        ])
        const failed = events.at(-1)
        expect(
          failed?.type === "response.failed" && failed.response,
        ).toMatchObject({
          status: "failed",
          error: {
            code: "server_error",
            message: "Upstream connection lost",
          },
        })
        expect(stdout.entries().some((entry) => entry.includes("✓"))).toBe(
          false,
        )
      } finally {
        stdout.restore()
      }
    },
  )

  test.each(["malformed", "write"] as const)(
    "drains usage after a %s failure",
    async (failure) => {
      const model = "gpt-responses-test"
      const writer =
        failure === "write" ?
          spyOn(SSEStreamingApi.prototype, "writeSSE").mockRejectedValueOnce(
            new Error("write failed"),
          )
        : undefined
      createResponses.mockImplementation(() =>
        Promise.resolve(
          streamChunks([
            failure === "malformed" ?
              { data: "{invalid", event: "response.output_text.delta" }
            : {
                data: JSON.stringify({
                  type: "response.created",
                  sequence_number: 0,
                  response: createResponsesResult(model),
                }),
                event: "response.created",
              },
            completedChunk(model),
            {
              data: JSON.stringify({
                type: "response.failed",
                sequence_number: 2,
                response: {
                  ...createResponsesResult(model),
                  status: "failed",
                  usage: null,
                },
                copilot_usage: { total_nano_aiu: 1234 },
              }),
              event: "response.failed",
            },
          ]),
        ),
      )
      try {
        const response = await createApp().request("/v1/responses", {
          body: JSON.stringify({ input: "hello", model, stream: true }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
        const body = await response.text()
        expect(body.match(/^event: response.failed$/gm)).toHaveLength(1)
        expect(body).not.toContain("response.completed")
        const pageResponse = await createApp().request(
          "/token-usage/events?period=day&page=1&page_size=10",
        )
        const page = (await pageResponse.json()) as {
          items: Array<TokenUsageEventRecord>
        }
        expect(page.items).toHaveLength(1)
        expect(page.items[0]).toMatchObject({
          model,
          total_tokens: 3,
          total_nano_aiu: 1234,
        })
      } finally {
        writer?.mockRestore()
      }
    },
  )

  test("forwards one terminal while draining duplicate failed and completed events", async () => {
    const model = "gpt-responses-test"
    const failed = {
      data: JSON.stringify({
        type: "response.failed",
        sequence_number: 0,
        response: {
          ...createResponsesResult(model),
          status: "failed",
          usage: terminalUsage,
        },
      }),
      event: "response.failed",
    }
    createResponses.mockImplementation(() =>
      Promise.resolve(streamChunks([failed, failed, completedChunk(model)])),
    )
    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ input: "hello", model, stream: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    const body = await response.text()
    expect(body.match(/^event: response.failed$/gm)).toHaveLength(1)
    expect(body).not.toContain("response.completed")
  })

  test("records drained usage once when the client cancels a native stream", async () => {
    const model = "gpt-responses-test"
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    createResponses.mockImplementation(() =>
      Promise.resolve(
        (async function* () {
          yield {
            data: JSON.stringify({
              response: createResponsesResult(model),
              sequence_number: 0,
              type: "response.created",
            }),
            event: "response.created",
          }
          await release.promise
          yield completedChunk(model)
        })(),
      ),
    )
    const close = Reflect.get(SSEStreamingApi.prototype, "close")
    const closed = spyOn(SSEStreamingApi.prototype, "close").mockImplementation(
      async function (this: SSEStreamingApi) {
        await close.call(this)
        finished.resolve()
      },
    )
    const controller = new AbortController()
    try {
      const response = await createApp().request("/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "hello", stream: true }),
        signal: controller.signal,
      })
      const reader = response.body!.getReader()
      expect((await reader.read()).done).toBe(false)
      controller.abort()
      await reader.cancel()
      release.resolve()
      await finished.promise

      const pageResponse = await createApp().request(
        "/token-usage/events?period=day&page=1&page_size=10",
      )
      const page = (await pageResponse.json()) as {
        items: Array<TokenUsageEventRecord>
      }
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({
        endpoint: "responses",
        model,
        input_tokens: 2,
        output_tokens: 1,
        total_tokens: 3,
      })
    } finally {
      release.resolve()
      closed.mockRestore()
    }
  })

  test("keeps a single terminal when iterator cleanup throws after completion", async () => {
    const model = "gpt-responses-test"
    const source = (async function* () {
      await Promise.resolve()
      yield completedChunk(model)
    })()
    const cleanupThrowing = {
      [Symbol.asyncIterator]: () => ({
        next: () => source.next(),
        return: () => Promise.reject(new Error("cleanup failed")),
      }),
    }
    createResponses.mockImplementation(() =>
      Promise.resolve(cleanupThrowing as unknown as ResponsesStream),
    )

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({ input: "hello", model, stream: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })
    const body = await response.text()
    expect(body).toContain("response.completed")
    expect(body).not.toContain("response.failed")

    const pageResponse = await createApp().request(
      "/token-usage/events?period=day&page=1&page_size=10",
    )
    const page = (await pageResponse.json()) as {
      items: Array<TokenUsageEventRecord>
    }
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ model, total_tokens: 3 })
  })

  test("records usage once when closing the stream throws", async () => {
    const model = "gpt-responses-test"
    createResponses.mockImplementation(() =>
      Promise.resolve(streamChunks([completedChunk(model)])),
    )
    const close = Reflect.get(SSEStreamingApi.prototype, "close")
    const throwing = spyOn(
      SSEStreamingApi.prototype,
      "close",
    ).mockImplementationOnce(async function (this: SSEStreamingApi) {
      await close.call(this)
      throw new Error("close failed")
    })
    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({ input: "hello", model, stream: true }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      await response.text().catch(() => {})

      const pageResponse = await createApp().request(
        "/token-usage/events?period=day&page=1&page_size=10",
      )
      const page = (await pageResponse.json()) as {
        items: Array<TokenUsageEventRecord>
      }
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({ model, total_tokens: 3 })
    } finally {
      throwing.mockRestore()
    }
  })
})

describe("Responses 413 payload retries", () => {
  test("retries with a placeholder image exactly once after a 413", async () => {
    const model = "gpt-responses-test"
    const imageUrl = `data:image/png;base64,${"A".repeat(16)}`
    createResponses
      .mockImplementationOnce(() =>
        Promise.reject(
          new HTTPError("too large", new Response(null, { status: 413 })),
        ),
      )
      .mockImplementation((payload) =>
        Promise.resolve(createResponsesResult(payload.model)),
      )

    const response = await createApp().request("/v1/responses", {
      body: JSON.stringify({
        input: [
          {
            role: "user",
            content: [
              { text: "look", type: "input_text" },
              { image_url: imageUrl, type: "input_image" },
            ],
          },
        ],
        model,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    })

    expect(response.status).toBe(200)
    expect(createResponses).toHaveBeenCalledTimes(2)
    const firstOptions = createResponses.mock.calls[0][1]
    const secondOptions = createResponses.mock.calls[1][1]
    expect(firstOptions?.vision).toBe(true)
    expect(secondOptions?.vision).toBe(true)
    const secondPayload = createResponses.mock.calls[1][0]
    const content = (
      secondPayload.input as Array<{
        content: Array<{ type?: string; image_url?: string }>
      }>
    )[0].content
    const retriedImage = content.find((part) => part.type === "input_image")
    expect(retriedImage?.image_url).toMatch(/^data:image\/png;base64,/)
    expect(retriedImage?.image_url).not.toBe(imageUrl)
  })
})

describe("Responses Chat fallback body limit, headers, and stream cleanup", () => {
  const parseSseEvents = (body: string): Array<ResponseStreamEvent> =>
    body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)

  test("rejects >4 MiB regular chat fallback locally and allows >4 MiB compaction_trigger with upstream and quota headers", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    const originalFetch = globalThis.fetch
    let chatFetchCalls = 0
    globalThis.fetch = mock((input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input
        : input instanceof URL ? input.toString()
        : input.url
      if (!url.includes("/chat/completions")) {
        return Promise.resolve(new Response(null, { status: 500 }))
      }
      chatFetchCalls += 1
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "chatcmpl-compact",
            object: "chat.completion",
            created: 0,
            model: "chat-fallback-test",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "compacted" },
                finish_reason: "stop",
                logprobs: null,
              },
            ],
            usage: {
              completion_tokens: 2,
              prompt_tokens: 4,
              total_tokens: 6,
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-quota-snapshot-premium_interactions": "ent=100;rem=90",
            },
          },
        ),
      )
    }) as unknown as typeof fetch

    const oversizedText = "a".repeat(4 * 1024 * 1024 + 4096)
    try {
      const regularRes = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: oversizedText,
          model: "chat-fallback-test",
          stream: false,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(chatFetchCalls).toBe(0)
      expect(regularRes.status).toBe(400)
      expect(regularRes.headers.get("x-upstream-provider")).toBe(
        "github-copilot",
      )
      expect(regularRes.headers.get("x-upstream-model")).toBe(
        "chat-fallback-test",
      )
      expect(await regularRes.json()).toEqual({
        error: {
          code: "context_length_exceeded",
          message: expect.stringContaining(
            "exceeds 4 MiB",
          ) as unknown as string,
          param: "input",
          type: "invalid_request_error",
        },
      })

      const compactRes = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: oversizedText }],
            },
            { type: "compaction_trigger" },
          ],
          model: "chat-fallback-test",
          stream: false,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(chatFetchCalls).toBe(1)
      expect(compactRes.status).toBe(200)
      expect(compactRes.headers.get("x-upstream-provider")).toBe(
        "github-copilot",
      )
      expect(compactRes.headers.get("x-upstream-model")).toBe(
        "chat-fallback-test",
      )
      expect(
        compactRes.headers.get("x-quota-snapshot-premium_interactions"),
      ).toBe("ent=100;rem=90")
      const compactBody = (await compactRes.json()) as ResponsesResult
      expect(compactBody.status).toBe("completed")
      expect(compactBody.output_text).toBe("compacted")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("maps CopilotChatCompletionsContextLengthError to complete error + response.failed events and closes stream for streaming chat fallback", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "chat-fallback-test",
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
    } as typeof state.models

    const errorMessage =
      "The GitHub Copilot Chat Completions request exceeds 4 MiB."
    responsesChatDependencies.createChatCompletions = mock(() =>
      Promise.reject(
        new CopilotChatCompletionsContextLengthError(errorMessage),
      ),
    )

    const closeSpy = spyOn(SSEStreamingApi.prototype, "close")
    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "chat-fallback-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("x-upstream-provider")).toBe("github-copilot")
      expect(response.headers.get("x-upstream-model")).toBe(
        "chat-fallback-test",
      )
      const events = parseSseEvents(await response.text())
      expect(events.map((event) => event.type)).toEqual([
        "error",
        "response.failed",
      ])
      expect(events[0]).toEqual({
        code: "context_length_exceeded",
        message: errorMessage,
        param: null,
        sequence_number: 0,
        type: "error",
      })
      expect(
        events[1].type === "response.failed" && {
          status: events[1].response.status,
          error: events[1].response.error,
        },
      ).toEqual({
        status: "failed",
        error: {
          code: "context_length_exceeded",
          message: errorMessage,
        },
      })
      expect(closeSpy).toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
    }
  })
})

describe("Responses Messages fallback SSE cleanup, local image-limit usage guard, and WebSocket peek headers", () => {
  const parseSseEvents = (body: string): Array<ResponseStreamEvent> =>
    body
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as ResponseStreamEvent)

  test("emits complete error + response.failed events and closes SSE stream on CopilotChatCompletionsContextLengthError in messages fallback", async () => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: "claude-messages-test",
          supported_endpoints: ["/v1/messages"],
        },
      ],
    } as typeof state.models

    const errorMessage =
      "The GitHub Copilot Chat Completions request exceeds 4 MiB."
    responsesMessagesDependencies.executeMessagesTarget = mock(() =>
      Promise.reject(
        new CopilotChatCompletionsContextLengthError(errorMessage),
      ),
    )

    const closeSpy = spyOn(SSEStreamingApi.prototype, "close")
    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: "hello",
          model: "claude-messages-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(response.status).toBe(200)
      const events = parseSseEvents(await response.text())
      expect(events.map((event) => event.type)).toEqual([
        "error",
        "response.failed",
      ])
      expect(events[0]).toEqual({
        code: "context_length_exceeded",
        message: errorMessage,
        param: null,
        sequence_number: 0,
        type: "error",
      })
      expect(
        events[1].type === "response.failed" && {
          status: events[1].response.status,
          error: events[1].response.error,
        },
      ).toEqual({
        status: "failed",
        error: {
          code: "context_length_exceeded",
          message: errorMessage,
        },
      })
      expect(closeSpy).toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
    }
  })

  test("does not record upstream token usage when locally rejecting a 45-image streamed Responses request", async () => {
    const images = Array.from({ length: 45 }, () => ({
      image_url: "data:image/png;base64,AA==",
      type: "input_image",
    }))
    const closeSpy = spyOn(SSEStreamingApi.prototype, "close")
    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({
          input: [{ content: images, role: "user", type: "message" }],
          model: "gpt-test",
          stream: true,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(response.status).toBe(200)
      const events = parseSseEvents(await response.text())
      expect(events.map((event) => event.type)).toEqual([
        "error",
        "response.failed",
      ])
      expect(closeSpy).toHaveBeenCalled()
      expect(createResponses).not.toHaveBeenCalled()

      const pageResponse = await createApp().request(
        "/token-usage/events?period=day&page=1&page_size=10",
      )
      const page = (await pageResponse.json()) as {
        items: Array<TokenUsageEventRecord>
      }
      expect(page.items).toHaveLength(0)
    } finally {
      closeSpy.mockRestore()
    }
  })

  test("preserves sourceHeaders read before WebSocket peek alongside upstream headers and cleans up stream", async () => {
    const model = "gpt-responses-ws"
    state.models = {
      object: "list",
      data: [
        {
          capabilities: { limits: { max_prompt_tokens: 128000 } },
          id: model,
          supported_endpoints: ["/responses"],
        },
      ],
    } as typeof state.models
    responsesHandlerDependencies.resolveMappedModelTargets = () => [
      model,
      "gpt-fallback-target",
    ]

    let returned = false
    const rawStream = {
      [Symbol.asyncIterator]() {
        let index = 0
        const items = [
          {
            data: JSON.stringify({
              response: {
                ...createResponsesResult(model),
                usage: {
                  input_tokens: 2,
                  output_tokens: 1,
                  total_tokens: 3,
                },
              },
              sequence_number: 1,
              type: "response.completed",
            }),
            event: "response.completed",
          },
        ]
        return {
          next: async () => {
            await Promise.resolve()
            if (index >= items.length) {
              return { done: true as const, value: undefined }
            }
            return { done: false as const, value: items[index++] }
          },
          return: async () => {
            await Promise.resolve()
            returned = true
            return { done: true as const, value: undefined }
          },
        }
      },
    }

    createResponses.mockImplementationOnce(() =>
      Promise.resolve(
        attachResponseHeaders(
          rawStream as unknown as ResponsesStream,
          new Headers({
            "x-quota-snapshot-premium_interactions": "ent=400;rem=77",
          }),
        ),
      ),
    )

    const closeSpy = spyOn(SSEStreamingApi.prototype, "close")
    try {
      const response = await createApp().request("/v1/responses", {
        body: JSON.stringify({ input: "hello", model, stream: true }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("x-upstream-provider")).toBe("github-copilot")
      expect(response.headers.get("x-upstream-model")).toBe(model)
      expect(
        response.headers.get("x-quota-snapshot-premium_interactions"),
      ).toBe("ent=400;rem=77")
      const events = parseSseEvents(await response.text())
      expect(events.map((event) => event.type)).toEqual(["response.completed"])
      expect(returned).toBe(true)
      expect(closeSpy).toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
    }
  })
})

describe("Responses Chat fallback non-streaming object normalization", () => {
  const model = "gemini-3.8-flash"
  const originalFetch = globalThis.fetch
  const quotaHeaders = {
    "content-type": "application/json",
    "x-quota-snapshot-premium_interactions": "ent=400;rem=80",
    "x-usage-ratelimit-session": "remaining=4;resetAt=2026-07-05T14:00:00.000Z",
  }
  const expectedResponseUsage = {
    input_tokens: 14,
    output_tokens: 2,
    total_tokens: 16,
    input_tokens_details: { cached_tokens: 4 },
  }
  const expectedCopilotUsage = { total_nano_aiu: 1_500_000 }
  let spies: Array<{ mockRestore: () => void }> = []
  let chatFetchCalls = 0

  const createChatFallbackBody = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      id: "chatcmpl-gemini",
      created: 1733500000,
      model,
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "ok" },
        },
      ],
      usage: {
        prompt_tokens: 14,
        completion_tokens: 2,
        total_tokens: 16,
        prompt_tokens_details: { cached_tokens: 4 },
      },
      copilot_usage: expectedCopilotUsage,
      ...overrides,
    }
    if ("choices" in overrides && overrides.choices === undefined) {
      delete body.choices
    }
    return body
  }

  const installChatUpstream = (body: unknown): void => {
    chatFetchCalls = 0
    globalThis.fetch = mock((input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input
        : input instanceof URL ? input.toString()
        : input.url
      if (!url.includes("/chat/completions")) {
        return Promise.resolve(new Response(null, { status: 500 }))
      }
      chatFetchCalls += 1
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: quotaHeaders,
        }),
      )
    }) as unknown as typeof fetch
  }

  const postNonStreamingResponses = async (upstreamBody: unknown) => {
    installChatUpstream(upstreamBody)
    const app = new Hono()
    app.use(traceIdMiddleware)
    app.use(requestEventsMiddleware(undefined, 4141))
    app.route("/v1/responses", responsesRoutes)
    app.route("/token-usage", tokenUsageRoute)
    const response = await app.request("/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "OpenAI/Node",
      },
      body: JSON.stringify({ model, input: "hello", stream: false }),
    })
    expect(chatFetchCalls).toBe(1)
    return { app, response }
  }

  const expectSingleResponsesUsage = async (
    app: Hono,
    outcome: "completed" | "error",
  ) => {
    const pageResponse = await app.request(
      "/token-usage/events?period=day&page=1&page_size=10",
    )
    const page = (await pageResponse.json()) as {
      items: Array<TokenUsageEventRecord>
    }
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      endpoint: "responses",
      model,
      request_outcome: outcome,
      input_tokens: 10,
      cache_read_input_tokens: 4,
      output_tokens: 2,
      total_tokens: 16,
      total_nano_aiu: expectedCopilotUsage.total_nano_aiu,
    })
  }

  beforeEach(() => {
    state.models = {
      object: "list",
      data: [
        {
          capabilities: {
            family: "gemini",
            limits: { max_prompt_tokens: 128000 },
            supports: {},
          },
          id: model,
          supported_endpoints: ["/chat/completions"],
        },
      ],
    } as typeof state.models
    spies = [
      spyOn(autoSession, "getAutoSessionForModel").mockResolvedValue(undefined),
      spyOn(telemetryModule, "trackRequestSent").mockImplementation(() => {}),
      spyOn(telemetryModule, "trackResponseSuccess").mockImplementation(
        () => {},
      ),
      spyOn(telemetryModule, "trackResponseError").mockImplementation(() => {}),
      spyOn(telemetryModule, "scheduleFeedbackEvents").mockImplementation(
        () => {},
      ),
      spyOn(telemetryModule, "schedulePostResponseEvents").mockImplementation(
        () => {},
      ),
    ]
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const spy of spies) {
      spy.mockRestore()
    }
    spies = []
  })

  test.each([
    {
      label: "text answer",
      overrides: {},
      expectedOutputText: "ok",
      expectedOutputItem: {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "ok" }],
      },
    },
    {
      label: "tool calls answer",
      overrides: {
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "lookup", arguments: '{"q":"ok"}' },
                },
              ],
            },
          },
        ],
      },
      expectedOutputText: "",
      expectedOutputItem: {
        type: "function_call",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"q":"ok"}',
        status: "completed",
      },
    },
  ])(
    "completes non-streaming normal-UA /v1/responses through real createChatCompletions when upstream $label omits object",
    async ({ expectedOutputItem, expectedOutputText, overrides }) => {
      const { app, response } = await postNonStreamingResponses(
        createChatFallbackBody(overrides),
      )

      expect(response.status).toBe(200)
      expect(response.headers.get("x-upstream-provider")).toBe("github-copilot")
      expect(response.headers.get("x-upstream-model")).toBe(model)
      expect(
        response.headers.get("x-quota-snapshot-premium_interactions"),
      ).toBe(quotaHeaders["x-quota-snapshot-premium_interactions"])
      expect(response.headers.get("x-usage-ratelimit-session")).toBe(
        quotaHeaders["x-usage-ratelimit-session"],
      )

      const body = (await response.json()) as ResponsesResult
      expect(body).toMatchObject({
        object: "response",
        status: "completed",
        model,
        error: null,
        output_text: expectedOutputText,
        usage: expectedResponseUsage,
        copilot_usage: expectedCopilotUsage,
      })
      expect(body.output).toHaveLength(1)
      expect(body.output[0]).toMatchObject(expectedOutputItem)
      await expectSingleResponsesUsage(app, "completed")
    },
  )

  test.each([
    {
      label: "explicit error object",
      upstreamBody: createChatFallbackBody({ object: "error" }),
    },
    {
      label: "explicit chunk object",
      upstreamBody: createChatFallbackBody({ object: "chat.completion.chunk" }),
    },
    {
      label: "explicit null object",
      upstreamBody: createChatFallbackBody({ object: null }),
    },
    {
      label: "standalone copilot_errors",
      upstreamBody: createChatFallbackBody({
        copilot_errors: [{ message: "Provider generation failed" }],
      }),
    },
    { label: "empty object", upstreamBody: {} },
    {
      label: "malformed choices",
      upstreamBody: { id: "chatcmpl-bad-choices", model, choices: "invalid" },
    },
  ])(
    "still rejects non-streaming /v1/responses with 502 for $label",
    async ({ upstreamBody }) => {
      const { response } = await postNonStreamingResponses(upstreamBody)

      expect(response.status).toBe(502)
      expect(await response.json()).toEqual({
        error: {
          message: "Chat Completions fallback did not return a completion",
          type: "invalid_request_error",
        },
      })
    },
  )

  test.each([
    {
      label: "top-level error",
      expectedError: {
        type: "server_error",
        code: "generation_failed",
        message: "Upstream generation failed",
      },
      expectedOutputText: "",
      overrides: {
        choices: undefined,
        error: {
          type: "server_error",
          code: "generation_failed",
          message: "Upstream generation failed",
        },
      },
    },
    {
      label: "finish_reason:error",
      expectedError: {
        type: "api_error",
        code: null,
        message: "Provider returned error finish_reason",
      },
      expectedOutputText: "Partial answer",
      overrides: {
        choices: [
          {
            index: 0,
            finish_reason: "error",
            message: { role: "assistant", content: "Partial answer" },
          },
        ],
      },
    },
    {
      label: "finish_reason:error with copilot_errors",
      expectedError: {
        type: "server_error",
        code: "generation_failed",
        message: "Provider generation failed",
      },
      expectedOutputText: "Partial answer",
      overrides: {
        choices: [
          {
            index: 0,
            finish_reason: "error",
            message: { role: "assistant", content: "Partial answer" },
          },
        ],
        copilot_errors: [
          {
            type: "server_error",
            code: "generation_failed",
            message: "Provider generation failed",
          },
        ],
      },
    },
  ])(
    "keeps HTTP 200 $label without object failing on non-streaming /v1/responses and records usage once",
    async ({ expectedError, expectedOutputText, overrides }) => {
      const { app, response } = await postNonStreamingResponses(
        createChatFallbackBody(overrides),
      )

      expect(response.status).toBe(502)
      expect(
        response.headers.get("x-quota-snapshot-premium_interactions"),
      ).toBe(quotaHeaders["x-quota-snapshot-premium_interactions"])
      const body = (await response.json()) as ResponsesResult
      expect(body).toMatchObject({
        object: "response",
        status: "failed",
        output_text: expectedOutputText,
        error: expectedError,
        usage: expectedResponseUsage,
        copilot_usage: expectedCopilotUsage,
      })
      await expectSingleResponsesUsage(app, "error")
    },
  )
})
