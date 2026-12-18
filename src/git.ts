import { execFile } from "node:child_process"
import { normalizePosix } from "./glob"

export interface StackFrame {
  file: string
  line: number
}

export async function getChangedFiles(root: string, signal: AbortSignal): Promise<Set<string>> {
  const changed = new Set<string>()
  if (signal.aborted) return changed
  return await new Promise<Set<string>>(resolve => {
    const child = execFile(
      "git",
      ["status", "--porcelain=v1", "-uall"],
      { cwd: root, timeout: 2000, maxBuffer: 65536, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) { resolve(changed); return }
        for (const raw of stdout.split("\n")) {
          if (raw.length < 4) continue
          const entry = raw.slice(3).trim()
          const target = entry.includes(" -> ") ? entry.split(" -> ").pop()! : entry
          const clean = normalizePosix(target.replace(/^"|"$/g, ""))
          if (clean && !clean.startsWith("..") && !clean.includes("/../")) changed.add(clean)
        }
        resolve(changed)
      },
    )
    const onAbort = () => { child.kill(); resolve(changed) }
    signal.addEventListener("abort", onAbort, { once: true })
    child.on("close", () => signal.removeEventListener("abort", onAbort))
  })
}

export function parseStackTrace(query: string): StackFrame[] {
  const frames: StackFrame[] = []
  const seen = new Set<string>()
  // Match path/to/file.ts:12 or path\to\file.ts:12:4
  for (const m of query.matchAll(/(?:^|[\s("'])((?:[\w.-]+[\\/])*[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|cs|swift)):(\d{1,6})(?::\d{1,6})?/g)) {
    const file = normalizePosix(m[1]).replace(/^\.\//, "")
    const line = Number(m[2])
    const key = `${file}:${line}`
    if (!seen.has(key) && line > 0 && frames.length < 6) {
      seen.add(key)
      frames.push({ file, line })
    }
  }
  return frames
}

export const ERROR_ORIGIN = /\b(?:throw\s+new\s+\w*Error|throw\s+|raise\s+\w*|panic\(|return\s+Err\(|Promise\.reject\(|new\s+[A-Z]\w*Error\()/
export const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|specs?|__mocks__|mocks?|fixtures?)\/|\.(?:test|spec|mock|fixture)\./i
