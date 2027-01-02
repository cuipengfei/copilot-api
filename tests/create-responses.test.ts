/* eslint-disable @typescript-eslint/no-non-null-assertion */
import {
  test,
  expect,
  mock,
  spyOn,
  beforeEach,
  afterEach,
  describe,
  type Mock,
} from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type {
  ResponsesPayload,
  CreateResponsesReturn,
} from "~/lib/types/responses"
import type { TelemetryRequestContext } from "~/services/telemetry/types"

import { getAttachedPremiumInfo } from "~/lib/logger"
import { getAttachedResponseHeaders } from "~/lib/response-headers"
import {
  copilotHeaders,
  copilotWebSocketHeaders,
  prepareForCompact,
  prepareInteractionHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  COMPACT_AUTO_CONTINUE,
  COMPACT_REQUEST,
} from "@copilot-api/runtime/http/compact"
import { getConfig, invalidateConfigCache } from "@copilot-api/runtime/config"
import { DEFAULT_CLIENT_VERSIONS } from "@copilot-api/runtime/config/client-versions"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { state } from "@copilot-api/runtime/state"
import { translateAnthropicMessagesToResponsesPayload } from "~/services/routing/translate-request"
import { HTTPError } from "~/lib/http/error"
import {
  buildResponsesWebSocketPoolKey,
  buildResponsesWebSocketPayload,
  buildResponsesWebSocketUrl,
  createResponses,
  prepareResponsesWebSocketRequest,
} from "~/services/copilot/create-responses"
import { hasStrippableReasoningItem } from "~/services/copilot/responses-compat"
import * as autoSession from "~/services/copilot/auto-session"
import * as runtimeModule from "~/services/copilot/runtime"
import * as telemetryModule from "~/services/telemetry/telemetry"

import {
  createResponsesResult,
  replayedCopilotInput,
  replayedCopilotInputWithoutState,
} from "./fixtures/responses"

const originalFetch = globalThis.fetch
const originalOauthApp = process.env.COPILOT_API_OAUTH_APP
const originalConfigPath = PATHS.CONFIG_PATH
let configDir: string
const originalState = {
  accountType: state.accountType,
  copilotToken: state.copilotToken,
  interactionId: state.interactionId,
  macMachineId: state.macMachineId,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  vsCodeVersion: state.vsCodeVersion,
}

// Telemetry mock (captures modelCallId for assertions)
let capturedModelCallId: string | undefined
let capturedTelemetryContext: TelemetryRequestContext | undefined

// Helper: create non-stream fetch mock
const createFetchMock = () =>
  mock(
    (
      _url: string,
      opts: { body?: string; headers: Record<string, string> },
    ): Promise<Response> =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: "resp-123",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok" }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
            incomplete_details: null,
            error: null,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              ...opts.headers,
              "x-quota-snapshot-premium_interactions":
                "ent=300&ov=0.0&ovPerm=false&rem=35.5&rst=2026-04-01T00%3A00%3A00Z",
            },
          },
        ),
      ),
  )

// Helper: create stream fetch mock
const createStreamFetchMock = () =>
  mock(
    (_url: string, opts: { body?: string; headers: Record<string, string> }) =>
      Promise.resolve({
        ok: true,
        text: () => Promise.resolve('{"itemsReceived":1,"itemsAccepted":1}'),
        body: new ReadableStream(),
        headers: new Headers({
          ...opts.headers,
          "x-quota-snapshot-premium_interactions":
            "ent=300&ov=0.0&ovPerm=false&rem=35.5&rst=2026-04-01T00%3A00%3A00Z",
        }),
        [Symbol.asyncIterator]: function* () {},
      }),
  )

// Helper: create error fetch mock
const createErrorFetchMock = (status: number) =>
  mock(() =>
    Promise.resolve({
      ok: false,
      status,
      json: () => Promise.resolve({ error: "upstream error" }),
      text: () => Promise.resolve('{"itemsReceived":0,"itemsAccepted":0}'),
      headers: new Headers(),
      clone: function () {
        return this
      },
    }),
  )

let fetchMock: ReturnType<typeof createFetchMock>
let capturedTrackRequestSentRequestId: string | undefined
let capturedScheduleFeedbackRequestId: string | undefined
let capturedSchedulePostResponseRequestId: string | undefined

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-responses-config-"))
  PATHS.CONFIG_PATH = path.join(configDir, "config.json")
  fs.writeFileSync(PATHS.CONFIG_PATH, "{}")
  invalidateConfigCache()
  delete process.env.COPILOT_API_OAUTH_APP
  state.accountType = "individual"
  state.copilotToken = "test-token"
  state.interactionId = "test-interaction-id"
  state.macMachineId = "machine-1"
  state.vsCodeDeviceId = "device-1"
  state.vsCodeSessionId = "session-1"
  state.vsCodeVersion = DEFAULT_CLIENT_VERSIONS.vsCode
  capturedModelCallId = undefined
  capturedTelemetryContext = undefined
  capturedTrackRequestSentRequestId = undefined
  capturedScheduleFeedbackRequestId = undefined
  capturedSchedulePostResponseRequestId = undefined
  fetchMock = createFetchMock()
  globalThis.fetch = fetchMock as unknown as typeof fetch

  // Capture modelCallId using spyOn (can be restored by mock.restore())
  spyOn(telemetryModule, "trackRequestSent").mockImplementation((options) => {
    capturedTrackRequestSentRequestId = options.context.requestId
    capturedModelCallId = options.modelCallId
    capturedTelemetryContext = options.context
  })
  spyOn(telemetryModule, "trackResponseSuccess").mockImplementation(() => {})
  spyOn(telemetryModule, "trackResponseError").mockImplementation(() => {})
  spyOn(telemetryModule, "trackPanelRequest").mockImplementation(() => {})
  spyOn(telemetryModule, "trackGhostTextShown").mockImplementation(() => {})
  spyOn(telemetryModule, "scheduleFeedbackEvents").mockImplementation(
    (context: TelemetryRequestContext) => {
      capturedScheduleFeedbackRequestId = context.requestId
    },
  )
  spyOn(telemetryModule, "schedulePostResponseEvents").mockImplementation(
    (context: TelemetryRequestContext) => {
      capturedSchedulePostResponseRequestId = context.requestId
    },
  )
})

