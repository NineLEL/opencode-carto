import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { native } from "./native"

const git = promisify(execFile)

export const SAFE_GIT_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "diff.external=",
  "-c",
  "core.pager=cat",
  "-c",
  "protocol.file.allow=never",
]

export async function symbolHistory(root: string, file: string, symbol: string, signal: AbortSignal) {
  const { stdout } = await git(
    "git",
    [
      ...SAFE_GIT_ARGS,
      "--literal-pathspecs",
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--format=%h %cs",
      "-n",
      "32",
      `-S${symbol}`,
      "--",
      file,
    ],
    { cwd: root, signal, windowsHide: true, timeout: 5000, maxBuffer: 16384 },
  )
  return native.parseSymbolHistory(stdout)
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
          ...SAFE_GIT_ARGS,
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
      const changes = native.parseDiffRanges(stdout)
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
      [...SAFE_GIT_ARGS, "-c", "status.relativePaths=true", "status", "--short", "-z", "-uall", "--", "."],
      { cwd: root, timeout: 5000, maxBuffer: 4194304, windowsHide: true },
      (err, stdout) => {
        if (err) {
          unavailable()
          resolve(changed)
          return
        }
        for (const clean of native.parseGitStatusZ(stdout)) changed.add(clean)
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
  const boundedCommits = Math.min(100, Math.max(1, Math.trunc(maxCommits)))
  return await new Promise<Map<string, number>>((resolve) => {
    const child = execFile(
      "git",
      [
        ...SAFE_GIT_ARGS,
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
        for (const [file, count] of native.parseCochangeLog(stdout, targets, matchByTerm)) {
          counts.set(file, count)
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
  return native.parseStackTrace(query)
}

export const ERROR_ORIGIN =
  /\b(?:throw\s+new\s+\w*Error|throw\s+|raise\s+\w*|panic\(|return\s+Err\(|Promise\.reject\(|new\s+[A-Z]\w*Error\(|push_error\(|printerr\()/
export const TEST_FILE =
  /(?:^|\/)(?:(?:__tests__|tests?|specs?|__mocks__|mocks?|fixtures?)\/|test_[^/]+\.(?:py|gd)$)|_test\.(?:py|go|rs|gd|luau?)$|\.(?:test|spec|mock|fixture)\./i
