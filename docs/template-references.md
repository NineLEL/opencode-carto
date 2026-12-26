# Template references

For `<UserCard :title="title" @click="submit" />` in a Vue template, use
`{ query: "UserCard", intent: "references" }` for component functions or
`{ query: "title", intent: "usages", format: "json" }` for data bindings.
Query the original exported name when the script imports an alias. Template
reads preserve source positions and do not add caller edges. Kebab-case tags
map to PascalCase. `v-for` and slot names shadow outer bindings in their subtree.
The static scan handles direct script bindings, not implicit Options API state,
runtime registrations, dynamic component names or arbitrary JavaScript syntax.

In Svelte, try `references` on the imported function behind `<Panel />`,
`on:click={submit}` or `onclick={submit}`. Use `usages` for `bind:value={title}`,
`{title}` and shorthand props. The scan respects `#each` names, `#await`
branches and slot `let:` bindings. It handles simple brace expressions and
one level of nested braces; deeply nested expressions and snippet parameters
are outside this static subset.

For React JSX and TSX, use `{ query: "Card", intent: "usages" }` to find
`<UI.Card />` through `import * as UI` or `<Panel />` through a named alias.
Intrinsic tags like `<button>` are excluded. `references` includes callbacks
passed as `onClick={save}` or `onClick={UI.save}`; `callers` includes explicit
invocations such as `onClick={() => save()}`. Component rendering retains
Carto's existing JSX caller edges. Namespace resolution covers one member
of a static module namespace.