afterEach(() => {
  mock.restore()
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  fs.rmSync(configDir, { recursive: true, force: true })
  if (originalOauthApp === undefined) {
    delete process.env.COPILOT_API_OAUTH_APP
  } else {
    process.env.COPILOT_API_OAUTH_APP = originalOauthApp
  }
  state.accountType = originalState.accountType
  state.copilotToken = originalState.copilotToken
  state.interactionId = originalState.interactionId
  state.macMachineId = originalState.macMachineId
  state.vsCodeDeviceId = originalState.vsCodeDeviceId
  state.vsCodeSessionId = originalState.vsCodeSessionId
  state.vsCodeVersion = originalState.vsCodeVersion
  globalThis.fetch = originalFetch
})

// ── X-Initiator tests ───────────────────────────────────────────────────────

test("sets X-Initiator to user when initiator is user", async () => {
  const payload = {
    model: "gpt-test",
    input: [{ role: "user" as const, content: "hi" }],
  }
  await createResponses(payload, { vision: false, initiator: "user" })
  expect(fetchMock).toHaveBeenCalled()
  const headers = (
    fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
  ).headers
  expect(headers["x-initiator"]).toBe("user")
  expect(
    fetchMock.mock.calls.some(([url]) => url.includes("copilot_internal/user")),
  ).toBe(false)
})

test("sets X-Initiator to agent when initiator is agent", async () => {
  const payload = {
    model: "gpt-test",
    input: [{ role: "user" as const, content: "hi" }],
  }
  await createResponses(payload, { vision: false, initiator: "agent" })
  const callIndex = fetchMock.mock.calls.length - 1
  const headers = (
    fetchMock.mock.calls[callIndex][1] as { headers: Record<string, string> }
  ).headers
  expect(headers["x-initiator"]).toBe("agent")
})

test("pre-aborted requests stop during runtime resolution", async () => {
  state.copilotToken = undefined
  const controller = new AbortController()
  const reason = new Error("client disconnected")
  controller.abort(reason)
  const runtimeSpy = spyOn(runtimeModule, "resolveCopilotRequestRuntime")

  const error: unknown = await createResponses(
    { model: "gpt-test", input: "hi" },
    { vision: false, initiator: "user", clientSignal: controller.signal },
  ).catch((caught: unknown) => caught)

  expect(error).toBe(reason)
  expect(runtimeSpy).toHaveBeenCalledWith(controller.signal)
  expect(fetchMock).not.toHaveBeenCalled()
})

