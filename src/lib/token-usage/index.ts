import { debugExecution } from "~/lib/logger"
import { currentAttempt } from "~/lib/http/attempt"
import {
  requestContext,
  generateTraceId,
  type RequestContext,
} from "~/lib/http/request-context"
import {
  GITHUB_COPILOT_PROVIDER,
  getRequestCopilotRuntime,
} from "@copilot-api/runtime/providers/github-copilot-provider"
import type {
  CopilotUsage,
  CopilotUsageTokens,
  PersistedTokenUsageEvent,
  TokenUsageEndpoint,
  TokenUsageSource,
  TokenUsageTokenDetail,
  UsageTokens,
} from "@copilot-api/core/types/token-usage"

import { EventBus } from "../plugins/event-bus"
import type { GatewayApiKeyConfig } from "@copilot-api/core/types/api-key"
import { getExchangeRates } from "@copilot-api/runtime/config"
import {
  toUsdCostNanos,
  type ExchangeRatesConfig,
} from "@copilot-api/core/currency"
import {
  resolveTokenUsageCost,
  xaiUsdTicksToCost,
  type TokenUsagePricingConfig,
} from "./pricing"
import {
  enqueueTokenUsageWrite,
  hasAnyToken,
  normalizeOptionalToken,
  normalizeToken,
  resolveTotalTokens,
} from "./store"

export {
  closeUsageStore,
  getTokenUsageDailySummary,
  getTokenUsageEventsPage,
  getTokenUsageSessionsPage,
  getTokenUsageSummary,
  normalizeOptionalToken,
  normalizeToken,
  pruneTokenUsageEvents,
  startTokenUsageRetention,
} from "./store"

export type {
  CopilotUsage,
  CopilotUsageTokens,
  TokenUsageDailyBucket,
  TokenUsageDailySummary,
  TokenUsageCost,
  TokenUsageEventCost,
  TokenUsageEndpoint,
  TokenUsageEventRecord,
  TokenUsageEventsPage,
  TokenUsageModelSummary,
  TokenUsagePeriod,
  TokenUsageSessionsPage,
  TokenUsageSessionSummary,
  TokenUsageSource,
  TokenUsageTokenDetail,
  TokenUsageSummary,
  TokenUsageTotals,
  UsageTokens,
} from "@copilot-api/core/types/token-usage"

export interface TokenUsageEventInput extends UsageTokens {
  apiKey?: Pick<GatewayApiKeyConfig, "id" | "name">
  copilotUsage?: CopilotUsageTokens | null
  baseUrl?: string | null
  codexPlanType?: string
  upstreamCredential?: string | null
  upstreamRequestId?: string | null
  serviceTier?: string | null
  endpoint: TokenUsageEndpoint
  fallbackSessionId?: string | null
  model: string
  modelsDevProviderId?: string | null
  pricing?: TokenUsagePricingConfig | null
  pricingCurrency?: string | null
  providerName?: string | null
  rootSessionId?: string | null
  sessionId?: string | null
  source: TokenUsageSource
  traceId?: string | null
  exchangeRates?: ExchangeRatesConfig
  pluginRequest?: RequestContext["pluginRequest"]
  requestTiming?: RequestContext["requestTiming"]
  userAgent?: string
}

interface TokenUsageRecorderOptions {
  baseUrl?: string | null
  serviceTier?: string | null
  endpoint: TokenUsageEndpoint
  fallbackSessionId?: string | null
  model: string
  modelsDevProviderId?: string | null
  pricing?: TokenUsagePricingConfig | null
  pricingCurrency?: string | null
  providerName?: string | null
  sessionId?: string | null
  source: TokenUsageSource
  traceId?: string | null
  upstreamCredential?: string | null
}

type CopilotTokenUsageRecorderOptions = Omit<
  TokenUsageRecorderOptions,
  "providerName" | "source"
>

type ProviderTokenUsageRecorderOptions = Omit<
  TokenUsageRecorderOptions,
  "source"
>

interface TokenUsageEventMap {
  "token_usage.recorded": PersistedTokenUsageEvent
}

