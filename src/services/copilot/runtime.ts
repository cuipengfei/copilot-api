import consola from "consola"
import { randomUUID } from "node:crypto"

import {
  getCopilotAccounts,
  readCopilotAccountById,
} from "@copilot-api/runtime/auth/copilot-accounts"
import {
  getRefreshDeadlineMs,
  logUser,
  notifyGlobalCopilotTokenPublished,
  setupCopilotToken,
  startCopilotRefreshLoop,
} from "@copilot-api/runtime/auth/token"
import { HTTPError } from "@copilot-api/runtime/http/http-error"
import {
  requestContext,
  type RequestContext,
} from "@copilot-api/runtime/http/request-context-store"
import { isOpencodeOauthApp } from "@copilot-api/runtime/providers/api-config"
import { state, type State } from "@copilot-api/runtime/state"
import {
  getOAuthRequestCacheKey,
  getRequestOAuthSessionAccount,
  resolveOAuthSessionAccount,
  unavailableOAuthSessionAccount,
} from "~/lib/auth/oauth-session-account"
import {
  getRequestUpstreamQuotaTarget,
  observeHttpQuota,
  oauthQuotaCredential,
} from "~/lib/providers/upstream-quota-cooldown"
import { getModels } from "~/services/copilot/get-models"
import {
  cacheModels,
  filterCopilotModels,
} from "~/services/copilot/models-cache"
import {
  cacheMacMachineId,
  cacheVSCodeVersion,
  cacheVsCodeSessionId,
  cacheVsCodeDeviceId,
} from "~/services/vscode-env"

const requestRuntimes = new WeakMap<
  RequestContext,
  { targetKey: string | undefined; pending: Promise<State> }
>()
const accountRuntimes = new Map<
  string,
  { token: string; refreshAt: number; ready: Promise<State> }
>()

export async function getCopilotQuotaCredential(model?: string) {
  const accountId = await getRequestOAuthSessionAccount("github-copilot")
  if (accountId) {
    const target = getRequestUpstreamQuotaTarget()
    return oauthQuotaCredential("github-copilot", accountId, {
      ...target,
      model: model ?? target.model,
    })
  }
}

export async function observeCopilotHttpQuota(
  response: Response,
  model?: string,
): Promise<void> {
  if (response.status !== 429 && response.status !== 402) return
  const credential = await getCopilotQuotaCredential(model)
  if (credential) await observeHttpQuota(credential, response)
}

export async function getCopilotSessionAccount(options?: {
  persist?: boolean
}): Promise<string | undefined> {
  if (!state.githubToken || state.githubTokenSource !== "file") return
  return await resolveOAuthSessionAccount(
    "github-copilot",
    async () => {
      const accountIds = (await getCopilotAccounts()).map(
        ({ accountId }) => accountId,
      )
      for (const cachedId of accountRuntimes.keys()) {
        if (!accountIds.includes(cachedId)) accountRuntimes.delete(cachedId)
      }
      return accountIds
    },
    options,
  )
}

// Races the await, not the shared promise: an abort rejects only this caller.
async function raceClientAbort<T>(
  promise: Promise<T>,
  clientSignal?: AbortSignal,
): Promise<T> {
  if (!clientSignal) return await promise
  clientSignal.throwIfAborted()
  const { promise: aborted, reject } = Promise.withResolvers<never>()
  // Listen before awaiting so an abort during init is never missed.
  const onAbort = () => reject(clientSignal.reason as Error)
  clientSignal.addEventListener("abort", onAbort, { once: true })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    clientSignal.removeEventListener("abort", onAbort)
  }
}

export async function resolveCopilotRequestRuntime(
  clientSignal?: AbortSignal,
): Promise<State> {
  clientSignal?.throwIfAborted()
  const request = requestContext.getStore()
  if (!request) return state
  const targetKey = getOAuthRequestCacheKey()
  const existing = requestRuntimes.get(request)
  if (existing && existing.targetKey === targetKey)
    return await raceClientAbort(existing.pending, clientSignal)

  const pending = (async () => {
    const accountId = await getCopilotSessionAccount()
    if (!accountId) {
      request.copilotRuntime = undefined
      return state
    }
    try {
      const runtime = await loadCopilotAccountRuntime(accountId)
      request.copilotRuntime = runtime
      return runtime
    } catch (error) {
      if (error instanceof HTTPError)
        await observeCopilotHttpQuota(error.response)
      throw error
    }
  })()
  const entry = { targetKey, pending }
  requestRuntimes.set(request, entry)
  try {
    return await raceClientAbort(pending, clientSignal)
  } catch (error) {
    if (requestRuntimes.get(request) === entry) {
      requestRuntimes.delete(request)
    }
    throw error
  }
}