test("uses the resolved runtime for session and telemetry", async () => {
  const runtime = {
    ...state,
    copilotToken: "tid=abc123;exp=9999;sku=copilot_pro:responses-runtime",
  }
  spyOn(runtimeModule, "resolveCopilotRequestRuntime").mockResolvedValue(
    runtime,
  )
  const responsesFetchMock = createFetchMock()
  fetchMock.mockImplementation((url, opts) => {
    switch (new URL(url).pathname) {
      case "/auto":
        return Promise.resolve(
          Response.json({
            selected_model: {
              id: "gpt-test",
              supported_endpoints: ["/responses"],
            },
            session_token: "responses-runtime-auto-session",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          }),
        )
      case "/model/fusion":
        return Promise.resolve(
          Response.json({
            plan_version: "2",
            fusion_pattern: "solo",
            steps: [{ model_id: "gpt-test" }],
            session: {
              token: "responses-runtime-fusion-session",
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
        )
      case "/responses":
        return responsesFetchMock(url, opts)
      default:
        throw new Error(`Unexpected request: ${url}`)
    }
  })

  const result = await createResponses(
    { model: "gpt-test", input: "hi" },
    { vision: false, initiator: "user" },
  )

  const responseCalls = fetchMock.mock.calls.filter(
    ([url]) => new URL(url).pathname === "/responses",
  )
  expect(responseCalls).toHaveLength(1)
  const headers = responseCalls[0][1].headers
  expect(headers["x-initiator"]).toBe("user")
  expect(new Headers(headers).get("authorization")).toBe(
    `Bearer ${runtime.copilotToken}`,
  )
  expect(result).toMatchObject({ id: "resp-123" })
  expect(capturedTelemetryContext?.telemetryIdentity).toMatchObject({
    tid: "abc123",
    sku: "copilot_pro",
  })
})

test.each([false, true])(
  "non-stream telemetry only serializes sampled responses (sampled=%s)",
  async (sampled) => {
    const upstreamBody = {
      id: "resp-sampling-test",
      model: "gpt-test",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "保留回复" }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
      incomplete_details: null,
      error: null,
    }
    const serializedResponse = JSON.stringify(upstreamBody)
    fetchMock.mockResolvedValue(
      new Response(serializedResponse, {
        headers: { "content-type": "application/json" },
      }),
    )
    spyOn(autoSession, "getAutoSessionForModel").mockResolvedValue(undefined)
    spyOn(telemetryModule, "isTelemetrySampled").mockReturnValue(sampled)
    const successSpy = spyOn(telemetryModule, "trackResponseSuccess")
    const stringifySpy = spyOn(JSON, "stringify")

    const result = await createResponses(
      { model: "gpt-test", input: "hi", stream: false },
      { vision: false, initiator: "user" },
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe("/responses")
    expect(result).toEqual(upstreamBody as unknown as CreateResponsesReturn)
    const responseSerializations = stringifySpy.mock.calls.filter(
      ([value]) =>
        (value as { id?: string } | undefined)?.id === upstreamBody.id,
    )
    expect(responseSerializations).toHaveLength(sampled ? 1 : 0)
    expect(successSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiType: "responses",
        modelInvoked: "gpt-test",
        finishReason: "stop",
        bytesReceived: sampled ? serializedResponse.length : undefined,
      }),
    )
  },
)

// ── Interaction headers tests ─────────────────────────────────────────────

describe("Interaction headers (Wave 1/2)", () => {
  test("includes X-Interaction-Id from state.interactionId", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }
    await createResponses(payload, { vision: false, initiator: "user" })
    const headers = (
      fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
    ).headers
    expect(headers["x-interaction-id"]).toBe("test-interaction-id")
  })

  test("X-Agent-Task-Id equals x-request-id", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }
    await createResponses(payload, { vision: false, initiator: "user" })
    const headers = (
      fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
    ).headers
    expect(headers["x-agent-task-id"]).toBe(headers["x-request-id"])
  })

  test("raises the one-token Messages model probe to the Copilot minimum", async () => {
    const payload = translateAnthropicMessagesToResponsesPayload({
      model: "gpt-6-astra",
      max_tokens: 1,
      stream: false,
      messages: [{ role: "user", content: "Hi" }],
    })

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-model-probe",
      vision: false,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(init?.body as string) as ResponsesPayload
    expect(body.max_output_tokens).toBe(16)
    expect(payload.max_output_tokens).toBe(1)
  })

  test.each([
    { maxOutputTokens: 15, expected: 16 },
    { maxOutputTokens: 16, expected: 16 },
    { maxOutputTokens: 64, expected: 64 },
    { maxOutputTokens: null, expected: null },
    { maxOutputTokens: 0, expected: 0 },
    { maxOutputTokens: -1, expected: -1 },
    { maxOutputTokens: 1.5, expected: 1.5 },
  ])(
    "sends the expected Copilot HTTP limit for max_output_tokens %j",
    async ({ maxOutputTokens, expected }) => {
      const payload: ResponsesPayload = {
        input: "hello",
        model: "gpt-test",
        max_output_tokens: maxOutputTokens,
      }

      await createResponses(payload, {
        initiator: "user",
        requestId: "request-output-limit",
        vision: false,
      })

      const [, init] = fetchMock.mock.calls[0]
      const body = JSON.parse(init?.body as string) as ResponsesPayload
      expect(body.max_output_tokens).toBe(expected)
    },
  )

  test.each([
    { models: undefined },
    { models: [] },
    { models: ["gpt-6-astra"] },
    { models: ["gpt-6-luna-preview"] },
  ] as Array<{ models: Array<string> | undefined }>)(
    "preserves HTTP output token replay include for unlisted models with config %j",
    async ({ models }) => {
      getConfig().noEncryptedOutputModels = models ? [...models] : undefined
      const payload: ResponsesPayload = {
        include: ["reasoning.encrypted_content", "output.encrypted_content"],
        input: "hello",
        model: "gpt-6-luna",
      }

      await createResponses(payload, {
        initiator: "user",
        requestId: "request-1",
        vision: false,
      })

      const [, init] = fetchMock.mock.calls[0]
      const body = JSON.parse(
        (init as RequestInit).body as string,
      ) as ResponsesPayload
      expect(body.include).toEqual([
        "reasoning.encrypted_content",
        "output.encrypted_content",
      ])
      expect(payload.include).toEqual(body.include)
    },
  )

  test("removes output token replay include for configured Copilot HTTP models", async () => {
    getConfig().noEncryptedOutputModels = ["gpt-6-astra"]
    const payload: ResponsesPayload = {
      include: ["reasoning.encrypted_content", "output.encrypted_content"],
      input: "hello",
      model: "gpt-6-astra",
    }

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(
      (init as RequestInit).body as string,
    ) as ResponsesPayload
    expect(body.include).toEqual(["reasoning.encrypted_content"])
    expect(payload.include).toEqual([
      "reasoning.encrypted_content",
      "output.encrypted_content",
    ])
  })

  test("omits include when only unsupported output token replay is requested", async () => {
    getConfig().noEncryptedOutputModels = ["gpt-6-astra"]
    const payload: ResponsesPayload = {
      include: ["output.encrypted_content"],
      input: "hello",
      model: "gpt-6-astra",
    }

    await createResponses(payload, {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(
      (init as RequestInit).body as string,
    ) as ResponsesPayload
    expect(body).not.toHaveProperty("include")
    expect(payload.include).toEqual(["output.encrypted_content"])
  })

  test("reports HTTP context overflow without retrying or dropping error details", async () => {
    const message = "Your input exceeds the context window of this model."
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json(
          { error: { code: "invalid_request_body", message, param: "input" } },
          { status: 400 },
        ),
      ),
    )
    const error: unknown = await createResponses(
      { input: structuredClone(replayedCopilotInput), model: "gpt-test" },
      {
        compactType: COMPACT_REQUEST,
        initiator: "user",
        requestId: "context-overflow",
        vision: false,
      },
    ).catch((caught: unknown) => caught)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(HTTPError)
    const { response } = error as HTTPError
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: { code: "context_length_exceeded", message, param: "input" },
    })
  })

  test("normalizes streamed HTTP compaction failures and preserves other events", async () => {
    const message = "Your input exceeds the context window of this model."
    const error = { code: "invalid_request_body", message }
    const events = [
      { type: "response.output_text.delta", delta: "invalid_request_body" },
      { type: "response.failed", response: { error } },
    ]
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        ),
      ),
    )
    const result = await createResponses(
      { input: "hello", model: "gpt-test", stream: true },
      {
        compactType: COMPACT_REQUEST,
        initiator: "user",
        requestId: "streamed-overflow",
        vision: false,
      },
    )
    if (!(Symbol.asyncIterator in result)) throw new Error("Expected stream")
    const chunks: unknown[] = []
    for await (const chunk of result) {
      chunks.push(JSON.parse(chunk.data ?? "") as unknown)
    }
    expect(chunks).toEqual([
      events[0],
      {
        type: "response.failed",
        response: { error: { code: "context_length_exceeded", message } },
      },
    ])
  })

  const rejectedInputItemResponse = (message: string) =>
    new Response(JSON.stringify({ error: { message, code: "" } }), {
      headers: { "content-type": "application/json" },
      status: 400,
    })

  test.each([
    "input item ID does not belong to this connection",
    "input item does not belong to this connection",
  ])(
    "retries explicit HTTP compaction without Copilot input item state after %p",
    async (message) => {
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(rejectedInputItemResponse(message)),
      )
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(Response.json(createResponsesResult("gpt-test"))),
      )
      const trigger = { type: "compaction_trigger" }
      const input = [...replayedCopilotInput, trigger]
      const payload: ResponsesPayload = {
        input: structuredClone(input),
        model: "gpt-test",
      }

      const result = await createResponses(payload, {
        initiator: "user",
        requestId: "request-rejected-items",
        vision: false,
      })

      expect(result).toMatchObject(createResponsesResult("gpt-test"))
      const bodies = fetchMock.mock.calls.map(
        ([, init]) => JSON.parse(init?.body as string) as ResponsesPayload,
      )
      expect(bodies.map((body) => body.input)).toEqual([
        input,
        [...replayedCopilotInputWithoutState, trigger],
      ])
      expect(payload.input).toEqual(input)
    },
  )

  test("retries HTTP 401 for explicit compaction without rejected input item state", async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: {
              message: "input item ID does not belong to this connection",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      ),
    )
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(Response.json(createResponsesResult("gpt-test"))),
    )
    const payload: ResponsesPayload = {
      input: structuredClone(replayedCopilotInput),
      model: "gpt-test",
    }

    const result = await createResponses(payload, {
      compactType: COMPACT_REQUEST,
      initiator: "user",
      requestId: "request-rejected-items-401",
      vision: false,
    })

    expect(result).toMatchObject(createResponsesResult("gpt-test"))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const bodies = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(init?.body as string) as ResponsesPayload,
    )
    expect(bodies.map((body) => body.input)).toEqual([
      replayedCopilotInput,
      replayedCopilotInputWithoutState,
    ])
    expect(payload.input).toEqual(replayedCopilotInput)
  })

  test("keeps learned reasoning replay from stripping explicit compaction input", async () => {
    const message = "input item ID does not belong to this connection"
    const options = {
      initiator: "user" as const,
      requestId: "request-learned-compaction",
      reasoningReplayIdentity: "learned-compaction",
      vision: false,
    }
    state.responsesReplayLearned.clear()
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(rejectedInputItemResponse(message)),
        )
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(Response.json(createResponsesResult("gpt-test"))),
        )
      }
      await createResponses(
        { input: structuredClone(replayedCopilotInput), model: "gpt-test" },
        options,
      )
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(state.responsesReplayLearned.size).toBe(1)
      const trigger = { type: "compaction_trigger" }
      const input = [...replayedCopilotInput, trigger]
      const payload: ResponsesPayload = {
        input: structuredClone(input),
        model: "gpt-test",
      }
      const result = await createResponses(payload, options)
      expect(result).toMatchObject(createResponsesResult("gpt-test"))
      expect(fetchMock).toHaveBeenCalledTimes(4)
      const bodies = fetchMock.mock.calls
        .slice(2)
        .map(([, init]) => JSON.parse(init?.body as string) as ResponsesPayload)
      expect(bodies.map((body) => body.input)).toEqual([
        input,
        [...replayedCopilotInputWithoutState, trigger],
      ])
      expect(payload.input).toEqual(input)
    } finally {
      state.responsesReplayLearned.clear()
    }
  })

  test.each([
    { compactType: undefined, attempts: 1, hinted: true },
    { compactType: COMPACT_AUTO_CONTINUE, attempts: 1, hinted: true },
    { compactType: COMPACT_REQUEST, attempts: 2, hinted: false },
  ])(
    "retries rejected history only for an explicit compact request %j",
    async ({ compactType, attempts, hinted }) => {
      const message = "input item ID does not belong to this connection"
      for (let i = 0; i < attempts; i++) {
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(rejectedInputItemResponse(message)),
        )
      }
      const error: unknown = await createResponses(
        {
          input: structuredClone(
            replayedCopilotInput.filter(
              (item) =>
                item.type === "compaction"
                || (item.type === "message" && typeof item.id === "string"),
            ),
          ),
          model: "gpt-test",
          context_management: [{ type: "compaction", compact_threshold: 1000 }],
        },
        {
          compactType,
          initiator: "user",
          requestId: "replayed",
          vision: false,
        },
      ).catch((caught: unknown) => caught)
      expect(fetchMock).toHaveBeenCalledTimes(attempts)
      expect(error).toBeInstanceOf(HTTPError)
      expect(await (error as HTTPError).response.json()).toEqual({
        error: {
          message:
            hinted ?
              `${message}. Copilot no longer accepts earlier items in this conversation, for example after about 30 days or an account switch. Run /compact, then retry.`
            : message,
          code: "",
        },
      })
    },
  )

  test.each([
    {
      input: "hello",
      body: JSON.stringify({
        error: {
          message: "input item ID does not belong to this connection",
          code: "",
        },
      }),
    },
    {
      input: replayedCopilotInput,
      body: JSON.stringify({ error: { message: "Invalid input", code: "" } }),
    },
    { input: replayedCopilotInput, body: "Bad Request" },
  ])(
    "forwards HTTP 400 errors that removing item state cannot fix: %p",
    async ({ input, body }) => {
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(new Response(body, { status: 400 })),
      )

      const error: unknown = await createResponses(
        { input: structuredClone(input), model: "gpt-test" },
        {
          initiator: "user",
          requestId: "request-other-error",
          compactType: COMPACT_REQUEST,
          vision: false,
        },
      ).catch((caught: unknown) => caught)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(error).toBeInstanceOf(HTTPError)
      expect(await (error as HTTPError).response.text()).toBe(body)
    },
  )

  test("sets subagent interaction headers for HTTP responses requests", async () => {
    const payload: ResponsesPayload = {
      input: "hello",
      model: "gpt-test",
    }

    await createResponses(payload, {
      initiator: "agent",
      requestId: "request-1",
      sessionId: "interaction-1",
      subagentMarker: {
        agent_id: "agent-1",
        agent_type: "collab_spawn",
        session_id: "sub-session",
      },
      vision: false,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    const requestInit = init as RequestInit & {
      headers: Record<string, string>
    }
    expect(requestInit.headers["x-initiator"]).toBe("agent")
    expect(requestInit.headers["x-interaction-id"]).toBe("interaction-1")
    expect(requestInit.headers["x-interaction-type"]).toBe(
      "conversation-subagent",
    )
  })

  test("X-Interaction-Type equals openai-intent", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }
    await createResponses(payload, { vision: false, initiator: "user" })
    const headers = (
      fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
    ).headers
    expect(headers["x-interaction-type"]).toBe(headers["openai-intent"])
  })

  test("passes non-empty modelCallId to telemetry", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }
    await createResponses(payload, { vision: false, initiator: "user" })
    expect(capturedModelCallId).toBeDefined()
    expect(typeof capturedModelCallId).toBe("string")
    expect(capturedModelCallId!.length).toBeGreaterThan(0)
  })

  test("uses x-request-id header for telemetry/scheduler when requestId option is missing", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }

    await createResponses(payload, { vision: false, initiator: "user" })

    const headers = (
      fetchMock.mock.calls[0][1] as { headers: Record<string, string> }
    ).headers
    const headerRequestId = headers["x-request-id"]

    expect(typeof headerRequestId).toBe("string")
    expect(headerRequestId.length).toBeGreaterThan(0)
    expect(capturedTrackRequestSentRequestId).toBe(headerRequestId)
    expect(capturedScheduleFeedbackRequestId).toBe(headerRequestId)
    expect(capturedSchedulePostResponseRequestId).toBe(headerRequestId)
  })
  test("keeps cache-relevant HTTP payloads deterministic", async () => {
    const payload: ResponsesPayload = {
      input: [
        { role: "user", content: "hello" },
        {
          encrypted_content: "encrypted-reasoning",
          id: "reasoning-1",
          summary: [],
          type: "reasoning",
        },
      ],
      instructions: "stable instructions",
      model: "gpt-test",
      prompt_cache_key: "stable-cache-key",
      stream: false,
    }

    await createResponses(structuredClone(payload), {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })
    await createResponses(structuredClone(payload), {
      initiator: "user",
      requestId: "request-1",
      vision: false,
    })

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      fetchMock.mock.calls[1]?.[1]?.body,
    )
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain(
      '"prompt_cache_key":"stable-cache-key"',
    )
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain(
      '"encrypted_content":"encrypted-reasoning"',
    )
  })
})

