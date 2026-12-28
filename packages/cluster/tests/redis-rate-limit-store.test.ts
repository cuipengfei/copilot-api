import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { createServer, type Socket } from "node:net"

import { RedisRateLimitStore } from "../src/rate-limit/redis-rate-limit-store"

type RedisReply = string | number | Array<RedisReply>
type RedisFailure = "disconnect" | "error" | "disconnect-after-apply"

function encodeRedisReply(value: RedisReply): string {
  if (typeof value === "number") return `:${value}\r\n`
  if (typeof value === "string") {
    return `$${Buffer.byteLength(value)}\r\n${value}\r\n`
  }
  return `*${value.length}\r\n${value.map(encodeRedisReply).join("")}`
}

function createRespCommandParser(
  onCommand: (args: Array<string>) => void,
  onError: (error: unknown) => void,
) {
  let pending: Buffer | undefined
  let remaining = 0
  let bulkLength: number | undefined
  let args: Array<string> = []
  let failed = false

  return (chunk?: Buffer) => {
    if (failed) return
    try {
      if (chunk === undefined) {
        if (pending || remaining !== 0) {
          throw new Error("Incomplete RESP command")
        }
        return
      }
      const buffer = pending ? Buffer.concat([pending, chunk]) : chunk
      let offset = 0
      while (offset < buffer.length) {
        if (bulkLength === undefined) {
          const prefix = remaining === 0 ? "*" : "$"
          if (buffer[offset] !== prefix.charCodeAt(0)) {
            throw new Error(`Expected RESP ${prefix} header`)
          }
          const end = buffer.indexOf("\r\n", offset + 1)
          if (end === -1) break
          const digits = buffer.toString("latin1", offset + 1, end)
          const size = Number(digits)
          if (!/^\d+$/u.test(digits) || !Number.isSafeInteger(size)) {
            throw new Error(`Invalid RESP ${prefix} length`)
          }
          offset = end + 2
          if (remaining === 0) {
            remaining = size
            if (size === 0) onCommand([])
          } else bulkLength = size
          continue
        }

        if (bulkLength >= buffer.length - offset) break
        const end = offset + bulkLength
        if (buffer[end] !== 13) throw new Error("Invalid RESP bulk terminator")
        if (end + 1 === buffer.length) break
        if (buffer[end + 1] !== 10)
          throw new Error("Invalid RESP bulk terminator")
        args.push(buffer.toString("utf8", offset, end))
        offset = end + 2
        bulkLength = undefined
        if (--remaining === 0) {
          onCommand(args)
          args = []
        }
      }
      pending = offset < buffer.length ? buffer.subarray(offset) : undefined
    } catch (error) {
      failed = true
      onError(error)
    }
  }
}

