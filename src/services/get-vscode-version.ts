import { getClientVersions } from "~/lib/config/config-store"

export async function getVSCodeVersion() {
  await Promise.resolve()
  return getClientVersions().vsCode
}
