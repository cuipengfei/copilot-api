import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
  vi,
} from "bun:test"
import { rejects } from "node:assert/strict"

import consola from "consola"

import {
  getAutoSessionForModel,
  invalidateAutoSession,
  refreshAutoSession,
  registerAutoSelection,
  registerFusionSelection,
  stopProbeScheduler,
  whenProbeSchedulerIdle,
} from "~/services/copilot/auto-session"
import { createProbeCondition } from "~/services/copilot/auto-probe-prompts"
import { getConfig } from "@copilot-api/runtime/config/config-store"
import {
  HTTPError,
  UpstreamStreamInactivityTimeoutError,
} from "../src/lib/http/error"
import { state, type State } from "@copilot-api/runtime/state"
import {
  attachAutoSessionToken,
  retryAfterAutoSessionTokenRejection,
} from "../src/services/copilot/auto-session-retry"
import type { AutoSelectionResponse } from "../src/services/copilot/get-auto-selection"
import { sendCopilotRequest } from "../src/services/copilot/request"
import {
  catchError,
  createAbortError,
  createFailingBodyResponse,
  createUnreadBodyResponse,
  forwardErrorRequest,
  PARTIAL_ERROR_BODY_MARKER,
} from "./fixtures/error-body-response"

const originalFetch = globalThis.fetch
const originalAutoDiscovery = getConfig().autoDiscovery
const originalState = {
  githubToken: state.githubToken,
  copilotToken: state.copilotToken,
  vsCodeVersion: state.vsCodeVersion,
  accountType: state.accountType,
  forceAgent: state.forceAgent,
  models: state.models,
  interactionId: state.interactionId,
}
const transportConfig = {
  headersTimeoutMs: 5_000,
  streamInactivityTimeoutMs: 5_000,
}
const AUTH_TOKEN = "retry-auth-token"
const GITHUB_TOKEN = "retry-github-token"
const MODEL = "model-a"
const URL = "https://local.invalid/responses"
const SENTINEL = "private-upstream-session-secret"

interface SentRequest {
  path: string
  headers: Headers
  payload: { model: string; input?: string }
}

const sent: Array<SentRequest> = []
let generate: (request: SentRequest) => Response | Promise<Response>
let discover: (path: string, init?: RequestInit) => Response | Promise<Response>
let controlCalls: Array<string> = []
let controlAuth: Array<string | null> = []

const autoSelection = (
  model = MODEL,
  sessionToken = "auto-token",
): AutoSelectionResponse => ({
  selected_model: {
    id: model,
    supported_endpoints: ["/responses", "/chat/completions", "/v1/messages"],
  },
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  session_token: sessionToken,
})

const registerAuto = (model = MODEL, token = "auto-token"): void => {
  expect(
    registerAutoSelection(
      autoSelection(model, token),
      createProbeCondition({
        source: "auto",
        tier: "efficiency",
        prompt: "hello",
      }),
    ),
  ).toBe(true)
}

const registerFusion = (token = "fusion-token"): void => {
  expect(
    registerFusionSelection(
      {
        planVersion: "2",
        fusionPattern: "solo",
        steps: [{ modelId: MODEL }],
        sessionToken: token,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
      createProbeCondition({
        source: "fusion",
        planVersion: "2",
        fusionMode: "hydrafusion",
        prompt: "hello",
      }),
    ),
  ).toBe(true)
}

const headersFor = (authToken = AUTH_TOKEN): Record<string, string> => ({
  Authorization: `Bearer ${authToken}`,
  "x-request-id": "same-request",
})

const selectionFor = (model = MODEL) =>
  getAutoSessionForModel({
    model,
    endpoint: "/responses",
    waitForDiscovery: false,
  })
const send = (headers: Record<string, string>, clientSignal?: AbortSignal) => {
  const payload = { model: MODEL, input: "keep the requested model" }
  return sendCopilotRequest(URL, {
    headers,
    payload,
    clientSignal,
    transportConfig,
  })
}

const sentTokens = (): Array<string | null> =>
  sent.map((request) => request.headers.get("Copilot-Session-Token"))

beforeEach(() => {
  invalidateAutoSession()
  getConfig().autoDiscovery = undefined
  state.githubToken = GITHUB_TOKEN
  state.copilotToken = AUTH_TOKEN
  state.vsCodeVersion = "1.0.0"
  state.accountType = "individual"
  state.forceAgent = false
  state.models = {
    object: "list",
    data: [
      { id: MODEL, supported_endpoints: ["/responses"] },
      { id: "model-b", supported_endpoints: ["/responses"] },
    ],
  } as typeof state.models
  state.interactionId = "retry-interaction-id"
  sent.length = 0
  controlCalls = []
  controlAuth = []
  generate = () => Response.json({ id: "ok" })
  discover = () =>
    Response.json({ error: { message: SENTINEL } }, { status: 403 })
  const fetchMock = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString()
      const path = new globalThis.URL(url).pathname
      if (path === "/auto" || path === "/model/fusion") {
        controlCalls.push(path)
        controlAuth.push(new Headers(init?.headers).get("authorization"))
        if (controlCalls.length > 32)
          throw new Error("discovery request cap exceeded")
        return discover(path, init)
      }
      if (path !== "/responses") throw new Error("unexpected upstream endpoint")
      if (sent.length >= 8) throw new Error("generation request cap exceeded")
      if (typeof init?.body !== "string") {
        throw new Error("expected string request body")
      }
      const request = {
        path,
        headers: new Headers(init?.headers),
        payload: JSON.parse(init.body) as SentRequest["payload"],
      }
      sent.push(request)
      return generate(request)
    },
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  invalidateAutoSession()
  globalThis.fetch = originalFetch
  Object.assign(state, originalState)
  getConfig().autoDiscovery = originalAutoDiscovery
  mock.restore()
})

afterAll(async () => {
  stopProbeScheduler()
  await whenProbeSchedulerIdle()
  globalThis.fetch = originalFetch
})

