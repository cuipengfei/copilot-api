import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import * as config from "@copilot-api/runtime/config"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"

import { recordResponsesFirstToken } from "~/lib/http/first-token"
import {
  GatewayPlugins,
  type GatewayPluginEvents,
} from "~/lib/plugins/gateway-plugins"
import { requestContext, type RequestTiming } from "~/lib/http/request-context"
import {
  requestEventsMiddleware,
  startRequestTiming,
} from "~/lib/http/request-events"
import { writeSSEIfConnected } from "~/lib/http/sse"
import { state } from "@copilot-api/runtime/state"
import { openSqliteDatabase, type SqliteDatabase } from "~/lib/storage/sqlite"
import { initializeTokenUsageDb } from "~/lib/token-usage/db"
import {
  closeUsageStore,
  getTokenUsageDailySummary,
  getTokenUsageEventsPage,
  getTokenUsageSummary,
  recordTokenUsageEvent,
} from "~/lib/token-usage"
import { traceIdMiddleware } from "~/lib/http/trace"
import {
  handleMessagesWithSafeguards,
  safeguardsRouteDependencies,
} from "~/routes/messages/safeguards-route"

const previousDb = process.env.COPILOT_API_SQLITE_DB_PATH
let now = 100
let clock: ReturnType<typeof spyOn<typeof performance, "now">>
let directory: string | undefined
const plugins: Array<GatewayPlugins> = []

async function removeTestDirectory(path: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await rm(path, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 20,
      })
      return
    } catch (error) {
      lastError = error
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "EBUSY"
      ) {
        throw error
      }
      Bun.gc(true)
      await Bun.sleep(10)
    }
  }
  throw lastError
}

const events = () =>
  getTokenUsageEventsPage({ period: "today", page: 1, pageSize: 100 })
const summary = () => getTokenUsageSummary("today")
const usage = (output = 50, model = "test-model") =>
  recordTokenUsageEvent({
    source: "copilot",
    endpoint: "responses",
    model,
    input_tokens: 10,
    output_tokens: output,
  })
const first = () =>
  recordResponsesFirstToken({
    type: "response.reasoning_summary_part.added",
    item_id: "r",
    output_index: 0,
    summary_index: 0,
    sequence_number: 1,
    part: { type: "summary_text", text: "" },
  })

beforeEach(async () => {
  await closeUsageStore()
  process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
  now = 100
  clock = spyOn(performance, "now").mockImplementation(() => now)
})
afterEach(async () => {
  const directoryToRemove = directory
  directory = undefined
  clock.mockRestore()
  setSystemTime()
  await Promise.all(plugins.splice(0).map((plugin) => plugin.close()))
  await closeUsageStore()
  if (previousDb === undefined) delete process.env.COPILOT_API_SQLITE_DB_PATH
  else process.env.COPILOT_API_SQLITE_DB_PATH = previousDb
  if (directoryToRemove) await removeTestDirectory(directoryToRemove)
})

function app(plugin?: GatewayPlugins) {
  const server = new Hono()
  server.use(traceIdMiddleware)
  server.use(requestEventsMiddleware(plugin, 5000))
  return server
}

function completed(
  id: string,
  firstTokenMs: number | null,
  durationMs: number,
  output: number,
  model = "test-model",
  outcome: RequestTiming["outcome"] = "completed",
  safeguardDurationMs: number | null = null,
) {
  requestContext.run(
    {
      traceId: "reused-trace",
      startTime: Date.now(),
      userAgent: "test",
      sessionAffinity: "session",
      parentSessionId: undefined,
      requestTiming: Object.assign(startRequestTiming().timing, {
        id,
        firstTokenMs,
        durationMs,
        safeguardDurationMs,
        outcome,
      }),
    },
    () => usage(output, model),
  )
}

function createLegacyUpstreamRequestSchema(db: SqliteDatabase) {
  db.exec(`
    CREATE TABLE token_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at_ms INTEGER NOT NULL,
      created_at_utc TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      provider_name TEXT,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      total_cost_nanos INTEGER,
      api_key_cost_nanos INTEGER,
      request_id TEXT,
      upstream_request_id TEXT
    );
    CREATE UNIQUE INDEX idx_token_usage_events_upstream_request
    ON token_usage_events(source, provider_name, endpoint, upstream_request_id)
  `)
  const insert = db.prepare(`
    INSERT INTO token_usage_events (
      created_at_ms, created_at_utc, trace_id, source, endpoint, model,
      request_id, upstream_request_id, output_tokens, total_tokens,
      total_cost_nanos, api_key_cost_nanos
    ) VALUES (?, ?, 'legacy-trace', 'copilot', 'responses', 'legacy-model', ?, ?, ?, ?, ?, ?)
  `)
  for (const [index, upstreamId] of [
    "dup-req-1",
    "dup-req-1",
    "other-req-1",
  ].entries()) {
    const output = (index + 1) * 10
    insert.run(
      Date.now(),
      new Date().toISOString(),
      `historical-${index + 1}`,
      upstreamId,
      output,
      output + 5,
      output * 10,
      output * 7,
    )
  }
}

