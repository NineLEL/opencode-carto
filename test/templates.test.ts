import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { map } from "../src/map"
import type { GraphHit } from "../src/graph"

test("Svelte aliases, event props, directives, shorthand and interpolation resolve to script bindings", () =>
  check(
    "View.svelte",
    `<script lang="ts">
import { Card as Panel, save as submit } from './ui'
let title = ''
</script>
<Panel on:save|once={submit} {title} />
<input bind:value={title} />
<button onclick={() => submit()}>{title}</button>
<!-- {submit} --> <style>button { color: submit }</style>`,
    async (find) => {
      expect(await find("Card")).toMatchObject([{ line: 5, kind: "references", target: "ui.ts:Card" }])
      expect((await find("save")).map((h) => h.line)).toEqual([5, 7])
      expect((await find("title", "usages")).map((h) => h.line)).toEqual([5, 6, 7])
      expect(await find("save", "callers")).toHaveLength(0)
    },
  ))

test("Svelte each, await and let locals shadow only inside the active block", () =>
  check(
    "View.svelte",
    `<script>import {save} from './ui'</script>
{#each items as {save}, i (i)}<button on:click={save}/>
{:else}{save}{/each}
<Panel let:save><button onclick={save}/></Panel>
{#await request then save}{save}{:catch save}{save}{/await}
<Panel let:value={save}>{save}</Panel>
<button onclick={save} />`,
    async (find) => {
      expect((await find("save")).map((h) => h.line)).toEqual([3, 7])
      expect((await find("save", "usages")).map((h) => h.line)).toEqual([3, 7])
    },
  ))

async function check(
  file: string,
  source: string,
  run: (find: (query: string, intent?: "references" | "usages" | "callers") => Promise<GraphHit[]>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "carto-template-"))
  try {
    await writeFile(join(root, "ui.ts"), "export function Card() {}\nexport function save() {}\n")
    await writeFile(join(root, file), source)
    await run(async (query, intent = "references") => {
      const response = await map(
        root,
        { query, intent, format: "json", bytes: 2048, match: "exact" },
        async () => {},
        AbortSignal.timeout(10000),
      )
      return JSON.parse(response).hits.filter((h: GraphHit) => h.file === file && h.kind !== "imports")
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("Vue resolves aliased component, handler and local binding in original coordinates", () =>
  check(
    "View.vue",
    `<template>
  🌳 <user-card :title="title" @click.stop="submit" />
  <button @click="local">{{ title }}</button>
</template>
<script setup lang="ts">
import { Card as UserCard, save as submit } from './ui'
const title = 'hello'
function local() {}
</script>`,
    async (find) => {
      expect(await find("Card")).toMatchObject([{ line: 2, kind: "references", target: "ui.ts:Card" }])
      expect(await find("save")).toMatchObject([{ line: 2, kind: "references", target: "ui.ts:save" }])
      expect(await find("local")).toMatchObject([{ line: 3, kind: "references" }])
      expect((await find("title", "usages")).map((h) => h.line)).toEqual([2, 3])
      expect(await find("save", "callers")).toHaveLength(0)
    },
  ))

test("Vue loop and slot names stay scoped; skip comments, static attributes and v-pre", () =>
  check(
    "View.vue",
    `<script setup>import { save } from './ui'</script>
<template>
  <div v-for="(save, index) in items"><button @click="save" /></div>
  <template #item="{ value: save }">{{ save }}</template>
  <!-- {{ save }} --> <a title="save" v-pre>{{ save }}</a>
  <input :value="obj.save" />
  <button @click="save" />
</template>`,
    async (find) => {
      expect((await find("save")).map((h) => h.line)).toEqual([7])
      expect((await find("save", "usages")).map((h) => h.line)).toEqual([7])
    },
  ))