describe("finite source-based discount rejection chain", () => {
  test("real sender falls back 30 -> 10 -> 0 without changing model, input, auth or request ID", async () => {
    registerAuto()
    registerAuto("model-b", "other-model-token")
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    const info = spyOn(consola, "info")
    const warn = spyOn(consola, "warn")
    generate = () =>
      sent.length < 3 ?
        Response.json(
          {
            error: {
              message: `Invalid session token ${SENTINEL}`,
              detail: "BELONG",
            },
          },
          { status: sent.length === 1 ? 401 : 400 },
        )
      : Response.json({ id: "full-price-success" })

    const response = await send(headers)

    expect(await response.json()).toEqual({ id: "full-price-success" })
    expect(sentTokens()).toEqual(["fusion-token", "auto-token", null])
    for (const request of sent) {
      expect(request.payload).toEqual({
        model: MODEL,
        input: "keep the requested model",
      })
      expect(request.headers.get("Authorization")).toBe(`Bearer ${AUTH_TOKEN}`)
      expect(request.headers.get("x-request-id")).toBe("same-request")
    }
    expect((await selectionFor("model-b"))?.sessionToken).toBe(
      "other-model-token",
    )
    const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls])
    expect(logs).toContain("reason=http_401")
    expect(logs).toContain("reason=http_400")
    expect(logs).not.toContain(SENTINEL)
    expect(logs).not.toContain("fusion-token")
    expect(logs).not.toContain("auto-token")
    expect(logs).not.toContain(AUTH_TOKEN)
  })

  test.each(["fusion", "auto", "none"] as const)(
    "skips absent candidates when only %s is available",
    async (source) => {
      if (source === "fusion") registerFusion()
      if (source === "auto") registerAuto()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = (request) =>
        request.headers.has("Copilot-Session-Token") ?
          new Response("token rejected", { status: 401 })
        : Response.json({ id: "ok" })

      const response = await send(headers)

      expect(response.status).toBe(200)
      await response.text()
      expect(sentTokens()).toEqual(
        source === "none" ? [null] : [`${source}-token`, null],
      )
    },
  )

  test("returns the final full-price error body, status and headers unchanged", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = () =>
      Response.json(
        {
          error: {
            message:
              sent.length === 3 ? "final auth failure" : "token rejected",
          },
        },
        { status: 401, headers: { "x-request-id": "final-error-id" } },
      )

    const response = await send(headers)

    expect(response.status).toBe(401)
    expect(response.headers.get("x-request-id")).toBe("final-error-id")
    expect(await response.json()).toEqual({
      error: { message: "final auth failure" },
    })
    expect(sentTokens()).toEqual(["fusion-token", "auto-token", null])
  })

  test("the helper returns the exact final Response and never retries tokenless failure", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    const final = new Response("full-price failure", { status: 401 })
    const retry = mock(() =>
      Promise.resolve(
        headers["Copilot-Session-Token"] ?
          Response.json(
            { error: { message: "Invalid session token" } },
            { status: 400 },
          )
        : final,
      ),
    )

    const response = await retryAfterAutoSessionTokenRejection(
      new Response("rejected", { status: 401 }),
      headers,
      MODEL,
      "/responses",
      retry,
    )

    expect(response).toBe(final)
    expect(retry).toHaveBeenCalledTimes(2)
    expect(await final.text()).toBe("full-price failure")
  })

  test("a late rejection does not delete or retry the newer token of the same source", async () => {
    registerAuto()
    registerFusion("fusion-old")
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = () => {
      if (sent.length === 1) {
        registerFusion("fusion-new")
        return new Response("late rejection", { status: 401 })
      }
      return Response.json({ id: "ok" })
    }

    await (await send(headers)).text()

    expect(sentTokens()).toEqual(["fusion-old", "auto-token"])
    expect((await selectionFor())?.sessionToken).toBe("fusion-new")
    const nextHeaders = headersFor()
    await attachAutoSessionToken(nextHeaders, MODEL, "/responses")
    expect(nextHeaders["Copilot-Session-Token"]).toBe("fusion-new")
  })

  test("does not return to Fusion when it arrives after the chain already selected Auto", async () => {
    registerAuto()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = () => {
      if (sent.length === 1) {
        registerFusion()
        return new Response("auto rejected", { status: 401 })
      }
      return Response.json({ id: "ok" })
    }

    await (await send(headers)).text()

    expect(sentTokens()).toEqual(["auto-token", null])
    expect((await selectionFor())?.source).toBe("fusion")
  })

  test("cleared concurrent pairings still allow one full-price send", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = () => {
      if (sent.length === 1) {
        invalidateAutoSession()
        return new Response("late rejection", { status: 401 })
      }
      return Response.json({ id: "ok" })
    }

    await (await send(headers)).text()

    expect(sentTokens()).toEqual(["fusion-token", null])
  })

  test("413 re-entry starts a fresh source chain for the same headers", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = (request) => {
      if (sent.length === 3)
        return new Response("reduce images", { status: 413 })
      return request.headers.has("Copilot-Session-Token") ?
          new Response("token rejected", { status: 401 })
        : Response.json({ id: "retried-after-image-reduction" })
    }

    const first = await send(headers)
    expect(first.status).toBe(413)
    await first.text()
    registerAuto(MODEL, "auto-reentry-token")
    registerFusion("fusion-reentry-token")
    await attachAutoSessionToken(headers, MODEL, "/responses")

    const response = await send(headers)

    expect(response.status).toBe(200)
    await response.text()
    expect(sentTokens()).toEqual([
      "fusion-token",
      "auto-token",
      null,
      "fusion-reentry-token",
      "auto-reentry-token",
      null,
    ])
  })
})

