# OpenCode Bridge

A Claude Code plugin that lets Claude hand questions and coding tasks to cheaper models through [OpenCode](https://opencode.ai), such as the models in an OpenCode Go plan. Claude keeps the judgment work: planning, reviewing and merging. The bulk reading and boilerplate go to a model that costs a fraction as much.

It adds four MCP tools, a skill that tells Claude when to use them, and a hook that reminds Claude to delegate after it has read a lot itself:

| Tool | What it does |
| --- | --- |
| `oc_ask` | Sends a self-contained prompt, optionally with attached files, to a model with every tool turned off, and returns the answer with token counts and cost. |
| `oc_code` | Runs a coding task in a fresh git worktree on a new `oc/...` branch, commits the result, and returns the changed files, a diffstat and the commands to review, merge or discard it. In a folder that isn't a git repo it works on a copy and returns a patch to apply. `mode: "plan"` investigates without changing anything. |
| `oc_stats` | Which routes are working and how fast, plus totals for this session or the whole log: OpenCode cost, OpenCode tokens, and an estimate of the Claude tokens saved after the cost of handing off. |
| `oc_result` | Waits for a call that returned `status: "running"`, or with `wait_s: 0` reports its progress (phase, model, steps, tokens so far and its latest message). Calls wait about 45 seconds, then hand back a `job_id`, because clients cut tool calls off after about a minute and coding runs often take longer. |

## Requirements

- Claude Code, with Node.js 20 or later on the machine where it runs.
- An OpenCode account with a Go plan, or Zen credit, and an API key.
- Network access to `opencode.ai`. On first use the plugin also installs the `@opencode/cli` npm package (opencode 2.x, pinned to 2.6.6), so it needs the npm registry unless opencode 2.x is already on your `PATH`. An older opencode 1.x on your `PATH` is skipped.

## Set up

1. **Add the plugin.** In Claude Code, run `/plugin install opencode-bridge --marketplace kylerjensen/opencode-bridge`. For Claude Code cloud sessions, add the marketplace `kylerjensen/opencode-bridge` at claude.ai under Customize > Plugins > Add > Add marketplace, or upload a zip of `plugins/opencode-bridge`.
2. **Give it a key.** Pick one:
   - **The plugin's masked setting:** run `/plugin configure opencode-bridge` and enter the key, or pipe it in with `claude plugin configure`.
   - **An environment variable:** set `OPENCODE_API_KEY` before starting Claude Code.
   - **Claude Code cloud sessions:** either add `OPENCODE_API_KEY` as an environment variable on the cloud environment, or save a network secret for `opencode.ai` (a Bearer token holding the key) on it. Then start a new session, because both only load when a session starts. With an environment variable the environment must also allow the `opencode.ai` domain; a network secret allows it by itself.

   With a network secret and no key of its own, the plugin sends opencode a stand-in key (`proxy-injected`), because opencode only offers a paid provider that has one, and the session's proxy replaces it with your real key on the way out. The real key never reaches the VM, so the delegated model can't read it. The plugin does this only in a cloud session (`CLAUDE_CODE_REMOTE=true`) whose traffic goes through the agent proxy (`HTTPS_PROXY`), because anywhere else a made-up key earns a 401. If no secret exists the 401 says so. `OC_BRIDGE_PROXY_KEY=0` turns the stand-in off, `=1` forces it on.

   Without any key and outside such a session, only the `free` tier works. The paid tiers (`flash`, `code`, `pro`) fail at once with a message that says how to set one. The plugin never sends a made-up key where nothing replaces it, because OpenCode rejects one with a 401 even for free models.
3. **Optional: per-repo control.** Delegation works in any repo by default. To keep a repo's code from being sent to OpenCode, add `.opencode-bridge.json` at its root:

   ```json
   { "enabled": false }
   ```

   If you'd rather allow only repos you choose, turn on the plugin's **Require a per-repo opt-in** setting (`require_repo_optin`). Then a repo needs `{ "enabled": true }` in that file. The same file can also set `tiers` (the model for `flash`, `code` or `pro`), `allow_free_models` (`false` turns free models off for that repo) and `max_task_minutes` (default 15).

## Try it

In a session, ask Claude to use `oc_ask` to reply with the word pong. That needs no repo and costs a fraction of a cent. Then try `oc_code`, for example: use oc_code to add a short CONTRIBUTING.md, then show me the diff.

If Claude says the tools aren't available, the plugin's MCP server hasn't started. Claude Code starts plugin servers on demand when a tool search names their prefix, `mcp__plugin_opencode-bridge_opencode__`. The bundled skill tells Claude to do this, and `/mcp` shows whether the server is running.

## Models

| Tier | Default model | Used for |
| --- | --- | --- |
| `free` | `opencode/deepseek-v4.1-flash-free` | No cost at all. Claude asks you once per session, then prefers it |
| `flash` | `opencode-go/glm-5.3-flash` | `oc_ask` by default: summaries, bulk reading |
| `code` | `opencode-go/glm-5.3` | `oc_code` by default |
| `pro` | `opencode-go/kimi-k3.1-pro` | Harder reasoning |

Override them per repo with `tiers`, or for everything with `OC_MODEL_FREE`, `OC_MODEL_FLASH`, `OC_MODEL_CODE` and `OC_MODEL_PRO`.

Free Zen models (`opencode/*`, `*-free`, `*contributor*`) cost nothing, which makes them the biggest saving here. It reaches them in order: first with no key, the way OpenCode's own app does when you're signed out; then with your key if the keyless try is refused for a usage or rate limit; then the paid tiers if that is refused too. OpenCode names these refusals `provider.free-limit` (free usage limit reached) and `provider.go-active` (a Go account sent to a free model), and the bridge stops the try as soon as it sees one. Some keep or train on prompts and code, so the tool's description tells Claude to say so and ask you before the first free call in a session. Once you agree, Claude uses `free` first for anything it can handle. It never picks free for an employer's or client's code unless you say so. To turn free models off for a repo, set `"allow_free_models": false` in its `.opencode-bridge.json`; to turn them off everywhere, set `OC_ALLOW_FREE_MODELS=0`.

**Reasoning effort.** Both tools take `effort`: `low`, `medium`, `high` or `max`. It becomes the model's variant (`provider/model#high`), and `medium` or nothing keeps the model's default. Most Go models offer `low`, `high` and `max`.

**Fallback.** Before a call, the bridge checks each tier's models against OpenCode's live model lists (`https://opencode.ai/inference/v1/models` and `/inference/go/v1/models`) and skips any that OpenCode no longer offers, because free models come and go every few weeks. When every listed free model is gone, it tries other free models on the live list. If the lists can't be read, it uses its own list.

**Route memory.** The bridge keeps track of each route, a model reached keyless or with your key: whether it worked and how fast it started answering. A route that fails goes to the back of the line, and a route whose first step took longer than `OC_SLOW_SECONDS` goes behind the healthy ones, both for a cooldown that doubles with each failure in a row (`OC_COOLDOWN_SECONDS`, 60 by default, up to ten minutes). A refused keyless or keyed way into the free models is skipped the same way, so later calls don't each spend a try finding that out. Routes come back once their cooldown ends, a model you name yourself always stays first, and `oc_stats` shows how every route is doing. The memory lasts as long as the Claude Code session.

Then, if a model returns an overload or availability error, or hasn't finished a single step in time (a minute for `oc_ask`, `OC_ASK_STALL_SECONDS`; at once when opencode's log reports a usage or rate limit, which it would otherwise retry quietly for minutes; three minutes for `oc_code`, `OC_STALL_SECONDS`; never more than half the time left), the bridge stops it and tries the tier's next model. It retries only a model that failed before doing any work. A model that already read, wrote or ran something keeps its work on the branch, because starting over on another model would pay for all of it again. Account errors such as a bad key or a used-up plan don't fall back either. Every try is listed in `attempts`, with the raw error and the lines of opencode's own log that explain it (keys masked), and tokens and cost add up across them. The default chains:

