import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test"
import consola from "consola"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CLIENT_VERSIONS } from "@copilot-api/runtime/config/client-versions"
import * as sharedConfig from "@copilot-api/runtime/config/shared-config-context"
import {
  getClientVersions,
  invalidateConfigCache,
  reloadConfig,
} from "@copilot-api/runtime/config/config-store"
import { state } from "@copilot-api/runtime/state"
import { PATHS, reconfigurePaths } from "@copilot-api/runtime/storage/paths"
import { cacheVSCodeVersion } from "~/services/vscode-env"
import { getVSCodeVersion } from "~/services/get-vscode-version"

interface ConfigFileShape {
  clientVersions?: Record<string, unknown>
}

const DEFAULT_VSCODE_VERSION = DEFAULT_CLIENT_VERSIONS.vsCode
const DEFAULT_COPILOT_CHAT_VERSION = DEFAULT_CLIENT_VERSIONS.copilotChat

const originalPostgresUrl = process.env.COPILOT_API_POSTGRES_URL
const originalPaths = { ...PATHS }
const originalVsCodeVersion = state.vsCodeVersion
const tempDirs: Array<string> = []
let warnMessages: Array<string> = []

function createTempConfigDir(): string {
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "copilot-api-client-versions-"),
  )
  tempDirs.push(tempDir)
  reconfigurePaths({ homeDir: tempDir, oauthApp: "", enterpriseUrl: "" })
  invalidateConfigCache()
  return tempDir
}

function writeConfigFile(tempDir: string, config: ConfigFileShape): string {
  const configPath = path.join(tempDir, "config.json")
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8")
  invalidateConfigCache()
  return configPath
}

beforeEach(() => {
  delete process.env.COPILOT_API_POSTGRES_URL
  warnMessages = []
  spyOn(consola, "warn").mockImplementation(
    Object.assign(
      (...args: Array<unknown>) => {
        warnMessages.push(args.map(String).join(" "))
      },
      { raw: () => {} },
    ),
  )
})

