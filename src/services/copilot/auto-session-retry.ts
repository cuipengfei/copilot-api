import consola from "consola"

import {
  getAutoSessionForModel,
  invalidateAutoSessionPairing,
  type AutoSessionSelection,
  type AutoSessionSource,
} from "./auto-session"
import { state, type State } from "@copilot-api/runtime/state"
import {
  createHttpErrorWithCause,
  extractErrorMessage,
  readErrorBodyJson,
} from "~/services/copilot/error-body"

interface RequestContext {
  authorizationToken: string
  githubToken: string | undefined
  copilotToken: string | undefined
  runtime: State
  selection?: AutoSessionSelection
}

const requests = new WeakMap<Record<string, string>, RequestContext>()

const getAuthToken = (headers: Record<string, string>): string => {
  for (const name in headers) {
    if (name.toLowerCase() === "authorization") {
      return /^Bearer\s+(.+)$/i.exec(headers[name])?.[1] ?? ""
    }
  }
  return ""
}

const getSelectionAuthToken = (
  headers: Record<string, string>,
  context: RequestContext,
): string => {
  const { authorizationToken, githubToken, copilotToken, runtime } = context
  if (
    authorizationToken !== ""
    && getAuthToken(headers) === authorizationToken
    && githubToken === runtime.githubToken
    && copilotToken === runtime.copilotToken
    && (authorizationToken === copilotToken
      || authorizationToken === githubToken)
  ) {
    return copilotToken ?? ""
  }
  return ""
}

const isTokenRejectionStatus = (status: number): boolean =>
  status === 400 || status === 401

export const getResponseErrorMessage = async (
  response: Response,
): Promise<string | undefined> =>
  extractErrorMessage(await readErrorBodyJson(response))

export const attachAutoSessionToken = async (
  headers: Record<string, string>,
  model: string,
  endpoint: string,
  runtime: State = state,
): Promise<void> => {
  // Messages proxy uses GitHub auth; retain its Copilot association for this request only.
  const context: RequestContext = requests.get(headers) ?? {
    authorizationToken: getAuthToken(headers),
    githubToken: runtime.githubToken,
    copilotToken: runtime.copilotToken,
    runtime,
  }
  requests.set(headers, context)
  const selection = await getAutoSessionForModel({
    model,
    endpoint,
    authToken: getSelectionAuthToken(headers, context),
    runtime,
  })
  for (const name in headers) {
    if (name.toLowerCase() === "copilot-session-token") delete headers[name]
  }
  context.selection =
    getSelectionAuthToken(headers, context) ? selection : undefined
  if (context.selection) {
    headers["Copilot-Session-Token"] = context.selection.sessionToken
  }
}

const isSessionTokenErrorMessage = (
  errorMessage: string | undefined,
): boolean =>
  errorMessage !== undefined
  && /(?:session[\s_-]*token|copilot[\s_-]*session)/i.test(errorMessage)
  && /(?:invalid|expired|rejected|mismatch|not valid|not accepted)/i.test(
    errorMessage,
  )

const shouldRetryTokenRejection = async (
  response: Response,
): Promise<boolean> => {
  let errorMessage: string | undefined
  try {
    errorMessage = await getResponseErrorMessage(response)
  } catch (readError) {
    throw createHttpErrorWithCause({
      message: "Upstream request failed",
      response,
      cause: readError,
    })
  }
  if (errorMessage?.toLowerCase().includes("belong")) return false
  if (response.status === 400) {
    return isSessionTokenErrorMessage(errorMessage)
  }
  return true
}

interface AdvanceAutoSessionOptions {
  headers: Record<string, string>
  context: RequestContext
  selection: AutoSessionSelection
  excludedSources: Set<AutoSessionSource>
  model: string
  endpoint: string
  status: number
}

const advanceAutoSessionSelection = async ({
  headers,
  context,
  selection,
  excludedSources,
  model,
  endpoint,
  status,
}: AdvanceAutoSessionOptions): Promise<AutoSessionSelection | undefined> => {
  excludedSources.add(selection.source)
  if (getSelectionAuthToken(headers, context)) {
    invalidateAutoSessionPairing(model, selection.sessionToken, context.runtime)
  }
  consola.info(
    `[auto-session] rejected model=${JSON.stringify(model)} endpoint=${JSON.stringify(endpoint)} source=${selection.source} expected_discount=${selection.expectedDiscount}% reason=http_${status}`,
  )
  delete headers["Copilot-Session-Token"]
  context.selection = undefined
  const nextSelection = await getAutoSessionForModel({
    model,
    endpoint,
    authToken: getSelectionAuthToken(headers, context),
    runtime: context.runtime,
    excludedSources,
    waitForDiscovery: false,
  })
  if (!nextSelection || !getSelectionAuthToken(headers, context)) {
    return undefined
  }
  headers["Copilot-Session-Token"] = nextSelection.sessionToken
  context.selection = nextSelection
  return nextSelection
}

// Each HTTP chain tries a source at most once; connection-bound errors remain
// the caller's compatibility retry, and background discovery never blocks fallback.
export const retryAfterAutoSessionTokenRejection = async (
  response: Response,
  headers: Record<string, string>,
  model: string,
  endpoint: string,
  retry: () => Promise<Response>,
): Promise<Response> => {
  const context = requests.get(headers)
  if (context === undefined) return response
  const excludedSources = new Set<AutoSessionSource>()
  let selection = context.selection
  // An Auto-first chain already skipped Fusion; do not upgrade mid-request.
  if (selection?.source === "auto") excludedSources.add("fusion")
  while (
    selection !== undefined
    && headers["Copilot-Session-Token"] === selection.sessionToken
    && isTokenRejectionStatus(response.status)
  ) {
    if (!(await shouldRetryTokenRejection(response))) return response
    selection = await advanceAutoSessionSelection({
      headers,
      context,
      selection,
      excludedSources,
      model,
      endpoint,
      status: response.status,
    })
    response = await retry()
  }
  return response
}
