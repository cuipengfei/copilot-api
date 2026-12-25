import { Hono, type Context } from "hono"

import { resolveMappedModel } from "@copilot-api/runtime/config"
import { forwardError, HTTPError } from "~/lib/http/error"
import { setPluginRequestModel } from "~/lib/http/request-events"
import {
  getAttachedResponseHeaders,
  jsonWithForwardedHeaders,
} from "~/lib/response-headers"
import {
  createCopilotTokenUsageRecorder,
  normalizeResponsesUsage,
} from "~/lib/token-usage"
import { validateDecisionsRequest } from "~/protocols/decisions/systemone"
import {
  createDecisions,
  normalizeCopilotDecisionModelId,
} from "~/services/copilot/create-decisions"

export const decisionRoutes = new Hono()

async function readDecisionBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json<unknown>()
  } catch {
    const message = "Request body must be valid JSON."
    throw new HTTPError(
      message,
      Response.json(
        {
          error: {
            message,
            type: "invalid_request_error",
            code: "invalid_json",
          },
        },
        { status: 400 },
      ),
      { local: true },
    )
  }
}

decisionRoutes.post("/", async (c) => {
  try {
    const payload = validateDecisionsRequest(await readDecisionBody(c))
    setPluginRequestModel(payload.model)
    payload.model = resolveMappedModel(payload.model)
    const response = await createDecisions(payload, c.req.raw.signal)

    if (response.usage) {
      const recordUsage = createCopilotTokenUsageRecorder({
        endpoint: "decisions",
        model: normalizeCopilotDecisionModelId(payload.model),
      })
      recordUsage(normalizeResponsesUsage(response.usage))
    }

    return jsonWithForwardedHeaders(
      response,
      getAttachedResponseHeaders(response),
    )
  } catch (error) {
    if (
      error instanceof HTTPError
      && error.isLocalGatewayError
      && error.response.status < 500
    ) {
      return error.response
    }
    return await forwardError(c, error)
  }
})
