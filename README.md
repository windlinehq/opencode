# @windline/opencode

`windline-opencode` runs the installed OpenCode CLI through Agent Client Protocol (ACP) over stdio. Put `opencode` on the Windline runtime's PATH. Tested with OpenCode 2.5.1. Each job gets a private configuration and working directory. Sessions resume from Windline's own OpenCode databases.

## Installed plugin

Grant your UI account access once, then check the ACP catalog.

```sh
windline plugin ui setup <user-id> windline-opencode --settings
windline plugin opencode models
```

`--settings` grants configuration read and write access. To let an operator manage plugin API keys through advertised configuration actions, also grant `config.plugins.windline-opencode.action.*` to that operator with `windline permission grant <user-id> 'config.plugins.windline-opencode.action.*'`. Keep this permission limited to trusted credential managers.

OpenCode free models can be selected without login. Upstream free usage limits still apply. A private profile can receive a different quota response from your personal OpenCode CLI.

Run `windline plugin opencode setup` in a local terminal to use the free catalog, check a provider's credential, store a key through a hidden prompt, or configure an environment variable or Windline secret reference. Setup asks before saving. A credential check reports local availability. Use `windline plugin opencode models` to check the catalog, and reload OpenCode if a running Windline instance needs the new settings.

Setup can also import an OpenAI-compatible provider definition from a trusted `opencode.json`. It saves the endpoint and model definitions. Configure the credential separately through setup. Saving references from setup requires Core with local setup config support. You can also configure references in `config.toml` as shown below.

To import an OpenAI-compatible provider from a trusted OpenCode JSON file, replace `cpa` with its provider ID.

```sh
windline plugin opencode import cpa "$HOME/.config/opencode/opencode.json"
windline plugin opencode status cpa --json
windline plugin opencode models
```

Import writes the provider name, endpoint, model IDs and labels to `importedProviders` in Core's `config.toml`. Reimport replaces that entry. A literal API key is stored separately through the same storage as login unless the provider has a configured credential source. Only import providers whose endpoints you trust. Host plugins, permission rules, OAuth accounts, and other providers stay outside Windline. Import accepts strict JSON and the `@ai-sdk/openai-compatible` adapter. Use Windline configuration for environment and secret references.

The worker writes an isolated, mode-0600 OpenCode configuration for each invocation and removes its temporary home afterward. Discovery sees enabled providers. Inference receives only the selected provider's Windline credentials. The personal OpenCode config is never rewritten.

## Local setup

This checkout expects sibling `../core` and `../agent` repositories. Build the Core SDK and install the three checkouts:

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install
```

Install both plugins in a separate Windline home. Run from this repository root:

```sh
export WINDLINE_HOME="$(mktemp -d /var/tmp/windline-opencode-home.XXXXXX)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent" "$WINDLINE_HOME/plugins/windline-opencode"
touch "$WINDLINE_HOME/config.toml"
cp -R ../agent/windline.json ../agent/src "$WINDLINE_HOME/plugins/windline-agent/"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-opencode/"
ln -s "$(cd ../agent && pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-opencode/node_modules"
```

Core discovers plugins under `plugins/`. The links let each copied plugin use dependencies from its checkout. Validate the new home:

```sh
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin list
```

## Provider configuration and credentials

OpenCode preferences live in `[windline-opencode]` in `$WINDLINE_HOME/config.toml`. Core owns this file and applies fields marked live after a config commit or reload. Defaults shown by the schema are hints; the plugin applies its own fallbacks when a key is absent.

Credentials are configured per OpenCode provider ID. Use at most one key source per provider:

```toml
[windline-opencode]
acceptInferenceRuns = true
handoffTokenCap = 16000
sessionCacheTtlDays = 30
disableOpenCodeTools = false
disabledRuntimeTools = ["shell", "write", "edit"]
disabledProviders = []
additionalProviderIds = "openai\ncustom-provider"

