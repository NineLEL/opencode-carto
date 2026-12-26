# Template references

For `<UserCard :title="title" @click="submit" />` in a Vue template, use
`{ query: "UserCard", intent: "references" }` for component functions or
`{ query: "title", intent: "usages", format: "json" }` for data bindings.
Query the original exported name when the script imports an alias. Template
reads preserve source positions and do not add caller edges. Kebab-case tags
map to PascalCase. `v-for` and slot names shadow outer bindings in their subtree.
The static scan handles direct script bindings, not implicit Options API state,
runtime registrations, dynamic component names or arbitrary JavaScript syntax.