const tokenUsageEventBus = new EventBus<TokenUsageEventMap>()
const USER_AGENT_MAX_LENGTH = 64

function resolveTraceId(traceId: string | null | undefined): string {
  return (
    traceId?.trim() || requestContext.getStore()?.traceId || generateTraceId()
  )
}

export function resolveTokenUsageSessionId(
  sessionId: string | null | undefined,
  fallbackSessionId?: string | null,
): string {
  const store = requestContext.getStore()
  return (
    store?.sessionAffinity?.trim()
    || store?.rootSessionId?.trim()
    || sessionId?.trim()
    || fallbackSessionId?.trim()
    || ""
  )
}

function resolveUserId(input: TokenUsageEventInput): string {
  if (input.source === "provider") {
    return input.providerName?.trim() || ""
  }
  return getRequestCopilotRuntime().userName?.trim() || ""
}

function resolveTokenDetails(
  details: Array<TokenUsageTokenDetail> | null | undefined,
): {
  nano_cost_cache_read: number | null
  nano_cost_cache_write: number | null
  nano_cost_input: number | null
  nano_cost_output: number | null
} {
  if (!Array.isArray(details)) {
    return {
      nano_cost_cache_read: null,
      nano_cost_cache_write: null,
      nano_cost_input: null,
      nano_cost_output: null,
    }
  }

  const result = {
    nano_cost_cache_read: 0,
    nano_cost_cache_write: 0,
    nano_cost_input: 0,
    nano_cost_output: 0,
  }

  for (const detail of details) {
    if (!detail || typeof detail.token_count !== "number") {
      continue
    }

    const cost =
      Math.round(
        (detail.token_count / Math.max(1, detail.batch_size || 1))
          * (detail.cost_per_batch || 0),
      ) || 0

    switch (detail.token_type) {
      case "input": {
        result.nano_cost_input += cost
        break
      }
      case "cache_read": {
        result.nano_cost_cache_read += cost
        break
      }
      case "cache_write": {
        result.nano_cost_cache_write += cost
        break
      }
      case "output": {
        result.nano_cost_output += cost
        break
      }
    }
  }

  return result
}

function resolveUpstreamCredential(
  input: Pick<
    TokenUsageEventInput,
    "source" | "providerName" | "upstreamCredential"
  >,
  context: RequestContext | undefined = requestContext.getStore(),
): string | undefined {
  if (input.upstreamCredential !== undefined)
    return input.upstreamCredential ?? undefined
  const provider =
    input.source === "copilot" ?
      GITHUB_COPILOT_PROVIDER
    : input.providerName?.trim()
  return provider ? context?.upstreamCredentials?.get(provider) : undefined
}

