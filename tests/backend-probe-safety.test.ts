import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CLIENT_VERSIONS } from "@copilot-api/runtime/config/client-versions"
import {
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config/config-store"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"

import {
  copilotAuthInit,
  copilotCommonHeaders,
  copilotSelectionHeaders,
} from "../.agents/skills/copilot-backend-tester/scripts/copilot-auth.mjs"
import { sanitizeJson } from "../.agents/skills/copilot-backend-tester/scripts/probe-common.mjs"

const auth = {
  token: "test-only-copilot-token",
  base: "https://upstream.invalid",
  copilotVersion: "test-plugin-version",
  vscodeVersion: "test-editor-version",
  apiVersion: "2099-01-01",
  deviceId: "test-device-from-auth",
}

describe("backend probe JSON safety", () => {
  test("removes session credentials inside arrays while preserving model, token metadata and cost", () => {
    const body = [
      {
        model_id: "observed-model",
        session: {
          token: "test-only-session-token",
          expires_at: 4102444800,
          token_type: "Bearer",
          token_count: 7,
        },
        steps: [
          [
            {
              copilot_token: "test-only-step-token",
              token_type: "session",
              token_count: 3,
            },
          ],
        ],
        cost: { input: 0.25, output: 0.5 },
      },
      null,
    ]
    const original = structuredClone(body)

    const sanitized: unknown = sanitizeJson(body)

    expect(body).toEqual(original)
    expect(sanitized).toEqual([
      {
        model_id: "observed-model",
        session: {
          expires_at: 4102444800,
          token_type: "Bearer",
          token_count: 7,
        },
        steps: [[{ token_type: "session", token_count: 3 }]],
        cost: { input: 0.25, output: 0.5 },
      },
      null,
    ])
  })

  test("removes nested error credentials without mutating the source or removing diagnostics", () => {
    const body = {
      token: "test-only-top-level-token",
      request_id: "failed-probe-request",
      error: {
        code: "upstream_error",
        details: [
          {
            credentials: {
              token: "test-only-error-token",
              session_token: "test-only-error-session-token",
              copilot_token: "test-only-error-copilot-token",
              access_token: "test-only-error-access-token",
              refresh_token: "test-only-error-refresh-token",
              authorization: "Bearer test-only-error-authorization",
            },
            token_type: "Bearer",
            token_count: 12,
          },
        ],
        cost: { total: 0.75 },
      },
    }
    const original = structuredClone(body)

    const sanitized: unknown = sanitizeJson(body)

    expect(body).toEqual(original)
    expect(sanitized).toEqual({
      request_id: "failed-probe-request",
      error: {
        code: "upstream_error",
        details: [{ credentials: {}, token_type: "Bearer", token_count: 12 }],
        cost: { total: 0.75 },
      },
    })
  })
})

describe("backend probe selection headers", () => {
  test("exports the real selection helper and sends model-access identity with auth metadata", () => {
    expect(copilotSelectionHeaders).toBeFunction()
    const original = structuredClone(auth)
    const headers = new Headers(
      copilotSelectionHeaders(auth, "00000000-0000-4000-8000-000000000001"),
    )

    expect(Object.fromEntries(headers)).toMatchObject({
      authorization: "Bearer test-only-copilot-token",
      "content-type": "application/json",
      "editor-device-id": "test-device-from-auth",
      "editor-version": "vscode/test-editor-version",
      "editor-plugin-version": "copilot-chat/test-plugin-version",
      "user-agent": "GitHubCopilotChat/test-plugin-version",
      "x-vscode-user-agent-library-version": "electron-fetch",
      "x-github-api-version": "2099-01-01",
      "x-initiator": "agent",
      "openai-intent": "model-access",
      "x-interaction-type": "model-access",
    })
    expect(headers.get("copilot-integration-id")).toBeNull()
    expect(auth).toEqual(original)
  })

  test("keeps each request ID unique and pairs it with the matching agent task ID", () => {
    const firstId = "00000000-0000-4000-8000-000000000001"
    const secondId = "00000000-0000-4000-8000-000000000002"
    const first = new Headers(copilotSelectionHeaders(auth, firstId))
    const second = new Headers(copilotSelectionHeaders(auth, secondId))

    expect(first.get("x-request-id")).toBe(firstId)
    expect(first.get("x-agent-task-id")).toBe(firstId)
    expect(second.get("x-request-id")).toBe(secondId)
    expect(second.get("x-agent-task-id")).toBe(secondId)
  })

  test("retains authenticated device identity when environment identities differ", () => {
    const previous: Record<string, string | undefined> = {
      EDITOR_DEVICE_ID: process.env.EDITOR_DEVICE_ID,
      VSCODE_SESSION_ID: process.env.VSCODE_SESSION_ID,
      VSCODE_MACHINE_ID: process.env.VSCODE_MACHINE_ID,
    }
    Object.assign(process.env, {
      EDITOR_DEVICE_ID: "test-device-from-environment",
      VSCODE_SESSION_ID: "test-session-from-environment",
      VSCODE_MACHINE_ID: "test-machine-from-environment",
    })

    try {
      const headers = new Headers(
        copilotSelectionHeaders(auth, "00000000-0000-4000-8000-000000000003"),
      )

      expect(headers.get("editor-device-id")).toBe("test-device-from-auth")
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[name]
        } else {
          process.env[name] = value
        }
      }
    }
  })
})

