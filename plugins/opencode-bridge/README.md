# OpenCode Bridge

A Claude Code plugin that lets Claude hand questions and coding tasks to cheaper models through [OpenCode](https://opencode.ai), such as the models in an OpenCode Go plan. Claude keeps the judgment work: planning, reviewing and merging. The bulk reading and boilerplate go to a model that costs a fraction as much.

It adds two MCP tools and a skill that tells Claude when to use them:

| Tool | What it does |
| --- | --- |
| `oc_ask` | Sends a self-contained prompt, optionally with attached files, to a model with every tool turned off, and returns the answer with token counts and cost. |
| `oc_code` | Runs a coding task in a fresh git worktree on a new `oc/...` branch, commits the result, and returns the changed files, a diffstat and the commands to review, merge or discard it. In a folder that isn't a git repo it works on a copy and returns a patch to apply. `mode: "plan"` investigates without changing anything. |
| `oc_result` | Waits for a call that returned `status: "running"`. Calls wait about 45 seconds (`wait_s`), then hand back a `job_id`, because clients cut tool calls off after about a minute and coding runs often take longer. |

## Requirements

- Claude Code, with Node.js 20 or later on the machine where it runs.
- An OpenCode account with a Go plan, or Zen credit, and an API key.
- Network access to `opencode.ai`. On first use the plugin also installs the `opencode-ai` npm package (pinned to 1.19.6), so it needs the npm registry unless `opencode` is already on your `PATH`.

## Set up

1. **Add the plugin.** In Claude Code, run `/plugin install opencode-bridge --marketplace kylerjensen/opencode-bridge`. For Claude Code cloud sessions, add the marketplace `kylerjensen/opencode-bridge` at claude.ai under Customize > Plugins > Add > Add marketplace, or upload a zip of `plugins/opencode-bridge`.
2. **Give it a key.** Pick one:
   - **The plugin's masked setting:** run `/plugin configure opencode-bridge` and enter the key, or pipe it in with `claude plugin configure`.
   - **An environment variable:** set `OPENCODE_API_KEY` before starting Claude Code.
   - **Claude Code cloud sessions:** add a Bearer network secret for host `opencode.ai` on the cloud environment and leave the plugin's setting empty. The plugin sends a placeholder and the environment's proxy adds the real key, which never enters the session's VM. The secret also lets the session reach `opencode.ai`.
3. **Optional: per-repo control.** Delegation works in any repo by default. To keep a repo's code from being sent to OpenCode, add `.opencode-bridge.json` at its root:

   ```json
   { "enabled": false }
   ```

   If you'd rather allow only repos you choose, turn on the plugin's **Require a per-repo opt-in** setting (`require_repo_optin`). Then a repo needs `{ "enabled": true }` in that file. The same file can also set `tiers` (the model for `flash`, `code` or `pro`), `allow_free_models` (default `false`) and `max_task_minutes` (default 15).

## Try it

In a session, ask Claude to use `oc_ask` to reply with the word pong. That needs no repo and costs a fraction of a cent. Then try `oc_code`, for example: use oc_code to add a short CONTRIBUTING.md, then show me the diff.

If Claude says the tools aren't available, the plugin's MCP server hasn't started. Claude Code starts plugin servers on demand when a tool search names their prefix, `mcp__plugin_opencode-bridge_opencode__`. The bundled skill tells Claude to do this, and `/mcp` shows whether the server is running.

## Models

| Tier | Default model | Used for |
| --- | --- | --- |
| `flash` | `opencode-go/glm-5.3-flash` | `oc_ask` by default: summaries, bulk reading |
| `code` | `opencode-go/glm-5.3` | `oc_code` by default |
| `pro` | `opencode-go/kimi-k3.1-pro` | Harder reasoning |

Override them per repo with `tiers`, or for everything with `OC_MODEL_FLASH`, `OC_MODEL_CODE` and `OC_MODEL_PRO`. Free Zen models (`opencode/*`, `*-free`, `*contributor*`) are refused by default, because some keep or train on prompts.

## Security of your API key

Use a **dedicated OpenCode key** for this plugin, one you can revoke without breaking anything else. Here is what happens to the key, tested on Linux with Claude Code 2.1.353:

- **At rest.** A key entered in the masked setting goes to Claude Code's credential store. On Linux that's the plain-text file `~/.claude/.credentials.json` with mode `0600`, under `pluginSecrets`. It isn't encrypted, so any process running as your user can read it. Claude Code's docs say macOS keeps credentials in the encrypted Keychain; that hasn't been verified for plugin secrets yet.
- **While running.** Claude Code passes the key to the plugin's MCP server as an environment variable, and the server passes it to `opencode` the same way. On Linux, any process running as your user can read another process's environment from `/proc/<pid>/environ`. That includes commands Claude runs and the shell commands the OpenCode model runs inside `oc_code`.
- **Not written elsewhere.** The plugin never writes the key to disk: its generated opencode config refers to the variable by name. In a test run (with the network blocked), opencode didn't write it to its database or debug log either.
- **Cloud sessions.** A network secret on the environment is safer than the masked setting, because the key stays outside the VM.

So a model you delegate to, or a prompt injection in the code it reads, could read the key and try to send it out. The plugin's opencode config denies `curl`, `wget`, `ssh`, web fetch and web search for the delegated model, but command-pattern rules can be bypassed. To limit the damage if a key leaks:

- Use a dedicated key and revoke it if you suspect a leak.
- Keep OpenCode's **Use balance** option off, so a leaked Go key can't spend beyond your plan's allowance.
- Opt out repos whose code you aren't allowed to send to third-party models, or turn on the per-repo opt-in setting.

## What the delegated model can do

`oc_code` runs opencode's `build` agent with `--auto`, which approves any action that isn't explicitly denied. It works in a separate worktree under the system temp directory, so your checkout doesn't change until you merge. The bundled config denies `git push`, `git remote`, `curl`, `wget`, `ssh`, `scp`, `sudo`, web fetch, web search and edits outside the worktree. Review every diff before merging.

## Configuration reference

| Variable | Effect |
| --- | --- |
| `OPENCODE_API_KEY` | Key to use when the masked setting is empty |
| `OC_BRIDGE_OPENCODE_BIN` | Path to an `opencode` binary to use instead of installing one |
| `OC_MODEL_FLASH`, `OC_MODEL_CODE`, `OC_MODEL_PRO` | Default model per tier |
| `OC_ALLOW_FREE_MODELS=1` | Allow free models everywhere |
| `OC_BRIDGE_REQUIRE_OPTIN=1` | Require a per-repo opt-in (same as the plugin setting) |
| `OC_MAX_TASK_MINUTES` | Default time limit for `oc_code`, 1 to 60 (default 15) |
| `OC_BRIDGE_WAIT_S` | Seconds a call waits before returning a `job_id` (default 45) |
| `OC_SNAPSHOT_MAX_FILES`, `OC_SNAPSHOT_MAX_MB` | Largest plain folder `oc_code` will copy (default 5000 files, 200 MB) |
| `OC_MAX_RESULT_CHARS` | Longest text returned to Claude (default 6000) |

## Development

The server's TypeScript source, build script and tests live in [`server/`](../../server) in this repository. `npm run build` bundles it into `server/index.mjs` with no runtime dependencies, and `npm test` runs the integration tests against a stand-in opencode.

## License

MIT. See [LICENSE](../../LICENSE).