function toPersistedEvent(
  rawInput: TokenUsageEventInput,
): PersistedTokenUsageEvent | null {
  const totalNanoAiu =
    normalizeOptionalToken(rawInput.copilotUsage?.total_nano_aiu)
    ?? normalizeOptionalToken(rawInput.total_nano_aiu)
  const input = { ...rawInput, total_nano_aiu: totalNanoAiu }
  const now = new Date()
  const cost = resolveTokenUsageCost({ ...input, at: now })
  if (input.endpoint !== "alpha_search" && !hasAnyToken(input) && !cost) {
    return null
  }

  const timing = input.requestTiming ?? requestContext.getStore()?.requestTiming
  const apiKey = input.apiKey ?? requestContext.getStore()?.apiKey
  return {
    ...(process.env.COPILOT_API_POSTGRES_URL !== undefined ?
      { usage_event_id: crypto.randomUUID() }
    : {}),
    api_key_id: apiKey?.id ?? null,
    api_key_name: apiKey?.name ?? null,
    api_key_cost_nanos:
      cost ?
        toUsdCostNanos(
          cost.currency,
          cost.total_cost_nanos,
          input.exchangeRates ?? getExchangeRates(),
        )
      : null,
    request_id: timing?.id ?? null,
    first_token_ms: timing?.firstTokenMs ?? null,
    duration_ms: timing?.durationMs ?? null,
    safeguard_duration_ms: timing?.safeguardDurationMs ?? null,
    request_outcome: timing?.outcome ?? null,
    cache_creation_input_tokens: normalizeToken(
      input.cache_creation_input_tokens,
    ),
    cache_read_input_tokens: normalizeToken(input.cache_read_input_tokens),
    cost_currency: cost?.currency ?? null,
    cost_source: cost?.source ?? null,
    created_at_ms: now.getTime(),
    created_at_utc: now.toISOString(),
    endpoint: input.endpoint,
    input_tokens: normalizeToken(input.input_tokens),
    model: input.model.trim() || "unknown",
    ...resolveTokenDetails(input.copilotUsage?.token_details),
    output_tokens: normalizeToken(input.output_tokens),
    provider_name: input.providerName?.trim() || null,
    root_session_id:
      input.rootSessionId === null ?
        null
      : input.rootSessionId?.trim()
        || requestContext.getStore()?.rootSessionId?.trim()
        || null,
    session_id: resolveTokenUsageSessionId(
      input.sessionId,
      input.fallbackSessionId,
    ),
    source: input.source,
    total_nano_aiu: totalNanoAiu ?? null,
    total_cost_nanos: cost?.total_cost_nanos ?? null,
    total_tokens: resolveTotalTokens(input),
    trace_id: resolveTraceId(input.traceId),
    user_agent: (
      input.userAgent
      ?? requestContext.getStore()?.userAgent
      ?? ""
    ).slice(0, USER_AGENT_MAX_LENGTH),
    user_id: resolveUserId(input),
    upstream_request_id: input.upstreamRequestId?.trim() || null,
  }
}

tokenUsageEventBus.subscribe("token_usage.recorded", enqueueTokenUsageWrite)

export function recordTokenUsageEvent(input: TokenUsageEventInput): void {
  const event = toPersistedEvent(input)
  if (!event) {
    return
  }

  const context = requestContext.getStore()
  if (context?.apiKey && event.upstream_request_id) {
    const usageId = JSON.stringify([
      event.source,
      event.provider_name,
      event.endpoint,
      event.upstream_request_id,
    ])
    context.apiKeyUsageIds ??= new Set()
    if (context.apiKeyUsageIds.has(usageId)) return
    context.apiKeyUsageIds.add(usageId)
  }
  context?.rateLimitLease?.settleTokens(event.total_tokens)
  debugExecution("execution.usage", {
    traceId: event.trace_id,
    requestId: event.request_id,
    attempt: currentAttempt.getStore()?.number,
    endpoint: event.endpoint,
    provider: event.provider_name ?? event.source,
    model: event.model,
    inputTokens: event.input_tokens,
    outputTokens: event.output_tokens,
    cacheReadTokens: event.cache_read_input_tokens,
    cacheWriteTokens: event.cache_creation_input_tokens,
    tokens: event.total_tokens,
  })
  const observer = input.pluginRequest ?? context?.pluginRequest
  const timing = input.requestTiming ?? context?.requestTiming
  if (timing) timing.hasUsage = true
  observer?.setSessionId(event.session_id)
  observer?.recordUsage(event)
  tokenUsageEventBus.publish("token_usage.recorded", {
    ...event,
    upstream_credential: resolveUpstreamCredential(input) ?? null,
  })
}

export type UsageRecorder = (
  usage: UsageTokens,
  copilotUsage?: CopilotUsageTokens | null,
  codexPlanType?: string,
) => void