describe("stored User-Agent", () => {
  test.each([
    { name: "missing", value: undefined },
    { name: "empty", value: "" },
    { name: "short", value: "copilot-client/1.0" },
    { name: "63 chars", value: "a".repeat(63) },
    { name: "64 chars", value: "b".repeat(64) },
    { name: "65 chars", value: "c".repeat(65) },
    { name: "very long", value: "long-client/".repeat(1000) },
  ])(
    "stores at most 64 User-Agent characters: $name",
    async ({ value: userAgent }) => {
      const server = app()
      server.post("/v1/messages", (c) => {
        usage()
        return c.text("ok")
      })
      await (
        await server.request("/v1/messages", {
          method: "POST",
          headers: userAgent === undefined ? {} : { "user-agent": userAgent },
        })
      ).text()
      expect((await events()).items[0].user_agent).toBe(
        (userAgent ?? "").slice(0, 64),
      )
    },
  )

  test("captures User-Agent without request timing or plugins, and defaults to empty outside a request", async () => {
    const server = new Hono()
    server.use(traceIdMiddleware)
    server.post("/v1/embeddings", (c) => {
      usage(1, "no-timing")
      return c.text("ok")
    })
    const userAgent = "embedding-client/" + "z".repeat(100)
    await (
      await server.request("/v1/embeddings", {
        method: "POST",
        headers: { "user-agent": userAgent },
      })
    ).text()
    usage(1, "outside-request")
    const rows = (await events()).items
    expect(rows.find((row) => row.model === "no-timing")).toMatchObject({
      user_agent: userAgent.slice(0, 64),
      request_id: null,
    })
    expect(
      rows.find((row) => row.model === "outside-request")?.user_agent,
    ).toBe("")
  })
})