// ── Stream path ───────────────────────────────────────────────────────────

describe("Stream path", () => {
  test("returns stream when payload.stream is true", async () => {
    // @ts-expect-error - Mock fetch doesn't implement all fetch properties
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      createStreamFetchMock()
    const payload = {
      model: "gpt-test",
      stream: true,
      input: [{ role: "user" as const, content: "hi" }],
    }
    const result = await createResponses(payload, {
      vision: false,
      initiator: "user",
    })
    // events() returns an async iterable
    expect(result).toBeDefined()
  })

  test("attaches premium info from response header on stream path", async () => {
    // @ts-expect-error - Mock fetch doesn't implement all fetch properties
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      createStreamFetchMock()
    const payload = {
      model: "gpt-test",
      stream: true,
      input: [{ role: "user" as const, content: "hi" }],
    }

    const result = await createResponses(payload, {
      vision: false,
      initiator: "user",
    })

    expect(getAttachedPremiumInfo(result)).toEqual({
      remaining: 106.5,
      total: 300,
    })
  })

  test("attaches premium info from response header", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }

    const result = await createResponses(payload, {
      vision: false,
      initiator: "user",
    })

    expect(getAttachedPremiumInfo(result)).toEqual({
      remaining: 106.5,
      total: 300,
    })
  })

  test("attaches upstream response headers on non-stream path", async () => {
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }

    const result = await createResponses(payload, {
      vision: false,
      initiator: "user",
    })

    expect(
      getAttachedResponseHeaders(result)?.get(
        "x-quota-snapshot-premium_interactions",
      ),
    ).toBe("ent=300&ov=0.0&ovPerm=false&rem=35.5&rst=2026-04-01T00%3A00%3A00Z")
  })

  test("attaches upstream response headers on stream path", async () => {
    // @ts-expect-error - Mock fetch doesn't implement all fetch properties
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      createStreamFetchMock()
    const payload = {
      model: "gpt-test",
      stream: true,
      input: [{ role: "user" as const, content: "hi" }],
    }

    const result = await createResponses(payload, {
      vision: false,
      initiator: "user",
    })

    expect(
      getAttachedResponseHeaders(result)?.get(
        "x-quota-snapshot-premium_interactions",
      ),
    ).toBe("ent=300&ov=0.0&ovPerm=false&rem=35.5&rst=2026-04-01T00%3A00%3A00Z")
  })
})