const ORIGINAL_PATHS = { ...PATHS }
const ORIGINAL_GITHUB_TOKEN = process.env.COPILOT_API_GITHUB_TOKEN
const ORIGINAL_FETCH = globalThis.fetch
const TEST_GITHUB_TOKEN = "ghp_backend_probe_test_token"
let backendProbeTempDir: string
const exchangeCalls: Array<{ url: string; headers: Headers }> = []

describe("backend probe auth init client versions", () => {
  beforeEach(() => {
    backendProbeTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "copilot-api-backend-probe-"),
    )
    reconfigurePaths({
      homeDir: backendProbeTempDir,
      oauthApp: "",
      enterpriseUrl: "",
    })
    invalidateConfigCache()
    exchangeCalls.length = 0
    process.env.COPILOT_API_GITHUB_TOKEN = TEST_GITHUB_TOKEN
    globalThis.fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      exchangeCalls.push({
        url: input instanceof Request ? input.url : input.toString(),
        headers: new Headers(init?.headers),
      })
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: "tid_backend_probe_test",
            endpoints: { api: "https://api.githubcopilot.com" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
    }) as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH
    if (ORIGINAL_GITHUB_TOKEN === undefined) {
      delete process.env.COPILOT_API_GITHUB_TOKEN
    } else {
      process.env.COPILOT_API_GITHUB_TOKEN = ORIGINAL_GITHUB_TOKEN
    }
    Object.assign(PATHS, ORIGINAL_PATHS)
    invalidateConfigCache()
    fs.rmSync(backendProbeTempDir, { recursive: true, force: true })
  })

  test("token exchange and common headers carry the shared default client versions", async () => {
    const auth = await copilotAuthInit("https://proxy.invalid", {
      expectedAccount: "individual",
    })

    expect(auth.copilotVersion).toBe(DEFAULT_CLIENT_VERSIONS.copilotChat)
    expect(auth.vscodeVersion).toBe(DEFAULT_CLIENT_VERSIONS.vsCode)

    expect(exchangeCalls).toHaveLength(1)
    const exchange = exchangeCalls[0]
    expect(exchange.url).toBe(
      "https://api.github.com/copilot_internal/v2/token",
    )
    expect(exchange.headers.get("authorization")).toBe(
      `token ${TEST_GITHUB_TOKEN}`,
    )
    expect(exchange.headers.get("user-agent")).toBe(
      `GitHubCopilotChat/${DEFAULT_CLIENT_VERSIONS.copilotChat}`,
    )

    const common = copilotCommonHeaders(auth)
    expect(common["editor-version"]).toBe(
      `vscode/${DEFAULT_CLIENT_VERSIONS.vsCode}`,
    )
    expect(common["editor-plugin-version"]).toBe(
      `copilot-chat/${DEFAULT_CLIENT_VERSIONS.copilotChat}`,
    )
    expect(common["user-agent"]).toBe(
      `GitHubCopilotChat/${DEFAULT_CLIENT_VERSIONS.copilotChat}`,
    )
  })

  test("token exchange and common headers pick up explicitly overridden versions after a reload", async () => {
    const before = await copilotAuthInit("https://proxy.invalid", {
      expectedAccount: "individual",
    })
    expect(before.vscodeVersion).toBe(DEFAULT_CLIENT_VERSIONS.vsCode)

    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        clientVersions: { vsCode: "10.1.2", copilotChat: "3.4.5" },
      }),
    )
    reloadConfig()

    const auth = await copilotAuthInit("https://proxy.invalid", {
      expectedAccount: "individual",
    })

    expect(auth.vscodeVersion).toBe("10.1.2")
    expect(auth.copilotVersion).toBe("3.4.5")

    expect(exchangeCalls).toHaveLength(2)
    const exchange = exchangeCalls[1]
    expect(exchange.headers.get("user-agent")).toBe("GitHubCopilotChat/3.4.5")

    const common = copilotCommonHeaders(auth)
    expect(common["editor-version"]).toBe("vscode/10.1.2")
    expect(common["editor-plugin-version"]).toBe("copilot-chat/3.4.5")
    expect(common["user-agent"]).toBe("GitHubCopilotChat/3.4.5")
  })
})
