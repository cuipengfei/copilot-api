import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
import consola from "consola"

import * as copilotAccounts from "@copilot-api/runtime/auth/copilot-accounts"
import * as credentialStore from "@copilot-api/runtime/auth/credential-store"
import * as config from "@copilot-api/runtime/config"
import { getConfig } from "@copilot-api/runtime/config/config-store"
import * as copilotProvider from "@copilot-api/runtime/providers/github-copilot-provider"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { state } from "@copilot-api/runtime/state"

const originalState = { ...state }
const originalAuth = getConfig().auth
const originalLogLevel = consola.level
let environmentToken: string | undefined
let fileToken: string | null = null
let enabledProviders: Array<string> = []
let copilotEnabled = true
let setupAction: () => Promise<void> = () => Promise.resolve()
let authenticatedToken: string | undefined
let exposed = false

await mock.module("~/auth", () => ({ runProviderSetup: () => setupAction() }))
// Static imports cannot enforce this test's real-module-before-mock order.
const actualCopilotRuntime = await import("~/services/copilot/runtime")
await mock.module("~/services/copilot/runtime", () => ({
  ...actualCopilotRuntime,
  setupCopilotRuntime: (
    token: string,
    source: NonNullable<typeof state.githubTokenSource>,
  ) => {
    authenticatedToken = token
    state.githubToken = token
    state.githubTokenSource = source
    return Promise.resolve()
  },
}))
// Load real exports after the runtime mock; static imports run before mock setup.
const actualAutoSession = await import("~/services/copilot/auto-session")
await mock.module("~/services/copilot/auto-session", () => ({
  ...actualAutoSession,
  STARTUP_PROBE_BUDGET_MS: 3_000,
  prewarmAutoSession: () => Promise.resolve(),
  invalidateAutoSession: () => {},
  resumeAutoSessionDiscoveryAfterRotation: () => {},
}))
await mock.module("@copilot-api/runtime/providers/opencode", () => ({
  initOpencodeVersion: () => Promise.resolve(),
  getCachedOpencodeVersion: () => undefined,
}))
await mock.module("@copilot-api/runtime/storage/paths", () => ({
  PATHS,
  ensurePaths: () => Promise.resolve(),
}))
// Load real exports after the paths mock; static imports run before mock setup.
const actualModelsDevCache =
  await import("@copilot-api/runtime/catalog/models-dev-cache")
await mock.module("@copilot-api/runtime/catalog/models-dev-cache", () => ({
  ...actualModelsDevCache,
  startModelsDevCache: () => Promise.resolve(),
}))
await mock.module("~/lib/http/proxy", () => ({ initProxyFromEnv: () => {} }))
await mock.module("~/lib/http/tls", () => ({ enableSystemCACompat: () => {} }))
await mock.module("~/server", () => ({
  createServer: () => ({ fetch: () => new Response(null) }),
}))
await mock.module("srvx", () => ({
  serve: () => {
    exposed = true
    return { close: () => Promise.resolve() }
  },
}))

const { runServer } = await import("~/start")
const options = {
  host: "127.0.0.1",
  port: 4141,
  verbose: false,
  showToken: false,
  proxyEnv: false,
  forceAgent: false,
  nativeMessages: false,
}

beforeEach(() => {
  Object.assign(state, originalState, {
    githubToken: undefined,
    models: undefined,
  })
  getConfig().auth = { apiKeys: [] }
  environmentToken = undefined
  fileToken = null
  enabledProviders = []
  copilotEnabled = true
  authenticatedToken = undefined
  exposed = false
  setupAction = () => Promise.resolve()
  spyOn(credentialStore, "readGitHubTokenFromEnv").mockImplementation(
    () => environmentToken,
  )
  spyOn(copilotAccounts, "readSelectedGitHubToken").mockImplementation(() =>
    Promise.resolve(fileToken),
  )
  spyOn(config, "mergeConfigWithDefaults").mockReturnValue({})
  spyOn(config, "listEnabledProviders").mockImplementation(
    () => enabledProviders,
  )
  spyOn(copilotProvider, "isGitHubCopilotEnabled").mockImplementation(
    () => copilotEnabled,
  )
})

afterEach(() => {
  Object.assign(state, originalState)
  getConfig().auth = originalAuth
  consola.level = originalLogLevel
  mock.restore()
})

test.each([
  {
    source: "cli",
    cli: "cli-token",
    env: "env-token",
    file: "file-token",
    expected: "cli-token",
  },
  {
    source: "env",
    cli: undefined,
    env: "env-token",
    file: "file-token",
    expected: "env-token",
  },
  {
    source: "file",
    cli: undefined,
    env: undefined,
    file: "file-token",
    expected: "file-token",
  },
])(
  "selects $source credentials when multiple token sources are available",
  async ({ source, cli, env, file, expected }) => {
    environmentToken = env
    fileToken = file
    await runServer({ ...options, githubToken: cli })
    expect(authenticatedToken).toBe(expected)
    expect(state.githubTokenSource).toBe(source)
    expect(exposed).toBe(true)
  },
)

test("starts provider-only mode without using disabled Copilot credentials", async () => {
  copilotEnabled = false
  enabledProviders = ["local-provider"]
  environmentToken = "copilot-env-token"
  await runServer({
    ...options,
    githubToken: "copilot-cli-token",
    proxyEnv: true,
    verbose: true,
  })
  expect(authenticatedToken).toBeUndefined()
  expect(state.githubToken).toBeUndefined()
  expect(exposed).toBe(true)
})

test("rejects startup with every provider disabled before opening a server", async () => {
  copilotEnabled = false
  const error = await runServer(options).then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("No enabled providers found")
  expect(exposed).toBe(false)
})

test("starts Copilot mode after interactive setup supplies credentials", async () => {
  setupAction = () => {
    fileToken = "new-login-token"
    return Promise.resolve()
  }
  await runServer(options)
  expect(authenticatedToken).toBe("new-login-token")
  expect(state.githubTokenSource).toBe("file")
  expect(exposed).toBe(true)
})

test("starts a newly configured provider without Copilot credentials", async () => {
  setupAction = () => {
    enabledProviders = ["new-provider"]
    return Promise.resolve()
  }
  await runServer(options)
  expect(authenticatedToken).toBeUndefined()
  expect(exposed).toBe(true)
})

test("rejects unsuccessful interactive setup before exposing a server", async () => {
  const error = await runServer(options).then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("Failed to configure any provider")
  expect(exposed).toBe(false)
})