[windline-opencode.providers.openai]
apiKeyEnv = "OPENAI_API_KEY"
# Optional: uncomment only when intentionally routing this provider to an endpoint you trust.
# baseURL = "https://gateway.example/v1"
# Instead of apiKeyEnv, you may use one of these:
# apiKey = "<provider-api-key>"
# apiKeySecret = "secret:<id>" # Or secret:<id>:<secret-provider> through secret@1.
```

`apiKeyEnv` names a variable in the process that starts Core. `apiKey` is stored literally in Windline config. `apiKeySecret` refers to a Windline secret as `secret:<id>` or `secret:<id>:<secret-provider>`. A configured `baseURL` must use HTTPS (or HTTP on loopback) and cannot contain credentials, a query, or a fragment. When set, the provider key is sent to that endpoint.

## Runtime configuration

These shared values affect every user of the provider. Grant `config.plugins.windline-opencode.read` and `config.plugins.windline-opencode.write` only to people trusted to manage shared provider behavior. The config interface exposes only fields marked editable in the manifest.

- `handoffTokenCap` defaults to 16,000 tokens (range 1,024–64,000); `sessionCacheTtlDays` defaults to 30 days (range 1–365). Both apply to subsequent operations after commit.
- `acceptInferenceRuns = false` rejects new inference runs. Model discovery and active runs continue.
- `disableOpenCodeTools` hides all OpenCode built-ins. `disabledRuntimeTools` adds individual tool exclusions. These fields can only make the operator policy more restrictive; neither can grant native tool permission or override the startup `disabledTools` list. `allowNativeTools` and `disabledTools` are startup-only and are not exposed as editable fields.
- `disabledProviders` omits selected provider IDs from model discovery and prevents new runs and compaction for them. `additionalProviderIds` lists extra OpenCode IDs, one per line, for provider management. Adding an ID does not install a model or change an endpoint. Use the CLI import command for custom providers; their endpoint and model definitions are stored in the editable `importedProviders` field.
- Dynamic provider descriptions show whether a plugin-managed key is saved without returning key material. Providers with `apiKey`, `apiKeyEnv` or `apiKeySecret` in startup configuration have no key actions. The **Set API key** and **Remove API key** actions use transient input and require `config.plugins.windline-opencode.action.*` permission. A custom endpoint may receive the key, so verify it in startup config or the imported profile first.

Core persists configuration edits in `config.toml`. Provider credentials set through actions or the CLI remain in the private `auth/` credential store; they are never returned by configuration reads or written to config values.

The pinned free model, `opencode/deepseek-v4.1-flash-free`, needs no login. For a provider that requires a key, `login` is an alternative to configuring a key source. The plugin uses only the selected provider's configured key or its own stored key; it does not automatically read host OpenCode credentials.

The `login` command reads the key from hidden terminal input or stdin, never from an argument. Login, import and configuration actions store a reference in the private `auth/` folder when possible. The local fallback is plaintext JSON in a mode 0600 file. A literal `apiKey` in `config.toml` is also plaintext. Use `apiKeyEnv` or `apiKeySecret` when you do not want the key in config.

## OpenCode provider commands and model selection

Core dispatches provider commands by the short name `opencode`:

```sh
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin opencode status openai --json
bun ../core/bin/windline.ts plugin opencode logout openai --json
# Alternative to configuring a key source for this provider:
bun ../core/bin/windline.ts plugin opencode login openai
```

`models` lists the model choices returned by ACP. Discovery disables background catalog downloads. A listed model can still be unavailable upstream or out of quota.

Model IDs use the exact form `provider/model` or `provider/model#variant`, with provider and model IDs from `models`. For example, the pinned free model is `opencode/deepseek-v4.1-flash-free`. An explicit `#variant` selects that catalog variant and cannot be combined with a reasoning effort. When an effort is requested, the adapter chooses the next supported level at or above it; if the request exceeds the model's highest supported level, it uses that highest level. If the catalog exposes no recognized effort variants, the request has no effect and the result omits `effortUsed`.

Windline's `fast` flag is accepted but does not select a paid tier or otherwise alter the OpenCode request. To use another tier, select that model explicitly and configure the provider's credentials.

`status [provider-id] --json` reports whether a configured or locally stored credential is available without exposing key material:

```json
{"providers":[{"provider":"openai","configured":true}]}
```

`logout [provider-id] --json` removes the managed key and its reference. Without a provider ID, it removes all plugin-managed keys. Configured key sources stay unchanged.