async function loadCopilotAccountRuntime(accountId: string): Promise<State> {
  const account = await readCopilotAccountById(accountId)
  if (!account) throw unavailableOAuthSessionAccount("github-copilot")
  const { token } = account
  if (token === state.githubToken && state.copilotToken && state.models) {
    return { ...state }
  }
  const existing = accountRuntimes.get(accountId)
  if (existing?.token === token && existing.refreshAt > Date.now()) {
    return await existing.ready
  }

  const entry = {
    token,
    refreshAt: Infinity,
    ready: prepareCopilotRuntime(token, "file").then(
      ({ runtime, refreshIn, models }) => {
        runtime.models = models
        const modelsRefreshAt = Date.now() + 30 * 60_000
        entry.refreshAt =
          refreshIn === undefined ? modelsRefreshAt : (
            Math.min(getRefreshDeadlineMs(refreshIn), modelsRefreshAt)
          )
        return runtime
      },
      (error: unknown) => {
        if (accountRuntimes.get(accountId) === entry)
          accountRuntimes.delete(accountId)
        throw error
      },
    ),
  }
  accountRuntimes.set(accountId, entry)
  return await entry.ready
}

export async function prepareCopilotRuntime(
  githubToken: string,
  source: NonNullable<State["githubTokenSource"]>,
) {
  if (!state.vsCodeVersion) await cacheVSCodeVersion()
  if (!state.macMachineId) {
    await cacheVsCodeDeviceId()
    cacheMacMachineId()
  }
  if (!state.vsCodeSessionId) cacheVsCodeSessionId()

  const runtime: State = {
    accountType: state.accountType,
    interactionId: randomUUID(),
    forceAgent: state.forceAgent,
    nativeMessages: state.nativeMessages,
    responsesReplayLearned: state.responsesReplayLearned,
    macMachineId: state.macMachineId,
    showToken: state.showToken,
    verbose: state.verbose,
    vsCodeDeviceId: state.vsCodeDeviceId,
    vsCodeSessionId: state.vsCodeSessionId,
    vsCodeVersion: state.vsCodeVersion,
    githubToken,
    githubTokenSource: source,
  }
  await logUser(undefined, runtime)
  const refreshIn = await setupCopilotToken(undefined, runtime)
  const models = filterCopilotModels(
    await getModels(runtime, AbortSignal.timeout(15_000)),
  )
  return { runtime, refreshIn, models }
}

export async function applyCopilotRuntime({
  runtime,
  refreshIn,
  models,
}: Awaited<ReturnType<typeof prepareCopilotRuntime>>): Promise<void> {
  // No async work between publishing credentials and replacing the cache.
  const previousToken = state.copilotToken
  Object.assign(state, {
    githubToken: runtime.githubToken,
    githubTokenSource: runtime.githubTokenSource,
    copilotToken: runtime.copilotToken,
    copilotTrackingId: runtime.copilotTrackingId,
    copilotTelemetryEnabled: runtime.copilotTelemetryEnabled,
    copilotTelemetryEndpoint: runtime.copilotTelemetryEndpoint,
    sku: runtime.sku,
    organizationList: runtime.organizationList,
    enterpriseList: runtime.enterpriseList,
    userName: runtime.userName,
    copilotApiUrl: runtime.copilotApiUrl,
    tokenBasedBilling: runtime.tokenBasedBilling,
    accountType: runtime.accountType,
  })
  notifyGlobalCopilotTokenPublished({
    previousToken,
    nextToken: state.copilotToken,
    telemetryEndpoint: state.copilotTelemetryEndpoint,
    emitTelemetry: !isOpencodeOauthApp(),
  })
  startCopilotRefreshLoop(refreshIn)
  await cacheModels(undefined, undefined, models)
  consola.info(`Logged in as ${state.userName}`)
}

export async function setupCopilotRuntime(
  githubToken: string,
  source: NonNullable<State["githubTokenSource"]>,
): Promise<void> {
  await applyCopilotRuntime(await prepareCopilotRuntime(githubToken, source))
}