// ── Error path ────────────────────────────────────────────────────────────

describe("Error path", () => {
  test("throws HTTPError when response is not ok", async () => {
    // @ts-expect-error - Mock fetch doesn't implement all fetch properties
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      createErrorFetchMock(500)
    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }
    try {
      await createResponses(payload, { vision: false, initiator: "user" })
      expect.unreachable("Should have thrown")
    } catch (error) {
      expect((error as Error).message).toBe("Failed to create responses")
    }
  })
})

// ── Reasoning encrypted_content strip-retry ───────────────────────────────

const BELONG_ERROR_BODY =
  '{"error":{"message":"input item ID does not belong to this connection","code":""}}'

type TestFetchImpl = (
  url: string,
  opts: { headers: Record<string, string>; body?: string },
) => Promise<unknown>

const createErrorFetchMockWithBody = (
  status: number,
  body: string,
): Mock<TestFetchImpl> =>
  mock((_url: string, _opts: { headers: Record<string, string> }) =>
    Promise.resolve({
      ok: false,
      status,
      json: () => Promise.resolve({ error: "upstream error" }),
      text: () => Promise.resolve(body),
      headers: new Headers(),
      clone: function () {
        return this
      },
    }),
  )

const createBelongThenSuccessFetchMock = (): Mock<TestFetchImpl> => {
  let call = 0
  return mock((_url: string, _opts: { headers: Record<string, string> }) => {
    call += 1
    if (call === 1) {
      return Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: "upstream error" }),
        text: () => Promise.resolve(BELONG_ERROR_BODY),
        headers: new Headers(),
        clone: function () {
          return this
        },
      })
    }
    return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({
          id: "resp-retry",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "ok" }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
          incomplete_details: null,
          error: null,
        }),
      text: () => Promise.resolve('{"itemsReceived":1,"itemsAccepted":1}'),
      headers: new Headers(),
    })
  })
}

