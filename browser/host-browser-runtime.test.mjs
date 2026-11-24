// Standalone: Node >=24 and the repository-installed server dependency ws@8.21.3.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../server/package.json'));
const { WebSocket, WebSocketServer } = require('ws');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const port = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}
function start(script, env) {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  const ready = new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error(`Process did not start: ${errors}`)),
      10000,
    );
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('listening on')) {
        clearTimeout(deadline);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(deadline);
      reject(new Error(`Process exited ${code}: ${errors}`));
    });
  });
  return { child, ready, output: () => output + errors };
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () =>
        resolve({
          status: response.statusCode,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    request.on('error', reject);
  });
}

test('broker health requires its token and never launches the executable', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeinfo-broker-test-'));
  await fs.mkdir(path.join(dir, 'browser'));
  await fs.copyFile(
    path.join(here, 'host-browser-server.mjs'),
    path.join(dir, 'browser/host-browser-server.mjs'),
  );
  const port = await freePort();
  const worker = start(path.join(dir, 'browser/host-browser-server.mjs'), {
    CODEINFO_HOST_BROWSER_BIND: '127.0.0.1',
    CODEINFO_HOST_BROWSER_PORT: String(port),
    // Node is an existing executable, but is not Chrome; health must not launch it.
    CODEINFO_HOST_BROWSER_EXECUTABLE: process.execPath,
  });
  try {
    await worker.ready;
    const state = JSON.parse(
      await fs.readFile(path.join(dir, '.codeinfo-host-browser.json'), 'utf8'),
    );
    assert.equal(state.port, port);
    assert.equal((await get(`http://127.0.0.1:${port}/health`)).status, 401);
    const response = await get(`http://127.0.0.1:${port}/health`, {
      authorization: `Bearer ${state.token}`,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { version: 1 });
    assert.ok(!worker.output().includes(state.token));
  } finally {
    await stop(worker.child);
    await assert.rejects(
      fs.access(path.join(dir, '.codeinfo-host-browser.json')),
      { code: 'ENOENT' },
    );
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('broker rejects a missing executable before publishing its state', async () => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'codeinfo-broker-missing-'),
  );
  await fs.mkdir(path.join(dir, 'browser'));
  await fs.copyFile(
    path.join(here, 'host-browser-server.mjs'),
    path.join(dir, 'browser/host-browser-server.mjs'),
  );
  const child = spawn(
    process.execPath,
    [path.join(dir, 'browser/host-browser-server.mjs')],
    {
      env: {
        ...process.env,
        CODEINFO_HOST_BROWSER_EXECUTABLE: path.join(dir, 'missing-chrome'),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  child.stderr.resume();
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
    await assert.rejects(
      fs.access(path.join(dir, '.codeinfo-host-browser.json')),
      { code: 'ENOENT' },
    );
  } finally {
    await stop(child);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('relay routes discovery and websocket traffic by role and closes cleanly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeinfo-relay-test-'));
  const token = 'a'.repeat(64);
  const seen = [];
  const fake = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    const role = req.url.split('/')[2];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        webSocketDebuggerUrl: `ws://fake/local/${role}/devtools/browser/test-id`,
      }),
    );
  });
  const wsServer = new WebSocketServer({ noServer: true });
  fake.on('upgrade', (req, socket, head) => {
    seen.push([req.url, req.headers.authorization]);
    wsServer.handleUpgrade(req, socket, head, (ws) =>
      ws.on('message', (data) => ws.send(data)),
    );
  });
  await new Promise((resolve, reject) =>
    fake.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const upstreamPort = fake.address().port;
  const relayPort = await freePort();
  const stateFile = path.join(dir, 'state.json');
  await fs.writeFile(
    stateFile,
    JSON.stringify({ version: 1, port: upstreamPort, token }),
    { mode: 0o600 },
  );
  const worker = start(path.join(here, 'host-browser-relay.mjs'), {
    CODEINFO_HOST_BROWSER_STATE_FILE: stateFile,
    CODEINFO_HOST_BROWSER_SCOPE: 'local',
    CODEINFO_HOST_BROWSER_URL: `http://127.0.0.1:${upstreamPort}`,
    CHROME_REMOTE_DEBUG_PORT: String(relayPort),
  });
  try {
    await worker.ready;
    for (const [prefix, role] of [
      ['', 'devtools'],
      ['/playwright', 'playwright'],
    ]) {
      const response = await get(
        `http://127.0.0.1:${relayPort}${prefix}/json/version/`,
      );
      assert.equal(response.status, 200);
      const url = JSON.parse(response.body).webSocketDebuggerUrl;
      assert.equal(
        url,
        `ws://127.0.0.1:${relayPort}${prefix}/devtools/browser/test-id`,
      );
      const ws = new WebSocket(url);
      await once(ws, 'open');
      const reply = once(ws, 'message');
      ws.send(role);
      assert.equal(String((await reply)[0]), role);
      const closed = once(ws, 'close');
      ws.close();
      await closed;
    }
    assert.deepEqual(seen, [
      ['/local/devtools/json/version/', `Bearer ${token}`],
      ['/local/devtools/devtools/browser/test-id', `Bearer ${token}`],
      ['/local/playwright/json/version/', `Bearer ${token}`],
      ['/local/playwright/devtools/browser/test-id', `Bearer ${token}`],
    ]);
    assert.ok(!worker.output().includes(token));
  } finally {
    await stop(worker.child);
    for (const ws of wsServer.clients) ws.terminate();
    await new Promise((resolve) => wsServer.close(resolve));
    await new Promise((resolve) => fake.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