afterEach(() => {
  mock.restore()
  if (originalPostgresUrl === undefined) {
    delete process.env.COPILOT_API_POSTGRES_URL
  } else {
    process.env.COPILOT_API_POSTGRES_URL = originalPostgresUrl
  }
  state.vsCodeVersion = originalVsCodeVersion
  Object.assign(PATHS, originalPaths)
  invalidateConfigCache()
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("getClientVersions", () => {
  test("returns both defaults when clientVersions is absent", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {})

    expect(getClientVersions()).toEqual({
      vsCode: DEFAULT_VSCODE_VERSION,
      copilotChat: DEFAULT_COPILOT_CHAT_VERSION,
    })
    expect(warnMessages).toHaveLength(0)
  })

  const overrideCases = [
    {
      name: "overrides only vsCode",
      clientVersions: { vsCode: "1.200.0" },
      expected: {
        vsCode: "1.200.0",
        copilotChat: DEFAULT_COPILOT_CHAT_VERSION,
      },
    },
    {
      name: "overrides only copilotChat",
      clientVersions: { copilotChat: "0.100.0" },
      expected: {
        vsCode: DEFAULT_VSCODE_VERSION,
        copilotChat: "0.100.0",
      },
    },
    {
      name: "overrides both fields",
      clientVersions: { vsCode: "1.200.0", copilotChat: "0.100.0" },
      expected: { vsCode: "1.200.0", copilotChat: "0.100.0" },
    },
    {
      name: "accepts a prerelease vsCode",
      clientVersions: { vsCode: "1.145.0-insider._-1" },
      expected: {
        vsCode: "1.145.0-insider._-1",
        copilotChat: DEFAULT_COPILOT_CHAT_VERSION,
      },
    },
    {
      name: "accepts a prerelease copilotChat",
      clientVersions: { copilotChat: "0.73.0-beta.1" },
      expected: {
        vsCode: DEFAULT_VSCODE_VERSION,
        copilotChat: "0.73.0-beta.1",
      },
    },
  ] as const

  for (const { name, clientVersions, expected } of overrideCases) {
    test(`uses configured values: ${name}`, () => {
      const tempDir = createTempConfigDir()
      writeConfigFile(tempDir, { clientVersions })

      expect(getClientVersions()).toEqual(expected)
      expect(warnMessages).toHaveLength(0)
    })
  }

  const invalidValues = [
    { name: "empty string", value: "" },
    { name: "not a three-part version", value: "1.2" },
    { name: "non-numeric segment", value: "1.2.x" },
    { name: "empty prerelease suffix", value: "1.2.3-" },
    { name: "build metadata", value: "1.2.3+build" },
    { name: "non-string type", value: 123 },
    { name: "null", value: null },
  ] as const

  for (const field of ["vsCode", "copilotChat"] as const) {
    const otherField = field === "vsCode" ? "copilotChat" : "vsCode"
    const validOther = field === "vsCode" ? "0.100.0" : "1.200.0"

    for (const { name, value } of invalidValues) {
      test(`falls ${field} back to default for ${name} and keeps the valid ${otherField}`, () => {
        const tempDir = createTempConfigDir()
        writeConfigFile(tempDir, {
          clientVersions: { [field]: value, [otherField]: validOther },
        })

        const expected =
          field === "vsCode" ?
            { vsCode: DEFAULT_VSCODE_VERSION, copilotChat: validOther }
          : { vsCode: validOther, copilotChat: DEFAULT_COPILOT_CHAT_VERSION }
        expect(getClientVersions()).toEqual(expected)
        getClientVersions()
        expect(warnMessages).toHaveLength(1)
      })
    }
  }

  test("does not rewrite invalid clientVersions values on disk", () => {
    const tempDir = createTempConfigDir()
    const configPath = writeConfigFile(tempDir, {
      clientVersions: { vsCode: "", copilotChat: 123 },
    })

    expect(getClientVersions()).toEqual({
      vsCode: DEFAULT_VSCODE_VERSION,
      copilotChat: DEFAULT_COPILOT_CHAT_VERSION,
    })

    expect(warnMessages).toHaveLength(2)

    const persisted = JSON.parse(
      fs.readFileSync(configPath, "utf8"),
    ) as ConfigFileShape
    expect(persisted.clientVersions).toEqual({ vsCode: "", copilotChat: 123 })

    reloadConfig()
    const persistedAfterReload = JSON.parse(
      fs.readFileSync(configPath, "utf8"),
    ) as ConfigFileShape
    expect(persistedAfterReload.clientVersions).toEqual({
      vsCode: "",
      copilotChat: 123,
    })
  })

  test("picks up new versions after a config reload", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { clientVersions: { vsCode: "1.1.1" } })
    expect(getClientVersions().vsCode).toBe("1.1.1")

    fs.writeFileSync(
      path.join(tempDir, "config.json"),
      JSON.stringify({
        clientVersions: { vsCode: "2.2.2", copilotChat: "0.9.9" },
      }),
      "utf8",
    )
    expect(getClientVersions().vsCode).toBe("1.1.1")
    reloadConfig()

    expect(getClientVersions()).toEqual({
      vsCode: "2.2.2",
      copilotChat: "0.9.9",
    })
  })

  test("reads normalized versions from the current immutable shared snapshot without local disk I/O", () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, {
      clientVersions: { vsCode: "9.8.7", copilotChat: "8.7.6" },
    })
    expect(getClientVersions()).toEqual({
      vsCode: "9.8.7",
      copilotChat: "8.7.6",
    })

    const firstSnapshot = Object.freeze({
      revision: 1,
      config: Object.freeze({
        clientVersions: Object.freeze({
          vsCode: "",
          copilotChat: "0.100.0",
        }),
      }),
    })
    const nextSnapshot = Object.freeze({
      revision: 2,
      config: Object.freeze({
        clientVersions: Object.freeze({
          vsCode: "1.200.0",
          copilotChat: "invalid",
        }),
      }),
    })

    process.env.COPILOT_API_POSTGRES_URL =
      "postgres://test/shared-client-versions"
    const snapshotSpy = spyOn(
      sharedConfig,
      "currentSharedSnapshot",
    ).mockReturnValue(firstSnapshot)
    const accessSpy = spyOn(fs, "accessSync")
    const readSpy = spyOn(fs, "readFileSync")
    const writeSpy = spyOn(fs, "writeFileSync")
    const renameSpy = spyOn(fs, "renameSync")

    const firstExpected = {
      vsCode: DEFAULT_VSCODE_VERSION,
      copilotChat: "0.100.0",
    }
    expect(getClientVersions()).toEqual(firstExpected)
    expect(getClientVersions()).toEqual(firstExpected)

    snapshotSpy.mockReturnValue(nextSnapshot)
    const nextExpected = {
      vsCode: "1.200.0",
      copilotChat: DEFAULT_COPILOT_CHAT_VERSION,
    }
    expect(getClientVersions()).toEqual(nextExpected)
    expect(getClientVersions()).toEqual(nextExpected)

    snapshotSpy.mockReturnValue(firstSnapshot)
    expect(getClientVersions()).toEqual(firstExpected)
    expect(warnMessages).toHaveLength(2)
    expect(accessSpy).not.toHaveBeenCalled()
    expect(readSpy).not.toHaveBeenCalled()
    expect(writeSpy).not.toHaveBeenCalled()
    expect(renameSpy).not.toHaveBeenCalled()
  })
})

describe("getVSCodeVersion", () => {
  test("returns the configured vsCode version", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { clientVersions: { vsCode: "9.8.7" } })

    expect(await getVSCodeVersion()).toBe("9.8.7")
  })

  test("cacheVSCodeVersion stores the configured version into state", async () => {
    const tempDir = createTempConfigDir()
    writeConfigFile(tempDir, { clientVersions: { vsCode: "9.8.7" } })

    await cacheVSCodeVersion()

    expect(state.vsCodeVersion).toBe("9.8.7")
  })
})