const setFetch = (fetchImpl: Mock<TestFetchImpl>) => {
  // @ts-expect-error - Mock fetch doesn't implement all fetch properties
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = fetchImpl
}

const getRequestReasoningItem = (
  fetchImpl: Mock<TestFetchImpl>,
  callIndex: number,
) => {
  const rawBody = fetchImpl.mock.calls[callIndex][1]?.body
  if (rawBody === undefined) {
    throw new Error(`request body missing on fetch call ${callIndex}`)
  }
  const body = JSON.parse(rawBody) as {
    input: Array<Record<string, unknown>>
  }
  return body.input.find((item) => item.type === "reasoning")
}

describe("Reasoning strip-retry on belong 4xx", () => {
  const reasoningPayload = (): ResponsesPayload => ({
    model: "gpt-test",
    input: [
      { role: "user", content: "hi" },
      {
        type: "reasoning",
        id: "r-1",
        summary: [],
        encrypted_content: "enc-abc",
      },
      { role: "user", content: "next" },
    ],
  })

  test("sends encrypted_content first, retries once with it stripped when 4xx mentions belong", async () => {
    const belongMock = createBelongThenSuccessFetchMock()
    setFetch(belongMock)

    const result = await createResponses(reasoningPayload(), {
      vision: false,
      initiator: "user",
    })

    expect(belongMock).toHaveBeenCalledTimes(2)
    expect(getRequestReasoningItem(belongMock, 0)).toMatchObject({
      encrypted_content: "enc-abc",
    })
    const retryReasoning = getRequestReasoningItem(belongMock, 1)
    expect(retryReasoning).toMatchObject({
      id: "r-1",
      summary: [],
      type: "reasoning",
    })
    expect(retryReasoning?.encrypted_content).toBeUndefined()
    expect(result).toMatchObject({ id: "resp-retry" })
  })

  test("does not retry when the error body has no belong marker", async () => {
    const noBelongMock = createErrorFetchMockWithBody(
      401,
      "unauthorized: AuthenticateToken authentication failed",
    )
    setFetch(noBelongMock)

    try {
      await createResponses(reasoningPayload(), {
        vision: false,
        initiator: "user",
      })
      expect.unreachable("Should have thrown")
    } catch (error) {
      expect((error as Error).message).toBe("Failed to create responses")
    }
    expect(noBelongMock).toHaveBeenCalledTimes(1)
  })
  test("does not retry when belong appears outside error.message", async () => {
    const unrelatedBelongMock = createErrorFetchMockWithBody(
      401,
      '{"error":{"message":"input item validation failed","detail":"item does not belong to this connection"}}',
    )
    setFetch(unrelatedBelongMock)

    try {
      await createResponses(reasoningPayload(), {
        vision: false,
        initiator: "user",
      })
      expect.unreachable("Should have thrown")
    } catch (error) {
      expect((error as Error).message).toBe("Failed to create responses")
    }
    expect(unrelatedBelongMock).toHaveBeenCalledTimes(1)
  })

  test("does not retry when payload has no strippable reasoning item", async () => {
    const belongMock = createErrorFetchMockWithBody(401, BELONG_ERROR_BODY)
    setFetch(belongMock)

    const payload = {
      model: "gpt-test",
      input: [{ role: "user" as const, content: "hi" }],
    }
    try {
      await createResponses(payload, { vision: false, initiator: "user" })
      expect.unreachable("Should have thrown")
    } catch (error) {
      expect((error as Error).message).toBe("Failed to create responses")
    }
    expect(belongMock).toHaveBeenCalledTimes(1)
  })

  test("does not retry on non-4xx even when the body mentions belong", async () => {
    const serverErrorMock = createErrorFetchMockWithBody(500, BELONG_ERROR_BODY)
    setFetch(serverErrorMock)

    try {
      await createResponses(reasoningPayload(), {
        vision: false,
        initiator: "user",
      })
      expect.unreachable("Should have thrown")
    } catch (error) {
      expect((error as Error).message).toBe("Failed to create responses")
    }
    expect(serverErrorMock).toHaveBeenCalledTimes(1)
  })

  test("does not loop when the retry also fails", async () => {
    const alwaysBelongMock = createErrorFetchMockWithBody(
      401,
      BELONG_ERROR_BODY,
    )
    setFetch(alwaysBelongMock)

    try {
      await createResponses(reasoningPayload(), {
        vision: false,
        initiator: "user",
      })
      expect.unreachable("Should have thrown")
    } catch (error) {
      expect((error as Error).message).toBe("Failed to create responses")
    }
    expect(alwaysBelongMock).toHaveBeenCalledTimes(2)
  })
})

