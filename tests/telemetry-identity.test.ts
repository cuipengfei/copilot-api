import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config/config-store"
import { COPILOT_VERSION } from "@copilot-api/runtime/providers/api-config"
import { PATHS } from "@copilot-api/runtime/storage/paths"
import { getCommonProperties } from "../src/services/telemetry/identity"

describe("telemetry identity", () => {
  it("returns account and editor session common properties", () => {
    expect(
      getCommonProperties({
        vsCodeVersion: "1.144.0",
        vsCodeSessionId: "editor-session",
        macMachineId: "machine-hash",
        vsCodeDeviceId: "device-uuid",
        sku: "pro",
        copilotTrackingId: "tid-1",
      }),
    ).toEqual({
      common_extname: "copilot-chat",
      common_extversion: COPILOT_VERSION,
      common_vscodeversion: "1.144.0",
      common_vscodesessionid: "editor-session",
      common_vscodemachineid: "machine-hash",
      client_machineid: "machine-hash",
      client_deviceid: "device-uuid",
      client_sessionid: "editor-session",
      common_uikind: "desktop",
      common_remotename: "none",
      common_isnewappinstall: "",
      editor_version: "vscode/1.144.0",
      editor_plugin_version: `copilot-chat/${COPILOT_VERSION}`,
      sku: "pro",
      copilot_trackingId: "tid-1",
    })
  })

  it("defaults omitted version and sku values to empty strings", () => {
    expect(getCommonProperties({})).toEqual({
      common_extname: "copilot-chat",
      common_extversion: COPILOT_VERSION,
      common_vscodeversion: "",
      common_vscodesessionid: "",
      common_vscodemachineid: "",
      client_machineid: "",
      client_deviceid: "",
      client_sessionid: "",
      common_uikind: "desktop",
      common_remotename: "none",
      common_isnewappinstall: "",
      editor_version: "vscode/",
      editor_plugin_version: `copilot-chat/${COPILOT_VERSION}`,
      sku: "",
      copilot_trackingId: "",
    })
  })
})

describe("telemetry identity: configured client versions", () => {
  const originalAppDir = PATHS.APP_DIR
  const originalConfigPath = PATHS.CONFIG_PATH
  const tempDirs: string[] = []

  afterEach(() => {
    PATHS.APP_DIR = originalAppDir
    PATHS.CONFIG_PATH = originalConfigPath
    invalidateConfigCache()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function useTempConfigPath() {
    const dir = mkdtempSync(join(tmpdir(), "telemetry-identity-"))
    tempDirs.push(dir)
    PATHS.APP_DIR = dir
    const configPath = join(dir, "config.json")
    PATHS.CONFIG_PATH = configPath
    return configPath
  }

  function writeClientVersionsConfig(
    configPath: string,
    clientVersions: { vsCode?: string; copilotChat?: string },
  ) {
    writeFileSync(configPath, JSON.stringify({ clientVersions }))
  }

  it("uses configured clientVersions for extension version fields", () => {
    const configPath = useTempConfigPath()
    writeClientVersionsConfig(configPath, {
      vsCode: "1.155.0",
      copilotChat: "0.80.0",
    })
    reloadConfig()
    expect(getCommonProperties({ vsCodeVersion: "2.222.0" })).toMatchObject({
      common_extversion: "0.80.0",
      editor_plugin_version: "copilot-chat/0.80.0",
      common_vscodeversion: "2.222.0",
      editor_version: "vscode/2.222.0",
    })
  })

  it("updates extension version fields after a config reload", () => {
    const configPath = useTempConfigPath()
    writeClientVersionsConfig(configPath, { copilotChat: "0.80.0" })
    reloadConfig()
    expect(getCommonProperties({})).toMatchObject({
      common_extversion: "0.80.0",
      editor_plugin_version: "copilot-chat/0.80.0",
    })

    writeClientVersionsConfig(configPath, {
      vsCode: "1.156.0",
      copilotChat: "0.81.0",
    })
    reloadConfig()
    expect(getCommonProperties({ vsCodeVersion: "3.1.4" })).toMatchObject({
      common_extversion: "0.81.0",
      editor_plugin_version: "copilot-chat/0.81.0",
      common_vscodeversion: "3.1.4",
      editor_version: "vscode/3.1.4",
    })
  })
})