| Tier | Then tries |
| --- | --- |
| `free` | `opencode/hy4-flash-free`, `opencode/mimo-v2.6-flash-free`, `opencode/nemotron-3.5-lightning-free`, `opencode/iceman-free`, then the paid `opencode-go/glm-5.3-flash` |
| `flash` | `opencode-go/deepseek-v4.1-flash`, `opencode-go/qwen3.8-flash` |
| `code` | `opencode-go/deepseek-v4-pro`, `opencode-go/qwen3.8-max` |
| `pro` | `opencode-go/deepseek-v4-pro`, `opencode-go/qwen4-max` |

The free chain starts with models whose providers, per OpenCode's docs, keep no data or don't train on it (DeepSeek V4.1 Flash Free and Hy4 Flash Free). Set your own chains with `fallbacks` in `.opencode-bridge.json` or `OC_FALLBACK_<TIER>` (comma-separated), turn fallback off per call with `fallback: false` or everywhere with `OC_FALLBACK=off`, and skip the live check with `OC_LIVE_CATALOG=off`. A paid tier never falls back to a free model, since you agreed to free models only when asked.

**Clean commits.** `oc_code` tells the model to change only what the task asks and to mention anything else it noticed in its summary. Build output a model's own test run leaves behind, such as `__pycache__`, `*.pyc`, `.pytest_cache` and `node_modules`, stays out of the commit even without a `.gitignore`, and a warning lists what was left out.

