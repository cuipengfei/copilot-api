// Synthetic telemetry values only.

import type { State } from "@copilot-api/runtime/state"

import {
  TELEMETRY_SAMPLE_RATE,
  normalizeTelemetryEndpoint,
  parseSku,
  parseTid,
  type TelemetryMode,
  type TelemetryRequestContext,
} from "./types"

export interface UpstreamTelemetryHeaders {
  requestId?: string
  gitHubRequestId?: string
  copilotServiceRequestId?: string
  gitHubCopilotRequestTe?: string
}

export function extractUpstreamTelemetryHeaders(
  headers: Headers,
): UpstreamTelemetryHeaders {
  const requestId = headers.get("x-request-id")
  const gitHubRequestId = headers.get("x-github-request-id") ?? undefined
  const copilotServiceRequestId =
    headers.get("x-copilot-service-request-id") ?? undefined
  const rawTe = headers.get("x-github-copilot-request-te")
  const gitHubCopilotRequestTe = rawTe && rawTe.length > 0 ? rawTe : undefined

  return {
    ...(requestId && { requestId }),
    ...(gitHubRequestId !== undefined && { gitHubRequestId }),
    ...(copilotServiceRequestId !== undefined && { copilotServiceRequestId }),
    ...(gitHubCopilotRequestTe !== undefined && { gitHubCopilotRequestTe }),
  }
}

const LANGUAGE_IDS = [
  "typescript",
  "python",
  "javascript",
  "java",
  "sql",
  "shellscript",
  "markdown",
  "json",
  "yaml",
  "html",
  "css",
]
const UI_KINDS = [
  "conversationPanel",
  "conversationInline",
  "editingSession",
  "editingSessionAgent",
]
const MODES = ["agent", "edit", "ask", "plan"] as const

export function nextLanguageId(): string {
  return LANGUAGE_IDS[Math.floor(Math.random() * LANGUAGE_IDS.length)]
}

export function nextMode(): TelemetryMode {
  return MODES[Math.floor(Math.random() * MODES.length)]
}

export function nextUiKind(): string {
  return UI_KINDS[Math.floor(Math.random() * UI_KINDS.length)]
}

export function randomLineStats(): {
  lineCount: number
  linesAdded: number
  linesRemoved: number
} {
  const lineCount = Math.floor(Math.random() * 2) + 2
  const linesAdded = Math.floor(Math.random() * (lineCount - 1)) + 1
  const linesRemoved = lineCount - linesAdded
  return { lineCount, linesAdded, linesRemoved }
}

export function randomFeedbackDelay(): number {
  return Math.floor(Math.random() * 13001) + 2000 // 2000-15000ms
}

/** UUID v4 for messageId fields (e.g. conversation.appliedCodeblock messageId) */
export function randomMessageId(): string {
  return crypto.randomUUID()
}

const MAX_TELEMETRY_CONVERSATIONS = 1000

const telemetryConversations = new Map<
  string,
  { conversationId: string; nextTurnIndex: number }
>()

export function clearTelemetryConversations(): void {
  telemetryConversations.clear()
}

/** Synthetic code block stats.
 *  characterCount: 50-500
 *  lineCount: 1-3
 */
export function randomCodeBlockStats(): {
  characterCount: number
  lineCount: number
} {
  const lineCount = Math.floor(Math.random() * 3) + 1 // 1-3
  const characterCount = Math.floor(Math.random() * 451) + 50 // 50-500
  return { characterCount, lineCount }
}

/** Synthetic edit stats.
 *  editCount: 1-3
 *  editLineCount: 1-3
 */
export function randomInlineStats(): {
  editLineCount: number
  editCount: number
} {
  const editLineCount = Math.floor(Math.random() * 3) + 1 // 1-3
  const editCount = Math.floor(Math.random() * editLineCount) + 1
  return { editLineCount, editCount }
}

export function createMockRequestContext({
  requestId,
  model,
  sessionId,
  runtime,
}: {
  requestId: string
  model: string
  sessionId?: string
  runtime?: State
}): TelemetryRequestContext {
  const sampled = Math.random() <= TELEMETRY_SAMPLE_RATE
  let conversation =
    sessionId ? telemetryConversations.get(sessionId) : undefined
  if (!conversation) {
    conversation = { conversationId: randomMessageId(), nextTurnIndex: 0 }
    if (sessionId) {
      if (telemetryConversations.size >= MAX_TELEMETRY_CONVERSATIONS) {
        const oldestKey = telemetryConversations.keys().next().value
        if (oldestKey !== undefined) telemetryConversations.delete(oldestKey)
      }
      telemetryConversations.set(sessionId, conversation)
    }
  }
  const turnIndex = conversation.nextTurnIndex
  conversation.nextTurnIndex += 2
  const conversationId = conversation.conversationId
  const issuedAt = Date.now()
  const mode = nextMode()
  const languageId = nextLanguageId()
  const { characterCount, lineCount: totalLines } = randomCodeBlockStats()
  const { lineCount, linesAdded, linesRemoved } = randomLineStats()
  const { editCount, editLineCount } = randomInlineStats()
  const messageId = randomMessageId()
  const clientCompletionId = randomMessageId()
  const telemetryIdentity =
    runtime ?
      {
        tid: parseTid(runtime.copilotToken ?? "") ?? "",
        sku: parseSku(runtime.copilotToken ?? ""),
        endpoint: normalizeTelemetryEndpoint(runtime.copilotTelemetryEndpoint),
      }
    : undefined

  return {
    requestId,
    conversationId,
    turnIndex,
    sampled,
    issuedAt,
    model,
    mode,
    languageId,
    participant:
      mode === "agent" ? "github.copilot.editsAgent"
      : mode === "edit" ? "github.copilot.editingSession"
      : "github.copilot.default",
    isAgent: mode === "agent" ? 1 : 0,
    messageId,
    clientCompletionId,
    totalCharacters: characterCount,
    totalLines,
    lineCount,
    linesAdded,
    linesRemoved,
    editCount,
    editLineCount,
    ...(telemetryIdentity !== undefined && { telemetryIdentity }),
  }
}