describe("persisted request timing", () => {
  test.each([
    { outcome: "completed", stream: false },
    { outcome: "error", stream: false },
    { outcome: "cancelled", stream: false },
    { outcome: "completed", stream: true },
  ] as const)(
    "stores the parent's safeguard wait separately from reviewer timing %j",
    async ({ outcome, stream }) => {
      const deadline = new AbortController()
      const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
        deadline.signal,
      )
      const settings = spyOn(config, "getConfig").mockReturnValue({
        claudeSafeguardsModel: "reviewer",
      })
      const tool = {
        type: "tool_use",
        id: "toolu_write",
        name: "Write",
        input: { file_path: "main.ts", content: "export {}" },
      }
      const verdict = { id: tool.id, outcome: "not_flagged" }
      const reviewer = spyOn(
        safeguardsRouteDependencies,
        "handleCompletionPayload",
      ).mockImplementation(() => {
        now = 300
        usage(3, "reviewer")
        now = 450
        if (outcome === "cancelled") deadline.abort()
        const response =
          outcome === "error" ?
            new Response(null, { status: 502 })
          : Response.json({
              content: [
                { type: "text", text: JSON.stringify({ verdicts: [verdict] }) },
              ],
            })
        return Promise.resolve(response)
      })
      try {
        const server = app()
        server.post("/v1/messages", (c) =>
          handleMessagesWithSafeguards(c, () => {
            if (stream) {
              now = 150
              first()
            }
            now = 200
            usage(50, "main")
            if (stream) {
              const frames = [
                { type: "content_block_start", index: 0, content_block: tool },
                { type: "content_block_stop", index: 0 },
                { type: "message_delta", delta: { stop_reason: "tool_use" } },
                { type: "message_stop" },
              ]
              return Promise.resolve(
                c.text(
                  frames
                    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
                    .join(""),
                  200,
                  { "content-type": "text/event-stream" },
                ),
              )
            }
            return Promise.resolve(
              c.json({ content: [tool], stop_reason: "tool_use" }),
            )
          }),
        )
        const response = await server.request("/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-beta": "dangerous-tool-use-2026-09-03",
            "user-agent": "claude-code-test",
            "x-claude-code-session-id": "conversation",
            "x-claude-code-agent-id": "agent",
          },
          body: JSON.stringify({
            model: "main",
            stream,
            messages: [{ role: "user", content: "Create main.ts" }],
            safeguards: [
              {
                type: "dangerous_tool_use",
                classifier_context: {
                  permission_mode: "auto",
                  live_cwd: "/work",
                  trusted_directories: ["/work"],
                },
              },
            ],
          }),
        })
        if (stream) expect(await response.text()).toContain("safeguard_results")
        else expect(await response.json()).toHaveProperty("safeguard_results")
        expect(reviewer).toHaveBeenCalledTimes(1)
        const { items } = await events()
        expect(items).toHaveLength(2)
        const main = items.find((event) => event.model === "main")
        const review = items.find((event) => event.model === "reviewer")
        expect(main).toMatchObject({
          duration_ms: 350,
          safeguard_duration_ms: 250,
          first_token_ms: stream ? 50 : null,
          output_tokens_per_second: stream ? 1000 : null,
          request_outcome: "completed",
          session_id: "conversation:agent",
          root_session_id: "conversation",
          user_agent: "claude-code-test",
        })
        expect(review).toMatchObject({
          duration_ms: 250,
          safeguard_duration_ms: null,
          first_token_ms: null,
          request_outcome: outcome,
          session_id: "conversation:agent:safeguards",
          root_session_id: "conversation",
          user_agent: "claude-code-test",
        })
        expect(review?.request_id).toBeString()
        expect(review?.request_id).not.toBe(main?.request_id)
      } finally {
        reviewer.mockRestore()
        settings.mockRestore()
        timeout.mockRestore()
      }
    },
  )

  test("ends an active safeguard wait on disconnect", () => {
    const { timing, finish } = startRequestTiming()
    now = 200
    const endReview = timing.startSafeguard()
    now = 450
    finish("cancelled")
    now = 700
    endReview()
    expect(timing).toMatchObject({
      durationMs: 350,
      safeguardDurationMs: 250,
      outcome: "cancelled",
    })
  })

  test.each([
    { type: "response.completed", named: true },
    { type: "response.failed", named: true },
    { type: "response.failed", named: false },
  ])("tracks actual Responses timing: %j", async ({ type, named }) => {
    const { createServer } = await import("~/server")
    const { responsesHandlerDependencies } =
      await import("~/routes/responses/handler")
    const original = { ...responsesHandlerDependencies }
    responsesHandlerDependencies.resolveMappedModelTargets = (model) => [model]
    responsesHandlerDependencies.findEndpointModel = (id) => ({
      id,
      name: id,
      object: "model",
      model_picker_enabled: true,
      preview: false,
      vendor: "test",
      version: "1",
      supported_endpoints: ["/responses"],
      capabilities: {
        family: "test",
        limits: {},
        object: "model_capabilities",
        supports: {},
        tokenizer: "test",
        type: "chat",
      },
    })
    let reads = 0
    responsesHandlerDependencies.createResponses = () =>
      Promise.resolve(
        (async function* () {
          await Promise.resolve()
          now = 300
          reads++
          yield {
            event: "response.output_item.added",
            data: JSON.stringify({
              type: "response.output_item.added",
              sequence_number: 1,
              output_index: 0,
              item: { type: "reasoning", id: "r", summary: [] },
            }),
          }
          now = 1300
          reads++
          yield {
            event: named ? type : undefined,
            data: JSON.stringify({
              type,
              sequence_number: 2,
              response: {
                id: "resp",
                object: "response",
                status: type === "response.failed" ? "failed" : "completed",
                model: "test-model",
                output: [],
                usage: {
                  input_tokens: 10,
                  output_tokens: 50,
                  total_tokens: 60,
                },
              },
            }),
          }
        })(),
      )
    try {
      const response = await createServer({
        port: 5000,
        getApiKeys: () => [],
      }).request("/v1/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "test-model",
          input: "hello",
          stream: true,
        }),
      })
      const text = await response.text()
      expect(text).toContain('"type":"reasoning"')
      expect(text).toContain(`"type":"${type}"`)
      expect(text.includes(`event: ${type}`)).toBe(named)
      expect(reads).toBe(2)
      expect((await events()).items[0]).toMatchObject({
        first_token_ms: 200,
        duration_ms: 1200,
        request_outcome: type === "response.failed" ? "error" : "completed",
        output_tokens_per_second: type === "response.failed" ? null : 50,
        output_tokens: 50,
      })
    } finally {
      Object.assign(responsesHandlerDependencies, original)
    }
  })

  test.each([false, true])(
    "records thinking TTFT and completes early usage with plugins=%s",
    async (enabled) => {
      const plugin = enabled ? new GatewayPlugins(5000) : undefined
      const ends: Array<{
        id: string
        durationMs: number
        firstTokenMs: number | null
      }> = []
      if (plugin) {
        plugins.push(plugin)
        await plugin.register("test", ({ on }) => {
          on("request.end", (event) => {
            ends.push(event)
          })
        })
      }
      const server = app(plugin)
      server.post("/v1/responses", (c) => {
        expect(requestContext.getStore()?.pluginRequest !== undefined).toBe(
          enabled,
        )
        now = 300
        first()
        now = 400
        first()
        usage()
        return c.text("data: thinking\n\n", 200, {
          "content-type": "text/event-stream",
        })
      })
      const response = await server.request("/v1/responses", { method: "POST" })
      expect((await events()).items[0]).toMatchObject({
        first_token_ms: 200,
        duration_ms: null,
        output_tokens_per_second: null,
      })
      now = 1300
      expect(await response.text()).toBe("data: thinking\n\n")
      const row = (await events()).items[0]
      expect(row).toMatchObject({
        first_token_ms: 200,
        duration_ms: 1200,
        request_outcome: "completed",
        output_tokens_per_second: 50,
        output_tokens: 50,
        session_id: "",
      })
      expect(row.request_id).toBeString()
      if (plugin) {
        await plugin.flush()
        expect(ends).toHaveLength(1)
        expect(ends[0]).toMatchObject({
          id: row.request_id,
          firstTokenMs: 200,
          durationMs: 1200,
        })
      }
    },
  )

  describe.each([false, true])("SSE outcomes with plugins=%s", (enabled) => {
    const ends: Array<GatewayPluginEvents["request.end"]> = []
    async function observedApp() {
      ends.length = 0
      const plugin = enabled ? new GatewayPlugins(5000) : undefined
      if (plugin) {
        plugins.push(plugin)
        await plugin.register("test", ({ on }) => {
          on("request.end", (end) => {
            ends.push(end)
          })
        })
      }
      return { server: app(plugin), plugin }
    }

    test.each([
      { event: "error", parsedType: undefined, outcome: "error" },
      { event: "response.failed", parsedType: undefined, outcome: "error" },
      { event: undefined, parsedType: "error", outcome: "error" },
      { event: undefined, parsedType: "response.failed", outcome: "error" },
      {
        event: "error",
        parsedType: "message_stop",
        outcome: "error",
      },
      {
        event: "response.failed",
        parsedType: "response.completed",
        outcome: "error",
      },
      {
        event: "response.completed",
        parsedType: undefined,
        outcome: "completed",
      },
      {
        event: undefined,
        parsedType: "response.incomplete",
        outcome: "completed",
      },
    ])(
      "records protocol outcome after HTTP 200: %j",
      async ({ event, parsedType, outcome }) => {
        const { server, plugin } = await observedApp()
        const data = JSON.stringify({ type: parsedType ?? event })
        server.post("/v1/responses", (c) =>
          streamSSE(c, async (stream) => {
            now = 300
            first()
            usage()
            now = 1300
            await writeSSEIfConnected(stream, { event, data }, parsedType)
          }),
        )
        const response = await server.request("/v1/responses", {
          method: "POST",
        })
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(
          `${event ? `event: ${event}\n` : ""}data: ${data}\n\n`,
        )
        expect((await events()).items[0]).toMatchObject({
          request_outcome: outcome,
          first_token_ms: 200,
          duration_ms: 1200,
          output_tokens: 50,
          output_tokens_per_second: outcome === "error" ? null : 50,
        })
        if (plugin) {
          await plugin.flush()
          expect(ends).toHaveLength(1)
          expect(ends[0]).toMatchObject({ status: 200, outcome })
        }
      },
    )

    test("keeps cancellation after a protocol error and reports the end once", async () => {
      const { server, plugin } = await observedApp()
      const aborter = new AbortController()
      let release = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      server.post("/v1/responses", (c) =>
        streamSSE(c, async (stream) => {
          now = 300
          first()
          usage()
          await writeSSEIfConnected(stream, { event: "error", data: "{}" })
          await gate
        }),
      )
      const response = await server.request("/v1/responses", {
        method: "POST",
        signal: aborter.signal,
      })
      const reader = response.body!.getReader()
      try {
        await reader.read()
        now = 1300
        aborter.abort()
        release()
        while (!(await reader.read()).done) {
          /* drain */
        }
        expect((await events()).items[0]).toMatchObject({
          request_outcome: "cancelled",
          output_tokens: 50,
          output_tokens_per_second: null,
        })
        if (plugin) {
          await plugin.flush()
          expect(ends).toHaveLength(1)
          expect(ends[0].outcome).toBe("cancelled")
        }
      } finally {
        release()
        reader.releaseLock()
      }
    })
  })

  test("late usage carries finished timing and repeated trace IDs do not join unrelated requests", async () => {
    const server = app()
    let late = () => {}
    server.post("/v1/responses", (c) => {
      now += 200
      first()
      const context = requestContext.getStore()!
      late = () => requestContext.run(context, () => usage())
      return c.text("ok")
    })
    const ids: Array<string | null> = []
    for (let i = 0; i < 2; i++) {
      now = 100
      const response = await server.request("/v1/responses", {
        method: "POST",
        headers: { "x-client-request-id": "reused-trace" },
      })
      now = 1300
      await response.text()
      late()
      ids.push((await events()).items[0].request_id)
    }
    expect(new Set(ids).size).toBe(2)
    expect((await summary()).byModel[0]).toMatchObject({
      average_first_token_ms: 200,
      output_tokens_per_second: 50,
      request_count: 2,
    })
  })

  test.each(["cancel", "abort", "error"] as const)(
    "preserves partial usage but omits speed on %s",
    async (mode) => {
      const server = app()
      const aborter = new AbortController()
      server.post("/v1/responses", () => {
        now = 300
        first()
        usage()
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1]))
            },
            pull() {
              if (mode === "error") throw new Error("upstream failed")
            },
          }),
        )
      })
      const response = await server.request("/v1/responses", {
        method: "POST",
        signal: aborter.signal,
      })
      now = 1300
      if (mode === "error") {
        const error: unknown = await response.text().then(
          () => null,
          (error: unknown) => error,
        )
        expect(String(error)).toContain("upstream failed")
      } else {
        if (mode === "abort") aborter.abort()
        await response.body!.cancel()
      }
      expect((await events()).items[0]).toMatchObject({
        request_outcome: mode === "error" ? "error" : "cancelled",
        first_token_ms: 200,
        output_tokens_per_second: null,
        output_tokens: 50,
      })
      expect((await summary()).byModel[0]).toMatchObject({
        average_first_token_ms: null,
        output_tokens_per_second: null,
      })
    },
  )

  test("non-streaming and legacy usage keep missing TTFT null, without losing tokens", async () => {
    usage()
    const server = app()
    server.post("/v1/messages", (c) => {
      usage()
      return c.json({ content: "ok" })
    })
    now = 100
    const response = await server.request("/v1/messages", { method: "POST" })
    now = 900
    await response.text()
    const rows = (await events()).items
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      first_token_ms: null,
      duration_ms: 800,
      output_tokens_per_second: null,
    })
    expect(rows[1]).toMatchObject({
      request_id: null,
      first_token_ms: null,
      duration_ms: null,
      output_tokens_per_second: null,
    })
    expect((await summary()).totals.output_tokens).toBe(100)
  })

  test("does not create a database for requests without usage", async () => {
    directory = await mkdtemp(join(tmpdir(), "usage-timing-"))
    const path = join(directory, "unused.sqlite")
    process.env.COPILOT_API_SQLITE_DB_PATH = path
    const server = app()
    server.post("/v1/messages", (c) => {
      first()
      recordTokenUsageEvent({
        source: "copilot",
        endpoint: "messages",
        model: "empty",
        input_tokens: 0,
        output_tokens: 0,
      })
      return c.text("ok")
    })
    await (await server.request("/v1/messages", { method: "POST" })).text()
    expect(await Bun.file(path).exists()).toBe(false)
  })

  test("untracked routes and methods do not acquire timing state", async () => {
    const server = app()
    server.all("*", (c) =>
      c.json({ timed: !!requestContext.getStore()?.requestTiming }),
    )
    for (const [path, method] of [
      ["/models", "GET"],
      ["/v1/responses", "GET"],
      ["/v1/messages/count_tokens", "POST"],
    ]) {
      expect(await (await server.request(path, { method })).json()).toEqual({
        timed: false,
      })
    }
  })

  test("migrates duplicate NULL-provider upstream IDs without losing historical accounting", async () => {
    const db = await openSqliteDatabase(":memory:")
    try {
      createLegacyUpstreamRequestSchema(db)
      const history = db
        .prepare("SELECT * FROM token_usage_events ORDER BY id")
        .all()
      expect(() => initializeTokenUsageDb(db)).not.toThrow()
      expect(
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE name = 'idx_token_usage_events_upstream_request'",
          )
          .get()?.sql,
      ).toContain("COALESCE")
      const rows = db
        .prepare("SELECT * FROM token_usage_events ORDER BY id")
        .all()
      expect(rows).toHaveLength(3)
      for (const [index, row] of rows.entries()) {
        expect(row).toMatchObject({
          ...history[index],
          upstream_request_id:
            index === 1 ? null : history[index].upstream_request_id,
        })
      }
      expect(rows.map((row) => row.upstream_request_id)).toEqual([
        "dup-req-1",
        null,
        "other-req-1",
      ])
      const duplicate = db
        .prepare(
          `
        INSERT INTO token_usage_events (
          created_at_ms, created_at_utc, trace_id, source, endpoint, model,
          upstream_request_id, output_tokens, total_tokens, total_cost_nanos,
          api_key_cost_nanos
        ) VALUES (?, ?, 'future-trace', 'copilot', 'responses', 'legacy-model',
          'dup-req-1', 999, 999, 999, 999)
        ON CONFLICT DO NOTHING
      `,
        )
        .run(Date.now(), new Date().toISOString())
      expect(Number(duplicate.changes)).toBe(0)
      expect(
        db
          .prepare(
            `
          SELECT COUNT(*) AS count, SUM(output_tokens) AS output,
            SUM(total_tokens) AS tokens, SUM(total_cost_nanos) AS cost,
            SUM(api_key_cost_nanos) AS quota
          FROM token_usage_events
        `,
          )
          .get(),
      ).toEqual({ count: 3, output: 60, tokens: 75, cost: 600, quota: 420 })
      initializeTokenUsageDb(db)
      expect(
        db
          .prepare(
            "SELECT upstream_request_id FROM token_usage_events ORDER BY id",
          )
          .all(),
      ).toEqual(
        rows.map((row) => ({ upstream_request_id: row.upstream_request_id })),
      )
    } finally {
      db.close?.()
    }
  })

  test("rolls back upstream index replacement and duplicate edits when migration fails", async () => {
    const db = await openSqliteDatabase(":memory:")
    try {
      createLegacyUpstreamRequestSchema(db)
      const previousIndex = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'idx_token_usage_events_upstream_request'",
        )
        .get()?.sql
      const history = db
        .prepare("SELECT * FROM token_usage_events ORDER BY id")
        .all()
      const failure = new Error("Injected upstream index creation failure")
      const failingDb: SqliteDatabase = {
        exec: (sql) => {
          if (
            sql.includes(
              "CREATE UNIQUE INDEX idx_token_usage_events_upstream_request",
            )
          ) {
            throw failure
          }
          db.exec(sql)
        },
        prepare: <Row>(sql: string) => db.prepare<Row>(sql),
      }
      expect(() => initializeTokenUsageDb(failingDb)).toThrow(failure)
      expect(
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE name = 'idx_token_usage_events_upstream_request'",
          )
          .get()?.sql,
      ).toBe(previousIndex)
      expect(previousIndex).not.toContain("COALESCE")
      const rows = db
        .prepare("SELECT * FROM token_usage_events ORDER BY id")
        .all()
      expect(rows).toHaveLength(3)
      for (const [index, row] of rows.entries())
        expect(row).toMatchObject(history[index])
      expect(rows.map((row) => row.upstream_request_id)).toEqual([
        "dup-req-1",
        "dup-req-1",
        "other-req-1",
      ])
      initializeTokenUsageDb(db)
      expect(
        db
          .prepare(
            "SELECT upstream_request_id FROM token_usage_events ORDER BY id",
          )
          .all(),
      ).toEqual([
        { upstream_request_id: "dup-req-1" },
        { upstream_request_id: null },
        { upstream_request_id: "other-req-1" },
      ])
    } finally {
      db.close?.()
    }
  })

  test("migrates the previous SQLite schema without rewriting historical token/session accounting", async () => {
    directory = await mkdtemp(join(tmpdir(), "usage-migration-"))
    const path = join(directory, "old.sqlite")
    const db = await openSqliteDatabase(path)
    db.exec(`CREATE TABLE token_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at_ms INTEGER NOT NULL, created_at_utc TEXT NOT NULL,
      trace_id TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, endpoint TEXT NOT NULL,
      provider_name TEXT, model TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0
    )`)
    db.prepare(
      "INSERT INTO token_usage_events (created_at_ms,created_at_utc,trace_id,session_id,source,endpoint,model,output_tokens) VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      Date.now(),
      new Date().toISOString(),
      "old-trace",
      "old-session",
      "copilot",
      "responses",
      "old-model",
      99,
    )
    db.close?.()
    process.env.COPILOT_API_SQLITE_DB_PATH = path
    const row = (await events()).items[0]
    expect(row).toMatchObject({
      trace_id: "old-trace",
      session_id: "old-session",
      user_agent: "",
      output_tokens: 99,
      request_id: null,
      first_token_ms: null,
      duration_ms: null,
      safeguard_duration_ms: null,
      output_tokens_per_second: null,
    })
    completed("new", 100, 1100, 50)
    expect((await events()).total).toBe(2)
    const migrated = await openSqliteDatabase(path)
    expect(
      migrated
        .prepare(
          "SELECT name FROM sqlite_master WHERE name = 'idx_token_usage_events_request_id'",
        )
        .get(),
    ).toBeDefined()
    expect(
      migrated
        .prepare(
          "SELECT name FROM sqlite_master WHERE name = 'idx_token_usage_events_upstream_request'",
        )
        .get(),
    ).toBeDefined()
    migrated.close?.()
    for (let index = 0; index < 2; index++) {
      recordTokenUsageEvent({
        source: "provider",
        providerName: "xai",
        endpoint: "videos_generations",
        model: "grok-imagine-video-1.5",
        cost: 1.13,
        upstreamRequestId: "migrated-video-job",
      })
    }
    expect((await events()).total).toBe(3)
    expect((await summary()).totals.costs).toContainEqual({
      amount: 1.13,
      currency: "USD",
      total_cost_nanos: 1_130_000_000,
    })
  })
})

