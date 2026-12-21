import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const cwd = mkdtempSync(join(tmpdir(), "carto-smoke-"))
const npm = (args, dir) =>
  process.platform === "win32"
    ? execFileSync(process.execPath, [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"), ...args], {
        cwd: dir,
        encoding: "utf8",
      })
    : execFileSync("npm", args, { cwd: dir, encoding: "utf8" })
try {
  const [{ filename }] = Object.values(JSON.parse(npm(["pack", "--json", "--pack-destination", cwd], process.cwd())))
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", `./${filename}`], cwd)
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import plugin from 'opencode-carto';
       import {writeFileSync} from 'node:fs';
       let tool;
       const registration={dispose:async()=>{}};
       const transform=async cb=>{cb({get:()=>undefined,add:x=>tool=x,update:()=>{}});return registration};
       const cleanup=await plugin.setup({tool:{transform},agent:{transform},location:{directory:process.cwd()},session:{hook:async()=>registration},permission:{assert:async()=>{}}});
       writeFileSync('api.ts','export function send(){}');
       writeFileSync('client.ts',"import {send} from './api'\\nsend()");
        for(const request of [{query:'send',intent:'callers'},{query:'send',intent:'usages'},{query:'Who calls send?'}]){
          const {content}=await tool.execute({...request,format:'json',preset:'full'},{sessionID:'smoke',signal:AbortSignal.timeout(10000)});
         if(!JSON.parse(content).hits.some(h=>h.file==='client.ts' && h.line===2 && h.conf==='R'))throw Error(content);
       }
       await cleanup()`,
    ],
    { cwd, stdio: "inherit" },
  )
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
