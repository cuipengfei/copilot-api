import consola from "consola"

import {
  copilotBaseUrl,
  copilotModelsHeaders,
} from "@copilot-api/runtime/providers/api-config"
import { HTTPError } from "~/lib/http/error"
import { state, type State } from "@copilot-api/runtime/state"

export type AutoSelectionTier =
  "efficiency" | "balance" | "intelligence" | "fast"

export interface AutoSelectedModel {
  id: string
  supported_endpoints?: Array<string>
}

export interface AutoSelectionOptions {
  tier: AutoSelectionTier
  fusion?: true
  runtime?: State
}

export interface AutoSelectionResponse {
  selected_model: AutoSelectedModel
  session_token: string
  expires_at: number
  discounted_costs?: Record<string, number>
  hydra_scores?: Record<string, number>
}

export const getAutoSelection = async (
  prompt: string,
  { tier, fusion, runtime = state }: AutoSelectionOptions,
): Promise<AutoSelectionResponse> => {
  const headers = {
    ...copilotModelsHeaders(runtime),
    // copilotModelsHeaders 会删除 content-type，POST JSON 需手动补回
    "content-type": "application/json",
  }

  // 最小超时：探测/刷新在网络无响应时不得让启动永久挂起（完整退避留后续工单）
  const response = await fetch(`${copilotBaseUrl(runtime)}/auto`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      prompt,
      tier,
      ...(fusion === true ?
        { has_image: false, fusion: true, hydra_rl_multi_turn: {} }
      : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) {
    // 只记整数状态码：statusText 由上游控制，可能反射请求中的源码片段
    consola.error(`[auto] selection request failed: HTTP ${response.status}`)
    throw new HTTPError("Failed to get auto selection", response)
  }

  return (await response.json()) as AutoSelectionResponse
}
