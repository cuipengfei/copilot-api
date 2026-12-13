import consola from "consola"

import { state, type State } from "@copilot-api/runtime/state"
import type { SmartAgentDecision } from "@copilot-api/core/types/copilot-rate-limit"
import { getSmartAgentDecision } from "@copilot-api/runtime/auth/github/get-copilot-usage"

interface SmartAgentCacheEntry {
  decision: SmartAgentDecision | null
  timestamp: number
}

const smartAgentCache = new Map<string, SmartAgentCacheEntry>()
let stateCacheMirror:
  | {
      githubToken: string | undefined
      decision: SmartAgentDecision | null | undefined
      timestamp: number | undefined
    }
  | undefined
let lastQuotaLogTime = 0

export function resetQuotaLogThrottle(): void {
  lastQuotaLogTime = 0
}

export interface ResolveInitiatorResult {
  initiator: "agent" | "user"
  decision?: SmartAgentDecision
}

// Cache TTL: 3 minutes (only used when over budget)
const CACHE_TTL_MS = 180_000

/**
 * Update the smart agent cache in state.
 * Extracted to avoid require-atomic-updates lint warning.
 */
function updateSmartAgentCache(
  decision: SmartAgentDecision | null,
  timestamp: number,
): void {
  state.smartAgentDecision = decision
  state.smartAgentCacheTimestamp = timestamp
  stateCacheMirror = { githubToken: state.githubToken, decision, timestamp }
}

/**
 * Clear the smart agent decision cache.
 * Useful for testing or when forcing a fresh decision.
 */
export function clearSmartAgentCache(): void {
  smartAgentCache.clear()
  updateSmartAgentCache(null, 0)
}

/**
 * Returns the UTC date key (YYYY-MM-DD) for cross-day comparison.
 *
 * Aligned with GitHub Copilot premium quota reset at UTC 00:00.
 */
function getUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function readCacheEntry(
  key: string,
  githubToken: string | undefined,
): SmartAgentCacheEntry | undefined {
  // Existing callers can seed the startup account directly in state.
  if (
    githubToken === state.githubToken
    && (!stateCacheMirror
      || state.smartAgentDecision !== stateCacheMirror.decision
      || state.smartAgentCacheTimestamp !== stateCacheMirror.timestamp)
  ) {
    const entry = {
      decision: state.smartAgentDecision ?? null,
      timestamp: state.smartAgentCacheTimestamp ?? 0,
    }
    smartAgentCache.set(key, entry)
    stateCacheMirror = {
      githubToken,
      decision: state.smartAgentDecision,
      timestamp: state.smartAgentCacheTimestamp,
    }
    return entry
  }
  const entry = smartAgentCache.get(key)
  if (
    githubToken === state.githubToken
    && stateCacheMirror?.githubToken !== githubToken
  ) {
    updateSmartAgentCache(entry?.decision ?? null, entry?.timestamp ?? 0)
  }
  return entry
}

function writeCacheEntry(
  key: string,
  githubToken: string | undefined,
  entry: SmartAgentCacheEntry,
): void {
  smartAgentCache.set(key, entry)
  if (githubToken === state.githubToken) {
    updateSmartAgentCache(entry.decision, entry.timestamp)
  }
}

function clearCacheEntry(key: string, githubToken: string | undefined): void {
  smartAgentCache.delete(key)
  if (githubToken === state.githubToken) {
    updateSmartAgentCache(null, 0)
  }
}

/**
 * Reset stale forceAgent state across UTC day boundaries.
 *
 * GitHub Copilot premium quota resets at UTC 00:00. If a previous protection
 * decision was made on a different UTC day, clear the stale state so hysteresis
 * cannot self-perpetuate across days. Without this, a process started yesterday
 * would carry yesterday's forceAgent=true into today, triggering hysteresis
 * against today's (smaller) `expected` and indefinitely maintaining protection.
 */
function resetStaleHysteresisIfCrossDay(
  key: string,
  githubToken: string | undefined,
  entry: SmartAgentCacheEntry | undefined,
  currentDate: Date,
): SmartAgentCacheEntry | undefined {
  if (
    !entry?.decision?.forceAgent
    || entry.timestamp <= 0
    || getUtcDateKey(new Date(entry.timestamp)) === getUtcDateKey(currentDate)
  ) {
    return entry
  }
  consola.info(
    "[quota] Smart agent: cross-day (UTC) detected, clearing stale hysteresis state",
  )
  clearCacheEntry(key, githubToken)
  return undefined
}

/**
 * Get decision, using cache only when over budget (forceAgent=true).
 *
 * Caching strategy:
 * - Over budget (forceAgent=true): Cache the decision because once over budget,
 *   it will stay over budget for a long time. Reduces unnecessary API calls.
 * - On budget (forceAgent=false): Don't cache. Check every time to catch
 *   the exact moment when quota drops below expected.
 */
