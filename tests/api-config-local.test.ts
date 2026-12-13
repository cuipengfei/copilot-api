import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { State } from "@copilot-api/runtime/state"

import {
  copilotBaseUrl,
  copilotHeaders,
  copilotWebSocketHeaders,
  prepareForCompact,
} from "@copilot-api/runtime/providers/api-config"
import { COMPACT_REQUEST } from "@copilot-api/runtime/http/compact"
import { state } from "@copilot-api/runtime/state"

const baseState = (): State => ({
  interactionId: "test-interaction-id",
  accountType: "individual",
  showToken: false,
  verbose: false,
  forceAgent: false,
  nativeMessages: false,
  responsesReplayLearned: new Set<string>(),
  vsCodeDeviceId: "test-device-id",
})

describe("copilotBaseUrl", () => {
  const originalEnterpriseUrl = process.env.COPILOT_API_ENTERPRISE_URL
  const originalOauthApp = process.env.COPILOT_API_OAUTH_APP
  const originalUpstreamBaseUrl = process.env.GITHUB_COPILOT_PROVIDER_BASE_URL

  beforeEach(() => {
    delete process.env.COPILOT_API_ENTERPRISE_URL
    delete process.env.COPILOT_API_OAUTH_APP
    delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
  })

  afterEach(() => {
    if (originalEnterpriseUrl === undefined) {
      delete process.env.COPILOT_API_ENTERPRISE_URL
    } else {
      process.env.COPILOT_API_ENTERPRISE_URL = originalEnterpriseUrl
    }
    if (originalOauthApp === undefined) {
      delete process.env.COPILOT_API_OAUTH_APP
    } else {
      process.env.COPILOT_API_OAUTH_APP = originalOauthApp
    }
    if (originalUpstreamBaseUrl === undefined) {
      delete process.env.GITHUB_COPILOT_PROVIDER_BASE_URL
    } else {
      process.env.GITHUB_COPILOT_PROVIDER_BASE_URL = originalUpstreamBaseUrl
    }
  })

  test("uses token-provided endpoint without rerouting or Host override", () => {
    const state = {
      ...baseState(),
      accountType: "enterprise",
      copilotApiUrl: "https://api.individual.githubcopilot.com",
    }

    expect(copilotBaseUrl(state)).toBe(
      "https://api.individual.githubcopilot.com",
    )
    expect(copilotHeaders(state)).not.toHaveProperty("host")
  })

  test("uses account type endpoint without rerouting or Host override", () => {
    const state = {
      ...baseState(),
      accountType: "enterprise",
    }

    expect(copilotBaseUrl(state)).toBe(
      "https://api.enterprise.githubcopilot.com",
    )
    expect(copilotHeaders(state)).not.toHaveProperty("host")
  })

  test("uses enterprise domain override when token endpoint is unavailable", () => {
    process.env.COPILOT_API_ENTERPRISE_URL = "company.ghe.com"
    const state = {
      ...baseState(),
      accountType: "individual",
    }

    expect(copilotBaseUrl(state)).toBe("https://copilot-api.company.ghe.com")
    expect(copilotHeaders(state)).not.toHaveProperty("host")
  })

  test("prefers explicit GITHUB_COPILOT_PROVIDER_BASE_URL over token endpoint and fallback settings", () => {
    process.env.GITHUB_COPILOT_PROVIDER_BASE_URL =
      "  https://copilot-mirror.example/api///  "
    process.env.COPILOT_API_ENTERPRISE_URL = "company.ghe.com"
    process.env.COPILOT_API_OAUTH_APP = "opencode"
    const state = {
      ...baseState(),
      accountType: "enterprise",
      copilotApiUrl: "https://api.enterprise.githubcopilot.com",
    }

    expect(copilotBaseUrl(state)).toBe("https://copilot-mirror.example/api")
  })

  test("prefers token-provided copilotApiUrl over enterprise and opencode fallbacks when env override is absent", () => {
    process.env.COPILOT_API_ENTERPRISE_URL = "company.ghe.com"
    process.env.COPILOT_API_OAUTH_APP = "opencode"
    const state = {
      ...baseState(),
      accountType: "business",
      copilotApiUrl: "https://api.business.githubcopilot.com",
    }

    expect(copilotBaseUrl(state)).toBe("https://api.business.githubcopilot.com")
  })

  test("does not forward an explicit Host header to WebSocket requests", () => {
    const headers = copilotWebSocketHeaders({
      authorization: "Bearer test-token",
      host: "api.githubcopilot.com",
    })

    expect(headers).not.toHaveProperty("host")
  })
})

test("prepareForCompact respects forceAgent (-F) priority", () => {
  const original = state.forceAgent
  state.forceAgent = true
  try {
    const headers: Record<string, string> = { "x-initiator": "user" }
    prepareForCompact(headers, COMPACT_REQUEST)
    // -F priority: compact must NOT override smart-agent's decision
    expect(headers["x-initiator"]).toBe("user")
    expect(headers["x-interaction-type"]).toBeUndefined()
    expect(headers["openai-intent"]).toBeUndefined()
  } finally {
    state.forceAgent = original
  }
})
