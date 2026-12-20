# OpenCode Bridge server source

TypeScript source for the MCP server in `../plugins/opencode-bridge/server/index.mjs`.

```bash
npm install
npm run typecheck
npm run build   # bundles src/ into ../plugins/opencode-bridge/server/index.mjs
npm test        # integration tests against test/fake-opencode.mjs
```

- `src/index.ts`: MCP server and tool definitions (`oc_ask`, `oc_code`)
- `src/tools.ts`: tool logic, git worktrees, results
- `src/opencode.ts`: finding or installing opencode, the runtime config, running it, parsing its JSON events
- `src/policy.ts`: per-repo opt-in, model tiers, free-model guard