describe("actual Authorization snapshot and candidate applicability", () => {
  test.each(["Authorization", "authorization", "AUTHORIZATION"])(
    "uses the actual %s credential rather than the current global token",
    async (name) => {
      registerAuto()
      registerFusion()
      const headers: Record<string, string> = {
        [name]: "Bearer stale-identity",
      }
      await attachAutoSessionToken(headers, MODEL, "/responses")
      expect(headers["Copilot-Session-Token"]).toBeUndefined()
      expect((await selectionFor())?.source).toBe("fusion")
    },
  )

  test("missing Authorization cannot borrow a globally authenticated pairing", async () => {
    registerAuto()
    registerFusion()
    const headers: Record<string, string> = {}
    await attachAutoSessionToken(headers, MODEL, "/responses")
    expect(headers["Copilot-Session-Token"]).toBeUndefined()
  })

  test.each(["Authorization", "authorization", "AUTHORIZATION"])(
    "associates the known GitHub %s with its captured Copilot identity without replacing auth",
    async (name) => {
      registerAuto()
      const headers: Record<string, string> = {
        [name]: `Bearer ${GITHUB_TOKEN}`,
      }

      await attachAutoSessionToken(headers, MODEL, "/v1/messages")

      expect(headers).toEqual({
        [name]: `Bearer ${GITHUB_TOKEN}`,
        "Copilot-Session-Token": "auto-token",
      })
      expect(controlCalls).toHaveLength(0)
    },
  )

  test.each([
    headersFor("stranger-github-token").Authorization,
    `token ${GITHUB_TOKEN}`,
    "Bearer ",
  ])(
    "unassociated Authorization %s cannot borrow the current account's pairing",
    async (authorization) => {
      registerAuto()
      registerFusion()
      const headers = { Authorization: authorization }

      await attachAutoSessionToken(headers, MODEL, "/responses")

      expect(headers).toEqual({ Authorization: authorization })
      expect(controlCalls).toHaveLength(0)
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")
    },
  )

  test("the known GitHub identity keeps the same association throughout 30 -> 10 -> 0", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor(GITHUB_TOKEN)
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = (request) =>
      request.headers.has("Copilot-Session-Token") ?
        new Response("token rejected", { status: 401 })
      : Response.json({ id: "github-full-price" })

    expect(await (await send(headers)).json()).toEqual({
      id: "github-full-price",
    })
    expect(sentTokens()).toEqual(["fusion-token", "auto-token", null])
    for (const request of sent) {
      expect(request.headers.get("Authorization")).toBe(
        `Bearer ${GITHUB_TOKEN}`,
      )
    }
  })

  test.each([false, true])(
    "GitHub rotation while attachment awaits rejects the result with Copilot rotation=%s",
    async (rotateCopilot) => {
      registerAuto()
      const headers = headersFor(GITHUB_TOKEN)
      const attachment = attachAutoSessionToken(headers, MODEL, "/v1/messages")
      state.githubToken = "rotated-github-token"
      if (rotateCopilot) state.copilotToken = "rotated-copilot-token"
      registerAuto(MODEL, "auto-after-rotation")

      await attachment

      expect(headers.Authorization).toBe(`Bearer ${GITHUB_TOKEN}`)
      expect(headers["Copilot-Session-Token"]).toBeUndefined()
      expect((await selectionFor())?.sessionToken).toBe("auto-after-rotation")
      await attachAutoSessionToken(headers, MODEL, "/v1/messages")
      expect(headers["Copilot-Session-Token"]).toBeUndefined()
    },
  )

  test.each(["github", "copilot", "both"])(
    "%s rotation during a GitHub-authenticated retry cannot borrow or invalidate the new pairing",
    async (rotation) => {
      registerAuto()
      registerFusion()
      const headers = headersFor(GITHUB_TOKEN)
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = () => {
        if (sent.length === 1) {
          if (rotation !== "copilot") state.githubToken = "rotated-github-token"
          if (rotation !== "github")
            state.copilotToken = "rotated-copilot-token"
          registerAuto(MODEL, "auto-new-identity")
          registerFusion("fusion-token")
          return new Response("old request rejected", { status: 401 })
        }
        return Response.json({ id: "old-request-full-price" })
      }

      await (await send(headers)).text()

      expect(sentTokens()).toEqual(["fusion-token", null])
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")
      expect(
        (
          await getAutoSessionForModel({
            model: MODEL,
            endpoint: "/responses",
            excludedSources: new Set(["fusion"]),
            waitForDiscovery: false,
          })
        )?.sessionToken,
      ).toBe("auto-new-identity")
      for (const request of sent) {
        expect(request.headers.get("Authorization")).toBe(
          `Bearer ${GITHUB_TOKEN}`,
        )
      }
    },
  )

  test("retry never reinterprets an old Copilot credential as the new GitHub identity", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = () => {
      if (sent.length === 1) {
        state.githubToken = AUTH_TOKEN
        state.copilotToken = "new-copilot-token"
        registerAuto(MODEL, "auto-new-identity")
        registerFusion("fusion-new-identity")
        return new Response("old credential rejected", { status: 401 })
      }
      return Response.json({ id: "old-copilot-full-price" })
    }

    await (await send(headers)).text()

    expect(sentTokens()).toEqual(["fusion-token", null])
    expect((await selectionFor())?.sessionToken).toBe("fusion-new-identity")
  })

  test("rotation during a rejected request never attaches the new identity's token", async () => {
    registerAuto()
    registerFusion("fusion-old-identity")
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    generate = () => {
      if (sent.length === 1) {
        invalidateAutoSession()
        state.copilotToken = "rotated-identity"
        registerAuto(MODEL, "auto-new-identity")
        registerFusion("fusion-new-identity")
        return new Response("old request rejected", { status: 401 })
      }
      return Response.json({ id: "ok" })
    }

    await (await send(headers)).text()

    expect(sentTokens()).toEqual(["fusion-old-identity", null])
    expect((await selectionFor())?.sessionToken).toBe("fusion-new-identity")
  })

  test("reattaching for another model clears the old token instead of crossing models", async () => {
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    expect(headers["Copilot-Session-Token"]).toBe("fusion-token")
    await attachAutoSessionToken(headers, "model-b", "/responses")
    expect(headers["Copilot-Session-Token"]).toBeUndefined()
  })

  test("Fusion's HTTP Responses candidate is not attached to Chat", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/chat/completions")
    expect(headers["Copilot-Session-Token"]).toBe("auto-token")
  })

  test("no candidate clears previously attached session headers of either case", async () => {
    const headers = {
      ...headersFor(),
      "copilot-session-token": "stale-lowercase-token",
      "Copilot-Session-Token": "stale-canonical-token",
    }
    await attachAutoSessionToken(headers, MODEL, "/responses")
    expect(new Headers(headers).has("Copilot-Session-Token")).toBe(false)
  })

  test("a header token changed after attachment cannot invalidate the selected source", async () => {
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    headers["Copilot-Session-Token"] = "untracked-token"
    generate = () => new Response("not the selected token", { status: 401 })

    const response = await send(headers)

    expect(response.status).toBe(401)
    await response.text()
    expect(sentTokens()).toEqual(["untracked-token"])
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test.each([429, 500])(
    "a fallback HTTP %i does not continue to full price",
    async (status) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = () =>
        new Response("original failure", {
          status: sent.length === 1 ? 401 : status,
        })

      const response = await send(headers)

      expect(response.status).toBe(status)
      expect(await response.text()).toBe("original failure")
      expect(sentTokens()).toEqual(["fusion-token", "auto-token"])
      expect((await selectionFor())?.sessionToken).toBe("auto-token")
    },
  )
})

