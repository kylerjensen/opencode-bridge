# OpenCode Bridge

OpenCode Bridge is a Claude Code plugin that lets Claude hand work to cheaper models through [OpenCode](https://opencode.ai), such as the models in an OpenCode Go plan. Claude keeps the planning, reviewing and merging; the bulk reading and boilerplate go to a model that costs a fraction as much.

It adds two MCP tools and a skill that tells Claude when to use them:

- **`oc_ask`** sends a self-contained prompt, optionally with files, to a model with no tools and returns the answer, token counts and cost.
- **`oc_code`** runs a coding task in a fresh git worktree on a new `oc/...` branch and returns the changed files and a diffstat for Claude to review before merging. In a folder that isn't a git repo it works on a copy and returns a patch. A `plan` mode investigates without changing anything.
- **`oc_result`** waits for a long run. Calls hand back a `job_id` after about 45 seconds, so a coding run never hits the client's tool timeout.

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

Early, at version 0.1.3. `oc_ask` has been tested end to end in a Claude Code cloud session with an OpenCode Go plan. `oc_code` passes its integration tests against a stand-in opencode. Its first live run hit the client's 60-second tool timeout, which 0.1.3 works around with `oc_result`; a full live run is still to come.

## License

MIT
