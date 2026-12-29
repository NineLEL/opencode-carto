import { lstatSync } from "node:fs"
import { open, opendir, realpath } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import {
  loadCargoToml,
  loadLuauRc,
  loadRojoProject,
  loadTsPaths,
  probeGdCandidates,
  probeLuauCandidates,
  probeRustCandidates,
  resolveModule,
  type TsPaths,
  type VerifiedDirs,
} from "./resolve"
import { normalizePosix } from "./glob"
import { native, type NativeParsedCargoToml } from "./native"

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
  const cargoTomls = new Map<string, NativeParsedCargoToml | undefined>()
  const cargoCrates = new Map<string, { dir: string; cargo: NativeParsedCargoToml }>()
  let cargoWorkspaceDiscovered = false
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
  async function getCargo(dir: string): Promise<NativeParsedCargoToml | undefined> {
    if (!cargoTomls.has(dir)) {
      const parsed = await loadCargoToml(dir, allow, signal, base)
      cargoTomls.set(dir, parsed)
      if (parsed) {
        const ident = (parsed.libName ?? parsed.packageName)?.replaceAll("-", "_")
        if (ident) cargoCrates.set(ident, { dir, cargo: parsed })
      }
    }
    return cargoTomls.get(dir)
  }
  async function findCrateRoot(startDir: string): Promise<{ dir: string; cargo?: NativeParsedCargoToml }> {
    let dir = startDir
    for (let n = 0; n < 12; n++) {
      const cargo = await getCargo(dir)
      if (cargo && (cargo.packageName || cargo.libPath || cargo.libName)) {
        return { dir, cargo }
      }
      if (dir === base) break
      dir = dirname(dir)
    }
    // Fallback: if a `src` ancestor exists under base, treat its parent as crate root.
    let cur = startDir
    for (let n = 0; n < 12; n++) {
      if (basename(cur) === "src" && cur !== base) {
        return { dir: dirname(cur), cargo: await getCargo(dirname(cur)) }
      }
      if (cur === base) break
      cur = dirname(cur)
    }
    return { dir: base, cargo: await getCargo(base) }
  }
  async function discoverCargoWorkspace() {
    if (cargoWorkspaceDiscovered) return
    cargoWorkspaceDiscovered = true
    const rootCargo = await getCargo(base)
    const members = rootCargo?.workspaceMembers ?? []
    const excluded = new Set(rootCargo?.workspaceExclude ?? [])
    let remaining = 256
    for (const pattern of members.slice(0, 64)) {
      if (excluded.has(pattern) || pattern.includes("..")) continue
      if (pattern.endsWith("/*")) {
        const parent = join(base, pattern.slice(0, -2))
        await allow("glob", parent)
        if ((await realpath(parent).catch(() => "")) !== parent) continue
        const stream = await opendir(parent).catch(() => undefined)
        if (!stream) continue
        for await (const item of stream) {
          signal.throwIfAborted()
          if (--remaining < 0) return
          if (!item.isDirectory() || item.isSymbolicLink() || item.name.startsWith(".")) continue
          const memberDir = join(parent, item.name)
          const relMember = normalizePosix(relative(base, memberDir))
          if (excluded.has(relMember)) continue
          await getCargo(memberDir)
        }
      } else {
        const memberDir = join(base, pattern)
        await allow("glob", memberDir)
        if ((await realpath(memberDir).catch(() => "")) !== memberDir) continue
        await getCargo(memberDir)
      }
    }
  }
  function crateSourceInfo(crateDir: string, cargo?: NativeParsedCargoToml) {
    if (cargo?.libPath) {
      const libAbs = join(crateDir, cargo.libPath)
      return { srcDir: dirname(libAbs), rootFiles: [libAbs, join(crateDir, "src", "main.rs")] }
    }
    const srcDir = join(crateDir, "src")
    return {
      srcDir,
      rootFiles: [
        join(srcDir, "lib.rs"),
        join(srcDir, "main.rs"),
        ...(cargo?.binPaths ?? []).map((p) => join(crateDir, p)),
      ],
    }
  }
  async function resolveInCrate(
    crateDir: string,
    cargo: NativeParsedCargoToml | undefined,
    segments: string[],
  ): Promise<string | undefined> {
    const { srcDir, rootFiles } = crateSourceInfo(crateDir, cargo)
    const candidates: string[] = []
    for (let len = segments.length; len >= 1; len--) {
      candidates.push(join(srcDir, ...segments.slice(0, len)))
    }
    for (const rootFile of rootFiles) {
      candidates.push(rootFile)
    }
    return probeRustCandidates(base, candidates, signal, allow, confirmed, verifiedDirs)
  }
  async function resolveRust(file: string, spec: string): Promise<string | undefined> {
    const absFile = join(base, file)
    const dir = dirname(absFile)
    const fileBase = basename(file)
    const isModRoot = fileBase === "lib.rs" || fileBase === "main.rs" || fileBase === "mod.rs"
    const stem = fileBase.replace(/\.rs$/i, "")
    const childDir = isModRoot ? dir : join(dir, stem)

    if (spec.startsWith("path::")) {
      const relPath = spec.slice("path::".length)
      if (!relPath || relPath.includes("..")) return undefined
      const candidates = [join(dir, relPath)]
      if (!isModRoot) candidates.push(join(childDir, relPath))
      return probeRustCandidates(base, candidates, signal, allow, confirmed, verifiedDirs)
    }

    if (spec.startsWith("mod::")) {
      const modName = spec.slice("mod::".length)
      if (!modName || !/^\w+$/.test(modName)) return undefined
      const candidates = [join(childDir, modName)]
      if (!isModRoot) candidates.push(join(dir, modName))
      return probeRustCandidates(base, candidates, signal, allow, confirmed, verifiedDirs)
    }

    const rawSegments = spec
      .split("::")
      .map((s) => s.trim())
      .filter(Boolean)
    if (!rawSegments.length) return undefined

    if (rawSegments[0] === "crate") {
      const crateInfo = await findCrateRoot(dir)
      return resolveInCrate(crateInfo.dir, crateInfo.cargo, rawSegments.slice(1))
    }

    if (rawSegments[0] === "self") {
      const rest = rawSegments.slice(1)
      if (!rest.length) return file
      const candidates: string[] = []
      for (let len = rest.length; len >= 1; len--) {
        candidates.push(join(childDir, ...rest.slice(0, len)))
      }
      if (!isModRoot) {
        for (let len = rest.length; len >= 1; len--) {
          candidates.push(join(dir, ...rest.slice(0, len)))
        }
      }
      candidates.push(absFile)
      return probeRustCandidates(base, candidates, signal, allow, confirmed, verifiedDirs)
    }

    if (rawSegments[0] === "super") {
      let supers = 0
      while (supers < rawSegments.length && rawSegments[supers] === "super") supers++
      const rest = rawSegments.slice(supers)
      // Current module's directory:
      // - `src/foo/bar.rs`: 1 super -> `src/foo` (`src/foo.rs` or `src/foo/mod.rs`), siblings live in `src/foo/`
      // - `src/foo/mod.rs`: 1 super -> `src` (`src/lib.rs` or `src/main.rs`), siblings live in `src/`
      let anchor = dir
      const stepsUp = isModRoot ? supers : Math.max(0, supers - 1)
      for (let i = 0; i < stepsUp; i++) {
        if (anchor === base) break
        anchor = dirname(anchor)
      }
      const candidates: string[] = []
      for (let len = rest.length; len >= 1; len--) {
        candidates.push(join(anchor, ...rest.slice(0, len)))
      }
      // Parent module file itself (e.g. `use super::Item;` in `src/foo/bar.rs` -> `src/foo.rs` or `src/foo/mod.rs`,
      // or in `src/foo.rs` -> `src/lib.rs` or `src/main.rs`).
      const parentName = basename(anchor)
      const parentOfAnchor = dirname(anchor)
      if (parentOfAnchor !== anchor) {
        candidates.push(join(parentOfAnchor, parentName + ".rs"))
      }
      candidates.push(join(anchor, "mod.rs"))
      candidates.push(join(anchor, "lib.rs"))
      candidates.push(join(anchor, "main.rs"))
      return probeRustCandidates(base, candidates, signal, allow, confirmed, verifiedDirs)
    }

    // Bare path: could be a workspace/path-dep crate, self crate (from tests/ or main.rs), or sibling module.
    const head = rawSegments[0]
    const rest = rawSegments.slice(1)
    const crateInfo = await findCrateRoot(dir)
    const selfIdent = (crateInfo.cargo?.libName ?? crateInfo.cargo?.packageName)?.replaceAll("-", "_")
    if (selfIdent && head === selfIdent) {
      return resolveInCrate(crateInfo.dir, crateInfo.cargo, rest)
    }
    if (crateInfo.cargo?.pathDeps) {
      for (const [depIdent, depRel] of crateInfo.cargo.pathDeps) {
        if (depIdent === head) {
          const depDir = join(crateInfo.dir, depRel)
          const depCargo = await getCargo(depDir)
          return resolveInCrate(depDir, depCargo, rest)
        }
      }
    }
    await discoverCargoWorkspace()
    const wsCrate = cargoCrates.get(head)
    if (wsCrate) {
      return resolveInCrate(wsCrate.dir, wsCrate.cargo, rest)
    }
    // Fallback: sibling module in current crate (Rust 2015 / relative `use submod::Item;`).
    const candidates: string[] = []
    for (let len = rawSegments.length; len >= 1; len--) {
      candidates.push(join(childDir, ...rawSegments.slice(0, len)))
    }
    if (!isModRoot) {
      for (let len = rawSegments.length; len >= 1; len--) {
        candidates.push(join(dir, ...rawSegments.slice(0, len)))
      }
    }
    return probeRustCandidates(base, candidates, signal, allow, confirmed, verifiedDirs)
  }
  async function resolve(file: string, spec: string) {
    if (file.endsWith(".rs")) return resolveRust(file, spec)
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
    const lang = file.endsWith(".rs")
      ? `rs:${basename(file)}`
      : file.endsWith(".py")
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