describe("non-downgrade boundaries", () => {
  test.each([
    {
      error: {
        message: "max_output_tokens must be positive",
        code: "invalid_request",
      },
    },
    { error: { message: "Input exceeds the model context limit" } },
    { error: { message: "invalid request body" } },
  ])(
    "ordinary HTTP 400 preserves the selected pairing and sends once",
    async (body) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = () => Response.json(body, { status: 400 })

      const response = await send(headers)

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual(body)
      expect(sentTokens()).toEqual(["fusion-token"])
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")
    },
  )

  test.each([403, 413, 429, 500, 503])(
    "HTTP %i is returned without source invalidation or replay",
    async (status) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = () => new Response("original failure", { status })

      const response = await send(headers)

      expect(response.status).toBe(status)
      expect(await response.text()).toBe("original failure")
      expect(sentTokens()).toEqual(["fusion-token"])
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")
    },
  )

  test.each([
    "input item does not belong to this connection",
    "INPUT ITEM DOES NOT BELONG TO THIS CONNECTION",
    "BeLoNg to another connection",
  ])(
    "belong message stays with the compatibility path: %s",
    async (message) => {
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      const rejected = Response.json({ error: { message } }, { status: 401 })
      const retry = mock(() => Promise.resolve(new Response("unused")))

      const response = await retryAfterAutoSessionTokenRejection(
        rejected,
        headers,
        MODEL,
        "/responses",
        retry,
      )

      expect(response).toBe(rejected)
      expect(await response.json()).toEqual({ error: { message } })
      expect(retry).not.toHaveBeenCalled()
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")
    },
  )

  test("network failure is propagated without invalidation or retry", async () => {
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    const failure = new TypeError("network unavailable")
    generate = () => Promise.reject(failure)

    await rejects(send(headers), (error: unknown) => error === failure)
    expect(sentTokens()).toEqual(["fusion-token"])
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test("cancelled requests preserve the caller's reason and send nothing", async () => {
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    const controller = new AbortController()
    const reason = new Error("client cancelled")
    controller.abort(reason)

    await rejects(
      send(headers, controller.signal),
      (error: unknown) => error === reason,
    )
    expect(sent).toHaveLength(0)
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test("successful SSE headers are never replayed even if the body contains an error event", async () => {
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses")
    const body = 'event: error\ndata: {"error":{"message":"stream failed"}}\n\n'
    generate = () =>
      new Response(body, {
        headers: { "content-type": "text/event-stream" },
      })

    const response = await send(headers)

    expect(await response.text()).toBe(body)
    expect(sentTokens()).toEqual(["fusion-token"])
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })
})

describe("error body pre-read boundaries", () => {
  test.each([
    { label: "plain text", body: "Invalid session token" },
    { label: "empty body", body: "" },
    {
      label: "malformed JSON",
      body: '{"error":{"message":"Invalid session token"',
    },
  ])(
    "HTTP 400 with $label does not retry and preserves full response for forwarding",
    async ({ body }) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = () =>
        new Response(body, {
          status: 400,
          headers: { "x-request-id": "auto-400-raw" },
        })

      const response = await send(headers)

      expect(response.status).toBe(400)
      expect(sentTokens()).toEqual(["fusion-token"])
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")

      const forwarded = await forwardErrorRequest(
        new HTTPError("Upstream request failed", response),
      )
      expect(forwarded.status).toBe(400)
      expect(forwarded.headers.get("x-request-id")).toBe("auto-400-raw")
      expect(await forwarded.json()).toEqual({
        error: { message: body, type: "error" },
      })
    },
  )

  test.each([
    { label: "plain text", body: "token rejected" },
    { label: "empty body", body: "" },
    {
      label: "malformed JSON",
      body: '{"error":{"message":"input item does not belong"',
    },
  ])(
    "HTTP 401 with $label still falls back Fusion -> Auto -> no token",
    async ({ body }) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      generate = (request) =>
        request.headers.has("Copilot-Session-Token") ?
          new Response(body, { status: 401 })
        : Response.json({ id: "recovered-full-price" })

      const response = await send(headers)

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ id: "recovered-full-price" })
      expect(sentTokens()).toEqual(["fusion-token", "auto-token", null])
    },
  )

  test.each([429, 500])(
    "HTTP %i skips cloning and pre-reading body",
    async (status) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      const rawBody = JSON.stringify({
        error: { message: "Invalid session token" },
      })
      const { response: upstream } = createUnreadBodyResponse({
        status,
        headers: {
          "retry-after": "12",
          "x-request-id": `auto-skip-${status}`,
        },
        body: rawBody,
      })
      const cloneSpy = spyOn(Response.prototype, "clone")
      generate = () => upstream

      const response = await send(headers)

      expect(response.status).toBe(status)
      expect(cloneSpy).not.toHaveBeenCalled()
      expect(response.bodyUsed).toBe(false)
      expect(sentTokens()).toEqual(["fusion-token"])
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")
      expect(await response.text()).toBe(rawBody)
    },
  )

  test.each([
    {
      status: 400,
      label: "stream inactivity timeout",
      createError: () => new UpstreamStreamInactivityTimeoutError(2_000),
      expectedStatus: 400,
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      status: 400,
      label: "transport failure",
      createError: () => new Error("socket hang up"),
      expectedStatus: 400,
      expectedType: "error",
      expectedMessage: "socket hang up",
    },
    {
      status: 400,
      label: "client abort",
      createError: () => createAbortError("client cancelled"),
      expectedStatus: 499,
      expectedType: undefined,
      expectedMessage: undefined,
    },
    {
      status: 401,
      label: "stream inactivity timeout",
      createError: () => new UpstreamStreamInactivityTimeoutError(2_000),
      expectedStatus: 401,
      expectedType: "upstream_timeout",
      expectedMessage: "Upstream stream was inactive for 2000ms",
    },
    {
      status: 401,
      label: "transport failure",
      createError: () => new Error("socket hang up"),
      expectedStatus: 401,
      expectedType: "error",
      expectedMessage: "socket hang up",
    },
    {
      status: 401,
      label: "client abort",
      createError: () => createAbortError("client cancelled"),
      expectedStatus: 499,
      expectedType: undefined,
      expectedMessage: undefined,
    },
  ])(
    "HTTP $status pre-read $label throws HTTPError with cause without invalidating or re-reading",
    async ({
      status,
      createError,
      expectedStatus,
      expectedType,
      expectedMessage,
    }) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      const readError = createError()
      const { response: upstream, getPullCount } = createFailingBodyResponse({
        status,
        headers: {
          "retry-after": "6",
          "x-request-id": `auto-read-fail-${status}`,
        },
        error: readError,
      })
      generate = () => upstream

      const error = await catchError(send(headers))

      expect(error).toBeInstanceOf(HTTPError)
      const httpError = error as HTTPError
      expect(httpError.response.status).toBe(status)
      expect(httpError.response.headers.get("x-request-id")).toBe(
        `auto-read-fail-${status}`,
      )
      expect(httpError.cause).toBe(readError)
      expect(sentTokens()).toEqual(["fusion-token"])
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")

      const pullsAfterThrow = getPullCount()
      const textSpy = spyOn(httpError.response, "text")
      const forwarded = await forwardErrorRequest(httpError)
      expect(textSpy).not.toHaveBeenCalled()
      expect(getPullCount()).toBe(pullsAfterThrow)
      expect(forwarded.status).toBe(expectedStatus)
      if (expectedType === undefined || expectedMessage === undefined) {
        expect(await forwarded.text()).toBe("")
        return
      }
      expect(forwarded.headers.get("retry-after")).toBe("6")
      expect(forwarded.headers.get("x-request-id")).toBe(
        `auto-read-fail-${status}`,
      )
      const forwardedBody = (await forwarded.json()) as {
        error: { type: string; message: string }
      }
      expect(forwardedBody.error.type).toBe(expectedType)
      expect(forwardedBody.error.message).toContain(expectedMessage)
      expect(forwardedBody.error.message).not.toContain(
        PARTIAL_ERROR_BODY_MARKER,
      )
    },
  )

  test.each([400, 401])(
    "retryAfterAutoSessionTokenRejection keeps exact response reference and cause on HTTP %i pre-read failure",
    async (status) => {
      registerAuto()
      registerFusion()
      const headers = headersFor()
      await attachAutoSessionToken(headers, MODEL, "/responses")
      const readError = new UpstreamStreamInactivityTimeoutError(1_500)
      const { response: rejected, getPullCount } = createFailingBodyResponse({
        status,
        headers: { "x-request-id": `direct-read-fail-${status}` },
        error: readError,
      })
      const retry = mock(() => Promise.resolve(Response.json({ id: "unused" })))

      const error = await catchError(
        retryAfterAutoSessionTokenRejection(
          rejected,
          headers,
          MODEL,
          "/responses",
          retry,
        ),
      )

      expect(error).toBeInstanceOf(HTTPError)
      const httpError = error as HTTPError
      expect(httpError.response).toBe(rejected)
      expect(httpError.cause).toBe(readError)
      expect(retry).not.toHaveBeenCalled()
      expect((await selectionFor())?.sessionToken).toBe("fusion-token")

      const pullsAfterThrow = getPullCount()
      const textSpy = spyOn(rejected, "text")
      const forwarded = await forwardErrorRequest(httpError)
      expect(textSpy).not.toHaveBeenCalled()
      expect(getPullCount()).toBe(pullsAfterThrow)
      expect(forwarded.status).toBe(status)
    },
  )
})