test("uses HTTP when websocket transport is requested without stream=true", async () => {
  const payload: ResponsesPayload = {
    input: "hello",
    model: "gpt-test",
    stream: false,
  }

  const response = await createResponses(payload, {
    initiator: "user",
    requestId: "request-1",
    transport: "websocket",
    vision: false,
  })

  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(response).toMatchObject({
    error: null,
    id: "resp-123",
    incomplete_details: null,
    output: [
      {
        content: [{ text: "ok", type: "output_text" }],
        role: "assistant",
        type: "message",
      },
    ],
    usage: { input_tokens: 10, output_tokens: 5 },
  })
})

describe("createResponses websocket helpers", () => {
  test("builds the first websocket frame as response.create", () => {
    const payload = {
      background: true,
      input: "hello",
      model: "gpt-test",
      service_tier: "auto",
      stream: true,
    } as ResponsesPayload

    const websocketPayload = buildResponsesWebSocketPayload(payload, "agent")

    expect(websocketPayload).toEqual({
      initiator: "agent",
      input: "hello",
      model: "gpt-test",
      type: "response.create",
    })
    expect("stream" in websocketPayload).toBe(false)
    expect("background" in websocketPayload).toBe(false)
    expect("service_tier" in websocketPayload).toBe(false)
  })

  test("builds websocket URLs from the Copilot base URL", () => {
    expect(buildResponsesWebSocketUrl("https://api.githubcopilot.com")).toBe(
      "wss://api.githubcopilot.com/responses",
    )
    expect(buildResponsesWebSocketUrl("http://localhost:3000/")).toBe(
      "ws://localhost:3000/responses",
    )
  })

  test("builds capture-style websocket headers without x-initiator", () => {
    const preparedHeaders = {
      ...copilotHeaders(state, "request-1", true),
      "x-initiator": "user",
    }
    prepareInteractionHeaders("interaction-1", false, preparedHeaders)

    const headers = copilotWebSocketHeaders(preparedHeaders)

    expect(headers).toMatchObject({
      Authorization: "Bearer test-token",
      "Copilot-Vision-Request": "true",
      "Editor-Device-Id": "device-1",
      "Editor-Plugin-Version": `copilot-chat/${DEFAULT_CLIENT_VERSIONS.copilotChat}`,
      "Editor-Version": `vscode/${DEFAULT_CLIENT_VERSIONS.vsCode}`,
      "OpenAI-Intent": "conversation-agent",
      "VScode-SessionId": "session-1",
      "VScode-MachineId": "machine-1",
      "X-Agent-Task-Id": "request-1",
      "X-GitHub-Api-Version": "2026-08-01",
      "X-Interaction-Id": "interaction-1",
      "X-Interaction-Type": "conversation-agent",
      "X-Request-Id": "request-1",
      "user-agent": "node",
    })
    const headerNames = Object.keys(headers)
    const agentTaskIdIndex = headerNames.indexOf("X-Agent-Task-Id")
    expect(
      headerNames.slice(agentTaskIdIndex + 1, agentTaskIdIndex + 3),
    ).toEqual(["VScode-SessionId", "VScode-MachineId"])
    expect(headerNames[headerNames.length - 1]).toBe("user-agent")
    expect(headers.accept).toBeUndefined()
    expect(headers["Copilot-Integration-Id"]).toBeUndefined()
    expect(headers["accept-encoding"]).toBeUndefined()
    expect(headers["accept-language"]).toBeUndefined()
    expect(headers["cache-control"]).toBeUndefined()
    expect(headers.pragma).toBeUndefined()
    expect(headers["sec-fetch-mode"]).toBeUndefined()
    expect(headers["x-initiator"]).toBeUndefined()
    expect(headers["sec-websocket-key"]).toBeUndefined()
  })

  test("websocket request uses prepared compact and interaction headers", () => {
    const preparedHeaders = {
      ...copilotHeaders(state, "request-1", false),
      "x-initiator": "user",
    }
    prepareInteractionHeaders("interaction-1", true, preparedHeaders)
    prepareForCompact(preparedHeaders, COMPACT_REQUEST)

    const request = prepareResponsesWebSocketRequest(
      {
        input: "hello",
        model: "gpt-test",
        stream: true,
      },
      preparedHeaders,
      {
        requestId: "request-1",
        subagentMarker: {
          agent_id: "agent-1",
          agent_type: "Explore",
          session_id: "sub-session",
        },
      },
    )

    expect(request.payload).toMatchObject({
      initiator: "agent",
      input: "hello",
      model: "gpt-test",
      type: "response.create",
    })
    expect(request.headers["OpenAI-Intent"]).toBe("conversation-agent")
    expect(request.headers["X-Interaction-Id"]).toBe("interaction-1")
    expect(request.headers["X-Interaction-Type"]).toBe(
      "conversation-compaction",
    )
    expect(request.headers["x-initiator"]).toBeUndefined()
  })

  test("websocket request keeps opencode headers and moves x-initiator into body", () => {
    process.env.COPILOT_API_OAUTH_APP = "opencode"

    const preparedHeaders = {
      ...copilotHeaders(state, "request-1", false),
      "x-initiator": "user",
    }
    prepareInteractionHeaders("interaction-1", true, preparedHeaders)
    prepareForCompact(preparedHeaders, COMPACT_REQUEST)

    const request = prepareResponsesWebSocketRequest(
      {
        input: "hello",
        model: "gpt-test",
        stream: true,
      },
      preparedHeaders,
      {
        requestId: "request-1",
      },
    )

    expect(request.payload.initiator).toBe("agent")
    expect(request.headers).toEqual({
      Authorization: "Bearer test-token",
      "User-Agent": "opencode/latest/2.5.1/cli",
      "Openai-Intent": "conversation-edits",
      "X-GitHub-Api-Version": "2026-08-01",
      "X-Interaction-Type": "conversation-compaction",
      "X-Interaction-Id": "interaction-1",
      "x-opencode-session-id": "interaction-1",
      "x-session-affinity": "interaction-1",
      "X-Session-Id": "interaction-1",
      "x-opencode-session": "interaction-1",
      "x-opencode-project": "global",
      "x-opencode-client": "cli",
    })
    expect(request.headers["x-initiator"]).toBeUndefined()
    expect(request.headers["Content-Type"]).toBeUndefined()
    expect(request.headers["X-Request-Id"]).toBeUndefined()
    expect(request.headers["x-interaction-id"]).toBeUndefined()
    expect(request.headers["x-parent-session-id"]).toBeUndefined()
    expect(request.headers["x-opencode-parent-session-id"]).toBeUndefined()
  })

  test("websocket pool key separates model request and subagent context", () => {
    const basePayload: ResponsesPayload = {
      input: "hello",
      model: "gpt-test",
    }
    const mainKey = buildResponsesWebSocketPoolKey(basePayload, {
      requestId: "request-1",
    })
    const subagentKey = buildResponsesWebSocketPoolKey(basePayload, {
      requestId: "request-1",
      subagentMarker: {
        agent_id: "agent-1",
        agent_type: "Explore",
        session_id: "sub-session",
      },
    })
    const otherModelKey = buildResponsesWebSocketPoolKey(
      {
        ...basePayload,
        model: "gpt-other",
      },
      {
        requestId: "request-1",
      },
    )

    expect(new Set([mainKey, subagentKey, otherModelKey]).size).toBe(3)
    expect(mainKey).toContain("gpt-test")
    expect(mainKey).toContain("request-1")
  })
})

