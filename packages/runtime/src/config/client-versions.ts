import consola from "consola"

import type { ClientVersionsConfig } from "@copilot-api/core/types/config"

// Single source of truth for the VS Code and Copilot Chat versions this
// gateway identifies as. Consumed via DEFAULT_CLIENT_VERSIONS, never
// duplicated in other modules.
export const DEFAULT_CLIENT_VERSIONS: Required<ClientVersionsConfig> = {
  vsCode: "1.149.0",
  copilotChat: "0.77.0",
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z._-]+)?$/u

function normalizeVersion(
  field: keyof ClientVersionsConfig,
  value: unknown,
): string {
  if (value === undefined) return DEFAULT_CLIENT_VERSIONS[field]
  if (typeof value === "string" && VERSION_PATTERN.test(value)) return value
  consola.warn(
    `Invalid clientVersions.${field} config. Expected a version like "1.149.0" or "1.150.0-insider". Falling back to ${DEFAULT_CLIENT_VERSIONS[field]}.`,
  )
  return DEFAULT_CLIENT_VERSIONS[field]
}

// Pure: called only at the config load/reload cache boundary, never per
// request. Warns once per invalid field per load; absent fields stay silent
// and use defaults. The raw on-disk value is never rewritten.
export function normalizeClientVersions(
  value: ClientVersionsConfig | undefined,
): Required<ClientVersionsConfig> {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_CLIENT_VERSIONS }
  }
  return {
    vsCode: normalizeVersion("vsCode", value.vsCode),
    copilotChat: normalizeVersion("copilotChat", value.copilotChat),
  }
}
