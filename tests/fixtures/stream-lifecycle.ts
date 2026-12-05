export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

export const withBoundedTimeout = async <T>(
  value: T | Promise<T>,
  { timeoutMs, label }: { timeoutMs: number; label: string },
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} exceeded bounded wait (${timeoutMs}ms)`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([value, timeoutPromise])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

export const getRejectedError = async (
  promise: Promise<unknown>,
): Promise<Error> => {
  try {
    await promise
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error("Expected promise to reject")
}

export const formatChatSseChunk = (
  defaults: { id: string; model: string },
  options: {
    id?: string
    model?: string
    content?: string
    finishReason?: string | null
  },
): string =>
  `data: ${JSON.stringify({
    id: options.id ?? defaults.id,
    object: "chat.completion.chunk",
    created: 1,
    model: options.model ?? defaults.model,
    choices: [
      {
        index: 0,
        delta:
          options.content !== undefined ?
            { role: "assistant", content: options.content }
          : {},
        finish_reason: options.finishReason ?? null,
      },
    ],
  })}\n\n`
