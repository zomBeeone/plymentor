# Codex CLI Compatibility

## Root Cause

Current OpenAI Codex CLI releases reject the legacy `-a untrusted` CLI argument as an unexpected argument, preventing Plymentor from launching Codex coach sessions. In addition, Plymentor previously forwarded the model setting exactly as typed. A display label such as `GPT-6-Luna` was therefore passed as-is, while Codex's `/model` picker selects the lowercase model identifier `gpt-6-luna`; Codex rejected the display-case value for the ChatGPT account.

## Compatibility Fix

In [`desktop/cli.js`](../desktop/cli.js), `launchCommand('codex', ...)` replaces `-a untrusted` with:

```text
-c approval_policy="on-request"
```

All other Codex launch arguments remain unchanged:

- `--no-alt-screen` for inline scrollback output
- `-s read-only` for the read-only sandbox
- `mcp_servers.plymentor.*` settings (`command`, `args`, `env`, `startup_timeout_sec=30`, `tool_timeout_sec=300`, and `default_tools_approval_mode="approve"`)
- Optional `-m <model>` when a model is configured; Codex model names are normalized to lowercase CLI identifiers (for example, `GPT-6-Luna` → `gpt-6-luna`).

## Security Posture

- **Read-only sandbox (`-s read-only`)**: Codex remains constrained to a read-only workspace sandbox.
- **On-request approval (`-c approval_policy="on-request"`)**: Codex prompts the user for approval when requesting command execution rather than running commands without confirmation.
- **MCP tool approvals**: The local `plymentor` MCP server tools remain pre-approved via `mcp_servers.plymentor.default_tools_approval_mode="approve"` so chess coaching interactions work smoothly without repetitive prompts.

## Regression Check

Run the focused Codex launch unit tests:

```bash
node --test test/unit/codex-launch.test.mjs
```

When full project dependencies are installed (`npm ci` / `npm install`), also run the host unit suite:

```bash
node --test test/unit/host.test.mjs
```
