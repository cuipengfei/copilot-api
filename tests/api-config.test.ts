import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { State } from "@copilot-api/runtime/state"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotWebSocketHeaders,
  githubHeaders,
  githubUserHeaders,
  prepareForCompact,
  prepareMessageProxyHeaders,
} from "@copilot-api/runtime/providers/api-config"
import {
  COMPACT_AUTO_CONTINUE,
  COMPACT_REQUEST,
} from "@copilot-api/runtime/http/compact"
import {
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config/config-store"
import { DEFAULT_CLIENT_VERSIONS } from "@copilot-api/runtime/config/client-versions"
import { state } from "@copilot-api/runtime/state"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { requestContext } from "~/lib/http/request-context"

const originalOauthApp = process.env.COPILOT_API_OAUTH_APP
const originalEnterpriseUrl = process.env.COPILOT_API_ENTERPRISE_URL
const originalUpstreamBaseUrl = process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
const proxyState: State = {
  interactionId: "interaction-1",
  accountType: "individual",
  forceAgent: false,
  nativeMessages: false,
  copilotApiUrl: "https://api.individual.githubcopilot.com",
  githubToken: "test-github-token",
  copilotToken: "test-copilot-token",
  vsCodeVersion: "1.144.0",
  vsCodeDeviceId: "device-1",
  vsCodeSessionId: "session-1",
  macMachineId: "machine-1",
  showToken: false,
  verbose: false,
  responsesReplayLearned: new Set(),
}
const originalAppDir = PATHS.APP_DIR
const originalConfigPath = PATHS.CONFIG_PATH
const tempConfigDirs: Array<string> = []

const useTempClientVersionsConfig = (clientVersions: unknown): void => {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "api-config-client-versions-"),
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

beforeEach(() => {
  delete process.env.COPILOT_API_OAUTH_APP
  delete process.env.COPILOT_API_ENTERPRISE_URL
  delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
})

afterEach(() => {
  restoreTempConfig()
  if (originalUpstreamBaseUrl === undefined) {
    delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
  } else {
    process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = originalUpstreamBaseUrl
  }
  if (originalEnterpriseUrl === undefined) {
    delete process.env.COPILOT_API_ENTERPRISE_URL
  } else {
    process.env.COPILOT_API_ENTERPRISE_URL = originalEnterpriseUrl
  }
  if (originalOauthApp === undefined) {
    delete process.env.COPILOT_API_OAUTH_APP
    return
  }

  process.env.COPILOT_API_OAUTH_APP = originalOauthApp
})

test("prefers the upstream override over discovered and configured Copilot URLs", () => {
  const baseUrl = "https://copilot.example.test/mirror"
  process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = `  ${baseUrl}///  `
  expect(copilotBaseUrl(proxyState)).toBe(baseUrl)

  process.env.COPILOT_API_OAUTH_APP = "opencode"
  expect(copilotBaseUrl(proxyState)).toBe(baseUrl)

  process.env.COPILOT_API_ENTERPRISE_URL = "company.ghe.com"
  expect(copilotBaseUrl(proxyState)).toBe(baseUrl)
})

test("uses the discovered Copilot API URL when the upstream override is blank", () => {
  process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = "   "
  expect<string | undefined>(copilotBaseUrl(proxyState)).toBe(
    proxyState.copilotApiUrl,
  )
})

test("prepareMessageProxyHeaders rebuilds proxy headers with GitHub auth and fresh identity", () => {
  const headers: Record<string, string> = {
    ...copilotHeaders(proxyState, "original-request-id", true),
    "anthropic-version": "client-version",
    "anthropic-beta": "context-management-2025-06-27",
    "x-initiator": "user",
    "x-interaction-id": "interaction-1",
  }

  prepareMessageProxyHeaders(headers, proxyState)

  // Core authentication derives from the GitHub token carried in state.
  expect(headers.Authorization).toBe(`Bearer ${proxyState.githubToken}`)

  // Proxy intent metadata is applied regardless of client input.
  expect(headers["OpenAI-Intent"]).toBe("messages-proxy")
  expect(headers["X-Interaction-Type"]).toBe("messages-proxy")

  // Client body metadata is forwarded verbatim.
  expect(headers["anthropic-version"]).toBe("client-version")
  expect(headers["anthropic-beta"]).toBe("context-management-2025-06-27")

  // Identity propagates from the captured session/machine/device inputs.
  expect(headers["VScode-SessionId"]).toBe(proxyState.vsCodeSessionId!)
  expect(headers["VScode-MachineId"]).toBe(proxyState.macMachineId!)
  expect(headers["Editor-Device-Id"]).toBe(proxyState.vsCodeDeviceId)

  // Both version headers come from the configured client versions, not the state's vsCodeVersion, which here differs from the defaults.
  expect(headers["Editor-Version"]).toBe(
    `vscode/${DEFAULT_CLIENT_VERSIONS.vsCode}`,
  )
  expect(headers["Editor-Plugin-Version"]).toBe(
    `copilot-chat/${DEFAULT_CLIENT_VERSIONS.copilotChat}`,
  )

  // Every upstream request gets a fresh UUID request id, never the client's.
  expect(headers["X-Request-Id"]).toMatch(
    /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u,
  )

  expect(headers["X-Request-Id"]).not.toBe("original-request-id")

  // The stale client interaction id is dropped during the rebuild.
  expect(headers["x-interaction-id"]).toBeUndefined()
})

test("prepareMessageProxyHeaders leaves opencode headers untouched", () => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const headers: Record<string, string> = {
    "Openai-Intent": "conversation-edits",
    "User-Agent": "opencode/1.0.0",
  }

  prepareMessageProxyHeaders(headers, proxyState)

  expect(headers).toEqual({
    "Openai-Intent": "conversation-edits",
    "User-Agent": "opencode/1.0.0",
  })
})