**Verify.** `oc_code` takes `verify`, a shell command such as `npm test`. The bridge tells the model the command must pass, runs it in the worktree afterward, and returns `verify.passed`, the exit code and the output's tail. Claude can then judge the result without reading the whole diff.

## Delegation hints

A `PostToolUse` hook counts the files Claude reads and searches it runs in a session. After about 8 of them or 150 KB, or one file over 60 KB, it adds a one-line note that `oc_ask` or `oc_code` in plan mode could do the bulk reading more cheaply. It sends at most 3 notes a session and stores only counters. Turn it off with the plugin's **Delegation hints** setting (`delegation_hints`), or tune it with `OC_HINT_READS`, `OC_HINT_KB`, `OC_HINT_BIG_FILE_KB` and `OC_HINT_MAX`.

## Savings tracking

Each `oc_ask` and `oc_code` result includes `savings`, and `oc_stats` adds them up. The numbers are estimates:

- **Work:** OpenCode's input, output and reasoning tokens, plus a tenth of its cached input. That's roughly what Claude would have spent doing the task itself.
- **Overhead:** what the hand-off cost Claude. That's about 150 tokens per tool call, plus the brief, the results and the diff to review, at 4 characters per token.
- **Saved:** work minus overhead. Only a run that produced something usable counts as work: an answer, a plan, or an edit whose `verify` check passed (or that had none). A run that failed, changed nothing or failed its check counts as overhead only, so it shows as a loss, and `oc_stats` reports those runs as `unusable` with their OpenCode spend as `wasted_usd`. It leaves out Claude redoing work itself afterward, so treat it as an upper bound.

The log records numbers only: tool, model, status, tokens, cost and sizes, never prompts, code or file names. It lives in the plugin's data folder, which a cloud session doesn't keep after it ends, so there `oc_stats` covers the current session. Your OpenCode dashboard keeps the cost side for good.

## Security of your API key

Use a **dedicated OpenCode key** for this plugin, one you can revoke without breaking anything else. Here is what happens to the key, tested on Linux with Claude Code 2.1.353:

