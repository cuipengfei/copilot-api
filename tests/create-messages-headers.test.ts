import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createServer } from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Hono } from "hono"
import { traceIdMiddleware } from "~/lib/http/trace"

import type {
  AnthropicMessagesPayload,
  AnthropicResponse,
} from "~/lib/types/anthropic"

import { COMPACT_REQUEST } from "@copilot-api/runtime/http/compact"
import { HTTPError } from "~/lib/http/error"
import { state } from "@copilot-api/runtime/state"
import { requestContext } from "~/lib/http/request-context"
import {
  getClientVersions,
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config/config-store"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { isAsyncIterable } from "~/lib/utils"
import { createMessages } from "~/services/copilot/create-messages"
import { getVSCodeVersion } from "~/services/get-vscode-version"

const originalFetch = globalThis.fetch
const originalOauthApp = process.env.COPILOT_API_OAUTH_APP
const originalEnterpriseUrl = process.env.COPILOT_API_ENTERPRISE_URL
const originalState = {
  accountType: state.accountType,
  copilotApiUrl: state.copilotApiUrl,
  githubToken: state.githubToken,
  copilotToken: state.copilotToken,
  vsCodeVersion: state.vsCodeVersion,
  vsCodeDeviceId: state.vsCodeDeviceId,
  vsCodeSessionId: state.vsCodeSessionId,
  agentHostSessionId: state.agentHostSessionId,
  macMachineId: state.macMachineId,
  models: state.models,
  tokenBasedBilling: state.tokenBasedBilling,
  copilotTelemetryEnabled: state.copilotTelemetryEnabled,
}
const originalAppDir = PATHS.APP_DIR
const originalConfigPath = PATHS.CONFIG_PATH
const tempConfigDirs: Array<string> = []

const useTempClientVersionsConfig = (clientVersions: unknown): void => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "messages-headers-client-versions-"),
  )
  tempConfigDirs.push(tempDir)
  PATHS.APP_DIR = tempDir
  PATHS.CONFIG_PATH = path.join(tempDir, "config.json")
  fs.writeFileSync(
    PATHS.CONFIG_PATH,
    `${JSON.stringify({ clientVersions })}\n`,
    "utf8",
  )
  reloadConfig()
}

const restoreTempConfig = (): void => {
  PATHS.APP_DIR = originalAppDir
  PATHS.CONFIG_PATH = originalConfigPath
  invalidateConfigCache()
  while (tempConfigDirs.length > 0) {
    fs.rmSync(tempConfigDirs.pop()!, { recursive: true, force: true })
  }
}

