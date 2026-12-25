import { getUpstreamTransportConfig } from "@copilot-api/runtime/config"
import {
  copilotBaseUrl,
  copilotHeaders,
} from "@copilot-api/runtime/providers/api-config"
import { logCopilotRateLimits } from "@copilot-api/runtime/providers/copilot-rate-limit"
import { assertGitHubCopilotEnabled } from "@copilot-api/runtime/providers/github-copilot-provider"
import { HTTPError } from "~/lib/http/error"
import { attachResponseHeaders } from "~/lib/response-headers"
import { setRequestUpstreamQuotaTarget } from "~/lib/providers/upstream-quota-cooldown"
import type { SystemOneUsage } from "~/lib/types/decisions"
import {
  observeCopilotHttpQuota,
  resolveCopilotRequestRuntime,
} from "~/services/copilot/runtime"
import { fetchUpstreamWithLifecycle } from "~/services/upstream-http"

export interface SystemOneRequest {
  model: string
  state: unknown
  questions: Record<string, unknown>
  assets?: Record<string, unknown>
  [key: string]: unknown
}

export interface SystemOneResponse {
  answers: Record<string, unknown>
  model: string
  usage?: SystemOneUsage
  [key: string]: unknown
}

export const createSystemOne = async (
  payload: SystemOneRequest,
  signal?: AbortSignal,
): Promise<SystemOneResponse> => {
  assertGitHubCopilotEnabled()
  setRequestUpstreamQuotaTarget(payload.model)

  const runtime = await resolveCopilotRequestRuntime(signal)
  if (!runtime.copilotToken) throw new Error("Copilot token not found")

  const transportConfig = getUpstreamTransportConfig()
  const response = await fetchUpstreamWithLifecycle(
    `${copilotBaseUrl(runtime)}/v1/systemone`,
    {
      method: "POST",
      headers: copilotHeaders(runtime),
      body: JSON.stringify(payload),
      signal,
    },
    {
      clientSignal: signal,
      headersTimeoutMs: transportConfig.headersTimeoutMs,
      streamInactivityTimeoutMs: transportConfig.streamInactivityTimeoutMs,
    },
  )

  logCopilotRateLimits(response.headers)

  if (!response.ok) {
    await observeCopilotHttpQuota(response, payload.model)
    throw new HTTPError("Failed to create systemone", response)
  }

  const result = (await response.json()) as SystemOneResponse
  return attachResponseHeaders(result, response.headers)
}
