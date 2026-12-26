# Navigating TypeScript dispatch

Use `carto({ query: "Who calls Store.save?" })` or `carto({ intent: "callees", query: "Client.run" })`.
Carto follows named types on parameters, variables, class fields and constructor properties,
simple `new` bindings, identifier aliases and annotated function or arrow factory results.
Type-only imports work for annotations. A factory's return name resolves in its defining module.
Static and instance methods are separate; duplicate names carry a byte-offset suffix.
Imported dispatch is heuristic (`H`). Reassigned variables are excluded conservatively for
their whole scope. Complex unions, computed properties and general type inference are unsupported.

For `run(p: Port) { p.save() }`, `callees` labels the type's method `declared` and
up to eight distinct implementations `possible`. `callers` and `trace` work in reverse.
Carto follows explicit `implements`, `extends`, `{ provide: Token, useClass: Adapter }`
and `const p: Port = new Adapter()` bindings. Providers are possible across the scanned
scope. Expansion visits up to 64 descendants in stable breadth-first order. These edges
and subsequent hops remain heuristic; resolved-only `path` excludes them.
