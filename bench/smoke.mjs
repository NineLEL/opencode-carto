import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const cwd = mkdtempSync(join(tmpdir(), "carto-smoke-"))
const npm = (args, dir) =>
  process.platform === "win32"
    ? execFileSync(process.execPath, [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args], { cwd: dir, encoding: "utf8" })
    : execFileSync("npm", args, { cwd: dir, encoding: "utf8" })
try {
  const [{ filename }] = Object.values(
    JSON.parse(
      npm(["pack", "--json", "--pack-destination", cwd], process.cwd()),
    ),
  )
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", `./${filename}`], cwd)
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import plugin from 'opencode-carto'; if(typeof plugin.setup !== 'function') throw Error('missing setup')`,
    ],
    { cwd, stdio: "inherit" },
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