const responsePayload: AnthropicResponse = {
  id: "msg-headers-test",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5",
  content: [{ type: "text", text: "hello" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
}
const fetchMock = mock((_input: string | URL | Request, _init?: RequestInit) =>
  Promise.resolve(Response.json(responsePayload)),
)
const createPayload = (
  overrides: Partial<AnthropicMessagesPayload> = {},
): AnthropicMessagesPayload => ({
  model: "claude-sonnet-5",
  max_tokens: 16,
  messages: [{ role: "user", content: "hello" }],
  metadata: { user_id: "user_device-1_account_account-1_session_session-1" },
  ...overrides,
})
const getMessageRequest = () => {
  const request = fetchMock.mock.calls.find(([input]) =>
    (input instanceof Request ? input.url : input.toString()).endsWith(
      "/v1/messages",
    ),
  )
  if (!request) throw new Error("Missing native Messages request")
  return request
}
const getRequestHeaders = () =>
  getMessageRequest()[1]?.headers as Record<string, string>

const createClaudeMessages = (...args: Parameters<typeof createMessages>) =>
  requestContext.run(
    {
      traceId: "claude-headers-test",
      startTime: Date.now(),
      userAgent: "test",
      isClaudeCode: true,
      rootSessionId: "native-root",
      sessionAffinity: "native-root",
      parentSessionId: undefined,
    },
    () => createMessages(...args),
  )

const getRejectedError = async (pending: Promise<unknown>): Promise<Error> => {
  try {
    await pending
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error("Expected the request to fail")
}

beforeEach(async () => {
  delete process.env.COPILOT_API_OAUTH_APP
  delete process.env.COPILOT_API_ENTERPRISE_URL
  Object.assign(state, {
    accountType: "individual",
    copilotApiUrl: "https://api.individual.githubcopilot.com",
    githubToken: "test-github-token",
    copilotToken: "test-copilot-token",
    vsCodeVersion: await getVSCodeVersion(),
    vsCodeDeviceId: "device-1",
    vsCodeSessionId: "7337445d-876e-4f80-9ca6-3bc3e130f7451797120280165",
    agentHostSessionId: "b1785e78-bdf5-48bc-99c9-e775aa63386a",
    macMachineId: "machine-1",
    models: undefined,
    tokenBasedBilling: false,
    copilotTelemetryEnabled: false,
  })
  fetchMock.mockClear()
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  restoreTempConfig()
  globalThis.fetch = originalFetch
  Object.assign(state, originalState)
  if (originalOauthApp === undefined) {
    delete process.env.COPILOT_API_OAUTH_APP
  } else {
    process.env.COPILOT_API_OAUTH_APP = originalOauthApp
  }
  if (originalEnterpriseUrl === undefined) {
    delete process.env.COPILOT_API_ENTERPRISE_URL
  } else {
    process.env.COPILOT_API_ENTERPRISE_URL = originalEnterpriseUrl
  }
})

test.each<{ headers: Record<string, string>; proxy: boolean }>([
  { headers: { "x-claude-code-session-id": "root" }, proxy: true },
  {
    headers: {
      "x-claude-code-session-id": "root",
      "x-claude-code-agent-id": "child",
    },
    proxy: true,
  },
  { headers: { "x-claude-code-session-id": " " }, proxy: false },
  { headers: { "user-agent": "claude-code/2.1.304" }, proxy: false },
  { headers: {}, proxy: false },
])(
  "selects Messages proxy from native headers through trace (%#)",
  async ({ headers, proxy }) => {
    const app = new Hono()
    app.use(traceIdMiddleware)
    app.post("/", async (c) =>
      c.json(
        await createMessages(
          createPayload({ metadata: undefined }),
          undefined,
          {
            requestId: "request-1",
          },
        ),
      ),
    )
    const response = await app.request("/", { method: "POST", headers })
    expect(response.status).toBe(200)
    expect(new Headers(getRequestHeaders()).get("authorization")).toBe(
      proxy ? "Bearer test-github-token" : "Bearer test-copilot-token",
    )
    expect(new Headers(getRequestHeaders()).get("openai-intent")).toBe(
      proxy ? "messages-proxy" : "conversation-agent",
    )
  },
)

describe("Messages proxy request headers", () => {
  test("preserves custom header casing over Bun HTTP transport", async () => {
    let rawHeaders: Array<string> = []
    const server = createServer((request, response) => {
      rawHeaders = request.rawHeaders
      request.resume()
      response.setHeader("Content-Type", "application/json")
      response.end(JSON.stringify(responsePayload))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))

    try {
      const address = server.address()
      if (!address || typeof address === "string") {
        throw new Error("Expected a local HTTP address")
      }
      state.copilotApiUrl = `http://127.0.0.1:${address.port}`
      globalThis.fetch = originalFetch
      await createClaudeMessages(
        createPayload(),
        "context-management-2025-06-27",
        {
          requestId: "request-1",
        },
      )

      const headerNames = rawHeaders.filter((_, index) => index % 2 === 0)
      for (const headerName of [
        "anthropic-version",
        "anthropic-beta",
        "User-Agent",
        "Content-Type",
        "Authorization",
        "X-Request-Id",
        "X-GitHub-Api-Version",
        "OpenAI-Intent",
        "X-Interaction-Type",
        "VScode-SessionId",
        "VScode-MachineId",
        "Editor-Device-Id",
        "Editor-Plugin-Version",
        "Editor-Version",
      ]) {
        expect(headerNames).toContain(headerName)
      }
      expect(rawHeaders[rawHeaders.indexOf("Authorization") + 1]).toBe(
        "Bearer test-github-token",
      )
      expect(rawHeaders[rawHeaders.indexOf("VScode-SessionId") + 1]).toBe(
        "b1785e78-bdf5-48bc-99c9-e775aa63386a",
      )
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test.each([
    { version: undefined, expectedVersion: "2023-06-01" },
    {
      version: "client-selected-version",
      expectedVersion: "client-selected-version",
    },
  ])(
    "uses anthropic-version %j with the captured header casing",
    async ({ version, expectedVersion }) => {
      const { vsCode, copilotChat } = getClientVersions()
      const payload = createPayload()
      const result = await createClaudeMessages(
        payload,
        "interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,advanced-tool-use-2025-11-20,unknown-beta",
        {
          anthropicVersionHeader: version,
          requestId: "original-request-id",
          sessionId: "interaction-1",
          compactType: COMPACT_REQUEST,
        },
      )

      expect(result).toEqual(responsePayload)
      const headers = new Headers(getRequestHeaders())
      expect(headers.get("authorization")).toBe("Bearer test-github-token")
      expect(headers.get("anthropic-version")).toBe(expectedVersion)
      expect(headers.get("anthropic-beta")).toBe(
        "interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,advanced-tool-use-2025-11-20",
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe("https://api.individual.githubcopilot.com/v1/messages")
      expect(init?.method).toBe("POST")
      expect(init?.body).toBe(JSON.stringify({ ...payload, temperature: 1 }))
      expect(getRequestHeaders()).toEqual({
        "anthropic-version": expectedVersion,
        "anthropic-beta":
          "interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,advanced-tool-use-2025-11-20",
        "User-Agent":
          "vscode_claude_code/2.1.304 (external, sdk-ts, agent-sdk/0.3.304)",
        "Content-Type": "application/json",
        Authorization: "Bearer test-github-token",
        "X-Request-Id": getRequestHeaders()["X-Request-Id"],
        "X-GitHub-Api-Version": "2026-08-01",
        "OpenAI-Intent": "conversation-agent",
        "X-Interaction-Type": "conversation-compaction",
        "VScode-SessionId": "b1785e78-bdf5-48bc-99c9-e775aa63386a",
        "VScode-MachineId": "machine-1",
        "Editor-Device-Id": "device-1",
        "Editor-Plugin-Version": `copilot-chat/${copilotChat}`,
        "Editor-Version": `vscode/${vsCode}`,
        "x-initiator": "agent",
        "x-interaction-id": "interaction-1",
      })
      expect(Object.keys(getRequestHeaders())).toEqual([
        "anthropic-version",
        "anthropic-beta",
        "User-Agent",
        "Content-Type",
        "Authorization",
        "X-Request-Id",
        "X-GitHub-Api-Version",
        "OpenAI-Intent",
        "X-Interaction-Type",
        "VScode-SessionId",
        "VScode-MachineId",
        "Editor-Device-Id",
        "Editor-Plugin-Version",
        "Editor-Version",
        "x-initiator",
        "x-interaction-id",
      ])
      expect(headers.get("x-request-id")).not.toBe("original-request-id")
      expect(headers.get("x-interaction-id")).toBe("interaction-1")
      expect(headers.get("x-initiator")).toBe("agent")
      expect(headers.get("x-interaction-type")).toBe("conversation-compaction")
      expect(headers.get("openai-intent")).toBe("conversation-agent")
      expect(getRequestHeaders()["x-interaction-type"]).toBeUndefined()
      expect(getRequestHeaders()["openai-intent"]).toBeUndefined()
      expect(headers.has("copilot-integration-id")).toBe(false)
      expect(headers.has("x-agent-task-id")).toBe(false)
    },
  )

  test("keeps a legacy marker subagent on normal Copilot authentication without proxy headers", async () => {
    await createMessages(createPayload({ metadata: undefined }), undefined, {
      sessionId: "subagent-session",
      initiator: "agent",
      subagentMarker: {
        session_id: "subagent-session",
        agent_id: "subagent-1",
        agent_type: "task",
      },
    })
    const headers = new Headers(getRequestHeaders())
    expect(headers.get("authorization")).toBe("Bearer test-copilot-token")
    expect(headers.get("openai-intent")).toBe("conversation-agent")
    expect(headers.has("anthropic-version")).toBe(false)
    expect(headers.get("x-initiator")).toBe("agent")
    expect(headers.get("x-interaction-type")).toBe("conversation-subagent")
    expect(headers.get("x-interaction-id")).toBe("subagent-session")
  })

  test("generates a fresh request ID for every native Claude request", async () => {
    const payload = createPayload({
      metadata: {
        user_id: JSON.stringify({
          device_id: "device-1",
          session_id: "session-1",
        }),
      },
    })
    await createClaudeMessages(payload, undefined, {
      requestId: "original-request-id",
    })
    const firstRequestId = getRequestHeaders()["X-Request-Id"]
    await createClaudeMessages(payload, undefined, {
      requestId: "original-request-id",
    })

    const requests = fetchMock.mock.calls.filter(([input]) =>
      (input instanceof Request ? input.url : input.toString()).endsWith(
        "/v1/messages",
      ),
    )
    const secondHeaders = new Headers(requests[1][1]?.headers)
    expect(firstRequestId).not.toBe(secondHeaders.get("x-request-id"))
    expect(getRequestHeaders()["anthropic-beta"]).toBeUndefined()
  })

  test("requires a Copilot token before proxy requests", async () => {
    state.copilotToken = undefined
    const error = await getRejectedError(
      createClaudeMessages(createPayload(), undefined, {
        requestId: "request-1",
      }),
    )

    expect(error.message).toBe("Copilot token not found")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("uses the Messages proxy identity for claude-opus-4.8", async () => {
    await createClaudeMessages(
      createPayload({ model: "claude-opus-4.8" }),
      undefined,
      {
        requestId: "request-1",
      },
    )

    expect(getRequestHeaders().Authorization).toBe("Bearer test-github-token")
    expect(getRequestHeaders()["OpenAI-Intent"]).toBe("messages-proxy")
    expect(getRequestHeaders()["copilot-integration-id"]).toBeUndefined()
  })

  test("rejects proxy requests without a GitHub token before contacting upstream", async () => {
    state.githubToken = undefined
    const error = await getRejectedError(
      createClaudeMessages(createPayload(), undefined, {
        requestId: "request-1",
      }),
    )
    expect(error.message).toBe("GitHub token not found")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test("preserves the configured enterprise host and omits unavailable device metadata", async () => {
    process.env.COPILOT_API_ENTERPRISE_URL = "https://example.test/"
    state.copilotApiUrl = undefined
    state.vsCodeSessionId = undefined
    state.agentHostSessionId = undefined
    state.macMachineId = undefined
    await createClaudeMessages(createPayload(), undefined, {
      requestId: "request-1",
    })

    expect(getMessageRequest()[0]).toBe(
      "https://copilot-api.example.test/v1/messages",
    )
    expect(getRequestHeaders().host).toBeUndefined()
    expect(getRequestHeaders().connection).toBeUndefined()
    expect(getRequestHeaders()["VScode-SessionId"]).toBeUndefined()
    expect(getRequestHeaders()["VScode-MachineId"]).toBeUndefined()
  })

  test("reads configured client versions for the proxy identity", async () => {
    useTempClientVersionsConfig({ vsCode: "9.9.9", copilotChat: "8.8.8" })
    await createClaudeMessages(createPayload(), undefined, {
      requestId: "request-1",
    })

    // Do not refresh state.vsCodeVersion after reloading the configuration.
    expect(getRequestHeaders().Authorization).toBe("Bearer test-github-token")
    expect(getRequestHeaders()["Editor-Plugin-Version"]).toBe(
      "copilot-chat/8.8.8",
    )
    expect(getRequestHeaders()["Editor-Version"]).toBe("vscode/9.9.9")
    expect(getRequestHeaders()["User-Agent"]).toStartWith("vscode_claude_code/")
  })
})

describe("Standard Copilot Messages request compatibility", () => {
  test.each([
    { metadata: undefined },
    {
      metadata: {
        user_id: "user_device-1_account_account-1_session_session-1",
      },
    },
    {
      metadata: {
        user_id: JSON.stringify({
          device_id: "device-1",
          session_id: "session-1",
        }),
      },
    },
    { metadata: { user_id: "user_device-1_account_account-1" } },
  ])("keeps Copilot authentication for %j", async (overrides) => {
    state.githubToken = undefined
    await createMessages(createPayload(overrides), undefined, {
      anthropicVersionHeader: "client-selected-version",
      requestId: "request-1",
    })

    expect(getRequestHeaders().Authorization).toBe("Bearer test-copilot-token")
    expect(getRequestHeaders()["user-agent"]).toBe(
      `GitHubCopilotChat/${getClientVersions().copilotChat}`,
    )
    expect(new Headers(getRequestHeaders()).has("anthropic-version")).toBe(
      false,
    )
    expect(getRequestHeaders()["x-initiator"]).toBe("user")
    expect(getRequestHeaders()["x-request-id"]).toBe("request-1")
    expect(new Headers(getRequestHeaders()).has("copilot-integration-id")).toBe(
      false,
    )
    expect(getRequestHeaders()["x-interaction-id"]).toBe(state.interactionId)
    expect(getRequestHeaders()["x-agent-task-id"]).toBe("request-1")
  })

  test("keeps OpenCode OAuth identity and Copilot authentication for native Claude requests", async () => {
    process.env.COPILOT_API_OAUTH_APP = "opencode"
    state.githubToken = undefined
    await createClaudeMessages(createPayload(), undefined, {
      anthropicVersionHeader: "client-selected-version",
      requestId: "request-1",
      sessionId: "session-1",
    })

    expect(getRequestHeaders()).toEqual({
      Authorization: "Bearer test-copilot-token",
      "Content-Type": "application/json",
      "User-Agent": "opencode/latest/2.5.1/cli",
      "Openai-Intent": "conversation-edits",
      "X-GitHub-Api-Version": "2026-08-01",
      "X-Interaction-Type": "conversation-agent",
      "X-Interaction-Id": "native-root",
      "x-opencode-session-id": "native-root",
      "x-session-affinity": "native-root",
      "X-Session-Id": "native-root",
      "x-opencode-session": "native-root",
      "x-opencode-project": "global",
      "x-opencode-client": "cli",
      "x-initiator": "user",
      "anthropic-version": "2023-06-01",
    })
    expect(getRequestHeaders()["X-Request-Id"]).toBeUndefined()
  })

  test("requires a Copilot token for standard requests", async () => {
    state.copilotToken = undefined
    const error = await getRejectedError(
      createMessages(createPayload({ metadata: undefined }), undefined, {
        requestId: "request-1",
      }),
    )
    expect(error.message).toBe("Copilot token not found")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test.each([undefined, createPayload().metadata])(
    "preserves vision detection and agent initiation for image tool results with metadata %j",
    async (metadata) => {
      await createMessages(
        createPayload({
          metadata,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-1",
                  content: [
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: "test-image",
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        undefined,
        { requestId: "request-1" },
      )

      expect(getRequestHeaders()["copilot-vision-request"]).toBe("true")
      expect(getRequestHeaders()["x-initiator"]).toBe("agent")
      expect(new Headers(getRequestHeaders()).get("authorization")).toBe(
        "Bearer test-copilot-token",
      )
    },
  )

  test("returns upstream streaming events with the proxy identity", async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(
        new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    )
    const result = await createClaudeMessages(
      createPayload({ stream: true }),
      undefined,
      {
        requestId: "request-1",
      },
    )
    expect(isAsyncIterable(result)).toBe(true)
    if (!isAsyncIterable(result)) throw new Error("Expected a Messages stream")
    const events = []
    for await (const event of result) events.push(event)

    expect(events).toMatchObject([
      { event: "message_stop", data: '{"type":"message_stop"}' },
    ])
    expect(getRequestHeaders().Authorization).toBe("Bearer test-github-token")
  })

  test("preserves upstream HTTP errors", async () => {
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(new Response("forbidden", { status: 403 })),
    )
    const error = await getRejectedError(
      createMessages(createPayload(), undefined, { requestId: "request-1" }),
    )
    expect(error).toBeInstanceOf(HTTPError)
  })
})
