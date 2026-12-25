import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import type { AnthropicMessagesPayload } from "~/lib/types/anthropic"

import { state } from "@copilot-api/runtime/state"
import {
  buildAnthropicBetaHeader,
  createMessages,
} from "~/services/copilot/create-messages"

test("only forwards the exact thinking updates beta when supplied", () => {
  const beta = "thinking-display-updates-2026-08-18"
  const thinking = { type: "adaptive", display: "updates" } as const
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader: `unknown, ${beta} ,${beta}-other`,
      adaptiveThinkingEnabled: true,
      thinking,
    }),
  ).toBe(beta)
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader: undefined,
      adaptiveThinkingEnabled: true,
      thinking,
    }),
  ).toBeUndefined()
})

test.each(["thinking-display-updates-2026-08-18", "inline-tools-2026-09-15"])(
  "filters and deduplicates the exact %s beta",
  (beta) => {
    expect(
      buildAnthropicBetaHeader({
        anthropicBetaHeader: `unknown, ${beta},${beta},${beta}-other,interleaved-thinking-2025-05-14`,
        adaptiveThinkingEnabled: true,
        thinking: { type: "adaptive", display: "updates" },
      }),
    ).toBe(beta)
    expect(
      buildAnthropicBetaHeader({
        anthropicBetaHeader: `${beta}-other`,
        adaptiveThinkingEnabled: false,
        thinking: undefined,
      }),
    ).toBeUndefined()
  },
)

test("filters conflicting betas for adaptive thinking even without the capability flag", () => {
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader:
        "inline-tools-2026-09-15,interleaved-thinking-2025-05-14,thinking-display-updates-2026-08-18,inline-tools-2026-09-15",
      adaptiveThinkingEnabled: false,
      thinking: { type: "adaptive", display: "updates" },
    }),
  ).toBe("inline-tools-2026-09-15,thinking-display-updates-2026-08-18")
})

test("forwards the extended-cache-ttl beta requested by the client", () => {
  const header = buildAnthropicBetaHeader({
    anthropicBetaHeader: "extended-cache-ttl-2025-04-11",
    adaptiveThinkingEnabled: false,
    thinking: undefined,
  })

  expect(header).toBe("extended-cache-ttl-2025-04-11")
})

test("keeps only allowlisted betas and drops unknown ones", () => {
  const header = buildAnthropicBetaHeader({
    anthropicBetaHeader:
      "extended-cache-ttl-2025-04-11,some-unsupported-beta-2099-01-01",
    adaptiveThinkingEnabled: false,
    thinking: undefined,
  })

  expect(header).toBe("extended-cache-ttl-2025-04-11")
})

test("forwards per-turn control betas while filtering unknown and conflicting values", () => {
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader:
        "mid-conversation-output-config-2026-07-01,per-turn-control-2026-07-01,per-turn-control-2026-07-01,interleaved-thinking-2025-05-14,unknown-beta",
      adaptiveThinkingEnabled: true,
      thinking: { type: "adaptive" },
    }),
  ).toBe(
    "mid-conversation-output-config-2026-07-01,per-turn-control-2026-07-01",
  )
})

test("returns undefined when the client sends no allowlisted beta", () => {
  const header = buildAnthropicBetaHeader({
    anthropicBetaHeader: "some-unsupported-beta-2099-01-01",
    adaptiveThinkingEnabled: false,
    thinking: undefined,
  })

  expect(header).toBeUndefined()
})

test("trims beta values and preserves existing allowlisted betas", () => {
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader:
        " , extended-cache-ttl-2025-04-11, interleaved-thinking-2025-05-14, context-management-2025-06-27, advanced-tool-use-2025-11-20, ",
      adaptiveThinkingEnabled: false,
      thinking: undefined,
    }),
  ).toBe(
    "extended-cache-ttl-2025-04-11,interleaved-thinking-2025-05-14,context-management-2025-06-27,advanced-tool-use-2025-11-20",
  )
})

test("does not enable extended caching when the client sends no beta", () => {
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader: undefined,
      adaptiveThinkingEnabled: false,
      thinking: undefined,
    }),
  ).toBeUndefined()
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader: "",
      adaptiveThinkingEnabled: false,
      thinking: undefined,
    }),
  ).toBeUndefined()
})

test("keeps the existing thinking beta default without enabling extended caching", () => {
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader: undefined,
      adaptiveThinkingEnabled: false,
      thinking: { type: "enabled", budget_tokens: 1024 },
    }),
  ).toBe("interleaved-thinking-2025-05-14")
  expect(
    buildAnthropicBetaHeader({
      anthropicBetaHeader: undefined,
      adaptiveThinkingEnabled: true,
      thinking: { type: "adaptive" },
    }),
  ).toBeUndefined()
})