describe("secondary runtime isolation", () => {
  const SECONDARY_TOKEN = "secondary-copilot-token"
  const secondaryRuntime = (copilotToken = SECONDARY_TOKEN): State => ({
    ...state,
    copilotToken,
    githubToken: "secondary-github-token",
  })

  const fusionResponse = (
    model: string,
    token: string,
    expiresAt = Math.floor(Date.now() / 1000) + 3600,
  ): Response =>
    Response.json({
      plan_version: "2",
      fusion_pattern: "solo",
      steps: [{ model_id: model }],
      session: { token, expires_at: expiresAt },
    })

  test("a secondary runtime never borrows the startup account's pairings", async () => {
    registerAuto()
    registerFusion()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${SECONDARY_TOKEN}`,
    }

    await attachAutoSessionToken(
      headers,
      MODEL,
      "/responses",
      secondaryRuntime(),
    )

    // On-demand probes now run under the secondary account's own identity.
    expect(headers["Copilot-Session-Token"]).toBeUndefined()
    expect(controlCalls).toEqual(["/model/fusion", "/auto"])
    expect(JSON.stringify(controlAuth)).not.toContain(AUTH_TOKEN)
    expect(JSON.stringify(controlAuth)).not.toContain(GITHUB_TOKEN)
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test("the startup account's own token cannot reach the secondary runtime's request", async () => {
    registerAuto()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${AUTH_TOKEN}`,
    }

    await attachAutoSessionToken(
      headers,
      MODEL,
      "/responses",
      secondaryRuntime(),
    )

    expect(headers["Copilot-Session-Token"]).toBeUndefined()
    expect(controlCalls).toHaveLength(0)
    expect((await selectionFor())?.sessionToken).toBe("auto-token")
  })

  test("a tokenless secondary rejection is returned unchanged and never invalidates the startup store", async () => {
    registerAuto()
    registerFusion()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${SECONDARY_TOKEN}`,
    }
    await attachAutoSessionToken(
      headers,
      MODEL,
      "/responses",
      secondaryRuntime(),
    )
    generate = () => new Response("secondary rejected", { status: 401 })

    const response = await send(headers)

    expect(response.status).toBe(401)
    await response.text()
    expect(sentTokens()).toEqual([null])
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test("an explicit startup runtime behaves exactly like the default one", async () => {
    registerAuto()
    registerFusion()
    const headers = headersFor()
    await attachAutoSessionToken(headers, MODEL, "/responses", { ...state })
    expect(headers["Copilot-Session-Token"]).toBe("fusion-token")
    generate = (request) =>
      request.headers.has("Copilot-Session-Token") ?
        new Response("token rejected", { status: 401 })
      : Response.json({ id: "startup-clone-full-price" })

    const response = await send(headers)

    expect(await response.json()).toEqual({ id: "startup-clone-full-price" })
    expect(sentTokens()).toEqual(["fusion-token", "auto-token", null])
  })

  test("a secondary account acquires, reuses, and invalidates only its own session token", async () => {
    const TOKEN = "secondary-acquire-copilot-token"
    discover = () =>
      Response.json({
        plan_version: "2",
        fusion_pattern: "solo",
        steps: [{ model_id: MODEL }],
        session: {
          token: "secondary-fusion-token",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      })
    const headers: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }

    await attachAutoSessionToken(
      headers,
      MODEL,
      "/responses",
      secondaryRuntime(TOKEN),
    )

    expect(headers["Copilot-Session-Token"]).toBe("secondary-fusion-token")
    expect(controlCalls).toEqual(["/model/fusion"])
    expect(JSON.stringify(controlAuth)).not.toContain(AUTH_TOKEN)

    const reusedHeaders: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }
    await attachAutoSessionToken(
      reusedHeaders,
      MODEL,
      "/responses",
      secondaryRuntime(TOKEN),
    )
    expect(reusedHeaders["Copilot-Session-Token"]).toBe(
      "secondary-fusion-token",
    )
    expect(controlCalls).toEqual(["/model/fusion"])

    generate = (request) =>
      request.headers.has("Copilot-Session-Token") ?
        new Response("token rejected", { status: 401 })
      : Response.json({ id: "secondary-full-price-after-rejection" })

    const response = await send(headers)

    expect(await response.json()).toEqual({
      id: "secondary-full-price-after-rejection",
    })
    expect(sentTokens()).toEqual(["secondary-fusion-token", null])
    expect(await selectionFor()).toBeUndefined()

    // The rejected token stays blocked per-store; a fresh attach cannot re-serve it.
    const afterRejectionHeaders: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }
    await attachAutoSessionToken(
      afterRejectionHeaders,
      MODEL,
      "/responses",
      secondaryRuntime(TOKEN),
    )
    expect(afterRejectionHeaders["Copilot-Session-Token"]).toBeUndefined()
    expect(await selectionFor()).toBeUndefined()
  })

  test("concurrent secondary requests share one in-flight probe", async () => {
    const TOKEN = "secondary-shared-copilot-token"
    const releaseDiscovery = Promise.withResolvers<Response>()
    discover = () => releaseDiscovery.promise
    const firstHeaders: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }
    const secondHeaders: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }

    const first = attachAutoSessionToken(
      firstHeaders,
      MODEL,
      "/responses",
      secondaryRuntime(TOKEN),
    )
    const second = attachAutoSessionToken(
      secondHeaders,
      MODEL,
      "/responses",
      secondaryRuntime(TOKEN),
    )
    releaseDiscovery.resolve(
      Response.json({
        plan_version: "2",
        fusion_pattern: "solo",
        steps: [{ model_id: MODEL }],
        session: {
          token: "secondary-shared-fusion-token",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      }),
    )
    await Promise.all([first, second])

    expect(controlCalls).toEqual(["/model/fusion"])
    expect(firstHeaders["Copilot-Session-Token"]).toBe(
      "secondary-shared-fusion-token",
    )
    expect(secondHeaders["Copilot-Session-Token"]).toBe(
      "secondary-shared-fusion-token",
    )
  })

  test("a secondary account probes Auto for non-Responses endpoints", async () => {
    const TOKEN = "secondary-auto-copilot-token"
    discover = (path) =>
      path === "/auto" ?
        Response.json(autoSelection(MODEL, "secondary-auto-token"))
      : new Response("unused", { status: 404 })
    const headers: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }

    await attachAutoSessionToken(
      headers,
      MODEL,
      "/chat/completions",
      secondaryRuntime(TOKEN),
    )

    expect(headers["Copilot-Session-Token"]).toBe("secondary-auto-token")
    expect(controlCalls).toEqual(["/auto"])
  })

  test("a non-target Fusion selection falls back to Auto without changing the business request", async () => {
    const TOKEN = "secondary-target-fallback-auth"
    registerFusion()
    discover = (path) =>
      path === "/model/fusion" ?
        fusionResponse("model-b", "secondary-other-fusion")
      : Response.json(autoSelection(MODEL, "secondary-target-auto"))
    const headers = headersFor(TOKEN)
    const runtime = secondaryRuntime(TOKEN)
    await attachAutoSessionToken(headers, MODEL, "/responses", runtime)

    const response = await send(headers)

    expect(await response.json()).toEqual({ id: "ok" })
    expect(sentTokens()).toEqual(["secondary-target-auto"])
    expect(sent[0].payload).toEqual({
      model: MODEL,
      input: "keep the requested model",
    })
    expect(sent[0].headers.get("Authorization")).toBe(`Bearer ${TOKEN}`)
    expect(controlCalls).toEqual(["/model/fusion", "/auto"])
    expect(
      (
        await getAutoSessionForModel({
          model: "model-b",
          endpoint: "/responses",
          runtime,
          waitForDiscovery: false,
        })
      )?.sessionToken,
    ).toBe("secondary-other-fusion")
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test("a bounded miss sends full price while its un-aborted late probe remains reusable", async () => {
    const TOKEN = "secondary-bounded-late-auth"
    const runtime = secondaryRuntime(TOKEN)
    const released = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    let probeSignal: AbortSignal | null | undefined
    discover = (_path, init) => {
      probeSignal = init?.signal
      started.resolve()
      return released.promise
    }
    vi.useFakeTimers()
    try {
      const headers = headersFor(TOKEN)
      let attached = false
      const attachment = attachAutoSessionToken(
        headers,
        MODEL,
        "/responses",
        runtime,
      ).then(() => {
        attached = true
      })
      await started.promise
      vi.advanceTimersByTime(1_999)
      await Promise.resolve()
      expect(attached).toBe(false)
      vi.advanceTimersByTime(1)
      await attachment
      expect(attached).toBe(true)
      const response = await send(headers)
      expect(await response.json()).toEqual({ id: "ok" })
      expect(sentTokens()).toEqual([null])
      expect(probeSignal?.aborted).toBe(false)

      const laterHeaders = headersFor(TOKEN)
      const later = attachAutoSessionToken(
        laterHeaders,
        MODEL,
        "/responses",
        runtime,
      )
      released.resolve(fusionResponse(MODEL, "secondary-late-fusion"))
      await later
      expect(laterHeaders["Copilot-Session-Token"]).toBe(
        "secondary-late-fusion",
      )
      expect(headers["Copilot-Session-Token"]).toBeUndefined()
      const cachedHeaders = headersFor(TOKEN)
      await attachAutoSessionToken(cachedHeaders, MODEL, "/responses", runtime)
      expect(cachedHeaders["Copilot-Session-Token"]).toBe(
        "secondary-late-fusion",
      )
      expect(controlCalls).toEqual(["/model/fusion"])
    } finally {
      released.resolve(fusionResponse(MODEL, "secondary-late-fusion"))
      await attachAutoSessionToken(
        headersFor(TOKEN),
        MODEL,
        "/responses",
        runtime,
      )
      vi.advanceTimersByTime(3_600_000)
      await Promise.resolve()
      vi.useRealTimers()
    }
  })

  test.each(["/responses", "/chat/completions"])(
    "concurrent models and %s do not share target completion or miss cooldown",
    async (endpoint) => {
      const TOKEN = `secondary-concurrent-target-${endpoint}`
      const runtime = secondaryRuntime(TOKEN)
      const fusion = Promise.withResolvers<Response>()
      const auto = Promise.withResolvers<Response>()
      discover = (path) =>
        path === "/model/fusion" ? fusion.promise : auto.promise
      const firstHeaders = headersFor(TOKEN)
      const secondHeaders = headersFor(TOKEN)
      const missedHeaders = headersFor(TOKEN)
      const first = attachAutoSessionToken(
        firstHeaders,
        MODEL,
        "/responses",
        runtime,
      )
      const second = attachAutoSessionToken(
        secondHeaders,
        "model-b",
        endpoint,
        runtime,
      )
      const missed = attachAutoSessionToken(
        missedHeaders,
        MODEL,
        "/chat/completions",
        runtime,
      )
      fusion.resolve(fusionResponse(MODEL, "secondary-concurrent-fusion"))
      auto.resolve(
        Response.json(autoSelection("model-b", "secondary-concurrent-auto")),
      )
      await Promise.all([first, second, missed])

      expect(firstHeaders["Copilot-Session-Token"]).toBe(
        "secondary-concurrent-fusion",
      )
      expect(secondHeaders["Copilot-Session-Token"]).toBe(
        "secondary-concurrent-auto",
      )
      expect(missedHeaders["Copilot-Session-Token"]).toBeUndefined()
      const usableHeaders = headersFor(TOKEN)
      await attachAutoSessionToken(
        usableHeaders,
        "model-b",
        "/chat/completions",
        runtime,
      )
      expect(usableHeaders["Copilot-Session-Token"]).toBe(
        "secondary-concurrent-auto",
      )
      expect(
        controlCalls.filter((path) => path === "/model/fusion"),
      ).toHaveLength(1)
      expect(controlCalls.filter((path) => path === "/auto")).toHaveLength(1)
    },
  )

  test("concurrent account probes and rejection never share credentials or invalidation", async () => {
    const FIRST = "secondary-concurrent-first-auth"
    const SECOND = "secondary-concurrent-second-auth"
    registerFusion()
    const firstDiscovery = Promise.withResolvers<Response>()
    const secondDiscovery = Promise.withResolvers<Response>()
    discover = (_path, init) =>
      new Headers(init?.headers).get("authorization") === `Bearer ${FIRST}` ?
        firstDiscovery.promise
      : secondDiscovery.promise
    const firstHeaders = headersFor(FIRST)
    const secondHeaders = headersFor(SECOND)
    const first = attachAutoSessionToken(
      firstHeaders,
      MODEL,
      "/responses",
      secondaryRuntime(FIRST),
    )
    const second = attachAutoSessionToken(
      secondHeaders,
      MODEL,
      "/responses",
      secondaryRuntime(SECOND),
    )
    firstDiscovery.resolve(fusionResponse(MODEL, "secondary-first-fusion"))
    secondDiscovery.resolve(fusionResponse(MODEL, "secondary-second-fusion"))
    await Promise.all([first, second])
    generate = (request) =>
      (
        request.headers.get("Authorization") === `Bearer ${FIRST}`
        && request.headers.has("Copilot-Session-Token")
      ) ?
        new Response("token rejected", { status: 401 })
      : Response.json({ id: "account-success" })

    expect(await (await send(firstHeaders)).json()).toEqual({
      id: "account-success",
    })
    expect(await (await send(secondHeaders)).json()).toEqual({
      id: "account-success",
    })
    expect(sentTokens()).toEqual([
      "secondary-first-fusion",
      null,
      "secondary-second-fusion",
    ])
    const reused = headersFor(SECOND)
    await attachAutoSessionToken(
      reused,
      MODEL,
      "/responses",
      secondaryRuntime(SECOND),
    )
    expect(reused["Copilot-Session-Token"]).toBe("secondary-second-fusion")
    expect(controlAuth).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`])
    expect((await selectionFor())?.sessionToken).toBe("fusion-token")
  })

  test.each(["fusion", "auto"] as const)(
    "rotation during a secondary %s probe cannot commit into either wrong identity",
    async (source) => {
      const OLD = `secondary-rotation-${source}-old-auth`
      const NEW = `secondary-rotation-${source}-new-auth`
      const runtime = secondaryRuntime(OLD)
      const pending = Promise.withResolvers<Response>()
      const started = Promise.withResolvers<void>()
      discover = (path, init) => {
        const auth = new Headers(init?.headers).get("authorization")
        if (auth === `Bearer ${NEW}`)
          return fusionResponse(MODEL, "secondary-new-identity-session")
        if (source === "auto" && path === "/model/fusion")
          return fusionResponse("model-b", "secondary-old-other-model")
        started.resolve()
        return pending.promise
      }
      const oldHeaders = headersFor(OLD)
      const oldAttachment = attachAutoSessionToken(
        oldHeaders,
        MODEL,
        "/responses",
        runtime,
      )
      await started.promise
      runtime.copilotToken = NEW
      const newHeaders = headersFor(NEW)
      const newAttachment = attachAutoSessionToken(
        newHeaders,
        MODEL,
        "/responses",
        runtime,
      )
      pending.resolve(
        source === "fusion" ?
          fusionResponse(MODEL, "secondary-old-identity-session")
        : Response.json(autoSelection(MODEL, "secondary-old-identity-session")),
      )
      await Promise.all([oldAttachment, newAttachment])

      expect(oldHeaders["Copilot-Session-Token"]).toBeUndefined()
      expect(newHeaders["Copilot-Session-Token"]).toBe(
        "secondary-new-identity-session",
      )
      expect(
        await getAutoSessionForModel({
          model: MODEL,
          endpoint: "/responses",
          runtime: secondaryRuntime(OLD),
          waitForDiscovery: false,
        }),
      ).toBeUndefined()
      expect(
        (
          await getAutoSessionForModel({
            model: MODEL,
            endpoint: "/responses",
            runtime,
            waitForDiscovery: false,
          })
        )?.sessionToken,
      ).toBe("secondary-new-identity-session")
    },
  )

  test("secondary 401 and 400 rejection stays Fusion -> Auto -> full price and blocks rediscovery of rejected tokens", async () => {
    const TOKEN = "secondary-finite-chain-auth"
    const runtime = secondaryRuntime(TOKEN)
    discover = (path) =>
      path === "/model/fusion" ?
        fusionResponse(MODEL, "secondary-chain-fusion")
      : Response.json(autoSelection(MODEL, "secondary-chain-auto"))
    const headers = headersFor(TOKEN)
    await attachAutoSessionToken(headers, MODEL, "/responses", runtime)
    const autoHeaders = headersFor(TOKEN)
    await attachAutoSessionToken(
      autoHeaders,
      MODEL,
      "/chat/completions",
      runtime,
    )
    generate = () =>
      sent.length < 3 ?
        Response.json(
          { error: { message: "Invalid session token" } },
          { status: sent.length === 1 ? 401 : 400 },
        )
      : Response.json({ id: "secondary-chain-full-price" })

    const response = await send(headers)

    expect(await response.json()).toEqual({ id: "secondary-chain-full-price" })
    expect(sentTokens()).toEqual([
      "secondary-chain-fusion",
      "secondary-chain-auto",
      null,
    ])
    const afterRejection = headersFor(TOKEN)
    await attachAutoSessionToken(afterRejection, MODEL, "/responses", runtime)
    expect(afterRejection["Copilot-Session-Token"]).toBeUndefined()
    expect(await selectionFor()).toBeUndefined()
  })

  test("a rejected secondary token cannot be replayed under the other source", async () => {
    const TOKEN = "secondary-shared-source-token-auth"
    const runtime = secondaryRuntime(TOKEN)
    discover = (path) =>
      path === "/model/fusion" ?
        fusionResponse(MODEL, "secondary-same-session")
      : Response.json(autoSelection(MODEL, "secondary-same-session"))
    const headers = headersFor(TOKEN)
    await attachAutoSessionToken(headers, MODEL, "/responses", runtime)
    await attachAutoSessionToken(
      headersFor(TOKEN),
      MODEL,
      "/chat/completions",
      runtime,
    )
    generate = (request) =>
      request.headers.has("Copilot-Session-Token") ?
        new Response("token rejected", { status: 401 })
      : Response.json({ id: "same-token-full-price" })

    expect(await (await send(headers)).json()).toEqual({
      id: "same-token-full-price",
    })
    expect(sentTokens()).toEqual(["secondary-same-session", null])
  })

  test("expired secondary pairings and rejected-token barriers permit a fresh server-issued pairing", async () => {
    const TOKEN = "secondary-expiry-auth"
    let now = Date.now()
    spyOn(Date, "now").mockImplementation(() => now)
    const runtime = secondaryRuntime(TOKEN)
    let token = "secondary-expiring-session"
    discover = () => fusionResponse(MODEL, token, Math.floor(now / 1000) + 10)
    const headers = headersFor(TOKEN)
    await attachAutoSessionToken(headers, MODEL, "/responses", runtime)
    generate = (request) =>
      request.headers.has("Copilot-Session-Token") ?
        new Response("token rejected", { status: 401 })
      : Response.json({ id: "expiry-full-price" })

    expect(await (await send(headers)).json()).toEqual({
      id: "expiry-full-price",
    })
    now += 11_000
    const renewed = headersFor(TOKEN)
    await attachAutoSessionToken(renewed, MODEL, "/responses", runtime)
    expect(renewed["Copilot-Session-Token"]).toBe("secondary-expiring-session")
    now += 11_000
    token = "secondary-fresh-after-expiry"
    const expired = headersFor(TOKEN)
    await attachAutoSessionToken(expired, MODEL, "/responses", runtime)
    expect(expired["Copilot-Session-Token"]).toBe(
      "secondary-fresh-after-expiry",
    )
    expect(controlCalls).toEqual([
      "/model/fusion",
      "/model/fusion",
      "/model/fusion",
    ])
  })

  test("a secondary account pauses fusion after an unavailable signal and falls back to Auto", async () => {
    const TOKEN = "secondary-fallback-copilot-token"
    let autoModel = MODEL
    discover = (path) =>
      path === "/model/fusion" ?
        new Response("no fusion", { status: 404 })
      : Response.json(autoSelection(autoModel, "secondary-fallback-token"))

    const headers: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }
    await attachAutoSessionToken(
      headers,
      MODEL,
      "/responses",
      secondaryRuntime(TOKEN),
    )
    expect(headers["Copilot-Session-Token"]).toBe("secondary-fallback-token")
    expect(controlCalls).toEqual(["/model/fusion", "/auto"])

    autoModel = "model-b"
    const otherHeaders: Record<string, string> = {
      Authorization: `Bearer ${TOKEN}`,
    }
    await attachAutoSessionToken(
      otherHeaders,
      "model-b",
      "/responses",
      secondaryRuntime(TOKEN),
    )
    expect(otherHeaders["Copilot-Session-Token"]).toBe(
      "secondary-fallback-token",
    )
    expect(controlCalls).toEqual(["/model/fusion", "/auto", "/auto"])
  })
})

test("background refresh failure cannot terminate the full-price fallback", async () => {
  discover = () => Response.json(autoSelection())
  await refreshAutoSession()
  const headers = headersFor()
  await attachAutoSessionToken(headers, MODEL, "/responses")
  discover = () => Promise.reject(new Error(SENTINEL))
  generate = (request) =>
    request.headers.has("Copilot-Session-Token") ?
      new Response("token rejected", { status: 401 })
    : Response.json({ id: "full-price-after-refresh-failure" })

  try {
    const response = await send(headers)
    expect(await response.json()).toEqual({
      id: "full-price-after-refresh-failure",
    })
    expect(sentTokens()).toEqual(["auto-token", null])
  } finally {
    stopProbeScheduler()
    await whenProbeSchedulerIdle()
  }
})