async function localRedis(
  pendingCleanupIntervalMs = 30_000,
  maxPendingSettlements = 10_000,
) {
  const sockets = new Set<Socket>()
  const errors: Array<unknown> = []
  const failures = new Map<string, Array<RedisFailure>>()
  let redisClockOffsetMs = 0
  const settlements: Array<{
    op: string
    amount: number
  }> = []
  const states = new Map<
    string,
    {
      requests: Map<number, number>
      tokens: Map<number, number>
      leases: Map<string, number>
      settled: Map<string, number>
      tokensExpiresAt: number
      settledExpiresAt: number
    }
  >()

  function window(buckets: Map<number, number>, second: number, limit = 0) {
    let total = 0
    let first = 0
    for (const [time, count] of buckets) {
      if (time <= second - 60 || count === 0) buckets.delete(time)
      else if (time <= second) {
        total += count
        if (first === 0 || time < first) first = time
      }
    }
    const reset = first > 0 ? (first + 60) * 1000 : 0
    let retry = reset
    if (limit > 0 && total >= limit) {
      let remaining = total
      for (let time = second - 59; time <= second; time++) {
        remaining -= buckets.get(time) ?? 0
        if (remaining < limit) {
          retry = (time + 60) * 1000
          break
        }
      }
    }
    return { total, reset, retry }
  }

  function writeEvalReply(
    socket: Socket,
    value: RedisReply,
    failure: RedisFailure | undefined,
  ): void {
    if (failure === "disconnect-after-apply") socket.destroy()
    else socket.write(encodeRedisReply(value))
  }

  function command(socket: Socket, args: Array<string>) {
    const name = args[0].toUpperCase()
    if (name === "HELLO") {
      const protocol = Number(args[1] ?? 2)
      const hello: Array<RedisReply> = [
        "server",
        "redis",
        "version",
        "7.2.0",
        "proto",
        protocol,
        "id",
        1,
        "mode",
        "standalone",
        "role",
        "master",
        "modules",
        [],
      ]
      socket.write(
        (protocol === 3 ? "%7\r\n" : "*14\r\n")
          + hello.map(encodeRedisReply).join(""),
      )
      return
    }
    if (name === "CLIENT") {
      socket.write("+OK\r\n")
      return
    }
    if (name === "PING") {
      socket.write(args.length > 1 ? encodeRedisReply(args[1]) : "+PONG\r\n")
      return
    }
    if (name !== "EVAL")
      throw new Error(`Unsupported Redis fixture command: ${name}`)
    const [
      ,
      ,
      keyCount,
      requestKey,
      tokenKey,
      leaseKey,
      settledKey,
      op,
      owner,
      ttl,
      a = "",
      b = "",
      c = "",
      pending = "",
    ] = args
    const expectedLength =
      op === "renew" ? 10
      : op === "settle" ? 11
      : op === "release" ? 12
      : 14
    const tag = requestKey.slice(0, -3)
    if (
      keyCount !== "4"
      || args.length !== expectedLength
      || tokenKey !== tag + "tok"
      || leaseKey !== tag + "leases"
      || settledKey !== tag + "settled"
    ) {
      throw new Error("Unexpected Redis rate limit EVAL arguments")
    }
    const failure = failures.get(op)?.shift()
    if (failure === "disconnect") {
      socket.destroy()
      return
    }
    if (failure === "error") {
      socket.write("-ERR injected transient failure\r\n")
      return
    }
    let state = states.get(requestKey)
    if (!state) {
      state = {
        requests: new Map(),
        tokens: new Map(),
        leases: new Map(),
        settled: new Map(),
        tokensExpiresAt: 0,
        settledExpiresAt: 0,
      }
      states.set(requestKey, state)
    }
    const now = Date.now() + redisClockOffsetMs
    const second = Math.floor(now / 1000)
    if (state.tokensExpiresAt > 0 && state.tokensExpiresAt <= now) {
      state.tokens.clear()
    }
    if (state.settledExpiresAt > 0 && state.settledExpiresAt <= now) {
      state.settled.clear()
    }
    if (op === "renew") {
      const expires = state.leases.get(owner)
      const updated = expires !== undefined && expires > now
      if (updated) state.leases.set(owner, now + Number(ttl))
      writeEvalReply(socket, updated ? 1 : 0, failure)
      return
    }
    const raw =
      op === "settle" ? a
      : op === "release" ? b
      : pending
    if (raw !== "") {
      for (const [sid, settledSecond] of state.settled) {
        if (settledSecond <= second - 60) state.settled.delete(sid)
      }
      window(state.tokens, second)
      let changed = false
      let maxSettledTtl = 61
      for (const [, sid, targetSecond, tokenAmount] of raw.matchAll(
        /([^:,]+):(\d+):(\d+)/gu,
      )) {
        const rawTarget = Number(targetSecond)
        const amount = Number(tokenAmount)
        if (amount <= 0 || rawTarget <= second - 60 || state.settled.has(sid)) {
          continue
        }
        const bucket = Math.min(rawTarget, second)
        const markerSecond = Math.max(second, rawTarget)
        state.settled.set(sid, markerSecond)
        state.tokens.set(bucket, (state.tokens.get(bucket) ?? 0) + amount)
        maxSettledTtl = Math.max(maxSettledTtl, markerSecond - second + 61)
        changed = true
        settlements.push({ op, amount })
      }
      if (changed) {
        state.tokensExpiresAt = now + 61_000
        state.settledExpiresAt = Math.max(
          state.settledExpiresAt,
          now + maxSettledTtl * 1000,
        )
      }
    }
    if (op === "settle") {
      writeEvalReply(socket, 1, failure)
      return
    }
    if (op === "release") {
      if (state.leases.delete(owner) && a !== "") {
        const count = state.requests.get(Number(a)) ?? 0
        if (count > 0) state.requests.set(Number(a), count - 1)
      }
      writeEvalReply(socket, 1, failure)
      return
    }
    if (op !== "admit" && op !== "inspect") {
      throw new Error(`Unsupported Redis fixture operation: ${op}`)
    }
    for (const [lease, expires] of state.leases) {
      if (expires <= now) state.leases.delete(lease)
    }
    const rpm = Number(a),
      tpm = Number(b),
      max = Number(c)
    const requests = window(state.requests, second, rpm)
    const tokens = window(state.tokens, second, tpm)
    let reason = "ok"
    let retry = 0
    if (op === "admit") {
      if (max > 0 && state.leases.size >= max) {
        reason = "concurrency"
        retry = now + 1000
      } else if (rpm > 0 && requests.total >= rpm) {
        reason = "rpm"
        retry = requests.retry
        requests.reset = retry
      } else if (tpm > 0 && tokens.total >= tpm) {
        reason = "tpm"
        retry = tokens.retry
        tokens.reset = retry
      } else {
        state.requests.set(second, (state.requests.get(second) ?? 0) + 1)
        state.leases.set(owner, now + Number(ttl))
        requests.total++
        requests.reset ||= (second + 60) * 1000
      }
    }
    writeEvalReply(
      socket,
      [
        reason,
        now,
        requests.total,
        tokens.total,
        state.leases.size,
        requests.reset,
        tokens.reset,
        retry,
      ],
      failure,
    )
  }

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", (error) => errors.push(error))
    const parse = createRespCommandParser(
      (args) => command(socket, args),
      (error) => {
        errors.push(error)
        socket.destroy()
      },
    )
    socket.on("data", parse)
    socket.on("end", () => parse())
  })
  const listening = Promise.withResolvers<void>()
  server.once("error", listening.reject)
  server.listen(0, "127.0.0.1", listening.resolve)
  await listening.promise
  server.removeListener("error", listening.reject)
  const address = server.address()
  if (!address || typeof address === "string")
    throw new Error("No Redis fixture port")
  const store = new RedisRateLimitStore(
    `redis://127.0.0.1:${address.port}`,
    60_000,
    pendingCleanupIntervalMs,
    maxPendingSettlements,
  )
  return {
    store,
    settlements,
    setClockOffset(offsetMs: number) {
      redisClockOffsetMs = offsetMs
    },
    failNext(op: string, failure: RedisFailure = "error") {
      const queue = failures.get(op) ?? []
      queue.push(failure)
      failures.set(op, queue)
    },
    async close() {
      store.close()
      for (const socket of sockets) socket.destroy()
      const stopped = Promise.withResolvers<void>()
      server.close((error) => {
        if (error) stopped.reject(error)
        else stopped.resolve()
      })
      await stopped.promise
      expect(errors).toEqual([])
    },
  }
}

