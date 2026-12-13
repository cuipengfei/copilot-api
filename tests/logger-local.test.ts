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

import {
  attachPremiumInfo,
  formatStreamLog,
  getAttachedPremiumInfo,
  getPremiumInfoFromHeaders,
  resetStreamLogThrottle,
  writeStreamLog,
} from "../src/lib/logger"
import {
  attachResponseHeaders,
  cloneForwardableResponseHeaders,
  getAttachedResponseHeaders,
} from "../src/lib/response-headers"

describe("getPremiumInfoFromHeaders", () => {
  test("derives remaining count from entitlement and percent remaining", () => {
    const headers = new Headers({
      "x-quota-snapshot-premium_interactions":
        "ent=1500&ov=0.0&ovPerm=false&rem=31.3&rst=2026-04-01T00%3A00%3A00Z",
    })

    expect(getPremiumInfoFromHeaders(headers)).toEqual({
      remaining: 469.5,
      total: 1500,
    })
  })

  test("returns null for unlimited or malformed premium quota snapshot", () => {
    expect(
      getPremiumInfoFromHeaders(
        new Headers({
          "x-quota-snapshot-premium_interactions":
            "ent=-1&ov=0.0&ovPerm=false&rem=100.0&rst=2026-04-01T00%3A00%3A00Z",
        }),
      ),
    ).toBeNull()

    expect(
      getPremiumInfoFromHeaders(
        new Headers({
          "x-quota-snapshot-premium_interactions": "ent=oops&rem=nope",
        }),
      ),
    ).toBeNull()
  })
})

describe("premium info attachment", () => {
  test("attaches and reads premium info on arbitrary objects", () => {
    const value = attachPremiumInfo(
      { ok: true },
      { remaining: 106.5, total: 300 },
    )
    expect(getAttachedPremiumInfo(value)).toEqual({
      remaining: 106.5,
      total: 300,
    })
  })
})

describe("response header attachment", () => {
  test("attaches and clones response headers on arbitrary objects", () => {
    const value = attachResponseHeaders(
      { ok: true },
      new Headers({
        "x-usage-ratelimit-session": "rem=5.7&rst=2026-04-21T06%3A35%3A37Z",
      }),
    )

    const attachedHeaders = getAttachedResponseHeaders(value)
    expect(attachedHeaders?.get("x-usage-ratelimit-session")).toBe(
      "rem=5.7&rst=2026-04-21T06%3A35%3A37Z",
    )

    attachedHeaders?.set("x-usage-ratelimit-session", "mutated")
    expect(
      getAttachedResponseHeaders(value)?.get("x-usage-ratelimit-session"),
    ).toBe("rem=5.7&rst=2026-04-21T06%3A35%3A37Z")
  })

  test("strips hop-by-hop headers while preserving forwardable quota headers", () => {
    const headers = cloneForwardableResponseHeaders(
      new Headers({
        connection: "keep-alive",
        "content-length": "123",
        "x-usage-ratelimit-session": "rem=5.7&rst=2026-04-21T06%3A35%3A37Z",
        "x-usage-ratelimit-weekly": "rem=74.9&rst=2026-04-27T00%3A00%3A00Z",
      }),
    )

    expect(headers.get("connection")).toBeNull()
    expect(headers.get("content-length")).toBeNull()
    expect(headers.get("x-usage-ratelimit-session")).toBe(
      "rem=5.7&rst=2026-04-21T06%3A35%3A37Z",
    )
    expect(headers.get("x-usage-ratelimit-weekly")).toBe(
      "rem=74.9&rst=2026-04-27T00%3A00%3A00Z",
    )
  })
})

