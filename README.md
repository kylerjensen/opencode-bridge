# OpenCode Bridge

OpenCode Bridge is a Claude Code plugin that lets Claude hand work to cheaper models through [OpenCode](https://opencode.ai), such as the models in an OpenCode Go plan. Claude keeps the planning, reviewing and merging; the bulk reading and boilerplate go to a model that costs a fraction as much.

It adds two MCP tools and a skill that tells Claude when to use them:

- **`oc_ask`** sends a self-contained prompt, optionally with files, to a model with no tools and returns the answer, token counts and cost.
- **`oc_code`** runs a coding task in a fresh git worktree on a new `oc/...` branch and returns the changed files and a diffstat for Claude to review before merging. In a folder that isn't a git repo it works on a copy and returns a patch. A `plan` mode investigates without changing anything.
- **`oc_stats`** shows what delegating cost on OpenCode and estimates the Claude tokens it saved.
- **`oc_result`** waits for a long run or reports its progress. Calls hand back a `job_id` after about 45 seconds, so a coding run never hits the client's tool timeout.

It also picks a reasoning effort per call, falls back to another model when one is slow or unavailable, runs your tests after an edit so Claude reads less, offers a free tier that Claude prefers once you agree to it, and hints Claude to delegate after it reads a lot itself.

## Install

```
/plugin install opencode-bridge --marketplace kylerjensen/opencode-bridge
```

For Claude Code cloud sessions, add the marketplace `kylerjensen/opencode-bridge` at claude.ai under Customize > Plugins > Add > Add marketplace.

Then give it an OpenCode API key. Setup, models, configuration and **what happens to your API key** are covered in the [plugin README](plugins/opencode-bridge/README.md). Use a dedicated key for this plugin.

## Repository layout

| Path | Contents |
| --- | --- |
| `.claude-plugin/marketplace.json` | Marketplace listing, so the repo can be added with `/plugin` |
| `plugins/opencode-bridge/` | The plugin: manifest, MCP server config, skill, and the bundled server `server/index.mjs` |
| `server/` | TypeScript source for the MCP server, its build script and integration tests |

## Development

```bash
cd server
npm ci
npm run typecheck
npm run build   # writes ../plugins/opencode-bridge/server/index.mjs
npm test
```

The bundled `index.mjs` is committed so the plugin installs without a build step. Rebuild and commit it whenever you change `server/src`.

## Status

Early, at version 0.3.3, which runs on opencode 2.x (`@opencode/cli`). `oc_ask` has been tested end to end in a Claude Code cloud session with an OpenCode Go plan. `oc_code` has run live since 0.1.3. In 0.2.0's first live run the free tier hit retired free models and stall retries threw away paid work; 0.2.1 fixes both. Fallback, verify, effort, progress and the hint hook pass their integration tests against a stand-in opencode.

## License

MIT