test.each([
  ["opencode/latest/2.0.18/cli", "opencode/latest/2.0.18/cli"],
  ["  opencode/latest/2.0.18/cli  ", "opencode/latest/2.0.18/cli"],
  ["opencode/latest/2.0.18/desktop", "opencode/latest/2.0.18/desktop"],
  ["opencode/latest", "opencode/latest"],
  ["opencode/1.18.32", "opencode/1.18.32, opencode/1.18.32"],
  ["opencode/1.18.32, opencode/1.18.32", "opencode/1.18.32, opencode/1.18.32"],
])("copilotHeaders normalizes UA %s to %s", (userAgent, expected) => {
  process.env.COPILOT_API_OAUTH_APP = "opencode"

  const headers = requestContext.run(
    {
      traceId: "test-trace",
      startTime: Date.now(),
      userAgent,
      sessionAffinity: "child-session",
      parentSessionId: "parent-session",
    },
    () => copilotHeaders(state),
  )

  expect(headers["User-Agent"]).toBe(expected)
  expect(headers["x-session-affinity"]).toBe("child-session")
  expect(headers["x-parent-session-id"]).toBe("parent-session")
})
test("prepareForCompact marks compact traffic as agent initiated", () => {
  const compactHeaders: Record<string, string> = { "x-initiator": "user" }
  const autoContinueHeaders: Record<string, string> = { "x-initiator": "user" }
  const normalHeaders: Record<string, string> = { "x-initiator": "user" }

  prepareForCompact(compactHeaders, COMPACT_REQUEST)
  prepareForCompact(autoContinueHeaders, COMPACT_AUTO_CONTINUE)
  prepareForCompact(normalHeaders, 0)

  expect(compactHeaders["x-initiator"]).toBe("agent")
  expect(autoContinueHeaders["x-initiator"]).toBe("agent")
  expect(normalHeaders["x-initiator"]).toBe("user")
})

describe("clientVersions config", () => {
  test("serves Copilot and GitHub headers from configured client versions", () => {
    useTempClientVersionsConfig({ vsCode: "9.9.9", copilotChat: "8.8.8" })

    const headers = copilotHeaders(proxyState)
    expect(headers["editor-version"]).toBe("vscode/9.9.9")
    expect(headers["editor-plugin-version"]).toBe("copilot-chat/8.8.8")
    expect(headers["user-agent"]).toBe("GitHubCopilotChat/8.8.8")

    expect(githubUserHeaders(proxyState)).toMatchObject({
      "user-agent": "GitHubCopilotChat/8.8.8",
    })
    expect(githubHeaders(proxyState)).toMatchObject({
      "user-agent": "GitHubCopilotChat/8.8.8",
    })

    fs.writeFileSync(
      PATHS.CONFIG_PATH,
      JSON.stringify({
        clientVersions: { vsCode: "10.1.2", copilotChat: "3.4.5" },
      }),
      "utf8",
    )
    reloadConfig()
    const reloadedHeaders = copilotHeaders(proxyState)
    expect(reloadedHeaders["editor-version"]).toBe("vscode/10.1.2")
    expect(reloadedHeaders["editor-plugin-version"]).toBe("copilot-chat/3.4.5")
    expect(reloadedHeaders["user-agent"]).toBe("GitHubCopilotChat/3.4.5")
    expect(githubUserHeaders(proxyState)["user-agent"]).toBe(
      "GitHubCopilotChat/3.4.5",
    )
    expect(githubHeaders(proxyState)["user-agent"]).toBe(
      "GitHubCopilotChat/3.4.5",
    )
  })

  test("reads messages proxy plugin and editor versions from config instead of state", () => {
    useTempClientVersionsConfig({ vsCode: "9.9.9", copilotChat: "8.8.8" })

    const headers: Record<string, string> = {}
    prepareMessageProxyHeaders(headers, proxyState)

    // proxyState.vsCodeVersion stays "1.144.0": the plugin header must use
    // the configured Copilot Chat version, the editor header the configured
    // VS Code version, without any manual state assignment.
    expect(headers["Editor-Plugin-Version"]).toBe("copilot-chat/8.8.8")
    expect(headers["Editor-Version"]).toBe("vscode/9.9.9")
    // The Claude agent identity survives version overrides.
    expect(headers["User-Agent"]).toStartWith("vscode_claude_code/")
  })

  test("falls back to configured client versions for WebSocket headers", () => {
    useTempClientVersionsConfig({ vsCode: "9.9.9", copilotChat: "8.8.8" })

    const headers = copilotWebSocketHeaders({
      authorization: "Bearer test-token",
    })

    expect(headers["Editor-Plugin-Version"]).toBe("copilot-chat/8.8.8")
    expect(headers["Editor-Version"]).toBe("vscode/9.9.9")
    // The WebSocket transport keeps its pinned node identity.
    expect(headers["user-agent"]).toBe("node")

    const prepared = copilotWebSocketHeaders({
      authorization: "Bearer test-token",
      "editor-version": "vscode/2.3.4",
      "editor-plugin-version": "copilot-chat/5.6.7",
    })
    expect(prepared["Editor-Version"]).toBe("vscode/2.3.4")
    expect(prepared["Editor-Plugin-Version"]).toBe("copilot-chat/5.6.7")
    expect(prepared["user-agent"]).toBe("node")
  })
})