describe("Codex Fast usage recording", () => {
  test.each(["json", "stream", "interrupted", "first-error"] as const)(
    "records usage and session for a %s Fast response",
    async (mode) => {
      const {
        handleProviderResponsesForProvider,
        providerResponsesHandlerDependencies,
      } = await import("~/routes/provider/responses/handler")
      const { codexResponsesDependencies } =
        await import("~/services/codex/create-responses")
      const originalState = { ...state }
      const plan = Promise.withResolvers<Response>()
      const stream = mode !== "json"
      const tier = stream ? "priority" : "fast"
      const accountId = `codex-fast-${mode}`
      state.codexAccountId = accountId
      state.codexAccessToken = "fast-test-token"
      const resolver = spyOn(
        providerResponsesHandlerDependencies,
        "resolveProviderConfig",
      ).mockResolvedValue({
        name: "codex",
        type: "openai-responses",
        authType: "oauth2",
        apiKey: "fast-test-token",
        baseUrl: "https://codex.example/backend-api",
        models: { "gpt-6.2-sol": { pricing: { input: 1, output: 2 } } },
      })
      const transport = spyOn(
        codexResponsesDependencies,
        "isResponsesApiWebSocketEnabled",
      ).mockReturnValue(false)
      const result = {
        id: "resp-fast",
        service_tier: "default",
        status: "completed",
        usage: { input_tokens: 100, output_tokens: 20, cost: 0 },
      }
      const event =
        mode === "first-error" ?
          { type: "error", status_code: 429, message: "Codex quota exceeded" }
        : mode === "interrupted" ?
          { type: "response.created", response: { id: result.id } }
        : { type: "response.completed", response: result }
      const fetcher = spyOn(globalThis, "fetch")
        .mockReturnValueOnce(plan.promise)
        .mockResolvedValueOnce(
          stream ?
            new Response(`data: ${JSON.stringify(event)}\n\n`, {
              headers: { "content-type": "text/event-stream" },
            })
          : Response.json(result),
        )

      try {
        const rootSessionId = "codex-fast-root-session"
        const sessions: Array<string | null> = []
        const ends: Array<GatewayPluginEvents["request.end"]> = []
        const plugin = new GatewayPlugins(5000)
        plugins.push(plugin)
        await plugin.register("codex-fast", ({ on }) => {
          on("request.session", (event) => {
            sessions.push(event.sessionId)
          })
          on("request.end", (event) => {
            ends.push(event)
          })
        })
        const server = app(plugin)
        server.post("/codex/v1/responses", (c) =>
          handleProviderResponsesForProvider(c, {
            provider: "codex",
            payload: { model: "gpt-6.2-sol", service_tier: tier, stream },
          }),
        )
        if (!stream) plan.resolve(Response.json({ plan_type: "ent26" }))
        const response = await server.request("/codex/v1/responses", {
          method: "POST",
          headers: { "session-id": rootSessionId },
        })
        if (mode === "stream") {
          await plugin.flush()
          expect(sessions).toEqual([rootSessionId])
          state.codexAccountId = "switched-account"
          plan.resolve(Response.json({ plan_type: "ent26" }))
        }
        expect(response.status).toBe(mode === "first-error" ? 429 : 200)
        const responseText = response.text()
        const body =
          mode === "interrupted" ?
            await Promise.race([responseText, Bun.sleep(500).then(() => "")])
          : await responseText
        if (mode === "interrupted") expect(body).toContain("response.failed")
        else if (mode === "first-error")
          expect(body).toContain("Codex quota exceeded")
        else expect(body).toContain("resp-fast")

        await plugin.flush()
        expect(sessions).toEqual([rootSessionId])
        const failed = mode === "first-error" || mode === "interrupted"
        expect(ends[0]).toMatchObject({
          sessionId: rootSessionId,
          outcome: failed ? "error" : "completed",
        })
        expect(fetcher).toHaveBeenCalledTimes(2)
        const [url, init] = fetcher.mock.calls[1]
        expect(url).toBe("https://codex.example/backend-api/codex/responses")
        expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(
          accountId,
        )
        expect(init?.body).toContain(`"service_tier":"${tier}"`)
        const { items } = await events()
        if (failed) expect(items).toHaveLength(0)
        else
          expect(items[0]).toMatchObject({
            provider_name: "codex",
            request_outcome: "completed",
            cost: { total_cost_nanos: 140_000 },
          })
      } finally {
        plan.resolve(Response.json({ plan_type: "ent26" }))
        resolver.mockRestore()
        transport.mockRestore()
        fetcher.mockRestore()
        Object.assign(state, {
          codexAccessToken: originalState.codexAccessToken,
          codexAccountId: originalState.codexAccountId,
        })
      }
    },
  )
})