## Windline secret storage

The plugin prefers `windline-localsecret`. Otherwise it uses the sole active `secret@1` provider. With no provider, new credentials use the existing local storage. A saved reference stays pinned to its provider. If access fails, restore the provider or its permissions and retry.

Grant the Core user attached to `plugin:windline-opencode` the three permissions below. Set `user` to that user ID. If this principal has no user yet, create a dedicated one and attach it first.

```sh
windline permission grant "$user" secret.plugin.windline-opencode.read secret.plugin.windline-opencode.write secret.plugin.windline-opencode.delete
windline plugin opencode migrate-secrets
```

Run the migration with the runtime stopped, then start it again. The command verifies each plugin-managed credential before removing its local value. It is safe to repeat. It leaves environment variables, explicit config and host logins alone.

## Agent CLI and permissions

The Agent CLI runs as Core’s `root` user, which already has all permissions. Delegated calls also check the account attached to `plugin:windline-agent`. Manifest declarations do not grant access.

In a new home, create a dedicated Agent account once. Skip this step if the principal is already attached.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  bun ../core/bin/windline.ts user create windline-agent-service &&
  bun ../core/bin/windline.ts principal attach plugin:windline-agent windline-agent-service
```

Confirm the binding with `bun ../core/bin/windline.ts principal resolve plugin:windline-agent`. If it points to the intended service account, grant the permissions for this example.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  service="$(bun ../core/bin/windline.ts principal resolve plugin:windline-agent)" &&
  bun ../core/bin/windline.ts permission grant "$service" \
    agent.projects.read agent.projects.write agent.sessions.create 'agent.sessions.*' \
    inference.models.read inference.run inference.providers.windline-opencode.run &&
  bun ../core/bin/windline.ts permission check "$service" inference.providers.windline-opencode.run
```

For native tools, review the provider configuration and grant `inference.native_tools.use` separately with `bun ../core/bin/windline.ts permission grant "$service" inference.native_tools.use`.

List models, then create a project and session with the provider and exact model. A workspace path is metadata; it does not grant the model filesystem access. This example needs no workspace tools:

```sh
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin agent project create \
  --name demo --workspace "$PWD" \
  --provider windline-opencode --model opencode/deepseek-v4.1-flash-free --json
# Use the project ID printed above.
bun ../core/bin/windline.ts plugin agent session create \
  --project PROJECT_ID --title "OpenCode conversation" \
  --provider windline-opencode --model opencode/deepseek-v4.1-flash-free --json
# Use the session ID printed above.
bun ../core/bin/windline.ts plugin agent session send SESSION_ID "Reply with exactly READY."
bun ../core/bin/windline.ts plugin agent session resume SESSION_ID <<'EOF'
Reply with exactly READY again.
EOF
```

`session resume` reads one follow-up per line and exits on EOF. Agent asks before each registered Windline tool call. OpenCode advertises built-ins by default. Windline rejects execution unless native tools are enabled and approved.

## Built-in tools

`disableOpenCodeTools` defaults to false. Set it to true to hide built-ins on subsequent requests. This leaves Windline tools available. Some free models returned HTTP 429 when built-ins were hidden in testing. Clearing the config key restores the default.

ACP reports reasoning levels for the currently selected model. Discovery checks each model in a temporary session so the UI can offer the supported levels. The adapter forwards thought chunks when OpenCode emits them.

To enable OpenCode built-ins, grant `inference.native_tools.use` to both the session user and the Agent service user. Enable both operator-only configuration values below. This example excludes shell access and file changes.

```toml
[windline-agent]
allowUnmediatedNativeTools = true

[windline-opencode]
allowNativeTools = true
disabledTools = ["shell", "write", "edit", "patch", "opencode_worktree_create", "opencode_worktree_remove"]
```

`disabledRuntimeTools` can add more exclusions but cannot clear these startup restrictions.

Windline uses an explicit list of mediated native tools (`read`, `glob`, `grep`, `shell`, `write`, `edit`, `patch`, `webfetch`, `websearch`, `question`). OpenCode may expose a subset for the model. Each enabled call requires a Windline permission decision. Denying a permission can interrupt the turn. Question forms use ACP elicitation. Windline tools are served separately over a per-job loopback MCP endpoint, with Code Mode disabled so each call reaches the Windline tool handler directly.

