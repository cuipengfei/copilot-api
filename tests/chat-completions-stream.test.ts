import { describe, expect, test } from "bun:test"
import type { ServerSentEventMessage } from "fetch-event-stream"

import { guardChatCompletionsStream } from "~/lib/http/chat-completions-stream"
import type { ChatCompletionChunk } from "~/lib/types/chat-completions"
import { createAbortError } from "./fixtures/error-body-response"
import { delay, withBoundedTimeout } from "./fixtures/stream-lifecycle"

const collect = async (
  chunks: ReadonlyArray<ServerSentEventMessage>,
  failure?: Error,
): Promise<Array<ServerSentEventMessage>> => {
  async function* source() {
    for (const chunk of chunks) {
      await Promise.resolve()
      yield chunk
    }
    if (failure) throw failure
  }

  const result: Array<ServerSentEventMessage> = []
  for await (const { message } of guardChatCompletionsStream(source())) {
    result.push(message)
  }
  return result
}

describe("native chat completion stream completion checks", () => {
  test("retains the original failed event for logging while draining usage without exposing it to clients", async () => {
    const failed = {
      id: "chatcmpl-failed",
      choices: [{ index: 0, delta: {}, finish_reason: "error" }],
      copilot_errors: [
        {
          code: "generation_failed",
          provider_detail: { reason: "invalid_tool_arguments" },
        },
      ],
    }
    const usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
    let drained = false
    async function* source() {
      await Promise.resolve()
      yield {
        id: "failed-event",
        event: "message",
        data: JSON.stringify(failed),
      }
      yield { data: JSON.stringify({ id: failed.id, choices: [], usage }) }
      yield { data: "[DONE]" }
      drained = true
    }
    const result = []
    for await (const event of guardChatCompletionsStream(source()))
      result.push(event)
    const error = result.find((event) => event.failure)
    expect(error?.upstreamError).toEqual({
      id: "failed-event",
      event: "message",
      data: failed,
    })
    expect(error?.message.event).toBe("error")
    expect(error?.message.data).not.toContain("provider_detail")
    expect(
      result.find((event) => event.completion?.usage)?.completion?.usage,
    ).toEqual(usage)
    expect(drained).toBe(true)
  })

  test("returns parsed completion data and a null completion for DONE", async () => {
    const completion: ChatCompletionChunk = {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "gpt-test",
      choices: [],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    }
    const data = JSON.stringify(completion)
    async function* source() {
      await Promise.resolve()
      yield { data }
      yield { data: "[DONE]" }
    }
    const result = []
    for await (const event of guardChatCompletionsStream(source())) {
      result.push(event)
    }
    expect(result[0]).toEqual({ message: { data }, completion })
    expect(result[1]).toEqual({
      message: { data: "[DONE]" },
      completion: null,
    })
  })

  test("preserves chunks and drains usage even after the terminal marker", async () => {
    const chunks = [
      { data: '{"choices":[{"delta":{"content":"hi"}}]}', id: "1" },
      { data: "[DONE]" },
      { data: '{"choices":[],"usage":{"total_tokens":12}}' },
    ]
    expect(await collect(chunks)).toEqual(chunks)
  })

  test("does not classify a transport error after DONE as incomplete", async () => {
    const chunks = [{ data: " [DONE] " }]
    expect(await collect(chunks, new Error("late close"))).toEqual(chunks)
  })

  test.each([
    { chunks: [] },
    { chunks: [{ data: '{"choices":[]}' }] },
    { chunks: [{ data: '{"choices":[{"delta":{"content":"partial"}}]}' }] },
    { chunks: [{ data: '{"choices":[{"finish_reason":null}]}' }] },
    { chunks: [{ data: '{"choices":[{"finish_reason":42}]}' }] },
  ])("reports clean EOF without a terminal event: %j", async ({ chunks }) => {
    const expectedChunks = [...chunks]
    const result = await collect(expectedChunks)
    expect(result.slice(0, -1)).toEqual(expectedChunks)
    expect(result.at(-1)?.event).toBe("error")
    expect(JSON.parse(result.at(-1)?.data ?? "")).toMatchObject({
      error: { type: "api_error", code: "incomplete_stream" },
    })
  })

  test("converts iterator failures to one structured error", async () => {
    const result = await collect(
      [{ data: "partial" }],
      new Error("transport implementation details"),
    )
    expect(result).toHaveLength(2)
    expect(result[0]).toEqual({ data: "partial" })
    expect(result[1].event).toBe("error")
    expect(JSON.parse(result[1].data ?? "")).toMatchObject({
      error: { type: "api_error", code: "upstream_stream_error" },
    })
    expect(result[1].data).not.toContain("implementation details")
  })

  test("preserves malformed JSON, comments and non-error JSON", async () => {
    const chunks = [
      { comment: "keepalive" },
      { data: "not-json" },
      { data: "null" },
      { data: '{"error":null,"choices":[]}' },
      { data: "42" },
      { data: '{"choices":[{"delta":{"content":"error"}}]}' },
      { data: "[DONE]" },
    ]
    expect(await collect(chunks)).toEqual(chunks)
  })

  test.each([{ event: "error" }, { event: "error", data: '{"error":null}' }])(
    "normalizes explicit errors without details into one structured error: %j",
    async (chunk) => {
      for (const failure of [undefined, new Error("connection reset")]) {
        const result = await collect(
          [chunk, chunk, { data: "[DONE]" }],
          failure,
        )
        expect(result).toHaveLength(1)
        expect(result[0]?.event).toBe("error")
        const payload = JSON.parse(result[0]?.data ?? "{}") as {
          error?: { message?: string; type?: string }
        }
        expect(typeof payload.error?.type).toBe("string")
        expect(typeof payload.error?.message).toBe("string")
        expect(payload.error?.message?.trim().length).toBeGreaterThan(0)
      }
    },
  )

  test.each(["stop", "length", "tool_calls", "content_filter", ""])(
    "accepts string finish_reason %j without DONE and keeps draining usage",
    async (finishReason) => {
      const chunks = [
        {
          data: JSON.stringify({ choices: [{ finish_reason: finishReason }] }),
        },
        { data: '{"choices":[],"usage":{"total_tokens":12}}' },
      ]
      expect(await collect(chunks)).toEqual(chunks)
      expect(await collect(chunks, new Error("late close"))).toEqual(chunks)
    },
  )

  test("keeps tool call deltas on both sides of a finish_reason", async () => {
    const chunks = [
      {
        data: '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}',
      },
      { data: '{"choices":[{"finish_reason":"tool_calls","delta":{}}]}' },
      {
        data: '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]}',
      },
      { data: '{"choices":[],"usage":{"total_tokens":12}}' },
    ]
    expect(await collect(chunks)).toEqual(chunks)
  })

  test.each([false, true])(
    "reports finish_reason:error as one failure with DONE=%s",
    async (done) => {
      const result = await collect([
        { data: '{"choices":[{"delta":{"content":"partial"}}]}' },
        { data: '{"choices":[{"delta":{},"finish_reason":"error"}]}' },
        ...(done ? [{ data: "[DONE]" }] : []),
      ])
      const errors = result.filter((event) => event.event === "error")
      expect(errors).toHaveLength(1)
      const payload = JSON.parse(errors[0]?.data ?? "{}") as {
        error?: { message?: string; code?: string }
      }
      expect(typeof payload.error?.message).toBe("string")
      expect(payload.error?.message?.trim().length).toBeGreaterThan(0)
      expect(payload.error?.code).not.toBe("incomplete_stream")
      expect(result[0].data).toContain("partial")
    },
  )

  test.each([{ code: "generation_failed" }, { type: "upstream_error" }])(
    "keeps the generic failure reason when metadata only identifies a category for %j",
    async (details) => {
      const completion = {
        choices: [{ delta: {}, finish_reason: "error" }],
      }
      const baseline = await collect([{ data: JSON.stringify(completion) }])
      const annotated = await collect([
        { data: JSON.stringify({ ...completion, copilot_errors: [details] }) },
      ])
      const baselineError = JSON.parse(baseline[0].data ?? "{}") as {
        error: { message: string }
      }
      const annotatedError = JSON.parse(annotated[0].data ?? "{}") as {
        error: { message: string; code?: string; type?: string }
      }
      expect(annotatedError.error.message).toBe(baselineError.error.message)
      expect(annotatedError.error).toMatchObject(details)
    },
  )

  test.each([
    {
      message: "Session expired",
      type: "authentication_error",
      code: "invalid_session",
    },
    {
      message: "Authorization failed",
      type: "authorization_error",
      code: "authorization_failed",
    },
    {
      message: "Missing required secret",
      type: "invalid_request_error",
      code: "secret_missing",
    },
  ])("preserves non-sensitive upstream error details %j", async (details) => {
    const result = await collect([{ data: JSON.stringify({ error: details }) }])
    const payload = JSON.parse(result[0].data ?? "{}") as {
      error: { message: string; type: string; code: string | null }
    }
    expect(payload.error).toEqual(details)
  })

  test("preserves same-message content, metadata and usage before the consumer receives an error", async () => {
    const usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
    const copilotUsage = { total_nano_aiu: 1_612_500 }
    const result = await collect([
      {
        data: JSON.stringify({
          id: "chatcmpl-failed-fragment",
          object: "chat.completion.chunk",
          created: 0,
          model: "gpt-test",
          choices: [
            {
              index: 0,
              delta: { content: "last partial fragment" },
              finish_reason: "error",
            },
          ],
          usage,
          copilot_usage: copilotUsage,
        }),
      },
    ])
    const errorIndex = result.findIndex((event) => event.event === "error")
    expect(errorIndex).toBeGreaterThan(0)
    const beforeError = result
      .slice(0, errorIndex)
      .map((event) => JSON.parse(event.data ?? "{}") as ChatCompletionChunk)
    const partial = beforeError.find((event) =>
      event.choices.some(
        (choice) => choice.delta.content === "last partial fragment",
      ),
    )
    expect(partial).toMatchObject({
      id: "chatcmpl-failed-fragment",
      model: "gpt-test",
      choices: [{ delta: { content: "last partial fragment" } }],
    })
    expect(beforeError.findLast((event) => event.usage)).toMatchObject({
      usage,
      copilot_usage: copilotUsage,
    })
    expect(result.filter((event) => event.event === "error")).toHaveLength(1)
  })

  test.each(["finish_reason", "json_error", "sse_error"] as const)(
    "%s retains same-message usage and drains duplicate trailing usage without repeating errors",
    async (kind) => {
      const usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
      const copilotUsage = {
        total_nano_aiu: 1_612_500,
        token_details: [
          {
            token_type: "input",
            token_count: 8,
            batch_size: 1_000_000,
            cost_per_batch: 25_000_000_000,
          },
        ],
      }
      const failure = {
        ...(kind === "sse_error" ? { event: "error" } : {}),
        data: JSON.stringify({
          choices:
            kind === "finish_reason" ?
              [{ index: 0, delta: {}, finish_reason: "error" }]
            : [],
          error: {
            type: "api_error",
            code: "capacity_exhausted",
            message: "Generation capacity exhausted",
          },
          usage,
          copilot_usage: copilotUsage,
        }),
      }
      const trailingUsage = {
        data: JSON.stringify({
          choices: [],
          usage,
          copilot_usage: copilotUsage,
        }),
      }
      let sourceDrained = false
      async function* source() {
        await Promise.resolve()
        yield failure
        yield failure
        yield { data: "[DONE]" }
        yield trailingUsage
        yield trailingUsage
        sourceDrained = true
      }
      const result = []
      for await (const event of guardChatCompletionsStream(source())) {
        result.push(event)
      }
      const errors = result.filter((event) => event.message.event === "error")
      expect(errors).toHaveLength(1)
      expect(JSON.parse(errors[0]?.message.data ?? "{}")).toMatchObject({
        error: {
          type: "api_error",
          code: "capacity_exhausted",
          message: "Generation capacity exhausted",
        },
      })
      const failureIndex = result.findIndex(
        (event) => event.message.event === "error",
      )
      const usageEvent = result
        .slice(0, failureIndex)
        .findLast((event) => event.completion?.usage)
      expect(usageEvent?.completion).toMatchObject({
        usage,
        copilot_usage: copilotUsage,
      })
      expect(sourceDrained).toBe(true)
    },
  )

  test.each(["finish_reason", "json_error", "sse_error"] as const)(
    "%s preserves upstream error details without exposing credentials",
    async (kind) => {
      const result = await collect([
        {
          ...(kind === "sse_error" ? { event: "error" } : {}),
          data: JSON.stringify({
            choices:
              kind === "finish_reason" ?
                [{ index: 0, delta: {}, finish_reason: "error" }]
              : [],
            error: {
              type: "api_error",
              code: "capacity_exhausted",
              message:
                "Generation capacity exhausted. Authorization: Bearer sk-fixture-secret; Copilot-Edits-Session: edits-fixture-secret",
              headers: {
                Authorization: "Bearer sk-fixture-secret",
                "Copilot-Edits-Session": "edits-fixture-secret",
              },
            },
          }),
        },
        { data: "[DONE]" },
      ])
      const errors = result.filter((event) => event.event === "error")
      expect(errors).toHaveLength(1)
      const data = errors[0]?.data ?? "{}"
      const payload = JSON.parse(data) as {
        error: { type: string; code: string; message: string }
      }
      expect(payload.error).toMatchObject({
        type: "api_error",
        code: "capacity_exhausted",
      })
      expect(payload.error.message).toContain("Generation capacity exhausted")
      expect(JSON.stringify(result)).not.toContain("sk-fixture-secret")
      expect(JSON.stringify(result)).not.toContain("edits-fixture-secret")
    },
  )

  test.each([
    42,
    "not-a-completion",
    [],
    { choices: {} },
    { choices: "invalid" },
    { choices: [null] },
    { choices: [42] },
  ])(
    "forwards malformed completion shape %j without exposing it to consumers",
    async (value) => {
      const data = JSON.stringify(value)
      async function* source() {
        await Promise.resolve()
        yield { data }
        yield { data: '{"choices":[],"usage":{"total_tokens":12}}' }
        yield { data: "[DONE]" }
      }
      const result = []
      for await (const event of guardChatCompletionsStream(source())) {
        result.push(event)
      }
      expect(result[0]).toEqual({ message: { data }, completion: null })
      expect(result[1].completion?.usage?.total_tokens).toBe(12)
      expect(result).toHaveLength(3)
    },
  )
})