describe("model timing aggregation", () => {
  test("deducts review time once per request and excludes nonpositive generation time", async () => {
    completed("plain", 100, 1100, 100)
    completed("single", 100, 4100, 60, "test-model", "completed", 2000)
    completed("split", 100, 1600, 20, "test-model", "completed", 500)
    completed("split", 100, 1600, 40, "test-model", "completed", 500)
    completed("zero", 100, 1100, 1000, "test-model", "completed", 1000)
    completed("negative", 100, 1100, 1000, "test-model", "completed", 1001)
    const rows = (await events()).items
    expect(rows.find((row) => row.request_id === "single")).toMatchObject({
      duration_ms: 4100,
      safeguard_duration_ms: 2000,
      output_tokens_per_second: 30,
    })
    expect(
      rows.filter((row) => row.output_tokens_per_second !== null),
    ).toHaveLength(2)
    const expected = {
      average_first_token_ms: 100,
      output_tokens_per_second: 55, // (100 + 60 + 20 + 40) / (1 + 2 + 1)
      output_tokens: 2220,
    }
    expect((await summary()).byModel[0]).toMatchObject(expected)
    const daily = await getTokenUsageDailySummary("today")
    expect(daily.byModel[0]).toMatchObject(expected)
    expect(daily.days[0].byModel[0]).toMatchObject(expected)
  })

  test("period and daily buckets exclude partial cross-boundary usage without changing token totals", async () => {
    setSystemTime(new Date(2026, 9, 24, 23, 59, 59))
    completed("cross-day", 100, 1100, 20)
    setSystemTime(new Date(2026, 9, 25, 0, 1))
    completed("cross-day", 100, 1100, 30)
    completed("today", 200, 1200, 50)
    expect((await summary()).byModel[0]).toMatchObject({
      output_tokens: 80,
      average_first_token_ms: 200,
      output_tokens_per_second: 50,
    })
    const daily = await getTokenUsageDailySummary("last_7_days")
    expect(daily.byModel[0]).toMatchObject({
      output_tokens: 100,
      average_first_token_ms: 150,
      output_tokens_per_second: 50,
    })
    const nonempty = daily.days.filter((day) => day.byModel.length > 0)
    expect(nonempty).toHaveLength(2)
    expect(nonempty[0].byModel[0].average_first_token_ms).toBeNull()
    expect(nonempty[1].byModel[0]).toMatchObject({
      average_first_token_ms: 200,
      output_tokens_per_second: 50,
    })
  })

  test("weights speed by generation duration, excludes missing timing and deduplicates same-model usage", async () => {
    completed("fast", 100, 1100, 100)
    completed("slow", 300, 3300, 30)
    completed("split", 200, 1200, 20)
    completed("split", 200, 1200, 30)
    completed("legacy", null, 5000, 9000)
    completed("cancelled", 100, 1100, 1000, "test-model", "cancelled")
    const model = (await summary()).byModel[0]
    expect(model.average_first_token_ms).toBe(200)
    expect(model.output_tokens_per_second).toBe(36) // (100 + 30 + 50) / (1 + 3 + 1)
    expect(model.output_tokens).toBe(10180)
    const split = (await events()).items.filter(
      (row) => row.request_id === "split",
    )
    expect(split).toHaveLength(2)
    expect(split.every((row) => row.output_tokens_per_second === null)).toBe(
      true,
    )
    const daily = await getTokenUsageDailySummary("today")
    expect(daily.byModel[0].output_tokens_per_second).toBe(36)
    expect(daily.days[0].byModel[0].average_first_token_ms).toBe(200)
    expect(daily.days[0].byModel[0].output_tokens_per_second).toBe(36)
  })

  test("mixed-model calls keep token totals but do not attribute shared timing to individual models", async () => {
    completed("multi", 100, 1100, 50, "model-a")
    completed("multi", 100, 1100, 50, "model-b")
    const models = (await summary()).byModel
    expect(models).toHaveLength(2)
    for (const model of models)
      expect(model).toMatchObject({
        output_tokens: 50,
        average_first_token_ms: null,
        output_tokens_per_second: null,
      })
  })

  test.each<[number | null, number, number, number | null, number | null]>([
    [null, 1000, 50, null, null],
    [-1, 1000, 50, null, null],
    [100, 50, 50, null, null],
    [100, 100, 50, 100, null],
    [100, 1100, 0, 100, null],
    [0, 1000, 50, 0, 50],
  ])(
    "handles TTFT=%s duration=%s output=%s",
    async (ttft, duration, output, average, speed) => {
      completed("edge", ttft, duration, output)
      expect((await summary()).byModel[0]).toMatchObject({
        average_first_token_ms: average,
        output_tokens_per_second: speed,
      })
      expect((await events()).items[0].output_tokens_per_second).toBe(speed)
    },
  )

  test("Codex delayed planType resolution outside requestContext preserves trace, apiKey, root session, upstreamCredential and real cost", async () => {
    const { codexResponsesDependencies } =
      await import("~/services/codex/create-responses")
    const {
      handleProviderResponsesForProvider,
      providerResponsesHandlerDependencies,
    } = await import("~/routes/provider/responses/handler")
    const { tokenUsageRoute } = await import("~/routes/token-usage/route")

    const originalFetch = globalThis.fetch
    const originalResolveProvider =
      providerResponsesHandlerDependencies.resolveProviderConfig
    const originalWsEnabled =
      codexResponsesDependencies.isResponsesApiWebSocketEnabled
    const originalCodexToken = state.codexAccessToken
    const originalCodexAccountId = state.codexAccountId

    let resolvePlanFetch!: (response: Response) => void
    const delayedPlanResponse = new Promise<Response>((resolve) => {
      resolvePlanFetch = resolve
    })
    let planFetchStarted!: () => void
    const planFetchStartedPromise = new Promise<void>((resolve) => {
      planFetchStarted = resolve
    })
    let enqueueCompleted!: () => void
    const completedGate = new Promise<void>((resolve) => {
      enqueueCompleted = resolve
    })

    const uniqueAccountId = `codex-acct-delayed-${Date.now()}`
    state.codexAccessToken = `codex-token-delayed-${Date.now()}`
    state.codexAccountId = uniqueAccountId
    codexResponsesDependencies.isResponsesApiWebSocketEnabled = () => false
    providerResponsesHandlerDependencies.resolveProviderConfig = () =>
      Promise.resolve({
        apiKey: "",
        authType: "oauth2",
        baseUrl: "https://codex.example",
        models: {
          "gpt-5.4": {
            pricing: { input: 2, output: 10 },
          },
        },
        name: "codex",
        type: "openai-responses",
      })

    const encoder = new TextEncoder()
    const fetchMock = mock((input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input
        : input instanceof URL ? input.toString()
        : input.url
      if (url.includes("/wham/usage")) {
        planFetchStarted()
        return delayedPlanResponse
      }
      const sseBody = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: response.created\ndata: ${JSON.stringify({
                type: "response.created",
                sequence_number: 0,
                response: {
                  id: "resp-codex-delayed",
                  object: "response",
                  created_at: 0,
                  model: "gpt-5.4",
                  output: [],
                  output_text: "",
                  status: "in_progress",
                  error: null,
                  incomplete_details: null,
                  instructions: null,
                  metadata: null,
                  parallel_tool_calls: false,
                  temperature: null,
                  tool_choice: "auto",
                  tools: [],
                  top_p: null,
                  usage: null,
                },
              })}\n\n`,
            ),
          )
          await completedGate
          controller.enqueue(
            encoder.encode(
              `event: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp-codex-delayed",
                  object: "response",
                  created_at: 0,
                  model: "gpt-5.4",
                  output: [],
                  output_text: "",
                  status: "completed",
                  error: null,
                  incomplete_details: null,
                  instructions: null,
                  metadata: null,
                  parallel_tool_calls: false,
                  temperature: null,
                  tool_choice: "auto",
                  tools: [],
                  top_p: null,
                  usage: {
                    input_tokens: 1000,
                    output_tokens: 500,
                    total_tokens: 1500,
                  },
                },
              })}\n\n`,
            ),
          )
          controller.close()
        },
      })
      return Promise.resolve(
        new Response(sseBody, {
          headers: { "content-type": "text/event-stream" },
        }),
      )
    })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch

    try {
      const routeApp = new Hono()
      routeApp.post("/codex/v1/responses", (c) =>
        requestContext.run(
          {
            traceId: "trace-codex-delayed",
            startTime: Date.now(),
            userAgent: "codex-cli/1.0",
            rootSessionId: "root-session-codex",
            sessionAffinity: undefined,
            parentSessionId: undefined,
            apiKey: {
              id: "key-codex",
              name: "Codex Key",
              key: "sk-codex",
            },
          },
          () =>
            handleProviderResponsesForProvider(c, {
              payload: {
                model: "gpt-5.4",
                input: "hello",
                service_tier: "fast",
                stream: true,
              },
              provider: "codex",
            }),
        ),
      )

      const response = await routeApp.request("/codex/v1/responses", {
        method: "POST",
      })
      expect(response.status).toBe(200)
      expect(requestContext.getStore()).toBeUndefined()

      await planFetchStartedPromise
      const bodyPromise = response.text()
      enqueueCompleted()
      await Promise.resolve()
      resolvePlanFetch(
        new Response(JSON.stringify({ plan_type: "ent26" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      const bodyText = await bodyPromise
      expect(bodyText).toContain("response.completed")

      const adminApp = new Hono()
      adminApp.route("/admin/token-usage", tokenUsageRoute)
      const adminRes = await adminApp.request(
        "/admin/token-usage/events?period=today&page=1&page_size=20",
      )
      expect(adminRes.status).toBe(200)
      const adminPage = (await adminRes.json()) as {
        items: Array<Record<string, unknown>>
      }
      const recorded = adminPage.items.find(
        (item) => item.trace_id === "trace-codex-delayed",
      )
      expect(recorded).toMatchObject({
        trace_id: "trace-codex-delayed",
        api_key_id: "key-codex",
        api_key_name: "Codex Key",
        session_id: "root-session-codex",
        upstream_credential: uniqueAccountId,
        provider_name: "codex",
        model: "gpt-5.4",
        input_tokens: 1000,
        output_tokens: 500,
        cost: {
          currency: "USD",
          source: "config",
          total_cost_nanos: 7_000_000,
        },
      })
    } finally {
      ;(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch
      providerResponsesHandlerDependencies.resolveProviderConfig =
        originalResolveProvider
      codexResponsesDependencies.isResponsesApiWebSocketEnabled =
        originalWsEnabled
      state.codexAccessToken = originalCodexToken
      state.codexAccountId = originalCodexAccountId
    }
  })
})
