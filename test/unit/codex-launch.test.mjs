import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'cc-codex-launch-'));
const prevHome = process.env.PLYMENTOR_HOME;
const prevLegacyHome = process.env.PLYMENTOR_LEGACY_HOME;
const prevCodexPath = process.env.PLYMENTOR_CODEX_PATH;

process.env.PLYMENTOR_HOME = home;
process.env.PLYMENTOR_LEGACY_HOME = home;
process.env.PLYMENTOR_CODEX_PATH = join(ROOT, 'test', 'e2e', 'fake-cli.mjs');

const USER = '22222222-2222-4333-8444-555555555555';
const MCP_SCRIPT = join(ROOT, 'desktop', 'mcp.js');
let cli;

before(async () => {
  cli = await import('../../desktop/cli.js');
});

after(() => {
  if (prevHome === undefined) delete process.env.PLYMENTOR_HOME;
  else process.env.PLYMENTOR_HOME = prevHome;
  if (prevLegacyHome === undefined) delete process.env.PLYMENTOR_LEGACY_HOME;
  else process.env.PLYMENTOR_LEGACY_HOME = prevLegacyHome;
  if (prevCodexPath === undefined) delete process.env.PLYMENTOR_CODEX_PATH;
  else process.env.PLYMENTOR_CODEX_PATH = prevCodexPath;
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

function hasFlagPair(args, flag, value) {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === flag && args[i + 1] === value) return true;
  }
  return false;
}

test('codex launch uses read-only sandbox, on-request approval, and retains plymentor MCP config', () => {
  const token = 'a'.repeat(48);
  const cmd = cli.launchCommand('codex', {
    userId: USER,
    port: 4321,
    token,
    instructions: '# test',
    model: '',
    mcpScript: MCP_SCRIPT,
  });

  assert.ok(cmd, 'codex launch command should be constructed');
  const { args } = cmd;

  assert.ok(hasFlagPair(args, '-s', 'read-only'), 'retains read-only sandbox');
  assert.ok(hasFlagPair(args, '-c', 'approval_policy="on-request"'), 'uses supported on-request approval policy');
  assert.ok(!args.includes('-a'), 'does not pass obsolete -a flag');
  assert.ok(!args.includes('untrusted'), 'does not pass obsolete untrusted approval mode');

  assert.ok(hasFlagPair(args, '-c', `mcp_servers.plymentor.command=${JSON.stringify(process.execPath)}`));
  assert.ok(hasFlagPair(args, '-c', `mcp_servers.plymentor.args=${JSON.stringify([MCP_SCRIPT])}`));
  assert.ok(hasFlagPair(args, '-c', 'mcp_servers.plymentor.env.PLYMENTOR_URL="http://127.0.0.1:4321"'));
  assert.ok(hasFlagPair(args, '-c', `mcp_servers.plymentor.env.PLYMENTOR_TOKEN="${token}"`));
  assert.ok(hasFlagPair(args, '-c', 'mcp_servers.plymentor.startup_timeout_sec=30'));
  assert.ok(hasFlagPair(args, '-c', 'mcp_servers.plymentor.tool_timeout_sec=300'));
  assert.ok(hasFlagPair(args, '-c', 'mcp_servers.plymentor.default_tools_approval_mode="approve"'));
  assert.ok(!args.includes('-m'), 'omits -m when no model is selected');
});

test('codex launch converts a display-case model name to its lowercase CLI identifier', () => {
  const cmd = cli.launchCommand('codex', {
    userId: USER,
    port: 4321,
    token: 'a'.repeat(48),
    instructions: '# test',
    model: 'GPT-6-Luna',
    mcpScript: MCP_SCRIPT,
  });

  const modelAt = cmd.args.indexOf('-m');
  assert.notEqual(modelAt, -1, 'passes the configured model');
  assert.equal(cmd.args[modelAt + 1], 'gpt-6-luna', 'passes the CLI model identifier, not the display label');
});