async function getDecisionWithSmartCache(
  now?: Date,
  runtime: State = state,
): Promise<SmartAgentDecision> {
  const currentDate = now ?? new Date()
  const currentTime = currentDate.getTime()
  const githubToken = runtime.githubToken
  const cacheKey = githubToken ?? ""

  const cachedEntry = resetStaleHysteresisIfCrossDay(
    cacheKey,
    githubToken,
    readCacheEntry(cacheKey, githubToken),
    currentDate,
  )

  // Only use cache if:
  // 1. Cache exists
  // 2. Cache is not expired
  // 3. Cached decision was forceAgent=true (over budget)
  if (
    cachedEntry?.decision?.forceAgent
    && currentTime - cachedEntry.timestamp < CACHE_TTL_MS
  ) {
    return cachedEntry.decision
  }

  const decision = await getSmartAgentDecision(now, githubToken)
  const previousDecision = readCacheEntry(cacheKey, githubToken)?.decision

  // Hysteresis: 如果之前在保护中，退出需要更大的 margin
  if (
    !decision.forceAgent
    && previousDecision?.forceAgent
    && previousDecision.reason !== "error"
    && decision.remaining !== undefined
    && decision.expected !== undefined
    && decision.idealDaily !== undefined
  ) {
    const exitThreshold = decision.expected + decision.idealDaily
    if (decision.remaining <= exitThreshold) {
      // remaining 不够多，维持保护
      consola.debug(
        `[quota] Smart agent: hysteresis active — remaining ${decision.remaining} <= expected ${decision.expected} + margin ${Math.round(decision.idealDaily)} = ${Math.round(exitThreshold)}, maintaining protection`,
      )
      const hysteresisDecision: SmartAgentDecision = {
        ...decision,
        forceAgent: true,
        reason: "hysteresis",
      }
      writeCacheEntry(cacheKey, githubToken, {
        decision: hysteresisDecision,
        timestamp: currentTime,
      })
      return hysteresisDecision
    }
    // remaining 足够多，真正退出保护
    consola.warn(
      `[quota] Smart agent: protection DISABLED — remaining ${decision.remaining} > expected ${decision.expected} + margin ${Math.round(decision.idealDaily)} = ${Math.round(exitThreshold)}`,
    )
  }

  if (decision.forceAgent) {
    writeCacheEntry(cacheKey, githubToken, { decision, timestamp: currentTime })
  } else {
    clearCacheEntry(cacheKey, githubToken)
  }

  return decision
}

/**
 * Resolve the initiator value based on smart agent decision.
 *
 * When state.forceAgent is true:
 * - If over budget (remaining < expected), force "agent" mode
 * - If on budget, keep the defaultInitiator
 * - On API failure, default to "agent" (protect user quota)
 *
 * When state.forceAgent is false:
 * - Return defaultInitiator without making API calls
 *
 * @param defaultInitiator - The initiator to use when not forcing agent or on budget
 * @param now - Optional Date for testing (defaults to current time)
 * @param runtime - Runtime state for the account (defaults to the global state)
 * @returns The resolved initiator and optional decision details
 */
export async function resolveInitiatorWithSmartAgent(
  defaultInitiator: "agent" | "user",
  now?: Date,
  runtime: State = state,
): Promise<ResolveInitiatorResult> {
  // When forceAgent is false, skip API call entirely
  if (!runtime.forceAgent) {
    return { initiator: defaultInitiator }
  }

  const decision = await getDecisionWithSmartCache(now, runtime)

  if (decision.forceAgent) {
    // Over budget or API failure: force agent mode
    if (decision.error) {
      consola.warn(
        `[quota] Smart agent: API error, defaulting to agent mode - ${decision.error}`,
      )
    } else {
      const quotaMessage =
        (
          decision.reason === "hysteresis"
          && decision.expected !== undefined
          && decision.idealDaily !== undefined
        ) ?
          `[quota] Smart agent: hysteresis — remaining ${decision.remaining} <= expected ${decision.expected} + margin ${Math.round(decision.idealDaily)} = ${Math.round(decision.expected + decision.idealDaily)}, maintaining agent mode`
        : `[quota] Smart agent: remaining ${decision.remaining} <= expected ${decision.expected} → using agent mode`
      const nowMs = Date.now()

      if (nowMs - lastQuotaLogTime >= 300_000) {
        consola.info(quotaMessage)
        lastQuotaLogTime = nowMs
      } else {
        consola.debug(quotaMessage)
      }
    }
    return { initiator: "agent", decision }
  }

  // On budget: keep existing logic
  consola.debug(
    `[quota] remaining ${decision.remaining} >= expected ${decision.expected} → using existing logic`,
  )
  return { initiator: defaultInitiator, decision }
}

export { type SmartAgentDecision } from "@copilot-api/core/types/copilot-rate-limit"