interface ControllableSseSource extends AsyncIterable<ServerSentEventMessage> {
  push: (chunk: ServerSentEventMessage) => void
  end: () => void
  fail: (error: Error) => void
  abort: (reason?: Error) => void
  waitForPending: () => Promise<void>
  isAborted: () => boolean
  isReturned: () => boolean
}

const createControllableSseSource = (): ControllableSseSource => {
  const queue: Array<ServerSentEventMessage> = []
  let pending: {
    resolve: (result: IteratorResult<ServerSentEventMessage>) => void
    reject: (error: Error) => void
  } | null = null
  const pendingWaiters: Array<() => void> = []
  let closed = false
  let aborted = false
  let returned = false
  let terminalError: Error | null = null

  const notifyPendingWaiters = () => {
    while (pendingWaiters.length > 0) {
      pendingWaiters.shift()?.()
    }
  }

  const terminateWithError = (error: Error) => {
    if (closed) return
    closed = true
    if (pending) {
      const waiter = pending
      pending = null
      waiter.reject(error)
      return
    }
    terminalError = error
  }

  return {
    push(chunk) {
      if (closed) return
      if (pending) {
        const waiter = pending
        pending = null
        waiter.resolve({ value: chunk, done: false })
        return
      }
      queue.push(chunk)
    },
    end() {
      if (closed) return
      closed = true
      if (pending) {
        const waiter = pending
        pending = null
        waiter.resolve({ value: undefined, done: true })
      }
    },
    fail(error) {
      terminateWithError(error)
    },
    abort(reason) {
      if (closed) return
      aborted = true
      terminateWithError(reason ?? createAbortError("Stream source aborted"))
    },
    waitForPending() {
      if (pending) return Promise.resolve()
      return new Promise<void>((resolve) => {
        pendingWaiters.push(resolve)
      })
    },
    isAborted: () => aborted,
    isReturned: () => returned,
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) {
            const value = queue.shift() as ServerSentEventMessage
            return Promise.resolve({ value, done: false })
          }
          if (terminalError) {
            const error = terminalError
            terminalError = null
            return Promise.reject(error)
          }
          if (closed) {
            return Promise.resolve({ value: undefined, done: true })
          }
          return new Promise<IteratorResult<ServerSentEventMessage>>(
            (resolve, reject) => {
              pending = { resolve, reject }
              notifyPendingWaiters()
            },
          )
        },
        return() {
          returned = true
          closed = true
          if (pending) {
            const waiter = pending
            pending = null
            waiter.resolve({ value: undefined, done: true })
          }
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
}