const url = process.env.COPILOT_API_TEST_REDIS_URL
const stores: Array<RedisRateLimitStore> = []
function instance(ttl = 60_000) {
  const store = new RedisRateLimitStore(url!, ttl)
  stores.push(store)
  return store
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})
describe.skipIf(!url)("Redis Client API key rate limits", () => {
  test("admission across two clients is atomic; release/refund is owner-specific and idempotent", async () => {
    const a = instance(),
      b = instance()
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { rpm: 2, tpm: 40, maxConcurrency: 1 },
    }
    expect(await a.acquire({ ...key, rateLimit: {} })).toBeNull()
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).acquire(key)),
    )
    const first = results.find((x) => x?.allowed)
    if (!first?.allowed) throw new Error("no successful admission")
    expect(results.filter((x) => x?.allowed)).toHaveLength(1)
    expect(
      results.filter(
        (x) => x && !x.allowed && x.code === "api_key_concurrency_exceeded",
      ),
    ).toHaveLength(11)
    await Promise.all([
      first.lease.release({ refundRequest: true }),
      first.lease.release({ refundRequest: true }),
    ])
    expect(await b.inspect(key)).toMatchObject({
      activeRequests: 0,
      requestsInWindow: 0,
    })
    const next = await b.acquire(key)
    if (!next?.allowed) throw new Error("refund lost")
    next.lease.settleTokens(10.9)
    next.lease.settleTokens(-1)
    await next.lease.release()
    next.lease.settleTokens(30) // upstream usage may arrive after cancellation
    expect(await b.inspect(key)).toMatchObject({
      tokensInWindow: 40,
      requestsInWindow: 1,
    })
    expect(await a.acquire(key)).toMatchObject({
      allowed: false,
      code: "api_key_tpm_exceeded",
      headers: { remainingTokens: 0, remainingRequests: 1 },
    })
    const unlimitedTokens = { ...key, rateLimit: { rpm: 2 } }
    const last = await a.acquire(unlimitedTokens)
    if (!last?.allowed) throw new Error("admission lost")
    await last.lease.release()
    const blocked = await b.acquire(unlimitedTokens)
    expect(blocked).toMatchObject({
      allowed: false,
      code: "api_key_rpm_exceeded",
      headers: { remainingRequests: 0 },
    })
    if (blocked && !blocked.allowed)
      expect(blocked.retryAfterSec).toBeWithin(1, 61)
  })

  test("TPM waits for enough buckets to expire, ignores expired history, then admits", async () => {
    const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 5 } }
    const name = `copilot-api:rl:{${createHash("sha256").update(key.id).digest("hex")}}:tok`
    const raw = new Bun.RedisClient(url)
    try {
      const clock = (await raw.send("TIME", [])) as [string, string]
      const sec = Number(clock[0])
      await raw.send("HSET", [
        name,
        String(sec - 65),
        "100",
        String(sec - 35),
        "2",
        String(sec - 15),
        "9",
      ])
      await raw.expire(name, 61)
      const store = instance()
      expect(await store.inspect(key)).toMatchObject({ tokensInWindow: 11 })
      const blocked = await store.acquire(key)
      if (!blocked || blocked.allowed) throw new Error("TPM was not enforced")
      expect(blocked.retryAfterSec).toBeWithin(44, 46)
      expect(blocked.headers.resetTokensSec).toBe(blocked.retryAfterSec)
      await raw.send("HDEL", [name, String(sec - 15)])
      const result = await store.acquire(key)
      expect(result?.allowed).toBe(true)
      if (result?.allowed) await result.lease.release()
    } finally {
      raw.close()
    }
  })
  test("crashed process eventually frees its slot", async () => {
    const a = instance(500),
      b = instance(500)
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { maxConcurrency: 1 },
    }
    expect((await a.acquire(key))?.allowed).toBe(true)
    a.close()
    expect((await b.acquire(key))?.allowed).toBe(false)
    await Bun.sleep(650)
    const next = await b.acquire(key)
    expect(next?.allowed).toBe(true)
    if (next?.allowed) await next.lease.release()
  })
})

