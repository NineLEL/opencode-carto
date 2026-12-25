import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const nativeDir = join(root, "native")

const EXPECTED = {
  "carto.win32-x64-msvc.node": {
    kind: "pe",
    filePatterns: [/PE32\+/i, /\bDLL\b/, /x86-64/i],
    dumpbinPatterns: [/8664\s+machine\s+\(x64\)/i, /\bDLL\b/],
    llvmPatterns: [/coff-x86-64|pe32\+/i, /x86[_-]64|i386:x86-64/i],
  },
  "carto.win32-arm64-msvc.node": {
    kind: "pe",
    filePatterns: [/PE32\+/i, /\bDLL\b/, /aarch64|arm64/i],
    dumpbinPatterns: [/AA64\s+machine\s+\(ARM64\)/i, /\bDLL\b/],
    llvmPatterns: [/coff-arm64|pe32\+/i, /aarch64|arm64/i],
  },
  "carto.linux-x64-gnu.node": {
    kind: "elf",
    libc: "gnu",
    filePatterns: [/ELF 64-bit/, /x86-64/, /shared object/],
  },
  "carto.linux-arm64-gnu.node": {
    kind: "elf",
    libc: "gnu",
    filePatterns: [/ELF 64-bit/, /ARM aarch64/, /shared object/],
  },
  "carto.linux-x64-musl.node": {
    kind: "elf",
    libc: "musl",
    filePatterns: [/ELF 64-bit/, /x86-64/, /shared object/],
  },
  "carto.linux-arm64-musl.node": {
    kind: "elf",
    libc: "musl",
    filePatterns: [/ELF 64-bit/, /ARM aarch64/, /shared object/],
  },
  "carto.darwin-arm64.node": {
    kind: "macho",
    filePatterns: [/Mach-O 64-bit/, /arm64/, /shared library/],
  },
  "carto.darwin-x64.node": {
    kind: "macho",
    filePatterns: [/Mach-O 64-bit/, /x86_64/, /shared library/],
  },
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8" })
  if (res.error) return null
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
}

function findWindowsInspector() {
  const dumpbinOnPath = run("dumpbin", ["/?"])
  if (dumpbinOnPath) return { tool: "dumpbin", bin: "dumpbin" }

  const vswhere = join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  )
  if (existsSync(vswhere)) {
    const found = run(vswhere, [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-find",
      "VC\\Tools\\MSVC\\**\\Hostx64\\x64\\dumpbin.exe",
    ])
    const bin = found?.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && existsSync(line))
    if (bin) return { tool: "dumpbin", bin }
  }

  const llvmOnPath = run("llvm-objdump", ["--version"])
  if (llvmOnPath?.status === 0) return { tool: "llvm-objdump", bin: "llvm-objdump" }

  const llvmDefault = join(process.env.ProgramFiles || "C:\\Program Files", "LLVM", "bin", "llvm-objdump.exe")
  if (existsSync(llvmDefault)) return { tool: "llvm-objdump", bin: llvmDefault }

  return null
}

function assertPatterns(label, output, patterns) {
  for (const pattern of patterns) {
    if (!pattern.test(output)) {
      throw new Error(`${label}: expected output to match ${pattern}, got:\n${output.trim()}`)
    }
  }
}

function verifyBinary(filePath, windowsInspector) {
  const name = basename(filePath)
  const spec = EXPECTED[name]
  if (!spec) {
    throw new Error(`Unknown native binary filename: ${name}`)
  }
  if (!existsSync(filePath)) {
    throw new Error(`Missing native binary: ${filePath}`)
  }
  const size = statSync(filePath).size
  if (size <= 0) {
    throw new Error(`Empty native binary: ${filePath}`)
  }

  if (process.platform === "win32") {
    if (!windowsInspector) {
      throw new Error("Neither dumpbin nor llvm-objdump is available on Windows to verify native artifacts.")
    }
    if (windowsInspector.tool === "dumpbin") {
      const res = run(windowsInspector.bin, ["/headers", filePath])
      if (!res || res.status !== 0) {
        throw new Error(`dumpbin failed for ${name}: ${res?.stderr || res?.stdout}`)
      }
      assertPatterns(`${name} (dumpbin)`, res.stdout, spec.dumpbinPatterns)
      const machineLine = res.stdout.split(/\r?\n/).find((line) => /machine\s+\(/i.test(line))
      console.log(`OK ${name} (${size} bytes): ${machineLine?.trim() || "PE verified via dumpbin"}`)
      return
    }
    const res = run(windowsInspector.bin, ["-f", filePath])
    if (!res || res.status !== 0) {
      throw new Error(`llvm-objdump failed for ${name}: ${res?.stderr || res?.stdout}`)
    }
    assertPatterns(`${name} (llvm-objdump)`, res.stdout, spec.llvmPatterns)
    console.log(`OK ${name} (${size} bytes): ${res.stdout.trim().replace(/\s+/g, " ")}`)
    return
  }

  const fileRes = run("file", ["-b", filePath])
  if (!fileRes || fileRes.status !== 0) {
    throw new Error(`file command failed for ${name}: ${fileRes?.stderr || fileRes?.stdout}`)
  }
  const summary = fileRes.stdout.trim()
  assertPatterns(`${name} (file)`, summary, spec.filePatterns)

  if (spec.kind === "elf") {
    const readelf = run("readelf", ["-d", filePath])
    if (readelf && readelf.status === 0) {
      const hasGlibc = /NEEDED.*libc\.so\.6/.test(readelf.stdout)
      const hasMusl = /NEEDED.*(?:libc\.musl-|ld-musl-)/.test(readelf.stdout)
      if (spec.libc === "gnu" && (!hasGlibc || hasMusl)) {
        throw new Error(`${name}: expected glibc dynamic dependency (libc.so.6), got:\n${readelf.stdout}`)
      }
      if (spec.libc === "musl" && hasGlibc) {
        throw new Error(`${name}: musl binary unexpectedly links glibc (libc.so.6):\n${readelf.stdout}`)
      }
    }
  }

  console.log(`OK ${name} (${size} bytes): ${summary}`)
}

const args = process.argv.slice(2)
const requireAll = args.includes("--all")
const explicitFiles = args.filter((arg) => arg !== "--all")

let files
if (requireAll) {
  files = Object.keys(EXPECTED).map((name) => join(nativeDir, name))
} else if (explicitFiles.length) {
  files = explicitFiles.map((file) => resolve(root, file))
} else {
  files = existsSync(nativeDir)
    ? readdirSync(nativeDir)
        .filter((f) => f.startsWith("carto.") && f.endsWith(".node"))
        .sort()
        .map((f) => join(nativeDir, f))
    : []
}

if (!files.length) {
  console.error(`No native binaries found to verify in ${nativeDir}`)
  process.exit(1)
}

const windowsInspector = process.platform === "win32" ? findWindowsInspector() : null
for (const file of files) {
  verifyBinary(file, windowsInspector)
}
