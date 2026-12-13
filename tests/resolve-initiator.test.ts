import {
  test,
  expect,
  mock,
  spyOn,
  beforeEach,
  afterEach,
  describe,
} from "bun:test"

import { state } from "@copilot-api/runtime/state"

const midMonth = new Date("2026-02-15T00:00:00.000Z")
const earlyMonth = new Date("2026-02-02T00:00:00.000Z")

// Save original state
let originalForceAgent: boolean
let originalGithubToken: string | undefined
let originalFetch: typeof globalThis.fetch

beforeEach(() => {
  originalFetch = globalThis.fetch
  originalForceAgent = state.forceAgent
  originalGithubToken = state.githubToken
  state.forceAgent = false
  state.githubToken = "test-github-token"
})

afterEach(() => {
  state.forceAgent = originalForceAgent
  state.githubToken = originalGithubToken
  globalThis.fetch = originalFetch
})

describe("resolveInitiatorWithSmartAgent", () => {
  test("returns defaultInitiator when state.forceAgent is false", async () => {
    state.forceAgent = false

    const { resolveInitiatorWithSmartAgent } =
      await import("../src/lib/smart-agent")

    const result = await resolveInitiatorWithSmartAgent("user", midMonth)
    expect(result.initiator).toBe("user")
    expect(result.decision).toBeUndefined()

    const result2 = await resolveInitiatorWithSmartAgent("agent")
    expect(result2.initiator).toBe("agent")
  })

  test("forces agent when over budget", async () => {
    state.forceAgent = true

    // Mock fetch: Day 15 of 28-day month, entitlement 280, remaining 100 < expected ~130
    const fetchMock = mock(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            quota_reset_date: "2026-02-28",
            quota_snapshots: {
              premium_interactions: { entitlement: 280, remaining: 100 },
            },
          }),
      }),
    )
    // @ts-expect-error - Mock fetch
    globalThis.fetch = fetchMock

    const { resolveInitiatorWithSmartAgent } =
      await import("../src/lib/smart-agent")

    // Clear cache before test
    const { clearSmartAgentCache } = await import("../src/lib/smart-agent")
    clearSmartAgentCache()

    const result = await resolveInitiatorWithSmartAgent("user", earlyMonth)
    expect(result.initiator).toBe("agent")
    expect(result.decision?.forceAgent).toBe(true)
  })

  test("keeps defaultInitiator when on budget", async () => {
    state.forceAgent = true

    // Mock fetch: Day 2 of 28-day month, entitlement 280, remaining 270 > expected ~260
    const fetchMock = mock(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            quota_reset_date: "2026-02-28",
            quota_snapshots: {
              premium_interactions: { entitlement: 280, remaining: 270 },
            },
          }),
      }),
    )
    // @ts-expect-error - Mock fetch
    globalThis.fetch = fetchMock

    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")

    clearSmartAgentCache()

    const result = await resolveInitiatorWithSmartAgent("user", earlyMonth)
    expect(result.initiator).toBe("user")
    expect(result.decision?.forceAgent).toBe(false)
  })

  test("defaults to agent on API failure", async () => {
    state.forceAgent = true

    // Mock fetch: API failure
    const fetchMock = mock(() =>
      Promise.resolve(
        Response.json({ error: "upstream error" }, { status: 500 }),
      ),
    )
    // @ts-expect-error - Mock fetch
    globalThis.fetch = fetchMock

    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")

    clearSmartAgentCache()

    const result = await resolveInitiatorWithSmartAgent("user")
    expect(result.initiator).toBe("agent")
    expect(result.decision?.forceAgent).toBe(true)
    expect(result.decision?.error).toBeDefined()
  })

  test("caches decision when over budget (forceAgent=true)", async () => {
    state.forceAgent = true

    let callCount = 0
    const fetchMock = mock(() => {
      callCount++
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            quota_reset_date: "2026-02-28",
            quota_snapshots: {
              // Over budget: remaining 100 < expected ~130
              premium_interactions: { entitlement: 280, remaining: 100 },
            },
          }),
      })
    })
    // @ts-expect-error - Mock fetch
    globalThis.fetch = fetchMock

    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")

    clearSmartAgentCache()

    // First call should fetch
    await resolveInitiatorWithSmartAgent("user", midMonth)
    const firstCallCount = callCount

    // Second call should use cache (over budget is cached)
    await resolveInitiatorWithSmartAgent("user", midMonth)
    expect(callCount).toBe(firstCallCount) // No additional fetch
  })

  test("does NOT cache decision when on budget (forceAgent=false)", async () => {
    state.forceAgent = true

    let callCount = 0
    const fetchMock = mock(() => {
      callCount++
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            quota_reset_date: "2026-02-28",
            quota_snapshots: {
              // On budget: remaining 270 > expected ~260
              premium_interactions: { entitlement: 280, remaining: 270 },
            },
          }),
      })
    })
    // @ts-expect-error - Mock fetch
    globalThis.fetch = fetchMock

    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")

    clearSmartAgentCache()

    // First call should fetch
    await resolveInitiatorWithSmartAgent("user", earlyMonth)
    expect(callCount).toBe(1)

    // Second call should also fetch (on budget is NOT cached)
    await resolveInitiatorWithSmartAgent("user", earlyMonth)
    expect(callCount).toBe(2)
  })

  test("uses and caches the secondary account token without changing startup state", async () => {
    state.forceAgent = true
    const secondary = { ...state, githubToken: "secondary-token" }
    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")
    clearSmartAgentCache()

    const tokens: Array<string | undefined> = []
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | Request | URL,
      init?: RequestInit,
    ) => {
      const token = new Headers(init?.headers)
        .get("authorization")
        ?.split(" ")
        .at(-1)
      tokens.push(token)
      return Promise.resolve(
        Response.json({
          quota_reset_date: "2026-02-28",
          quota_snapshots: {
            premium_interactions: {
              entitlement: 280,
              remaining: token === "secondary-token" ? 100 : 200,
            },
          },
        }),
      )
    }) as typeof fetch)

    try {
      expect(
        (await resolveInitiatorWithSmartAgent("user", midMonth)).initiator,
      ).toBe("user")
      expect(
        (await resolveInitiatorWithSmartAgent("user", midMonth, secondary))
          .initiator,
      ).toBe("agent")
      expect(
        (await resolveInitiatorWithSmartAgent("user", midMonth, secondary))
          .initiator,
      ).toBe("agent")
      expect(tokens).toEqual(["test-github-token", "secondary-token"])
      expect(state.smartAgentDecision).toBeNull()

      clearSmartAgentCache()
      expect(
        (await resolveInitiatorWithSmartAgent("user", midMonth, secondary))
          .initiator,
      ).toBe("agent")
      expect(tokens).toEqual([
        "test-github-token",
        "secondary-token",
        "secondary-token",
      ])
    } finally {
      fetchSpy.mockRestore()
      clearSmartAgentCache()
    }
  })

  test("keeps hysteresis isolated between account tokens", async () => {
    state.forceAgent = true
    const secondary = { ...state, githubToken: "secondary-token" }
    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")
    clearSmartAgentCache()

    let secondaryRemaining = 125
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | Request | URL,
      init?: RequestInit,
    ) => {
      const token = new Headers(init?.headers)
        .get("authorization")
        ?.split(" ")
        .at(-1)
      return Promise.resolve(
        Response.json({
          quota_reset_date: "2026-04-30",
          quota_snapshots: {
            premium_interactions: {
              entitlement: 300,
              remaining: token === "secondary-token" ? secondaryRemaining : 100,
            },
          },
        }),
      )
    }) as typeof fetch)

    try {
      const one = new Date("2026-04-18T01:00:00Z")
      const two = new Date("2026-04-18T02:00:00Z")
      expect(
        (await resolveInitiatorWithSmartAgent("user", one)).initiator,
      ).toBe("agent")
      const startupDecision = state.smartAgentDecision
      expect(
        (await resolveInitiatorWithSmartAgent("user", two, secondary))
          .initiator,
      ).toBe("user")
      secondaryRemaining = 100
      expect(
        (await resolveInitiatorWithSmartAgent("user", two, secondary))
          .initiator,
      ).toBe("agent")
      secondaryRemaining = 125
      const result = await resolveInitiatorWithSmartAgent(
        "user",
        new Date("2026-04-18T02:04:00Z"),
        secondary,
      )
      expect(result.initiator).toBe("agent")
      expect(result.decision?.reason).toBe("hysteresis")
      expect(state.smartAgentDecision).toBe(startupDecision)
    } finally {
      fetchSpy.mockRestore()
      clearSmartAgentCache()
    }
  })

  test("does not transfer cached startup protection when the startup token changes", async () => {
    state.forceAgent = true
    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")
    clearSmartAgentCache()

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | Request | URL,
      init?: RequestInit,
    ) => {
      const token = new Headers(init?.headers)
        .get("authorization")
        ?.split(" ")
        .at(-1)
      return Promise.resolve(
        Response.json({
          quota_reset_date: "2026-04-30",
          quota_snapshots: {
            premium_interactions: {
              entitlement: 300,
              remaining: token === "test-github-token" ? 100 : 125,
            },
          },
        }),
      )
    }) as typeof fetch)

    try {
      const now = new Date("2026-04-18T01:00:00Z")
      expect(
        (await resolveInitiatorWithSmartAgent("user", now)).initiator,
      ).toBe("agent")
      state.githubToken = "other-token"
      expect(
        (await resolveInitiatorWithSmartAgent("user", now)).initiator,
      ).toBe("user")
      expect(state.smartAgentDecision).toBeNull()
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      fetchSpy.mockRestore()
      clearSmartAgentCache()
    }
  })

  test("uses the supplied runtime forceAgent setting", async () => {
    state.forceAgent = false
    const secondary = {
      ...state,
      forceAgent: true,
      githubToken: "secondary-token",
    }
    const { resolveInitiatorWithSmartAgent, clearSmartAgentCache } =
      await import("../src/lib/smart-agent")
    clearSmartAgentCache()

    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        quota_snapshots: {
          premium_interactions: { entitlement: 280, remaining: 100 },
        },
      }),
    )

    try {
      expect(
        (await resolveInitiatorWithSmartAgent("user", midMonth)).initiator,
      ).toBe("user")
      expect(
        (await resolveInitiatorWithSmartAgent("user", midMonth, secondary))
          .initiator,
      ).toBe("agent")
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    } finally {
      fetchSpy.mockRestore()
      clearSmartAgentCache()
    }
  })
})
