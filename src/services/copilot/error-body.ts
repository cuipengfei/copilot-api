import { HTTPError } from "~/lib/http/error"

export const createHttpErrorWithCause = ({
  message,
  response,
  cause,
}: {
  message: string
  response: Response
  cause: unknown
}): HTTPError => {
  const error = new HTTPError(message, response)
  error.cause = cause
  return error
}

/** 分离流读取与 JSON 解析，避免吞掉超时、断流或取消等读取异常。 */
export const readErrorBodyJson = async (
  response: Response,
): Promise<unknown> => {
  const rawText = await response.clone().text()
  try {
    return JSON.parse(rawText) as unknown
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

export const extractErrorMessage = (errorBody: unknown): string | undefined => {
  if (
    typeof errorBody !== "object"
    || errorBody === null
    || !("error" in errorBody)
  ) {
    return undefined
  }
  const error = errorBody.error
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return undefined
  }
  return typeof error.message === "string" ? error.message : undefined
}

/** 匹配可重试的 thinking block 错误：签名无效或 thinking 被修改。 */
export const isThinkingBlockError = (errorBody: unknown): boolean => {
  if (errorBody === null || errorBody === undefined) return false
  const text =
    typeof errorBody === "string" ? errorBody : JSON.stringify(errorBody)
  const lower = text.toLowerCase()
  return lower.includes("signature") || lower.includes("cannot be modified")
}
