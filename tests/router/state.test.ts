import { describe, expect, test } from "bun:test"

import { createServer } from "~/server"

import {
  DEFAULT_HISTORY_LIMIT,
  clearRouteHistory,
  clearSessionBindings,
  createStickyRouterState,
  createSseResponse,
  discoverModels,
  getStatusPayload,
  incrementCount,
  isAuxiliaryPath,
  pickPort,
  prefetchPremiumUsage,
  recordRoute,
  updateRouteRecord,
} from "../../router/state"

function createState() {
  return createStickyRouterState([
    { name: "alpha", port: 4141 },
    { name: "beta", port: 4142 },
  ])
}

function createFetchStub(responseForUrl: (url: URL) => Response): typeof fetch {
  const preconnect: typeof fetch.preconnect = (...args) => {
    if (typeof fetch.preconnect === "function") {
      fetch.preconnect(...args)
    }
  }

  return Object.assign(
    (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" ? input
        : input instanceof URL ? input.href
        : input.url,
      )
      return Promise.resolve(responseForUrl(url))
    },
    { preconnect },
  )
}

function createDiscoverModelsFetchStub(
  payload: unknown,
): Parameters<typeof discoverModels>[2] {
  return createFetchStub(
    () =>
      new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json" },
      }),
  )
}

