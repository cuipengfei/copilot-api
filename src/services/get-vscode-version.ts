import { getClientVersions } from "@copilot-api/runtime/config/config-store"

export async function getVSCodeVersion() {
  await Promise.resolve()
  return getClientVersions().vsCode
}
