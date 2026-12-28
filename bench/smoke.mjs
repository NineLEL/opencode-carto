import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const cwd = mkdtempSync(join(tmpdir(), "carto-smoke-"))
const npm = (args, dir) =>
  process.platform === "win32"
    ? execFileSync(process.execPath, [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args], {
        cwd: dir,
        encoding: "utf8",
      })
    : execFileSync("npm", args, { cwd: dir, encoding: "utf8" })
const phase = (name, fn) => {
  const start = performance.now()
  try {
    return fn()
  } finally {
    console.log(`[smoke] ${name}: ${Math.round(performance.now() - start)}ms`)
  }
}
try {
  const tarball = process.env.CARTO_SMOKE_PACKAGE
    ? resolve(process.env.CARTO_SMOKE_PACKAGE)
    : phase("pack", () => {
        const [pkg] = Object.values(JSON.parse(npm(["pack", "--json", "--pack-destination", cwd], process.cwd())))
        return join(cwd, pkg.filename)
      })
  phase("install", () =>
    npm(["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball], cwd),
  )
  phase("runtime", () => {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `console.time('load');
       const {default:plugin}=await import('opencode-carto');
       console.timeEnd('load');
       console.time('setup');
       import {writeFileSync} from 'node:fs';
       let tool;
       const registration={dispose:async()=>{}};
       const transform=async cb=>{cb({get:()=>undefined,add:x=>tool=x,update:()=>{}});return registration};
       const cleanup=await plugin.setup({tool:{transform},agent:{transform},location:{directory:process.cwd()},session:{hook:async()=>registration},permission:{assert:async()=>{}}});
       console.timeEnd('setup');
       console.time('queries');
       writeFileSync('api.ts','export function send(){}');
       writeFileSync('client.ts',"import {send} from './api'\\nsend()");
        for(const request of [{query:'send',intent:'callers'},{query:'send',intent:'usages'},{query:'Who calls send?'}]){
          const {content}=await tool.execute({...request,format:'json',preset:'full'},{sessionID:'smoke',signal:AbortSignal.timeout(10000)});
         if(!JSON.parse(content).hits.some(h=>h.file==='client.ts' && h.line===2 && h.conf==='R'))throw Error(content);
       }
       console.timeEnd('queries');
       await cleanup()`,
      ],
      { cwd, stdio: "inherit" },
    )
  })
} finally {
  phase("cleanup", () => rmSync(cwd, { recursive: true, force: true }))
}