describe("formatStreamLog", () => {
  test("renders in-progress chunk counts on one carriage-returned line", () => {
    const log = formatStreamLog({
      model: "gpt-5-mini",
      chunks: 41,
      done: false,
    })

    expect(log.startsWith("\x1b[2K\r↪ ")).toBe(true)
    expect(log.endsWith(" 41")).toBe(true)
    expect(log).not.toContain("✓")
  })

  test("marks completion with a checkmark and no trailing newline of its own", () => {
    const log = formatStreamLog({
      model: "gpt-5-mini",
      chunks: 42,
      done: true,
    })

    expect(log.startsWith("\x1b[2K\r↪ ")).toBe(true)
    expect(log.endsWith(" 42 ✓")).toBe(true)
  })

  test("shows the premium badge only once the stream completes", () => {
    const premium = { remaining: 10, total: 100 }

    expect(
      formatStreamLog({ model: "gpt-5-mini", chunks: 7, done: false, premium }),
    ).not.toContain("left")
    expect(
      formatStreamLog({ model: "gpt-5-mini", chunks: 7, done: true, premium }),
    ).toContain("left")
  })

  test("renders left badge with at most two decimal places", () => {
    const log = formatStreamLog({
      model: "gpt-5-mini",
      chunks: 42,
      done: true,
      premium: { remaining: 106.567, total: 300 },
    })

    expect(log).toContain("106.57")
    expect(log).not.toContain("106.567")
    expect(log).toContain("left")
  })
})

describe("writeStreamLog throttling", () => {
  beforeEach(() => {
    setSystemTime()
    mock.restore()
    resetStreamLogThrottle()
  })

  afterEach(() => {
    setSystemTime()
    mock.restore()
    resetStreamLogThrottle()
  })

  test("writes the first chunk immediately", () => {
    const write = spyOn(process.stdout, "write").mockImplementation(() => true)
    setSystemTime(new Date(1_000))

    writeStreamLog({ model: "gpt-5-mini", chunks: 1, done: false })

    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]?.[0]).toContain(" 1")
  })

  test("suppresses dense progress until the 150ms window expires", () => {
    const write = spyOn(process.stdout, "write").mockImplementation(() => true)
    setSystemTime(new Date(1_000))
    writeStreamLog({ model: "gpt-5-mini", chunks: 1, done: false })

    setSystemTime(new Date(1_001))
    writeStreamLog({ model: "gpt-5-mini", chunks: 2, done: false })
    setSystemTime(new Date(1_149))
    writeStreamLog({ model: "gpt-5-mini", chunks: 3, done: false })
    expect(write).toHaveBeenCalledTimes(1)

    setSystemTime(new Date(1_150))
    writeStreamLog({ model: "gpt-5-mini", chunks: 4, done: false })
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[1]?.[0]).toContain(" 4")
  })

  test.each([
    { done: true, appendNewline: false },
    { done: false, appendNewline: true },
  ])(
    "writes and resets immediately for done=$done appendNewline=$appendNewline",
    ({ done, appendNewline }) => {
      const write = spyOn(process.stdout, "write").mockImplementation(
        () => true,
      )
      setSystemTime(new Date(1_000))
      writeStreamLog({ model: "gpt-5-mini", chunks: 1, done: false })

      setSystemTime(new Date(1_010))
      writeStreamLog(
        {
          model: "gpt-5-mini",
          chunks: 2,
          done,
          premium: { remaining: 106.5, total: 300 },
        },
        appendNewline,
      )
      expect(write).toHaveBeenCalledTimes(2)
      const output = String(write.mock.calls[1]?.[0])
      if (done) {
        expect(output).toContain(" 2 ✓")
        expect(output).toContain("[")
        expect(output).toContain("106.5")
        expect(output).toContain("left")
        expect(output).toContain("]")
      }
      expect(output.endsWith("\n")).toBe(appendNewline)

      // The next stream may first log progress after its first chunk.
      writeStreamLog({ model: "gpt-4.1", chunks: 2, done: false })
      expect(write).toHaveBeenCalledTimes(3)
      expect(write.mock.calls[2]?.[0]).toContain(" 2")

      writeStreamLog({ model: "gpt-5-mini", chunks: 1, done: false })
      expect(write).toHaveBeenCalledTimes(4)
      expect(write.mock.calls[3]?.[0]).toContain(" 1")
    },
  )
})
