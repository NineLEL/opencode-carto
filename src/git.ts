import { execFile } from "node:child_process"
import { normalizePosix } from "./glob"
import { promisify } from "node:util"

const git = promisify(execFile)
export async function symbolHistory(root: string, file: string, symbol: string, signal: AbortSignal) {
  // Fixed-string Git pickaxe; output is confined to commit IDs and dates.
  const { stdout } = await git(
    "git",
    [
      "--literal-pathspecs",
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--format=%h %cs",
      "-n",
      "32",
      "-S",
      symbol,
      "--",
      file,
    ],
    { cwd: root, signal, windowsHide: true, timeout: 5000, maxBuffer: 16384 },
  )
  return stdout.split(/\r?\n/).filter((line) => /^[0-9a-f]{4,64} \d{4}-\d{2}-\d{2}$/.test(line))
}
export async function changedRanges(root: string, files: string[], signal: AbortSignal, unavailable: () => void) {
  const ranges = new Map<string, [number, number][]>()
  if (files.length > 128) {
    unavailable()
    return ranges
  }
  for (const file of files) {
    signal.throwIfAborted()
    try {
      const { stdout } = await git(
        "git",
        [
          "--literal-pathspecs",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--unified=0",
          "HEAD",
          "--",
          file,
        ],
        { cwd: root, signal, timeout: 3000, maxBuffer: 1048576, windowsHide: true },
      )
      const changes: [number, number][] = []
      for (const match of stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
        const start = Number(match[1]),
          count = Number(match[2] ?? 1)
        changes.push([start, start + Math.max(1, count) - 1])
      }
      if (changes.length) ranges.set(file, changes)
    } catch {
      signal.throwIfAborted()
      unavailable()
      break
    }
  }
  return ranges
}

export interface StackFrame {
  file: string
  line: number
}

export async function getChangedFiles(root: string, signal: AbortSignal, unavailable = () => {}): Promise<Set<string>> {
  const changed = new Set<string>()
  if (signal.aborted) return changed
  return await new Promise<Set<string>>((resolve) => {
    const child = execFile(
      "git",
      ["--no-optional-locks", "-c", "status.relativePaths=true", "status", "--short", "-z", "-uall", "--", "."],
      { cwd: root, timeout: 5000, maxBuffer: 4194304, windowsHide: true },
      (err, stdout) => {
        if (err) {
          unavailable()
          resolve(changed)
          return
        }
        const records = stdout.split("\0")
        for (let i = 0; i < records.length; i++) {
          const raw = records[i]
          if (raw.length < 4) continue
          if (/[RC]/.test(raw.slice(0, 2))) i++
          const clean = normalizePosix(raw.slice(3))
          if (clean && !clean.startsWith("..") && !clean.includes("/../")) changed.add(clean)
        }
        resolve(changed)
      },
    )
    const onAbort = () => {
      child.kill()
      resolve(changed)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    child.on("close", () => signal.removeEventListener("abort", onAbort))
  })
}

export async function getCoChangedFiles(
  root: string,
  targets: string[],
  signal: AbortSignal,
  maxCommits = 50,
  matchByTerm = false,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (signal.aborted || !targets.length) return counts
  const normTargets = targets.map((t) => normalizePosix(t).replace(/^\.\//, "").replace(/\/+$/, "")).filter(Boolean)
  if (!normTargets.length) return counts
  const lowerTargets = normTargets.map((t) => t.toLowerCase())
  const boundedCommits = Math.min(100, Math.max(1, Math.trunc(maxCommits)))
  return await new Promise<Map<string, number>>((resolve) => {
    const child = execFile(
      "git",
      [
        "log",
        "--relative",
        "-z",
        "--name-only",
        "--pretty=format:%x00%x00",
        "-n",
        String(boundedCommits),
        "--no-merges",
      ],
      { cwd: root, timeout: 3000, maxBuffer: 4194304, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(counts)
          return
        }
        for (const block of stdout.split(/\0{2,}/)) {
          const files = new Set<string>()
          for (const raw of block.split("\0")) {
            const clean = normalizePosix(raw.trim()).replace(/^\.\//, "")
            if (!clean || clean.startsWith("..") || clean.includes("/../") || clean.startsWith("/")) continue
            files.add(clean)
          }
          if (files.size < 2 || files.size > 40) continue
          const matched = new Set<string>()
          for (const file of files) {
            const lower = file.toLowerCase()
            for (let i = 0; i < normTargets.length; i++) {
              const t = normTargets[i]
              if (file === t || file.startsWith(t + "/") || (matchByTerm && lower.includes(lowerTargets[i]))) {
                matched.add(file)
                break
              }
            }
          }
          if (!matched.size) continue
          for (const file of files) {
            if (matched.has(file)) continue
            counts.set(file, (counts.get(file) ?? 0) + 1)
          }
        }
        resolve(counts)
      },
    )
    const onAbort = () => {
      child.kill()
      resolve(counts)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    child.on("close", () => signal.removeEventListener("abort", onAbort))
  })
}

export function parseStackTrace(query: string): StackFrame[] {
  const frames: StackFrame[] = []
  const seen = new Set<string>()
  for (const m of query.matchAll(
    /(?:^|[\s("'])((?:[\w.-]+[\\/])*[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|c|cpp|h|cs|swift)):(\d{1,6})(?::\d{1,6})?/g,
  )) {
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

export const ERROR_ORIGIN =
  /\b(?:throw\s+new\s+\w*Error|throw\s+|raise\s+\w*|panic\(|return\s+Err\(|Promise\.reject\(|new\s+[A-Z]\w*Error\()/
export const TEST_FILE =
  /(?:^|\/)(?:(?:__tests__|tests?|specs?|__mocks__|mocks?|fixtures?)\/|test_[^/]+\.py$)|_test\.(?:py|go|rs)$|\.(?:test|spec|mock|fixture)\./i