describe("RESP command parser", () => {
  test("parses pipelined commands across every byte split", () => {
    const first = ["EVAL", "return '雪🚀'\r\n", ""]
    const second = ["PING"]
    const firstFrame = encodeRedisReply(first)
    const commands = Buffer.from(firstFrame + encodeRedisReply(second))
    const firstLength = Buffer.byteLength(firstFrame)
    for (let split = 0; split < firstLength; split++) {
      const replies: Array<Array<string>> = []
      const errors: Array<unknown> = []
      const parse = createRespCommandParser(
        (args) => replies.push(args),
        (error) => errors.push(error),
      )
      parse(commands.subarray(0, split))
      expect(replies).toEqual([])
      parse(commands.subarray(split))
      parse()
      expect(replies).toEqual([first, second])
      expect(errors).toEqual([])
    }
  })

  test.each([
    "+OK\r\n",
    "*-1\r\n",
    "*1\r\n:0\r\n",
    "*1\r\n$-1\r\n",
    "*1\r\n$1\r\nx\r!",
  ])(
    "rejects malformed RESP frame %j and stops accepting commands",
    (frame) => {
      const replies: Array<Array<string>> = []
      const errors: Array<unknown> = []
      const parse = createRespCommandParser(
        (args) => replies.push(args),
        (error) => errors.push(error),
      )
      const ping = encodeRedisReply(["PING"])
      parse(Buffer.from(frame + ping))
      parse(Buffer.from(ping))
      expect(replies).toEqual([])
      expect(errors).toEqual([expect.any(Error)])
    },
  )

  test("rejects a truncated bulk terminator when the stream ends", () => {
    const replies: Array<Array<string>> = []
    const errors: Array<unknown> = []
    const parse = createRespCommandParser(
      (args) => replies.push(args),
      (error) => errors.push(error),
    )
    parse(Buffer.from("*1\r\n$1\r\nx\r"))
    expect(errors).toEqual([])
    parse()
    expect(replies).toEqual([])
    expect(errors).toEqual([expect.any(Error)])
  })

  test("reports a command handler error and stops the pipeline", () => {
    const error = new Error("Command failed")
    const errors: Array<unknown> = []
    const parse = createRespCommandParser(
      () => {
        throw error
      },
      (cause) => errors.push(cause),
    )
    const ping = encodeRedisReply(["PING"])
    parse(Buffer.from(ping + ping))
    expect(errors).toEqual([error])
  })
})