const buildExplicitFailureChunk = (
  kind: "finish_reason" | "json_error" | "sse_error",
  details: { type: string; code: string; message: string },
): ServerSentEventMessage => {
  if (kind === "finish_reason") {
    return {
      data: JSON.stringify({
        id: "chatcmpl-fail-deadline",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-test",
        choices: [{ index: 0, delta: {}, finish_reason: "error" }],
        copilot_errors: [details],
      }),
    }
  }

  return {
    ...(kind === "sse_error" ? { event: "error" } : {}),
    data: JSON.stringify({
      id: "chatcmpl-fail-deadline",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-test",
      choices: [],
      error: details,
    }),
  }
}

describe("failed stream drain deadline", () => {
  test.each(["finish_reason", "json_error", "sse_error"] as const)(
    "%s starts one fixed deadline on first explicit failure without extending on heartbeats, blanks, content, or usage",
    async (kind) => {
      const source = createControllableSseSource()
      let abortCallbackCalls = 0
      const failureDetails = {
        type: "server_error",
        code: "generation_failed",
        message: "Primary model failure",
      }

      source.push({
        data: JSON.stringify({
          id: "chatcmpl-fail-deadline",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-test",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "before-failure" },
              finish_reason: null,
            },
          ],
        }),
      })
      source.push(buildExplicitFailureChunk(kind, failureDetails))

      let postFailureBatches = 0
      const pushNoiseBatch = () => {
        if (source.isAborted() || source.isReturned()) {
          return
        }
        postFailureBatches += 1
        source.push({ comment: "keepalive" })
        source.push({ data: "   " })
        source.push({
          data: JSON.stringify({
            id: "chatcmpl-fail-deadline",
            choices: [
              {
                index: 0,
                delta: { content: "ignored-post-failure" },
                finish_reason: null,
              },
            ],
          }),
        })
        source.push({
          data: JSON.stringify({
            id: "chatcmpl-fail-deadline",
            choices: [],
            usage: {
              prompt_tokens: 12,
              completion_tokens: postFailureBatches,
              total_tokens: 12 + postFailureBatches,
            },
          }),
        })
      }

      let pushLoop: ReturnType<typeof setInterval> | undefined

      try {
        const eventsPromise = (async () => {
          const collected = []
          for await (const event of guardChatCompletionsStream(source, {
            failureDrainTimeoutMs: 40,
            onFailureDrainTimeout: () => {
              abortCallbackCalls += 1
              source.abort(createAbortError("Failure drain deadline expired"))
            },
          })) {
            collected.push(event)
          }
          return collected
        })()

        await withBoundedTimeout(source.waitForPending(), {
          timeoutMs: 600,
          label: `${kind} wait for drain`,
        })
        pushNoiseBatch()
        pushLoop = setInterval(() => {
          if (source.isAborted() || source.isReturned()) {
            if (pushLoop !== undefined) clearInterval(pushLoop)
            return
          }
          pushNoiseBatch()
        }, 8)

        const events = await withBoundedTimeout(eventsPromise, {
          timeoutMs: 600,
          label: `${kind} heartbeat drain deadline`,
        })

        expect(abortCallbackCalls).toBe(1)
        expect(source.isAborted()).toBe(true)
        expect(postFailureBatches).toBeGreaterThanOrEqual(1)

        const errorIndex = events.findIndex(
          (event) => event.message.event === "error",
        )
        expect(errorIndex).toBeGreaterThan(0)
        const usageEvent = events
          .slice(0, errorIndex)
          .findLast((event) => event.completion?.usage !== undefined)
        expect(usageEvent?.completion?.usage?.prompt_tokens).toBe(12)
        expect(
          usageEvent?.completion?.usage?.completion_tokens,
        ).toBeGreaterThanOrEqual(1)
        expect(
          usageEvent?.completion?.usage?.total_tokens,
        ).toBeGreaterThanOrEqual(13)

        const errors = events.filter((event) => event.message.event === "error")
        expect(errors).toHaveLength(1)
        expect(errors[0]?.failure).toEqual(failureDetails)
        expect(errors[0]?.upstreamError).toBeDefined()
        expect(JSON.parse(errors[0]?.message.data ?? "{}")).toEqual({
          error: failureDetails,
        })
        expect(
          events.some((event) => event.message.data?.trim() === "[DONE]"),
        ).toBe(false)
        expect(
          events.some((event) =>
            event.message.data?.includes("ignored-post-failure"),
          ),
        ).toBe(false)
      } finally {
        if (pushLoop !== undefined) clearInterval(pushLoop)
        source.end()
      }
    },
  )

  test("aborts a completely silent pending read when the failure drain deadline expires", async () => {
    const source = createControllableSseSource()
    let abortCallbackCalls = 0
    const failureDetails = {
      type: "server_error",
      code: "silent_upstream_failure",
      message: "Upstream stopped talking after error",
    }

    source.push(buildExplicitFailureChunk("sse_error", failureDetails))

    const events = await withBoundedTimeout(
      (async () => {
        const collected = []
        for await (const event of guardChatCompletionsStream(source, {
          failureDrainTimeoutMs: 35,
          onFailureDrainTimeout: () => {
            abortCallbackCalls += 1
            source.abort(createAbortError("Silent failure drain expired"))
          },
        })) {
          collected.push(event)
        }
        return collected
      })(),
      { timeoutMs: 600, label: "silent pending read drain deadline" },
    )

    expect(abortCallbackCalls).toBe(1)
    expect(source.isAborted()).toBe(true)
    expect(events).toHaveLength(1)
    expect(events[0]?.message.event).toBe("error")
    expect(events[0]?.failure).toEqual(failureDetails)
    expect(
      events.some((event) => event.message.data?.trim() === "[DONE]"),
    ).toBe(false)
  })

  test("natural EOF before deadline immediately merges usage and copilot_usage without late abort", async () => {
    const source = createControllableSseSource()
    let abortCallbackCalls = 0
    const failureDetails = {
      type: "server_error",
      code: "eof_before_deadline",
      message: "Failed before natural EOF",
    }
    const tokenDetails = [
      {
        token_type: "input",
        token_count: 15,
        batch_size: 1_000_000,
        cost_per_batch: 25_000_000_000,
      },
    ]

    source.push(buildExplicitFailureChunk("finish_reason", failureDetails))
    source.push({
      data: JSON.stringify({
        id: "chatcmpl-fail-deadline",
        choices: [],
        usage: {
          prompt_tokens: 15,
          prompt_tokens_details: { cached_tokens: 5 },
        },
        copilot_usage: { total_nano_aiu: 1_500_000 },
      }),
    })
    source.push({
      data: JSON.stringify({
        id: "chatcmpl-fail-deadline",
        choices: [],
        usage: {
          completion_tokens: 7,
          total_tokens: 22,
          completion_tokens_details: { reasoning_tokens: 2 },
        },
        copilot_usage: { token_details: tokenDetails },
      }),
    })
    source.end()

    const events = await withBoundedTimeout(
      (async () => {
        const collected = []
        for await (const event of guardChatCompletionsStream(source, {
          failureDrainTimeoutMs: 45,
          onFailureDrainTimeout: () => {
            abortCallbackCalls += 1
            source.abort(createAbortError("Should not fire after EOF"))
          },
        })) {
          collected.push(event)
        }
        return collected
      })(),
      { timeoutMs: 600, label: "natural EOF before deadline" },
    )

    expect(abortCallbackCalls).toBe(0)
    expect(source.isAborted()).toBe(false)
    expect(events).toHaveLength(2)
    expect(events[0]?.completion).toMatchObject({
      id: "chatcmpl-fail-deadline",
      choices: [],
      usage: {
        prompt_tokens: 15,
        completion_tokens: 7,
        total_tokens: 22,
        prompt_tokens_details: { cached_tokens: 5 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
      copilot_usage: {
        total_nano_aiu: 1_500_000,
        token_details: tokenDetails,
      },
    })
    expect(events[1]?.message.event).toBe("error")
    expect(events[1]?.failure).toEqual(failureDetails)
    expect(
      events.some((event) => event.message.data?.trim() === "[DONE]"),
    ).toBe(false)

    await delay(80)
    expect(abortCallbackCalls).toBe(0)
  })

  test("retains accumulated partial usage and copilot_usage when deadline expires", async () => {
    const source = createControllableSseSource()
    let abortCallbackCalls = 0
    const failureDetails = {
      type: "server_error",
      code: "partial_usage_timeout",
      message: "Failed with partial trailing usage",
    }
    const tokenDetails = [
      {
        token_type: "output",
        token_count: 6,
        batch_size: 1_000_000,
        cost_per_batch: 75_000_000_000,
      },
    ]

    source.push({
      data: JSON.stringify({
        id: "chatcmpl-partial-usage",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-test",
        choices: [{ index: 0, delta: {}, finish_reason: "error" }],
        copilot_errors: [failureDetails],
        usage: { prompt_tokens: 10 },
        copilot_usage: { total_nano_aiu: 900_000 },
      }),
    })
    source.push({
      data: JSON.stringify({
        id: "chatcmpl-partial-usage",
        choices: [],
        usage: { completion_tokens: 6, total_tokens: 16 },
        copilot_usage: { token_details: tokenDetails },
      }),
    })

    const events = await withBoundedTimeout(
      (async () => {
        const collected = []
        for await (const event of guardChatCompletionsStream(source, {
          failureDrainTimeoutMs: 35,
          onFailureDrainTimeout: () => {
            abortCallbackCalls += 1
            source.abort(createAbortError("Partial usage drain expired"))
          },
        })) {
          collected.push(event)
        }
        return collected
      })(),
      { timeoutMs: 600, label: "partial usage until deadline" },
    )

    expect(abortCallbackCalls).toBe(1)
    expect(source.isAborted()).toBe(true)
    expect(events).toHaveLength(2)
    expect(events[0]?.completion).toMatchObject({
      id: "chatcmpl-partial-usage",
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 6,
        total_tokens: 16,
      },
      copilot_usage: {
        total_nano_aiu: 900_000,
        token_details: tokenDetails,
      },
    })
    expect(events[1]?.message.event).toBe("error")
    expect(events[1]?.failure).toEqual(failureDetails)
    expect(
      events.some((event) => event.message.data?.trim() === "[DONE]"),
    ).toBe(false)
  })

  test.each([
    {
      name: "read_failure",
      trigger: (source: ControllableSseSource) => {
        source.fail(new Error("socket read ECONNRESET"))
      },
      expectDeadlineCallback: false,
    },
    {
      name: "network_close",
      trigger: (source: ControllableSseSource) => {
        source.fail(new TypeError("terminated"))
      },
      expectDeadlineCallback: false,
    },
    {
      name: "internal_abort",
      trigger: () => {},
      expectDeadlineCallback: true,
    },
    {
      name: "client_abort",
      trigger: (source: ControllableSseSource) => {
        source.abort(createAbortError("Client closed connection"))
      },
      expectDeadlineCallback: false,
    },
  ])(
    "preserves the initial failure and accumulated usage on $name during drain",
    async ({ name, trigger, expectDeadlineCallback }) => {
      const source = createControllableSseSource()
      let abortCallbackCalls = 0
      const failureDetails = {
        type: "api_error",
        code: "capacity_exhausted",
        message: "Initial failure must survive drain interruption",
      }

      source.push(buildExplicitFailureChunk("json_error", failureDetails))
      source.push({
        data: JSON.stringify({
          id: "chatcmpl-fail-deadline",
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        }),
      })

      try {
        const eventsPromise = (async () => {
          const collected = []
          for await (const event of guardChatCompletionsStream(source, {
            reportPostFinishErrors: true,
            failureDrainTimeoutMs: expectDeadlineCallback ? 30 : 50,
            onFailureDrainTimeout: () => {
              abortCallbackCalls += 1
              source.abort(createAbortError("Drain timeout triggered"))
            },
          })) {
            collected.push(event)
          }
          return collected
        })()

        if (!expectDeadlineCallback) {
          await withBoundedTimeout(source.waitForPending(), {
            timeoutMs: 600,
            label: `${name} wait for drain read`,
          })
          trigger(source)
        }

        const events = await withBoundedTimeout(eventsPromise, {
          timeoutMs: 600,
          label: `${name} during drain`,
        })

        expect(abortCallbackCalls).toBe(expectDeadlineCallback ? 1 : 0)
        expect(events).toHaveLength(2)
        expect(events[0]?.completion?.usage).toEqual({
          prompt_tokens: 9,
          completion_tokens: 3,
          total_tokens: 12,
        })
        expect(events[1]?.message.event).toBe("error")
        expect(events[1]?.failure).toEqual(failureDetails)
        expect(
          events.some((event) => event.message.data?.trim() === "[DONE]"),
        ).toBe(false)

        if (!expectDeadlineCallback) {
          await delay(80)
          expect(abortCallbackCalls).toBe(0)
        }
      } finally {
        source.end()
      }
    },
  )

  test("cleans up the drain timer across normal completion, post-finish errors, and early consumer return", async () => {
    // 1. Early return right after a failure chunk yields its partial completion
    const earlySource = createControllableSseSource()
    let earlyAbortCalls = 0
    earlySource.push({
      data: JSON.stringify({
        id: "chatcmpl-early-return",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-test",
        choices: [
          {
            index: 0,
            delta: { content: "partial-before-early-return" },
            finish_reason: "error",
          },
        ],
        copilot_errors: [
          {
            type: "server_error",
            code: "early_return_failure",
            message: "Failure with partial delta",
          },
        ],
      }),
    })

    const earlyIterator = guardChatCompletionsStream(earlySource, {
      failureDrainTimeoutMs: 30,
      onFailureDrainTimeout: () => {
        earlyAbortCalls += 1
        earlySource.abort(createAbortError("Late abort after early return"))
      },
    })[Symbol.asyncIterator]()

    const firstPartial = await withBoundedTimeout(earlyIterator.next(), {
      timeoutMs: 600,
      label: "early return partial chunk",
    })
    expect(firstPartial.done).toBe(false)
    if (!firstPartial.done) {
      expect(firstPartial.value.completion?.choices[0]?.delta.content).toBe(
        "partial-before-early-return",
      )
    }
    await earlyIterator.return(undefined)
    expect(earlySource.isReturned()).toBe(true)

    // 2. Normal completion never triggers failure drain abort
    const normalSource = createControllableSseSource()
    let normalAbortCalls = 0
    normalSource.push({
      data: JSON.stringify({
        id: "chatcmpl-normal",
        choices: [
          { index: 0, delta: { content: "ok" }, finish_reason: "stop" },
        ],
      }),
    })
    normalSource.push({ data: "[DONE]" })
    normalSource.end()

    const normalEvents = []
    for await (const event of guardChatCompletionsStream(normalSource, {
      failureDrainTimeoutMs: 30,
      onFailureDrainTimeout: () => {
        normalAbortCalls += 1
        normalSource.abort(createAbortError("Should not fire on normal stream"))
      },
    })) {
      normalEvents.push(event)
    }
    expect(normalEvents.at(-1)?.message.data).toBe("[DONE]")

    // 3. reportPostFinishErrors still reports post-finish read failures without late abort
    const postFinishSource = createControllableSseSource()
    let postFinishAbortCalls = 0
    postFinishSource.push({
      data: JSON.stringify({
        id: "chatcmpl-post-finish",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }),
    })
    postFinishSource.fail(new Error("post-finish transport failure"))

    const postFinishEvents = []
    for await (const event of guardChatCompletionsStream(postFinishSource, {
      reportPostFinishErrors: true,
      failureDrainTimeoutMs: 30,
      onFailureDrainTimeout: () => {
        postFinishAbortCalls += 1
        postFinishSource.abort(
          createAbortError("Should not fire on post-finish read error"),
        )
      },
    })) {
      postFinishEvents.push(event)
    }
    expect(postFinishEvents.at(-1)?.failure?.code).toBe("upstream_stream_error")

    await delay(80)
    expect(earlyAbortCalls).toBe(0)
    expect(normalAbortCalls).toBe(0)
    expect(postFinishAbortCalls).toBe(0)
  })
})
