import { map } from "../src/map"

const root = process.cwd()
const allow = async () => {}

async function bench(label: string, runs: number) {
  const start = performance.now()
  for (let i = 0; i < runs; i++) {
    await map(root, { query: "map", scope: "src", zoom: 2 }, allow, AbortSignal.timeout(5000))
  }
  const elapsed = performance.now() - start
  console.log(`${label}: ${elapsed.toFixed(2)}ms total (${(elapsed / runs).toFixed(2)}ms/run)`)
}

await bench("cold", 1)
await bench("warm", 20)