- **At rest.** A key entered in the masked setting goes to Claude Code's credential store. On Linux that's the plain-text file `~/.claude/.credentials.json` with mode `0600`, under `pluginSecrets`. It isn't encrypted, so any process running as your user can read it. Claude Code's docs say macOS keeps credentials in the encrypted Keychain; that hasn't been verified for plugin secrets yet.
- **While running.** Claude Code passes the key to the plugin's MCP server as an environment variable, and the server passes it to `opencode` the same way. On Linux, any process running as your user can read another process's environment from `/proc/<pid>/environ`. That includes commands Claude runs and the shell commands the OpenCode model runs inside `oc_code`.
- **Not written elsewhere.** The plugin never writes the key to disk: its generated opencode config refers to the variable by name. In a test run (with the network blocked), opencode didn't write it to its database or debug log either.
- **Cloud sessions.** An environment variable is visible to everything in the session's VM, the delegated model included. Use a dedicated key there too. A network secret for `opencode.ai` is safer: the proxy adds the key outside the VM, so only the stand-in `proxy-injected` is ever visible inside it.

So a model you delegate to, or a prompt injection in the code it reads, could read the key and try to send it out. The plugin's opencode config denies `curl`, `wget`, `ssh`, web fetch and web search for the delegated model, but command-pattern rules can be bypassed. To limit the damage if a key leaks:

- Use a dedicated key and revoke it if you suspect a leak.
- Keep OpenCode's **Use balance** option off, so a leaked Go key can't spend beyond your plan's allowance.
- Opt out repos whose code you aren't allowed to send to third-party models, or turn on the per-repo opt-in setting.

## What the delegated model can do

`oc_code` runs opencode's `build` agent with `--auto`, which approves any action that isn't explicitly denied. It works in a separate worktree under the system temp directory, so your checkout doesn't change until you merge. The bundled config denies `git push`, `git remote`, `curl`, `wget`, `ssh`, `scp`, `sudo`, web fetch, web search and edits outside the worktree. Review every diff before merging.

## Configuration reference

| Variable | Effect |
| --- | --- |
| `OPENCODE_API_KEY` | Key to use when the masked setting is empty. With no key at all, opencode gets none and only free models run, unless a cloud session's proxy adds one (see `OC_BRIDGE_PROXY_KEY`) |
| `OC_BRIDGE_PROXY_KEY` | `1` sends opencode the stand-in key `proxy-injected` when no real key is set, for a proxy that adds the real one; `0` never does. Default: on only in a cloud session behind the agent proxy |
| `OC_BRIDGE_OPENCODE_BIN` | Path to an `opencode` binary to use instead of installing one |
| `OC_MODEL_FLASH`, `OC_MODEL_CODE`, `OC_MODEL_PRO` | Default model per tier |
| `OC_ALLOW_FREE_MODELS=1` | Allow free models everywhere |
| `OC_COOLDOWN_SECONDS` | How long a failing, limited or slow route is passed over, doubling per failure in a row (default 60, `0` turns route memory off) |
| `OC_SLOW_SECONDS` | A route whose first finished step takes longer than this counts as slow (default 45) |
| `OC_BRIDGE_REQUIRE_OPTIN=1` | Require a per-repo opt-in (same as the plugin setting) |
| `OC_MAX_TASK_MINUTES` | Default time limit for `oc_code`, 1 to 60 (default 15) |
| `OC_BRIDGE_USAGE_LOG` | Where savings tracking writes its log (default `usage.jsonl` in the plugin's data folder), or `off` |
| `OC_BRIDGE_WAIT_S` | Seconds a call waits before returning a `job_id` (default 45) |
| `OC_SNAPSHOT_MAX_FILES`, `OC_SNAPSHOT_MAX_MB` | Largest plain folder `oc_code` will copy (default 5000 files, 200 MB) |
| `OC_MAX_RESULT_CHARS` | Longest text returned to Claude (default 6000) |

## Development

The server's TypeScript source, build script and tests live in [`server/`](../../server) in this repository. `npm run build` bundles it into `server/index.mjs` with no runtime dependencies, and `npm test` runs the integration tests against a stand-in opencode.

## License

MIT. See [LICENSE](../../LICENSE).
