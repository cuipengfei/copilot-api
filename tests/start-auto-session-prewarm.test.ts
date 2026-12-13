import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import consola from "consola"

import type * as StartModule from "../src/start"

import * as tokens from "@copilot-api/runtime/auth/token"
import * as autoSession from "~/services/copilot/auto-session"
import * as config from "@copilot-api/runtime/config"
import * as modelCache from "../src/services/copilot/models-cache"
import * as vscodeEnv from "../src/services/vscode-env"

const callOrder: Array<string> = []

describe("runServer auto-session prewarm order", () => {
  beforeEach(async () => {
    callOrder.length = 0

    spyOn(modelCache, "cacheModels").mockImplementation(() => {
      callOrder.push("cacheModels")
      return Promise.resolve()
    })
    spyOn(vscodeEnv, "cacheVSCodeVersion").mockResolvedValue(undefined)
    spyOn(vscodeEnv, "cacheMacMachineId").mockImplementation(() => undefined)
    spyOn(vscodeEnv, "cacheVsCodeSessionId").mockImplementation(() => undefined)
    spyOn(vscodeEnv, "cacheVsCodeDeviceId").mockResolvedValue(undefined)
    spyOn(autoSession, "prewarmAutoSession").mockImplementation(() => {
      callOrder.push("prewarmAutoSession")
      return Promise.resolve()
    })
    spyOn(config, "mergeConfigWithDefaults").mockImplementation(() => ({}))

    await mock.module("@copilot-api/runtime/providers/opencode", () => ({
      getCachedOpencodeVersion: () => undefined,
      initOpencodeVersion: async () => {},
    }))

    await mock.module("@copilot-api/runtime/storage/paths", () => ({
      PATHS: {
        APP_DIR: "/tmp/copilot-api-test",
        CONFIG_PATH: "/tmp/copilot-api-test/config.json",
      },
      ensurePaths: async () => {},
    }))

    spyOn(tokens, "setupCopilotToken").mockResolvedValue(undefined)
    spyOn(tokens, "logUser").mockResolvedValue(undefined)
    await mock.module("~/services/copilot/get-models", () => ({
      getModels: () => Promise.resolve({ object: "list", data: [] }),
    }))

    await mock.module("srvx", () => ({
      serve: () => ({ close: () => Promise.resolve() }),
    }))

    await mock.module("../src/server", () => ({
      createServer: () => ({ fetch: () => new Response(null) }),
    }))
  })

  afterEach(() => {
    mock.restore()
  })

  test("runs prewarmAutoSession after cacheModels", async () => {
    // A static import would run before the startup dependency mocks are installed.
    const startModule = (await import(
      `../src/start?test=${Date.now()}-${Math.random()}`
    )) as typeof StartModule

    await startModule.runServer({
      port: 4141,
      host: "127.0.0.1",
      verbose: false,
      githubToken: "provided-token",
      showToken: false,
      proxyEnv: false,
      forceAgent: false,
      nativeMessages: false,
    })

    expect(callOrder).toEqual(["cacheModels", "prewarmAutoSession"])
  })

  test.each([{ flag: false }, { flag: true }])(
    "treats CLI -F as a deprecated no-op (flag=$flag)",
    async ({ flag }) => {
      // A static import would run before the startup dependency mocks are installed.
      const startModule = (await import(
        `../src/start?test=${Date.now()}-${Math.random()}`
      )) as typeof StartModule
      const warn = spyOn(consola, "warn").mockImplementation(
        Object.assign(() => {}, { raw: () => {} }),
      )

      try {
        await startModule.runServer({
          port: 4141,
          host: "127.0.0.1",
          verbose: false,
          githubToken: "provided-token",
          showToken: false,
          proxyEnv: false,
          forceAgent: flag,
          nativeMessages: false,
        })

        const deprecationWarnings = warn.mock.calls.filter(
          ([message]) =>
            typeof message === "string"
            && message.includes("-F")
            && message.includes("deprecated"),
        )
        expect(deprecationWarnings).toHaveLength(flag ? 1 : 0)
      } finally {
        warn.mockRestore()
      }
    },
  )
})