function createUsageFetchStub(
  premiumForPort: (port: number) => unknown,
): Parameters<typeof prefetchPremiumUsage>[2] {
  return createFetchStub(
    (url) =>
      new Response(
        JSON.stringify({
          quota_snapshots: {
            premium_interactions: premiumForPort(Number(url.port)),
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
  )
}

// eslint-disable-next-line max-lines-per-function
describe("router state helpers", () => {
  test("pickPort selects least-loaded port for new bindings", () => {
    const state = createState()
    state.modelToPorts.set("gpt-4.1", [4141, 4142])

    // Give 4141 more load than 4142
    incrementCount(state, 4141, "gpt-4.1")
    incrementCount(state, 4141, "gpt-4.1")
    incrementCount(state, 4141, "gpt-4.1")
    incrementCount(state, 4142, "gpt-4.1")

    const result = pickPort(state, {
      sessionId: null,
      agent: "atlas",
      model: "gpt-4.1",
    })

    expect(result).toEqual({
      port: 4142,
      reason: "new",
      bindingKey: null,
    })
    expect(state.sessionBindings.size).toBe(0)
  })

  test("pickPort picks randomly among tied least-loaded ports", () => {
    const ports = new Set<number>()

    // Run enough times to observe both ports get picked
    for (let i = 0; i < 50; i++) {
      const state = createState()
      state.modelToPorts.set("gpt-4.1", [4141, 4142])
      const result = pickPort(state, {
        sessionId: null,
        agent: "atlas",
        model: "gpt-4.1",
      })
      if (result) ports.add(result.port)
    }

    // With 50 trials, probability of seeing only one port = 2 * (0.5^50) ≈ 0
    expect(ports.size).toBe(2)
  })

  test("pickPort creates and reuses sticky bindings", () => {
    const state = createState()
    state.modelToPorts.set("gpt-4.1", [4141, 4142])

    const first = pickPort(state, {
      sessionId: "session-1",
      agent: "atlas",
      model: "gpt-4.1",
    })
    const second = pickPort(state, {
      sessionId: "session-1",
      agent: "atlas",
      model: "gpt-4.1",
    })

    // First call: new binding, port is random among least-loaded
    expect(first).toBeDefined()
    if (!first) throw new Error("unreachable")
    expect(first.reason).toBe("new")
    expect(first.bindingKey).toBe("session-1:atlas:gpt-4.1")
    expect([4141, 4142]).toContain(first.port)

    // Second call: sticky - must reuse same port
    expect(second).toEqual({
      port: first.port,
      reason: "sticky",
      bindingKey: "session-1:atlas:gpt-4.1",
    })
  })

  test("pickPort rebalances when an existing binding points to a missing port", () => {
    const state = createState()
    state.sessionBindings.set("session-1:atlas:gpt-4.1", 4141)
    state.modelToPorts.set("gpt-4.1", [4142])

    expect(
      pickPort(state, {
        sessionId: "session-1",
        agent: "atlas",
        model: "gpt-4.1",
      }),
    ).toEqual({
      port: 4142,
      reason: "rebalance",
      bindingKey: "session-1:atlas:gpt-4.1",
    })
    expect(state.sessionBindings.get("session-1:atlas:gpt-4.1")).toBe(4142)
  })

  test("pickPort excludes cooled ports and rebalances sticky binding", () => {
    const state = createState()
    state.modelToPorts.set("gpt-4.1", [4141, 4142])
    state.sessionBindings.set("session-1:atlas:gpt-4.1", 4141)
    state.portCooldownUntil.set(
      4141,
      new Date("2026-03-13T00:01:00.000Z").getTime(),
    )

    const result = pickPort(state, {
      sessionId: "session-1",
      agent: "atlas",
      model: "gpt-4.1",
      nowMs: new Date("2026-03-13T00:00:00.000Z").getTime(),
    })

    expect(result).toEqual({
      port: 4142,
      reason: "rebalance",
      bindingKey: "session-1:atlas:gpt-4.1",
    })
    expect(state.sessionBindings.get("session-1:atlas:gpt-4.1")).toBe(4142)
  })

  test("pickPort returns null when every model candidate is cooling", () => {
    const state = createState()
    state.modelToPorts.set("gpt-4.1", [4141, 4142])
    state.portCooldownUntil.set(
      4141,
      new Date("2026-03-13T00:01:00.000Z").getTime(),
    )
    state.portCooldownUntil.set(
      4142,
      new Date("2026-03-13T00:01:30.000Z").getTime(),
    )

    expect(
      pickPort(state, {
        sessionId: "session-1",
        agent: "atlas",
        model: "gpt-4.1",
        nowMs: new Date("2026-03-13T00:00:00.000Z").getTime(),
      }),
    ).toBeNull()
  })

  test("recordRoute trims history, counts models, and feeds status payload", () => {
    const state = createState()
    state.portToModels.set(4141, ["gpt-4.1"])

    for (let index = 0; index <= DEFAULT_HISTORY_LIMIT; index++) {
      recordRoute(state, {
        ts: `t-${index}`,
        sid: `s-${index}`,
        agent: "atlas",
        model: "gpt-4.1",
        provider: "openai",
        port: 4141,
        reason: "new",
        instanceName: "alpha",
      })
    }

    const payload = getStatusPayload(state)

    expect(state.routeHistory.length).toBe(DEFAULT_HISTORY_LIMIT)
    expect(state.routeHistory[0]?.ts).toBe("t-1")
    expect(state.portModelCounts.get(4141)?.get("gpt-4.1")).toBe(201)
    expect(payload.routeHistorySize).toBe(DEFAULT_HISTORY_LIMIT)
    expect(payload.totalNanoAiuSinceStart).toBe(0)
    expect(payload.instances[0]).toEqual({
      name: "alpha",
      port: 4141,
      models: ["gpt-4.1"],
      healthy: true,
      requestCounts: { "gpt-4.1": 201 },
      lastActive: "t-200",
      cooldownUntil: null,
      remainingCooldownMs: 0,
      upstreamRetryAfter: null,
      headerSnapshot: {
        premiumUsage: null,
        sessionRateLimit: null,
        weeklyRateLimit: null,
      },
      disabled: false,
    })
  })

  test("updateRouteRecord patches usage fields and broadcasts history_update", async () => {
    const state = createState()
    const response = createSseResponse(
      state,
      new Request("http://localhost/api/events"),
    )
    const reader = response.body?.getReader()
    if (!reader) {
      throw new Error("missing SSE reader")
    }

    await reader.read()

    recordRoute(state, {
      ts: "t-1",
      sid: "s-1",
      agent: "atlas",
      model: "gpt-4.1",
      provider: "openai",
      port: 4141,
      reason: "new",
      instanceName: "alpha",
    })

    const historyId = state.routeHistory[0]?.historyId
    expect(typeof historyId).toBe("string")

    const updated = updateRouteRecord(state, historyId, {
      usage: { input_tokens: 1 },
      copilotUsage: { total_nano_aiu: 2 },
    })

    expect(updated).toBe(true)
    expect(state.routeHistory[0]?.usage).toEqual({ input_tokens: 1 })
    expect(state.routeHistory[0]?.copilotUsage).toEqual({ total_nano_aiu: 2 })

    await reader.read()
    const nextChunk = await reader.read()
    const payloadText = new TextDecoder().decode(nextChunk.value as Uint8Array)
    expect(payloadText).toContain("event: history_update")
    expect(payloadText).toContain('"input_tokens":1')
    expect(payloadText).toContain('"total_nano_aiu":2')
    expect(state.totalNanoAiuSinceStart).toBe(2)

    const updatedAgain = updateRouteRecord(state, historyId, {
      usage: { input_tokens: 1 },
      copilotUsage: { total_nano_aiu: 5 },
    })
    expect(updatedAgain).toBe(true)
    expect(state.totalNanoAiuSinceStart).toBe(5)
  })

  test("clearRouteHistory clears history records but keeps cumulative total since start", () => {
    const state = createState()
    recordRoute(state, {
      ts: "t-1",
      sid: "s-1",
      agent: "atlas",
      model: "gpt-4.1",
      provider: "openai",
      port: 4141,
      reason: "new",
      instanceName: "alpha",
    })
    const historyId = state.routeHistory[0]?.historyId
    if (!historyId) {
      throw new Error("missing history id")
    }
    updateRouteRecord(state, historyId, {
      usage: { input_tokens: 1 },
      copilotUsage: { total_nano_aiu: 9 },
    })

    clearRouteHistory(state)
    expect(state.routeHistory).toHaveLength(0)
    expect(state.historyNanoById.size).toBe(0)
    expect(state.totalNanoAiuSinceStart).toBe(9)
  })

  test("getStatusPayload exposes cooldownUntil, remainingCooldownMs, and upstreamRetryAfter", () => {
    const state = createState()
    const cooldownUntilMs = Date.now() + 5000
    state.portCooldownUntil.set(4141, cooldownUntilMs)
    state.portCooldownRetryAfter.set(4141, "30187")

    const payload = getStatusPayload(state)
    const alpha = payload.instances.find((instance) => instance.port === 4141)

    expect(alpha).toBeDefined()
    if (!alpha) throw new Error("unreachable")
    expect(alpha.cooldownUntil).toBe(new Date(cooldownUntilMs).toISOString())
    expect(alpha.remainingCooldownMs).toBeGreaterThan(0)
    expect(alpha.remainingCooldownMs).toBeLessThanOrEqual(5000)
    expect(alpha.upstreamRetryAfter).toBe("30187")
  })

  test("getStatusPayload exposes upstream header snapshots per instance", () => {
    const state = createState()
    state.portHeaderSnapshots.set(4141, {
      premiumUsage: { used: 210.9, total: 300 },
      sessionRateLimit: {
        remaining: 5.7,
        resetAt: "2026-04-21T06:35:37Z",
      },
      weeklyRateLimit: {
        remaining: 74.9,
        resetAt: "2026-04-27T00:00:00Z",
      },
    })

    const payload = getStatusPayload(state)
    const alpha = payload.instances.find((instance) => instance.port === 4141)

    expect(alpha?.headerSnapshot).toEqual({
      premiumUsage: { used: 210.9, total: 300 },
      sessionRateLimit: {
        remaining: 5.7,
        resetAt: "2026-04-21T06:35:37Z",
      },
      weeklyRateLimit: {
        remaining: 74.9,
        resetAt: "2026-04-27T00:00:00Z",
      },
    })
    expect(
      payload.instances.find((instance) => instance.port === 4142)
        ?.headerSnapshot,
    ).toEqual({
      premiumUsage: null,
      sessionRateLimit: null,
      weeklyRateLimit: null,
    })
  })

  test("discoverModels keeps all discovered models when allowlist is empty", async () => {
    const state = createStickyRouterState([
      { name: "company", port: 4142, allowedModels: [] },
    ])
    const fetchStub = createDiscoverModelsFetchStub({
      data: [{ id: "gpt-5.4" }, { id: "gemini-3.1-pro-preview" }],
    })

    await discoverModels(state, () => {}, fetchStub)

    expect(state.portToModels.get(4142)).toEqual([
      "gpt-5.4",
      "gemini-3.1-pro-preview",
    ])
  })

  test("discoverModels filters discovered models through non-empty allowlist", async () => {
    const state = createStickyRouterState([
      {
        name: "personal",
        port: 4141,
        allowedModels: ["claude-opus-4.7", "claude-sonnet-4.6"],
      },
    ])
    const fetchStub = createDiscoverModelsFetchStub({
      data: [
        { id: "claude-opus-4.7", object: "model" },
        { id: "claude-sonnet-4.6", object: "model" },
        { id: "gpt-5.4", object: "model" },
      ],
    })

    await discoverModels(state, () => {}, fetchStub)

    expect(state.portToModels.get(4141)).toEqual([
      "claude-opus-4.7",
      "claude-sonnet-4.6",
    ])
    expect(state.modelDetails.has("gpt-5.4")).toBe(false)
  })

  test("clearRouteHistory and clearSessionBindings reset mutable state", () => {
    const state = createState()
    state.routeHistory.push({
      ts: "now",
      sid: "session-1",
      agent: "atlas",
      model: "gpt-4.1",
      provider: "openai",
      port: 4141,
      reason: "new",
      instanceName: "alpha",
    })
    state.sessionBindings.set("session-1:atlas:gpt-4.1", 4141)

    clearRouteHistory(state)
    clearSessionBindings(state)

    expect(state.routeHistory).toEqual([])
    expect(state.sessionBindings.size).toBe(0)
  })
})

describe("updateUpstreamHeaderSnapshot last-known-good", () => {
  test("merges by field so a later null header does not clobber a prior good snapshot", async () => {
    const { updateUpstreamHeaderSnapshot } = await import("../../router/state")
    const state = createState()

    // First request returns full quota + session + weekly headers.
    const goodHeaders = new Headers({
      "x-quota-snapshot-premium_interactions":
        "ent=300&ov=0.0&ovPerm=false&rem=29.7&rst=2026-05-01T00%3A00%3A00Z",
      "x-usage-ratelimit-session":
        "ent=0&ov=0.0&ovPerm=false&rem=5.7&rst=2026-04-21T06%3A35%3A37Z",
      "x-usage-ratelimit-weekly":
        "ent=0&ov=0.0&ovPerm=false&rem=74.9&rst=2026-04-27T00%3A00%3A00Z",
    })
    updateUpstreamHeaderSnapshot(state, 4141, goodHeaders)

    // Subsequent request (e.g., streaming response, WS-backed responses)
    // returns no quota headers at all. Snapshot must keep the prior values.
    updateUpstreamHeaderSnapshot(state, 4141, new Headers())

    const snapshot = state.portHeaderSnapshots.get(4141)
    expect(snapshot?.premiumUsage).toEqual({ used: 210.9, total: 300 })
    expect(snapshot?.sessionRateLimit).toEqual({
      remaining: 5.7,
      resetAt: "2026-04-21T06:35:37Z",
    })
    expect(snapshot?.weeklyRateLimit).toEqual({
      remaining: 74.9,
      resetAt: "2026-04-27T00:00:00Z",
    })
  })

  test("overwrites individual fields when a fresh non-null value is provided", async () => {
    const { updateUpstreamHeaderSnapshot } = await import("../../router/state")
    const state = createState()

    updateUpstreamHeaderSnapshot(
      state,
      4141,
      new Headers({
        "x-quota-snapshot-premium_interactions":
          "ent=300&ov=0.0&ovPerm=false&rem=50.0&rst=2026-05-01T00%3A00%3A00Z",
      }),
    )

    updateUpstreamHeaderSnapshot(
      state,
      4141,
      new Headers({
        "x-quota-snapshot-premium_interactions":
          "ent=300&ov=0.0&ovPerm=false&rem=10.0&rst=2026-05-01T00%3A00%3A00Z",
      }),
    )

    expect(state.portHeaderSnapshots.get(4141)?.premiumUsage).toEqual({
      used: 270,
      total: 300,
    })
  })
})

describe("prefetchPremiumUsage", () => {
  test("parses numeric entitlement from /usage into premiumUsage per instance", async () => {
    const state = createState()
    const fetchStub = createUsageFetchStub((port) => ({
      entitlement: port === 4141 ? 300 : 600,
      overage_count: 0,
      percent_remaining: port === 4141 ? 70 : 16.2,
    }))

    await prefetchPremiumUsage(state, () => {}, fetchStub)

    // numeric entitlement must parse (root-cause fix for number inputs)
    expect(state.portHeaderSnapshots.get(4141)?.premiumUsage).toEqual({
      used: 90,
      total: 300,
    })
    // each instance filled independently from its own /usage
    expect(state.portHeaderSnapshots.get(4142)?.premiumUsage).toEqual({
      used: 502.8,
      total: 600,
    })
  })

  test("counts overage beyond entitlement when overage_count > 0", async () => {
    const state = createStickyRouterState([{ name: "alpha", port: 4141 }])
    const fetchStub = createUsageFetchStub(() => ({
      entitlement: 300,
      overage_count: 25,
      percent_remaining: 0,
    }))

    await prefetchPremiumUsage(state, () => {}, fetchStub)

    expect(state.portHeaderSnapshots.get(4141)?.premiumUsage).toEqual({
      used: 325,
      total: 300,
    })
  })

  test("leaves premiumUsage null for unlimited accounts", async () => {
    const state = createStickyRouterState([{ name: "alpha", port: 4141 }])
    const fetchStub = createUsageFetchStub(() => ({ unlimited: true }))

    await prefetchPremiumUsage(state, () => {}, fetchStub)

    // unlimited → no finite quota, dashboard shows u:-/t:-
    expect(state.portHeaderSnapshots.get(4141)).toBeUndefined()
  })

  test("does not throw and leaves snapshot empty when /usage fetch fails", async () => {
    const state = createState()
    const fetchStub = createFetchStub(
      () => new Response("upstream down", { status: 502 }),
    )
    const logs: Array<string> = []
    const logger = (line: string) => {
      logs.push(line)
    }

    await prefetchPremiumUsage(state, logger, fetchStub)

    // both instances fail, startup must not abort
    expect(state.portHeaderSnapshots.get(4141)).toBeUndefined()
    expect(state.portHeaderSnapshots.get(4142)).toBeUndefined()
    expect(logs.some((line) => line.includes("alpha:4141 failed"))).toBe(true)
    expect(logs.some((line) => line.includes("beta:4142 failed"))).toBe(true)
  })

  test("parses real /usage shape without reset_date (regression: header parser would null it)", async () => {
    const state = createStickyRouterState([{ name: "alpha", port: 4141 }])
    // real /usage JSON: no reset_date, has quota_reset_at:0 + timestamp_utc,
    // percent_remaining can be fractional (63.5)
    const fetchStub = createUsageFetchStub(() => ({
      overage_count: 0,
      overage_permitted: true,
      percent_remaining: 63.5,
      quota_id: "premium_interactions",
      quota_remaining: 63513.2,
      unlimited: false,
      timestamp_utc: "2026-07-24T16:10:44.917Z",
      has_quota: true,
      quota_reset_at: 0,
      token_based_billing: true,
      credits_used: 36486,
      overage_entitlement: 0,
      remaining: 63513,
      entitlement: 100000,
    }))

    await prefetchPremiumUsage(state, () => {}, fetchStub)

    // credits_used is more precise than percent_remaining (which is rounded)
    expect(state.portHeaderSnapshots.get(4141)?.premiumUsage).toEqual({
      used: 36486,
      total: 100000,
    })
  })
})

describe("auxiliary pathname and hidden bindings", () => {
  test("isAuxiliaryPath identifies auxiliary paths", () => {
    for (const path of [
      "/health",
      "/health/",
      "/clients/models",
      "/clients/models/",
      "/favicon.ico",
      "/favicon.ico/",
      "/embeddings",
      "/embeddings/",
      "/v1/embeddings",
      "/v1/embeddings/",
      "/decisions",
      "/decisions/",
      "/v1/decisions",
      "/v1/decisions/",
      "/systemone",
      "/systemone/",
      "/v1/systemone",
      "/v1/systemone/",
    ]) {
      expect(isAuxiliaryPath(path)).toBe(true)
    }

    for (const path of [
      "/v1/messages",
      "/v1/responses",
      "/embeddings-extra",
      "/v1/decisions-probe",
      "/systemone-extra",
      "/v1/systemone-probe",
      "/",
      "",
    ]) {
      expect(isAuxiliaryPath(path)).toBe(false)
    }
  })

  test("status hides auxiliary bindings and clearing removes all bindings", () => {
    const state = createState()
    state.sessionBindings.set("session-1:atlas:gpt-4.1", 4141)
    state.sessionBindings.set("session-1:atlas:text-embedding-3-small", 4142)
    state.hiddenBindingKeys.add("session-1:atlas:text-embedding-3-small")

    expect(getStatusPayload(state).sessionBindings).toEqual({
      "session-1:atlas:gpt-4.1": 4141,
    })

    clearSessionBindings(state)
    expect(state.sessionBindings.size).toBe(0)
    expect(state.hiddenBindingKeys.size).toBe(0)
  })

  test("classifies every registered server route against isAuxiliaryPath", () => {
    const registeredPaths = new Set(
      createServer()
        .routes.filter((route) => route.method !== "ALL")
        .map((route) => route.path),
    )
    expect(registeredPaths.size).toBeGreaterThan(0)

    const expectedAuxiliary = new Set([
      "/health",
      "/clients/models",
      "/favicon.ico",
      "/embeddings",
      "/v1/embeddings",
      "/decisions",
      "/v1/decisions",
      "/systemone",
      "/v1/systemone",
    ])
    const expectedNonAuxiliary = [
      "/",
      "/:telemetry{v1beta:.+}",
      "/chat/completions",
      "/v1/chat/completions",
      "/responses",
      "/v1/responses",
      "/v1/messages",
      "/v1beta/models",
      "/alpha/search",
      "/v1/alpha/search",
      "/images",
      "/v1/images",
      "/videos",
      "/v1/videos",
      "/models",
      "/v1/models",
      "/usage",
      "/token-usage",
      "/console",
      "/admin/auth",
      "/admin/config",
      "/admin/providers",
      "/admin/logs",
      "/admin/diagnostics",
      "/admin/status",
      "/admin/models",
      "/admin/usage",
      "/admin/token-usage",
      "/admin/api-keys",
      "/admin/clients",
      "/:provider/v1/messages",
      "/:provider/v1/models",
      "/:provider/v1/responses",
      "/:provider/v1/alpha/search",
      "/:provider/v1/images",
      "/:provider/models",
      "/:provider/responses",
      "/:provider/alpha/search",
      "/:provider/images",
    ]

    const unclassified = Array.from(registeredPaths).filter(
      (path) =>
        !expectedAuxiliary.has(path)
        && !expectedNonAuxiliary.some(
          (prefix) => path === prefix || path.startsWith(`${prefix}/`),
        ),
    )
    if (unclassified.length > 0) {
      throw new Error(
        `Unclassified registered server route(s): ${unclassified.join(", ")}. Classify in router/state.ts AUXILIARY_PATHNAMES or tests/router/state.test.ts.`,
      )
    }

    for (const path of expectedAuxiliary) {
      expect(registeredPaths.has(path)).toBe(true)
    }
    for (const path of registeredPaths) {
      expect(isAuxiliaryPath(path)).toBe(expectedAuxiliary.has(path))
    }
  })
})