describe("Redis pending token recovery with a local RESP peer", () => {
  test("future settlements retain dedup markers past 61 seconds and ordinary writes", async () => {
    const peer = await localRedis()
    const started = Math.floor(Date.now() / 1000) * 1000
    const clock = spyOn(Date, "now").mockReturnValue(started)
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { tpm: 1000, maxConcurrency: 2 },
    }
    try {
      const first = await peer.store.acquire(key)
      const second = await peer.store.acquire(key)
      if (!first?.allowed || !second?.allowed) {
        throw new Error("No successful admission")
      }
      clock.mockReturnValue(started + 120_000)
      peer.setClockOffset(-120_000)
      peer.failNext("settle", "disconnect-after-apply")
      peer.failNext("release")
      first.lease.settleTokens(500)
      await first.lease.release()
      expect(peer.settlements).toEqual([{ op: "settle", amount: 500 }])

      peer.setClockOffset(-119_000)
      await peer.store.inspect({ ...key, id: randomUUID() })
      peer.failNext("settle", "disconnect-after-apply")
      peer.failNext("release")
      second.lease.settleTokens(100)
      await second.lease.release()
      expect(peer.settlements).toEqual([
        { op: "settle", amount: 500 },
        { op: "settle", amount: 100 },
      ])

      clock.mockReturnValue(started + 182_000)
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 0,
        activeRequests: 0,
      })
      expect(peer.settlements).toEqual([
        { op: "settle", amount: 500 },
        { op: "settle", amount: 100 },
      ])
      const next = await peer.store.acquire(key)
      if (!next?.allowed) throw new Error("Expired tokens blocked admission")
      await next.lease.release()
    } finally {
      clock.mockRestore()
      await peer.close()
    }
  })

  test("pending overflow blocks admission until discarded settlements expire", async () => {
    const peer = await localRedis(5, 2)
    const started = Math.floor(Date.now() / 1000) * 1000
    const clock = spyOn(Date, "now").mockReturnValue(started)
    const scheduler = spyOn(globalThis, "setInterval")
    const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 500 } }
    try {
      const decisions = await Promise.all(
        Array.from({ length: 3 }, () => peer.store.acquire(key)),
      )
      for (const decision of decisions) {
        if (!decision?.allowed) throw new Error("No successful admission")
        peer.failNext("settle", "disconnect")
        peer.failNext("release")
        decision.lease.settleTokens(100)
        await decision.lease.release()
      }
      await expect(peer.store.acquire(key)).rejects.toThrow(
        "rate limit store is unavailable",
      )
      expect(peer.store["pendingTokens"].get(key.id)?.length).toBe(2)
      expect(peer.store["failClosedUntilSecond"].get(key.id)).toBe(
        started / 1000 + 60,
      )
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 200,
      })
      expect(peer.store["pendingTokens"].size).toBe(0)
      expect(peer.store["pendingCleanupTimer"]).toBeDefined()
      clock.mockReturnValue(started + 59_000)
      await expect(peer.store.acquire(key)).rejects.toThrow(
        "rate limit store is unavailable",
      )
      const cleanup = scheduler.mock.calls.find(
        ([, interval]) => interval === 5,
      )?.[0]
      if (typeof cleanup !== "function") {
        throw new Error("No scheduled pending cleanup")
      }
      clock.mockReturnValue(started + 60_000)
      cleanup()
      expect(peer.store["failClosedUntilSecond"].size).toBe(0)
      expect(peer.store["pendingCleanupTimer"]).toBeUndefined()
      const next = await peer.store.acquire(key)
      if (!next?.allowed)
        throw new Error("Expired settlement loss blocked admission")
      await next.lease.release()
    } finally {
      scheduler.mockRestore()
      clock.mockRestore()
      await peer.close()
    }
  })

  test("a lost settlement response is retried without counting tokens twice", async () => {
    const peer = await localRedis()
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { tpm: 1000, maxConcurrency: 1 },
    }
    try {
      const result = await peer.store.acquire(key)
      if (!result?.allowed) throw new Error("No successful admission")
      peer.failNext("settle", "disconnect-after-apply")
      result.lease.settleTokens(500)
      await result.lease.release()
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 500,
        activeRequests: 0,
      })
      expect(peer.settlements).toEqual([{ op: "settle", amount: 500 }])
    } finally {
      await peer.close()
    }
  })

  test("recovered tokens expire with their original second bucket", async () => {
    const peer = await localRedis()
    const started = Math.floor(Date.now() / 1000) * 1000
    const clock = spyOn(Date, "now").mockReturnValue(started)
    const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 500 } }
    try {
      const result = await peer.store.acquire(key)
      if (!result?.allowed) throw new Error("No successful admission")
      peer.failNext("settle", "disconnect")
      peer.failNext("release")
      result.lease.settleTokens(800)
      await result.lease.release()
      clock.mockReturnValue(started + 55_000)
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 800,
        tokensResetAt: started + 60_000,
        remainingTokens: 0,
      })
      expect(await peer.store.acquire(key)).toMatchObject({
        allowed: false,
        code: "api_key_tpm_exceeded",
        retryAfterSec: 5,
      })
      clock.mockReturnValue(started + 61_000)
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 0,
        remainingTokens: 500,
      })
      const next = await peer.store.acquire(key)
      if (!next?.allowed) throw new Error("Expired tokens blocked admission")
      await next.lease.release()
      expect(peer.settlements).toEqual([{ op: "inspect", amount: 800 }])
    } finally {
      clock.mockRestore()
      await peer.close()
    }
  })

  test("idle pending keys expire automatically and stop their cleanup timer", async () => {
    const peer = await localRedis(5)
    const started = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(started)
    const scheduler = spyOn(globalThis, "setInterval")
    const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 500 } }
    try {
      const result = await peer.store.acquire(key)
      if (!result?.allowed) throw new Error("No successful admission")
      peer.failNext("settle", "disconnect")
      peer.failNext("release")
      result.lease.settleTokens(800)
      await result.lease.release()
      expect(peer.store["pendingTokens"].size).toBe(1)
      expect(peer.store["pendingCleanupTimer"]).toBeDefined()
      const cleanup = scheduler.mock.calls.find(
        ([, interval]) => interval === 5,
      )?.[0]
      if (typeof cleanup !== "function")
        throw new Error("No scheduled pending cleanup")
      clock.mockReturnValue(started + 61_000)
      cleanup()
      expect(peer.store["pendingTokens"].size).toBe(0)
      expect(peer.store["pendingCleanupTimer"]).toBeUndefined()
      expect(peer.settlements).toEqual([])
    } finally {
      scheduler.mockRestore()
      clock.mockRestore()
      await peer.close()
    }
  })

  test("release atomically recovers a failed 500-token settlement and frees the lease", async () => {
    const peer = await localRedis()
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { tpm: 1000, maxConcurrency: 1 },
    }
    try {
      const result = await peer.store.acquire(key)
      if (!result?.allowed) throw new Error("No successful admission")
      peer.failNext("settle", "disconnect")
      result.lease.settleTokens(500)
      await result.lease.release()
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 500,
        activeRequests: 0,
      })
      expect(peer.settlements).toEqual([{ op: "release", amount: 500 }])
    } finally {
      await peer.close()
    }
  })

  test.each(["admit", "inspect"] as const)(
    "%s recovers 800 tokens after both settlement and release fail, enforcing TPM",
    async (op) => {
      const peer = await localRedis()
      const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 500 } }
      try {
        const result = await peer.store.acquire(key)
        if (!result?.allowed) throw new Error("No successful admission")
        peer.failNext("settle", "disconnect")
        peer.failNext("release")
        result.lease.settleTokens(800)
        await result.lease.release()
        if (op === "inspect") {
          expect(await peer.store.inspect(key)).toMatchObject({
            tokensInWindow: 800,
            remainingTokens: 0,
          })
        }
        expect(await peer.store.acquire(key)).toMatchObject({
          allowed: false,
          code: "api_key_tpm_exceeded",
          headers: { remainingTokens: 0 },
        })
        expect(peer.settlements).toEqual([{ op, amount: 800 }])
      } finally {
        await peer.close()
      }
    },
  )

  test.each(["admit", "inspect"] as const)(
    "a failed %s returns its claimed tokens for the next admission",
    async (op) => {
      const peer = await localRedis()
      const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 500 } }
      try {
        const result = await peer.store.acquire(key)
        if (!result?.allowed) throw new Error("No successful admission")
        peer.failNext("settle", "disconnect")
        peer.failNext("release")
        result.lease.settleTokens(800)
        await result.lease.release()
        peer.failNext(op)
        await expect(
          op === "admit" ? peer.store.acquire(key) : peer.store.inspect(key),
        ).rejects.toThrow("rate limit store is unavailable")
        expect(await peer.store.acquire(key)).toMatchObject({
          allowed: false,
          code: "api_key_tpm_exceeded",
        })
        expect(peer.settlements).toEqual([{ op: "admit", amount: 800 }])
      } finally {
        await peer.close()
      }
    },
  )

  test("concurrent release and inspect claim a pending batch only once", async () => {
    const peer = await localRedis()
    const key = {
      id: randomUUID(),
      key: "fixture",
      rateLimit: { tpm: 1000, maxConcurrency: 2 },
    }
    try {
      const first = await peer.store.acquire(key)
      const second = await peer.store.acquire(key)
      if (!first?.allowed || !second?.allowed)
        throw new Error("No successful admission")
      peer.failNext("settle", "disconnect")
      peer.failNext("release")
      first.lease.settleTokens(500)
      await first.lease.release()
      await Promise.all([second.lease.release(), peer.store.inspect(key)])
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 500,
        activeRequests: 1,
      })
      expect(peer.settlements).toEqual([{ op: "inspect", amount: 500 }])
    } finally {
      await peer.close()
    }
  })

  test("expired pending tokens are discarded rather than extending their original window", async () => {
    const peer = await localRedis()
    const started = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(started)
    const key = { id: randomUUID(), key: "fixture", rateLimit: { tpm: 500 } }
    try {
      const result = await peer.store.acquire(key)
      if (!result?.allowed) throw new Error("No successful admission")
      peer.failNext("settle", "disconnect")
      peer.failNext("release")
      result.lease.settleTokens(800)
      await result.lease.release()
      clock.mockReturnValue(started + 60_001)
      const next = await peer.store.acquire(key)
      if (!next?.allowed) throw new Error("Expired tokens blocked admission")
      await next.lease.release()
      expect(await peer.store.inspect(key)).toMatchObject({
        tokensInWindow: 0,
        activeRequests: 0,
      })
      expect(peer.settlements).toEqual([])
    } finally {
      clock.mockRestore()
      await peer.close()
    }
  })
})

test("an unresponsive peer cannot leave admission pending indefinitely", async () => {
  const sockets = new Set<Socket>()
  const peer = createServer((socket) => {
    sockets.add(socket)
  })
  await new Promise<void>((resolve) => {
    peer.listen(0, "127.0.0.1", resolve)
  })
  try {
    const address = peer.address()
    if (!address || typeof address === "string") throw new Error("no test port")
    const store = new RedisRateLimitStore(
      `redis://127.0.0.1:${address.port}`,
      400,
    )
    stores.push(store)
    const started = performance.now()
    await expect(
      store.acquire({ id: "timeout", key: "fixture", rateLimit: { rpm: 1 } }),
    ).rejects.toThrow("rate limit store is unavailable")
    expect(performance.now() - started).toBeLessThan(1500)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => peer.close(() => resolve()))
  }
})