// One recorder belongs to one upstream call. Separate calls (including tool
// work and safeguards) settle independently even when they share a trace.
export function createTokenUsageRecorder(
  options: TokenUsageRecorderOptions,
): UsageRecorder {
  const store = requestContext.getStore()
  const traceId = resolveTraceId(options.traceId)
  const apiKey = store?.apiKey
  const rootSessionId = store?.rootSessionId ?? null
  const sessionId = resolveTokenUsageSessionId(
    options.sessionId,
    options.fallbackSessionId,
  )
  const exchangeRates = getExchangeRates()
  const pluginRequest = store?.pluginRequest
  const requestTiming = store?.requestTiming
  const userAgent = store?.userAgent ?? ""
  const upstreamCredential = resolveUpstreamCredential(options)

  pluginRequest?.setSessionId(sessionId)
  let settled = false
  return (usage, copilotUsage, codexPlanType) => {
    if (settled) return
    settled = true
    recordTokenUsageEvent({
      codexPlanType,
      ...usage,
      ...options,
      copilotUsage,
      apiKey,
      rootSessionId,
      sessionId,
      traceId,
      exchangeRates,
      pluginRequest,
      requestTiming,
      userAgent,
      upstreamCredential:
        options.upstreamCredential !== undefined ?
          options.upstreamCredential
        : (resolveUpstreamCredential(options)
          ?? resolveUpstreamCredential(options, store)
          ?? upstreamCredential),
    })
  }
}

export function createCopilotTokenUsageRecorder(
  options: CopilotTokenUsageRecorderOptions,
): UsageRecorder {
  return createTokenUsageRecorder({
    ...options,
    source: "copilot",
  })
}

export function createProviderTokenUsageRecorder(
  options: ProviderTokenUsageRecorderOptions,
): UsageRecorder {
  return createTokenUsageRecorder({
    ...options,
    source: "provider",
  })
}

export function normalizeOpenAIUsage(
  usage:
    | {
        completion_tokens?: number
        cost?: number
        cost_in_usd_ticks?: number
        prompt_tokens?: number
        total_tokens?: number
        prompt_cache_hit_tokens?: number
        prompt_cache_miss_tokens?: number
        prompt_tokens_details?: {
          cache_creation_input_tokens?: number
          cached_tokens?: number
        }
      }
    | null
    | undefined,
): UsageTokens {
  const cost =
    xaiUsdTicksToCost(usage?.cost_in_usd_ticks)
    ?? normalizeOptionalCost(usage?.cost)
  if (
    usage
    && (Object.hasOwn(usage, "prompt_cache_hit_tokens")
      || Object.hasOwn(usage, "prompt_cache_miss_tokens"))
  ) {
    return {
      ...(cost !== undefined && { cost }),
      cache_read_input_tokens: normalizeToken(usage.prompt_cache_hit_tokens),
      input_tokens: normalizeToken(usage.prompt_cache_miss_tokens),
      output_tokens: normalizeToken(usage.completion_tokens),
      total_tokens: normalizeOptionalToken(usage.total_tokens),
    }
  }

  const promptDetails = usage?.prompt_tokens_details
  const hasCacheCreationTokens = Boolean(
    promptDetails
    && Object.hasOwn(promptDetails, "cache_creation_input_tokens"),
  )
  const hasCachedTokens = Boolean(
    promptDetails && Object.hasOwn(promptDetails, "cached_tokens"),
  )
  const cachedTokens = normalizeToken(promptDetails?.cached_tokens)
  const cacheCreationTokens = normalizeToken(
    promptDetails?.cache_creation_input_tokens,
  )
  const promptTokens = normalizeToken(usage?.prompt_tokens)
  return {
    ...(cost !== undefined && { cost }),
    ...(hasCacheCreationTokens && {
      cache_creation_input_tokens: cacheCreationTokens,
    }),
    ...(hasCachedTokens && {
      cache_read_input_tokens: cachedTokens,
    }),
    input_tokens: Math.max(
      0,
      promptTokens - cachedTokens - cacheCreationTokens,
    ),
    output_tokens: normalizeToken(usage?.completion_tokens),
    total_tokens: normalizeOptionalToken(usage?.total_tokens),
  }
}