describe("Copilot Messages prompt cache forwarding", () => {
  const originalFetch = globalThis.fetch
  const originalCopilotToken = state.copilotToken
  const originalTelemetryEnabled = state.copilotTelemetryEnabled

  const fetchMock = mock((_input: string, _init?: RequestInit) =>
    Promise.resolve(
      Response.json({
        id: "msg-cache-test",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: "hello" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ),
  )

  beforeEach(() => {
    state.copilotToken = "test-copilot-token"
    state.copilotTelemetryEnabled = false
    fetchMock.mockClear()
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    state.copilotToken = originalCopilotToken
    state.copilotTelemetryEnabled = originalTelemetryEnabled
  })

  test("omits the unsupported tool review field while retaining other betas", async () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-5",
      max_tokens: 16,
      messages: [{ role: "user", content: "hello" }],
      safeguards: [
        { type: "dangerous_tool_use" },
        { type: "future_safeguard" },
        { type: "dangerous_tool_use" },
      ],
    }
    await createMessages(
      payload,
      "dangerous-tool-use-2026-09-03,extended-cache-ttl-2025-04-11",
      { requestId: "request-review-test" },
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(init?.body).not.toContain("safeguards")
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe(
      "extended-cache-ttl-2025-04-11",
    )
  })

  test("forwards the cache beta and one-hour cache control blocks upstream", async () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-5",
      max_tokens: 16,
      system: [
        {
          type: "text",
          text: "You are a helpful assistant.",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "hello",
              cache_control: { type: "ephemeral", ttl: "1h" },
            },
          ],
        },
      ],
      tools: [
        {
          name: "lookup",
          description: "Look up a value",
          input_schema: { type: "object", properties: {} },
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    }

    await createMessages(
      payload,
      "extended-cache-ttl-2025-04-11,unknown-beta",
      { requestId: "request-cache-test" },
    )

    const messageCalls = fetchMock.mock.calls.filter(([url]) =>
      url.endsWith("/v1/messages"),
    )
    expect(messageCalls).toHaveLength(1)
    const [url, init] = messageCalls[0]
    expect(url).toEndWith("/v1/messages")
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe(
      "extended-cache-ttl-2025-04-11",
    )
    expect(init?.body).toBe(JSON.stringify({ ...payload, temperature: 1 }))
  })

  test("forwards only the requested allowlisted tool betas upstream", async () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-5",
      max_tokens: 16,
      messages: [{ role: "user", content: "hello" }],
    }

    await createMessages(
      payload,
      "mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,inline-tools-2026-09-15,inline-tools-2026-09-16,unknown-beta",
      { requestId: "request-tool-changes-test" },
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe(
      "mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15",
    )
  })

  test("forwards deduplicated adaptive thinking and inline tools betas upstream", async () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-5",
      max_tokens: 16,
      messages: [{ role: "user", content: "hello" }],
      thinking: { type: "adaptive", display: "updates" },
    }

    await createMessages(
      payload,
      "thinking-display-updates-2026-08-18,inline-tools-2026-09-15,thinking-display-updates-2026-08-18,inline-tools-2026-09-15,interleaved-thinking-2025-05-14,unknown-beta",
      { requestId: "request-adaptive-betas-test" },
    )

    const messageCalls = fetchMock.mock.calls.filter(([url]) =>
      url.endsWith("/v1/messages"),
    )
    expect(messageCalls).toHaveLength(1)
    const [, init] = messageCalls[0]
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe(
      "thinking-display-updates-2026-08-18,inline-tools-2026-09-15",
    )
    expect(init?.body).toBe(JSON.stringify({ ...payload, temperature: 1 }))
  })

  test("does not add a cache beta or TTL when the client has not opted in", async () => {
    const payload: AnthropicMessagesPayload = {
      model: "claude-sonnet-5",
      max_tokens: 16,
      system: [
        {
          type: "text",
          text: "You are a helpful assistant.",
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: "hello" }],
    }

    await createMessages(payload, undefined, {
      requestId: "request-cache-test",
    })

    const messageCalls = fetchMock.mock.calls.filter(([url]) =>
      url.endsWith("/v1/messages"),
    )
    expect(messageCalls).toHaveLength(1)
    const [, init] = messageCalls[0]
    expect(new Headers(init?.headers).has("anthropic-beta")).toBe(false)
    expect(init?.body).toBe(JSON.stringify({ ...payload, temperature: 1 }))
  })
})