## Sessions, media, and compaction

After a failed turn, a fresh session can import a previous OpenCode compaction summary. Later turns may reuse that session only while the leading summary has the same entry ID and hash and the rest of the handoff remains compatible. New or changed summaries still require reconciliation. Rebuild warnings identify the failed check without logging prompt contents.

For persistent conversations, the ACP working directory lives under the plugin data directory in `workspaces/<digest>`. It is scoped to the conversation, user, authentication fingerprint and project path. A compatible legacy workspace moves there on first use if the destination is absent. Rebuilding a native database does not remove these files. One-shot requests still use disposable directories. The session cache TTL applies to native databases. Persistent workspace files remain until removed by the operator. Keep project deliverables in the project itself.

The adapter resumes an OpenCode session only when its model, workspace, system prompt, tool definitions, and Windline handoff still match. Otherwise it starts a new native session and imports selected whole handoff entries in transcript order. The history cap defaults to 16,000 tokens and is bounded by the model context window, leaving room for new input. Omitted entry IDs are listed in the handoff header; imported history is marked untrusted. Earlier attachment bytes are not replayed and appear only as labels.

Current-turn image and file attachments are forwarded as ACP image or embedded resource blocks. Each attachment is limited to 20 MiB. The model and provider must support the attachment's media type. Only current-turn media bytes are sent.

OpenCode project config, title generation and automatic compaction are disabled. ACP receives token limits as prompt instructions. The provider supports structured output by asking for JSON matching the supplied schema, then parsing and validating the response with JSON Schema 2020. Invalid JSON or schema mismatches return a provider error; the schema does not guarantee upstream model compliance.

Explicit native compaction uses a compatible cached session and the ACP `/compact` command. When ACP reports completion without summary text, Windline reads the latest completed summary from that session’s private SQLite database. It reports `owner: "harness"`, provider `windline-opencode`, and the last seen handoff entry as its boundary. If OpenCode returns no readable summary, the report has `summary: null`; the adapter does not make a second summarization request. Caller-supplied compaction instructions are unsupported and make compaction unavailable. A matching Windline compaction can continue in the same native session; an incompatible one rebuilds from the handoff under the history budget.

## Testing

The offline suite uses temporary Windline homes and a loopback OpenAI-compatible fixture. It does not need a provider account or contact an external model endpoint. Set the home, temporary directory, and XDG paths to scratch locations; Core also requires `config.toml` in the selected home:

```sh
scratch="$(mktemp -d /var/tmp/windline-opencode-tests.XXXXXX)"
mkdir -p "$scratch"/{home,windline,tmp,config,data,cache,state,runtime,config-dirs,data-dirs}
chmod 700 "$scratch/runtime"
touch "$scratch/windline/config.toml"
export HOME="$scratch/home"
export WINDLINE_HOME="$scratch/windline"
export TMPDIR="$scratch/tmp"
export XDG_CONFIG_HOME="$scratch/config"
export XDG_DATA_HOME="$scratch/data"
export XDG_CACHE_HOME="$scratch/cache"
export XDG_STATE_HOME="$scratch/state"
export XDG_RUNTIME_DIR="$scratch/runtime"
export XDG_CONFIG_DIRS="$scratch/config-dirs"
export XDG_DATA_DIRS="$scratch/data-dirs"

(cd ../core && bun run build:sdk)
bun run typecheck
bun test
```

Live tests are opt-in and send requests to the pinned free model. They require that the model appears in the catalog and that its upstream service is reachable; listing it does not establish quota or availability. No login is needed for this pinned model. The live compaction case needs both flags:

```sh
WINDLINE_OPENCODE_LIVE=1 bun test test/live.test.ts
WINDLINE_OPENCODE_LIVE=1 WINDLINE_OPENCODE_LIVE_COMPACT=1 bun test test/live.test.ts
```

Free usage can be rate-limited. A provider `429` is returned as a rate-limit error; the adapter does not automatically retry it.