export function normalizeResponsesUsage(
  usage:
    | {
        cached_tokens?: number
        cache_write_tokens?: number
        cost?: number
        cost_in_usd_ticks?: number
        input_tokens?: number
        input_tokens_details?: {
          cached_tokens?: number
          cache_write_tokens?: number
        }
        output_tokens?: number
        total_tokens?: number
      }
    | null
    | undefined,
): UsageTokens {
  const cachedTokens = normalizeToken(
    usage?.input_tokens_details?.cached_tokens ?? usage?.cached_tokens,
  )
  const cacheWriteTokens = normalizeToken(
    usage?.input_tokens_details?.cache_write_tokens
      ?? usage?.cache_write_tokens,
  )
  const inputTokens = normalizeToken(usage?.input_tokens)
  return {
    ...(cacheWriteTokens > 0 && {
      cache_creation_input_tokens: cacheWriteTokens,
    }),
    cache_read_input_tokens: cachedTokens,
    cost:
      xaiUsdTicksToCost(usage?.cost_in_usd_ticks)
      ?? normalizeOptionalCost(usage?.cost),
    input_tokens: Math.max(0, inputTokens - cachedTokens - cacheWriteTokens),
    output_tokens: normalizeToken(usage?.output_tokens),
    total_tokens: normalizeOptionalToken(usage?.total_tokens),
  }
}

export function normalizeAnthropicUsage(
  usage:
    | {
        cache_creation_input_tokens?: number
        cache_read_input_tokens?: number
        cost?: number
        input_tokens?: number
        output_tokens?: number
        total_tokens?: number
      }
    | null
    | undefined,
): UsageTokens {
  return {
    cache_creation_input_tokens: normalizeOptionalToken(
      usage?.cache_creation_input_tokens,
    ),
    cache_read_input_tokens: normalizeOptionalToken(
      usage?.cache_read_input_tokens,
    ),
    cost: normalizeOptionalCost(usage?.cost),
    input_tokens: normalizeOptionalToken(usage?.input_tokens),
    output_tokens: normalizeOptionalToken(usage?.output_tokens),
    total_tokens: normalizeOptionalToken(usage?.total_tokens),
  }
}

export function mergeAnthropicUsage(
  current: UsageTokens,
  next: UsageTokens,
): UsageTokens {
  return {
    cache_creation_input_tokens:
      next.cache_creation_input_tokens ?? current.cache_creation_input_tokens,
    cache_read_input_tokens:
      next.cache_read_input_tokens ?? current.cache_read_input_tokens,
    cost: next.cost ?? current.cost,
    input_tokens: next.input_tokens ?? current.input_tokens,
    output_tokens: next.output_tokens ?? current.output_tokens,
    total_nano_aiu: next.total_nano_aiu ?? current.total_nano_aiu,
    total_tokens: next.total_tokens ?? current.total_tokens,
  }
}

function normalizeOptionalCost(
  value: number | null | undefined,
): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ?
      value
    : undefined
}

/**
 * Convert API response CopilotUsage field to CopilotUsageTokens for recorder.
 * Returns empty object when input is absent.
 */
export function mergeCopilotUsage(
  current: CopilotUsageTokens,
  next: CopilotUsageTokens,
): CopilotUsageTokens {
  return {
    token_details: next.token_details ?? current.token_details,
    total_nano_aiu: next.total_nano_aiu ?? current.total_nano_aiu,
  }
}

export function copilotUsageToTokens(
  copilotUsage: CopilotUsage | null | undefined,
): CopilotUsageTokens {
  if (!copilotUsage) {
    return {}
  }
  return {
    token_details: copilotUsage.token_details,
    total_nano_aiu: copilotUsage.total_nano_aiu,
  }
}

export function nonEmptyCopilotUsageTokens(
  usage: CopilotUsage | null | undefined,
): CopilotUsageTokens | null {
  const tokens = copilotUsageToTokens(usage)
  return (
      tokens.token_details !== undefined || tokens.total_nano_aiu !== undefined
    ) ?
      tokens
    : null
}

export function copilotUsageFromResponsesEvent(event: {
  copilot_usage?: CopilotUsage | null
  response?: { copilot_usage?: CopilotUsage | null }
}): CopilotUsageTokens | null {
  const topLevelUsage = nonEmptyCopilotUsageTokens(event.copilot_usage)
  if (topLevelUsage) {
    return topLevelUsage
  }

  return nonEmptyCopilotUsageTokens(event.response?.copilot_usage)
}
