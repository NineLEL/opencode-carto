import { lstatSync } from "node:fs"
import { open, opendir, realpath } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import {
  loadLuauRc,
  loadRojoProject,
  loadTsPaths,
  probeGdCandidates,
  probeLuauCandidates,
  resolveModule,
  type TsPaths,
  type VerifiedDirs,
} from "./resolve"
import { normalizePosix } from "./glob"
import { native } from "./native"

type Allow = (action: "read" | "glob", path: string) => Promise<void>

const manifestCache = new Map<
  string,
  { mtimeMs: number; size: number; ctimeMs: number; data: Record<string, unknown> }
>()

// Resolution is memoized per traversal, never across permission or config changes.
export function workspaceResolver(
  base: string,
  allow: Allow,
  signal: AbortSignal,
  confirmed?: ReadonlySet<string>,
  verifiedDirs?: VerifiedDirs,
) {
  const configs = new Map<string, TsPaths | undefined>()
  const luauConfigs = new Map<string, Map<string, string> | undefined>()
  const rojoProjects = new Map<string, [string, string][] | undefined>()
  const godotRoots = new Map<string, string>()
  const packages = new Map<string, { dir: string; manifest: Record<string, unknown> }>()
  const results = new Map<string, string | undefined>()
  let discovered = false
  async function manifest(dir: string) {
    const path = join(dir, "package.json")
    await allow("glob", path)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 32768) return
    await allow("read", path)
    signal.throwIfAborted()
    const cached = manifestCache.get(path)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ctimeMs === stat.ctimeMs) {
      const data = cached.data
      if (typeof data?.name === "string") packages.set(data.name, { dir, manifest: data })
      return (data?.workspaces as { packages?: unknown } | undefined)?.packages ?? data?.workspaces
    }
    if ((await realpath(path).catch(() => "")) !== path) return
    const handle = await open(path, "r")
    try {
      const buffer = Buffer.alloc(stat.size)
      await handle.read(buffer)
      const data = JSON.parse(buffer.toString())
      if (data && typeof data === "object") {
        manifestCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, data })
        while (manifestCache.size > 128) manifestCache.delete(manifestCache.keys().next().value!)
      }
      if (typeof data?.name === "string") packages.set(data.name, { dir, manifest: data })
      return data?.workspaces?.packages ?? data?.workspaces
    } catch {
      return
    } finally {
      await handle.close()
    }
  }
  async function discover() {
    discovered = true
    const declared = await manifest(base)
    const patterns: unknown[] = Array.isArray(declared) ? [...declared] : []
    const pnpm = join(base, "pnpm-workspace.yaml")
    await allow("glob", pnpm)
    const stat = lstatSync(pnpm, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.size <= 65536 && (await realpath(pnpm).catch(() => "")) === pnpm) {
      await allow("read", pnpm)
      const handle = await open(pnpm, "r")
      const data = Buffer.alloc(stat.size)
      await handle.read(data).finally(() => handle.close())
      for (const row of native.parsePnpmWorkspace(data.toString())) patterns.push(row)
    }
    let remaining = 256
    for (const pattern of patterns.slice(0, 32)) {
      if (typeof pattern !== "string" || !/^[\w@-]+(?:\/[\w@-]+)*(?:\/\*)?$/.test(pattern)) continue
      const dir = join(base, pattern.replace(/\/\*$/, ""))
      await allow("glob", dir)
      if ((await realpath(dir).catch(() => "")) !== dir) continue
      if (!pattern.endsWith("/*")) {
        await manifest(dir)
        continue
      }
      const stream = await opendir(dir).catch(() => undefined)
      if (!stream) continue
      for await (const item of stream) {
        signal.throwIfAborted()
        if (--remaining < 0) return
        if (item.isDirectory() && !item.isSymbolicLink() && /^[\w@-]/.test(item.name))
          await manifest(join(dir, item.name))
      }
    }
  }
  async function findGodotRoot(startDir: string): Promise<string> {
    const cached = godotRoots.get(startDir)
    if (cached) return cached
    let dir = startDir
    const visited: string[] = []
    for (let n = 0; n < 12; n++) {
      const hit = godotRoots.get(dir)
      if (hit) {
        for (const v of visited) godotRoots.set(v, hit)
        return hit
      }
      visited.push(dir)
      const marker = join(dir, "project.godot")
      await allow("glob", marker)
      const stat = lstatSync(marker, { throwIfNoEntry: false })
      if (stat?.isFile() && !stat.isSymbolicLink() && (await realpath(marker).catch(() => "")) === marker) {
        for (const v of visited) godotRoots.set(v, dir)
        return dir
      }
      if (dir === base) break
      dir = dirname(dir)
    }
    for (const v of visited) godotRoots.set(v, base)
    return base
  }
  async function resolveRobloxInstance(startDir: string, spec: string): Promise<string | undefined> {
    const candidates: string[] = []
    let dir = startDir
    for (let n = 0; n < 12; n++) {
      if (!rojoProjects.has(dir)) {
        rojoProjects.set(dir, await loadRojoProject(dir, allow, signal, base))
      }
      const mounts = rojoProjects.get(dir)
      if (mounts) {
        for (const [prefix, fsPath] of mounts) {
          if (spec === prefix) {
            candidates.push(join(dir, fsPath))
          } else if (spec.startsWith(prefix + ".")) {
            const suffix = spec.slice(prefix.length + 1).split(".")
            candidates.push(join(dir, fsPath, ...suffix))
          }
        }
        if (candidates.length) {
          const hit = await probeLuauCandidates(base, candidates, signal, allow)
          if (hit) return hit
        }
        break
      }
      if (dir === base) break
      dir = dirname(dir)
    }
    const parts = spec.split(".").filter(Boolean)
    if (!parts.length) return undefined
    const fallback: string[] = [join(base, ...parts), join(base, "src", ...parts)]
    if (parts.length >= 2) fallback.push(join(base, "src", ...parts.slice(1)))
    return probeLuauCandidates(base, fallback, signal, allow)
  }
  async function resolveLuau(file: string, spec: string): Promise<string | undefined> {
    const absFile = join(base, file)
    const dir = dirname(absFile)
    const fileBase = basename(file)
    const isInit = /^init(?:\.(?:server|client))?\.luau?$/i.test(fileBase)
    const stem = fileBase.replace(/(?:\.(?:server|client))?\.luau?$/i, "")
    if (spec.startsWith("@self/")) {
      const rest = spec.slice("@self/".length)
      const candidates = isInit ? [join(dir, rest)] : [join(dir, stem, rest), join(dir, rest)]
      return probeLuauCandidates(base, candidates, signal, allow)
    }
    if (spec.startsWith("@")) {
      const slash = spec.indexOf("/")
      const alias = slash >= 0 ? spec.slice(1, slash) : spec.slice(1)
      const rest = slash >= 0 ? spec.slice(slash + 1) : ""
      if (alias === "game" && rest) {
        return resolveRobloxInstance(dir, rest.replaceAll("/", "."))
      }
      let cur = dir
      for (let n = 0; n < 12; n++) {
        if (!luauConfigs.has(cur)) {
          luauConfigs.set(cur, await loadLuauRc(cur, allow, signal, base))
        }
        const aliases = luauConfigs.get(cur)
        const target = aliases?.get(alias)
        if (target) {
          const hit = await probeLuauCandidates(base, [join(cur, target, rest)], signal, allow)
          if (hit) return hit
        }
        if (cur === base) break
        cur = dirname(cur)
      }
      return undefined
    }
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const candidates = [join(dir, spec)]
      if (isInit && dir !== base) candidates.push(join(dirname(dir), spec))
      return probeLuauCandidates(base, candidates, signal, allow)
    }
    if (spec === "script" || spec.startsWith("script.")) {
      const segments = spec.split(".").slice(1)
      let parents = 0
      while (parents < segments.length && segments[parents] === "Parent") parents++
      const rest = segments.slice(parents)
      if (parents === 0) {
        if (!rest.length) return undefined
        const candidates = isInit ? [join(dir, ...rest)] : [join(dir, stem, ...rest), join(dir, ...rest)]
        return probeLuauCandidates(base, candidates, signal, allow)
      }
      const up = isInit ? parents : Math.max(0, parents - 1)
      let anchor = dir
      for (let i = 0; i < up; i++) {
        if (anchor === base) return undefined
        anchor = dirname(anchor)
      }
      return probeLuauCandidates(base, [join(anchor, ...rest)], signal, allow)
    }
    return resolveRobloxInstance(dir, spec)
  }
  async function resolveGd(file: string, spec: string): Promise<string | undefined> {
    const dir = dirname(join(base, file))
    if (spec.startsWith("res://")) {
      const rest = spec.slice("res://".length)
      if (!rest) return undefined
      const godotRoot = await findGodotRoot(dir)
      return probeGdCandidates(base, [join(godotRoot, rest)], signal, allow)
    }
    if (!spec.startsWith("/") && !spec.includes("://")) {
      return probeGdCandidates(base, [join(dir, spec)], signal, allow)
    }
    return undefined
  }
  async function resolve(file: string, spec: string) {
    if (/\.luau?$/i.test(file)) return resolveLuau(file, spec)
    if (/\.gd$/i.test(file)) return resolveGd(file, spec)
    if (file.endsWith(".py") && /^[.\w]+$/.test(spec)) {
      const dots = spec.match(/^\.+/)?.[0].length ?? 0
      const path = "../".repeat(Math.max(0, dots - 1)) + spec.slice(dots).replaceAll(".", "/")
      for (const from of dots ? [file] : ["__root__.py", file]) {
        for (const ext of [".py", "/__init__.py"]) {
          const target = await resolveModule(base, from, "./" + path + ext, undefined, signal, allow)
          if (target) return target
        }
      }
      return
    }
    if (!spec.startsWith(".") && !spec.startsWith("node:")) {
      let dir = dirname(join(base, file))
      for (let n = 0; n < 12; n++) {
        if (!configs.has(dir)) {
          const co = await loadTsPaths(dir, allow, signal, base)
          configs.set(dir, co && { ...co, baseUrl: join(relative(base, dir), co.baseUrl) })
        }
        const config = configs.get(dir)
        if (config) {
          const target = await resolveModule(base, file, spec, config, signal, allow, confirmed, verifiedDirs)
          if (target) return target
        }
        if (dir === base) break
        dir = dirname(dir)
      }
      if (!discovered) await discover()
      const name = spec
        .split("/")
        .slice(0, spec.startsWith("@") ? 2 : 1)
        .join("/")
      const pkg = packages.get(name)
      if (!pkg) return
      const choices = native.resolvePackageExportChoices(pkg.manifest, spec, name)
      for (const choice of choices) {
        const target = await resolveModule(
          base,
          normalizePosix(relative(base, join(pkg.dir, "package.json"))),
          choice,
          undefined,
          signal,
          allow,
        )
        if (target) return target
      }
      return
    }
    return resolveModule(base, file, spec, undefined, signal, allow, confirmed, verifiedDirs)
  }
  return async (file: string, spec: string) => {
    const lang = file.endsWith(".py")
      ? "py"
      : /\.luau?$/i.test(file)
        ? /^init(?:\.(?:server|client))?\.luau?$/i.test(basename(file))
          ? "luau-init"
          : `luau:${basename(file)}`
        : /\.gd$/i.test(file)
          ? "gd"
          : "js"
    const key = `${lang}\0${dirname(file)}\0${spec}`
    if (!results.has(key)) results.set(key, await resolve(file, spec))
    return results.get(key)
  }
}
