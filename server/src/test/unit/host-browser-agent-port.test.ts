import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  normalizeCodeinfoRuntimeConfigPlaceholders,
  readAndNormalizeRuntimeTomlConfig,
} from '../../config/runtimeConfig.js';
import { resolveConfiguredTestTimeoutMs } from '../support/testTimeouts.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const entrypoint = fs.readFileSync(
  path.join(root, 'server/entrypoint.sh'),
  'utf8',
);
const portSetup = entrypoint.match(
  /^CHROME_REMOTE_DEBUG_PORT=.*\nexport CHROME_REMOTE_DEBUG_PORT$/mu,
)?.[0];
const hostBranch = entrypoint.match(
  /if \[ "\$\{CODEINFO_BROWSER_RENDERER:-cpu\}" = "host_browser" \]; then\n([\s\S]*?)\nelif /u,
)?.[1];

function runHostBranch(env: NodeJS.ProcessEnv, relayCommand: string) {
  assert.ok(portSetup);
  assert.ok(hostBranch);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-agent-port-'));
  try {
    const script = `set -e
${portSetup}
node() { ${relayCommand}; }
if [ "\${CODEINFO_BROWSER_RENDERER:-cpu}" = "host_browser" ]; then
${hostBranch.replaceAll('/tmp/chrome-devtools.log', '"$TEST_RELAY_LOG"')}
fi
sh -c 'printf "server-port=%s\\n" "$CHROME_REMOTE_DEBUG_PORT"'
wait "\${relay_pid:-}" 2>/dev/null || true
`;
    return spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      timeout: resolveConfiguredTestTimeoutMs(30000),
      env: {
        ...process.env,
        ...env,
        TEST_RELAY_LOG: path.join(dir, 'relay.log'),
        TEST_RELAY_PATH: path.join(root, 'browser/host-browser-relay.mjs'),
        TEST_NODE: process.execPath,
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('entrypoint exports the effective browser port for host and nonhost modes', () => {
  const ready =
    'printf "Host browser relay listening on 127.0.0.1:%s\\n" "$CHROME_REMOTE_DEBUG_PORT"';
  for (const [renderer, supplied, expected] of [
    ['host_browser', '2947', '2947'],
    ['host_browser', '', '9222'],
    ['cpu', '', '9222'],
    ['cpu', '9345', '9345'],
  ]) {
    const result = runHostBranch(
      {
        CODEINFO_BROWSER_RENDERER: renderer,
        CHROME_REMOTE_DEBUG_PORT: supplied,
      },
      ready,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`server-port=${expected}\\n`, 'u'));
  }
});

test('entrypoint fails before starting the server when the relay cannot bind', async () => {
  const occupied = net.createServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = occupied.address();
    assert.ok(address && typeof address !== 'string');
    const result = runHostBranch(
      {
        CODEINFO_BROWSER_RENDERER: 'host_browser',
        CODEINFO_HOST_BROWSER_SCOPE: 'main',
        CODEINFO_HOST_BROWSER_URL: 'http://127.0.0.1:9999',
        CHROME_REMOTE_DEBUG_PORT: String(address.port),
      },
      'command "$TEST_NODE" "$TEST_RELAY_PATH"',
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /host browser relay could not bind port/u);
    assert.match(result.stderr, /EADDRINUSE/u);
    assert.doesNotMatch(result.stdout, /server-port=/u);
  } finally {
    await new Promise<void>((resolve, reject) =>
      occupied.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('manual agents resolve Chrome DevTools URLs from the effective port', async () => {
  for (const location of [
    'manual_testing/codeinfo_agents/copilot_manual_agent',
    'manual_testing/codeinfo_agents/manual_testing_agent',
    'manual_testing/codeinfo_agents/research_agent',
    'manual_testing/codeinfo_agents/research_agent_lite',
    'manual_testing/codeinfo_agents/research_agent_max',
    'manual_testing/codeinfo_agents/research_agent_med',
    'codeinfo_agents/manual_testing_agent',
    'codeinfo_agents/research_agent',
    'codeinfo_agents/research_agent_lite',
    'codeinfo_agents/research_agent_max',
    'codeinfo_agents/research_agent_med',
  ]) {
    const config = await readAndNormalizeRuntimeTomlConfig(
      path.join(root, location, 'config.toml'),
      { required: true },
    );
    assert.ok(config);
    for (const [supplied, port] of [
      [undefined, '9222'],
      ['', '9222'],
      ['   ', '9222'],
      ['2947', '2947'],
      ['9222', '9222'],
    ]) {
      const normalized = normalizeCodeinfoRuntimeConfigPlaceholders(config, {
        ...(supplied === undefined ? {} : { CHROME_REMOTE_DEBUG_PORT: supplied }),
        CODEINFO_CHAT_MCP_PORT: '5011',
        CODEINFO_AGENTS_MCP_PORT: '5012',
        CODEINFO_PLAYWRIGHT_MCP_URL: 'http://localhost:8931/mcp',
      });
      const servers = normalized.mcp_servers as Record<
        string,
        { args: string[] }
      >;
      assert.ok(
        servers['chrome-devtools'].args.includes(
          `--browser-url=http://localhost:${port}`,
        ),
        location,
      );
    }
  }
});
