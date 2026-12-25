import { $ } from "bun"

// Website assets and filesystem inputs are outside Bun's changed-test graph.
const workspacePackageChanges =
  await $`git status --porcelain=v1 --untracked-files=all -- packages/ website/ docs/screenshots/ docs/guides/ desktop/assets/tray-icon-colored.svg package.json bun.lock README.md README.zh-CN.md`.text()
const args = process.argv.slice(2)

const testCommand =
  workspacePackageChanges ?
    $`bun run test:full ${args}`
  : $`bun run test:isolated-env test --isolate --parallel=2 --changed tests packages/core/tests packages/cluster/tests packages/runtime/tests desktop/tests plugin website/tests ${args}`

process.exitCode = (await testCommand.nothrow()).exitCode