// ── Reasoning replay learning pass-through ────────────────────────────────

const createBelongByBodyFetchMock = (): Mock<TestFetchImpl> =>
  mock(async (_url: string, opts: { body?: string }) => {
    await Promise.resolve()
    const body = JSON.parse(opts.body ?? "{}") as {
      input?: Array<Record<string, unknown>>
    }
    const reasoningItem = body.input?.find(
      (item) =>
        item.type === "reasoning" && item.encrypted_content !== undefined,
    )

    if (reasoningItem) {
      return {
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: "does not belong" }),
        text: () => Promise.resolve(BELONG_ERROR_BODY),
        headers: new Headers(),
        clone: function () {
          return this
        },
      }
    }

    return {
      ok: true,
      json: () =>
        Promise.resolve({
          id: "resp-ok",
          output: [],
          usage: { input_tokens: 10, output_tokens: 5 },
          incomplete_details: null,
          error: null,
        }),
      text: () => Promise.resolve('{"itemsReceived":1,"itemsAccepted":1}'),
      headers: new Headers(),
    }
  })

describe("Reasoning replay learning", () => {
  const replayPayload = (): ResponsesPayload => ({
    model: "gpt-test",
    input: [
      { role: "user", content: "hi" },
      {
        type: "reasoning",
        id: "r-1",
        summary: [],
        encrypted_content: "enc-abc",
      },
    ],
  })

  beforeEach(() => {
    state.responsesReplayLearned.clear()
  })

  test("reuses learned stripping per identity and model", async () => {
    const belongMock = createBelongByBodyFetchMock()
    setFetch(belongMock)

    const first = await createResponses(replayPayload(), {
      vision: false,
      initiator: "user",
      reasoningReplayIdentity: "session-a",
    })
    expect(first).toMatchObject({ id: "resp-ok" })
    expect(belongMock).toHaveBeenCalledTimes(2)

    await createResponses(replayPayload(), {
      vision: false,
      initiator: "user",
      reasoningReplayIdentity: "session-a",
    })

    expect(belongMock).toHaveBeenCalledTimes(3)
    expect(getRequestReasoningItem(belongMock, 2)).toEqual({
      id: "r-1",
      type: "reasoning",
      summary: [],
    })
  })

  test("does not learn when no replay identity is provided", async () => {
    const belongMock = createBelongByBodyFetchMock()
    setFetch(belongMock)

    await createResponses(replayPayload(), { vision: false, initiator: "user" })
    await createResponses(replayPayload(), { vision: false, initiator: "user" })

    expect(belongMock).toHaveBeenCalledTimes(4)
    expect(state.responsesReplayLearned.size).toBe(0)
  })

  test("websocket responses are not affected by replay identity", async () => {
    const payload = { ...replayPayload(), stream: true }

    await createResponses(payload, {
      vision: false,
      initiator: "user",
      transport: "websocket",
      reasoningReplayIdentity: "session-a",
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(hasStrippableReasoningItem(payload)).toBe(true)
    expect(state.responsesReplayLearned.size).toBe(0)
  })
})

describe("websocket pool key client versions", () => {
  const payload: ResponsesPayload = {
    input: "hello",
    model: "gpt-test",
  }
  const poolKey = () =>
    buildResponsesWebSocketPoolKey(payload, {
      requestId: "request-pool-versions",
    })
  const writeClientVersions = (clientVersions?: {
    vsCode?: string
    copilotChat?: string
  }) => {
    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify(clientVersions === undefined ? {} : { clientVersions }),
    )
    invalidateConfigCache()
  }

  test.each([{ vsCode: "1.151.0" }, { copilotChat: "0.81.0" }])(
    "separates pool keys when client version changes: %j",
    (clientVersions) => {
      const defaultKey = poolKey()
      writeClientVersions(clientVersions)
      expect(poolKey()).not.toBe(defaultKey)
    },
  )

  test("keeps the pool key stable while both client versions stay unchanged", () => {
    const clientVersions = { vsCode: "1.151.0", copilotChat: "0.81.0" }
    writeClientVersions(clientVersions)
    const firstKey = poolKey()
    writeClientVersions(clientVersions)

    expect(poolKey()).toBe(firstKey)
  })

  test.each([{ vsCode: "1.151.0" }, { copilotChat: "0.81.0" }])(
    "restores the default pool key when clientVersions are removed: %j",
    (clientVersions) => {
      const defaultKey = poolKey()
      writeClientVersions(clientVersions)
      const changedKey = poolKey()
      writeClientVersions()
      const restoredKey = poolKey()
      expect(changedKey).not.toBe(defaultKey)
      expect(restoredKey).not.toBe(changedKey)
      expect(restoredKey).toBe(defaultKey)
    },
  )
})
