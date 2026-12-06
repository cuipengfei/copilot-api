import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const isolatedHome = process.env.COPILOT_API_TEST_HOME
if (
  !isolatedHome
  || os.homedir() !== isolatedHome
  || process.env.HOME !== isolatedHome
  || !process.env.XDG_CACHE_HOME
) {
  throw new Error(
    "Tests require an isolated HOME and cache directory. Use bun run test [files].",
  )
}

// Run SQLite usage operations in-process during tests to avoid spawning and
// terminating a worker thread for every test case. Dedicated worker tests can
// override this env var to "0" to exercise the real worker_threads transport.
process.env.COPILOT_API_SQLITE_INLINE ??= "1"

// Set these before app imports snapshot paths or open the usage database.
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-api-test-"))
const logDir = path.join(testHome, "logs")
fs.mkdirSync(logDir)
process.env.XDG_CACHE_HOME = path.join(testHome, ".cache")
process.env.COPILOT_API_HOME = testHome
process.env.COPILOT_API_LOG_DIR = logDir
process.env.COPILOT_API_SQLITE_DB_PATH = ":memory:"
process.once("exit", () => {
  try {
    fs.rmSync(testHome, { recursive: true, force: true })
  } catch {
    // Ignore best-effort temp cleanup failures on exit.
  }
})
