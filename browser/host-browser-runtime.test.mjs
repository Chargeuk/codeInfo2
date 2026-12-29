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
import { resolveConfiguredTestTimeoutMs } from '../server/src/test/support/testTimeouts.ts';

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
      resolveConfiguredTestTimeoutMs(10000),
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
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    request.on('error', reject);
  });
}

function rawStatus(port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    let response = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      response += chunk;
      if (response.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1]));
      }
    });
    socket.on('end', () => reject(new Error('Incomplete HTTP response')));
    socket.once('connect', () => socket.write(request));
  });
}

test('broker health requires its token and never launches the executable', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeinfo-broker-test-'));
  await fs.mkdir(path.join(dir, 'browser'));
  await fs.copyFile(
    path.join(here, 'host-browser-server.mjs'),
    path.join(dir, 'browser/host-browser-server.mjs'),
  );
  const playwright = path.join(dir, 'node_modules/playwright');
  await fs.mkdir(playwright, { recursive: true });
  await fs.writeFile(
    path.join(playwright, 'package.json'),
    '{"main":"index.js"}',
  );
  await fs.writeFile(
    path.join(playwright, 'index.js'),
    "throw new Error('test fixture');",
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
    const headers = { authorization: `Bearer ${state.token}` };
    for (const role of ['devtools', 'playwright']) {
      for (const operation of ['activate', 'close']) {
        const base = `http://127.0.0.1:${port}/local/${role}/json/${operation}`;
        // The fixture makes accepted routes fail at browser startup, after routing.
        assert.equal(
          (await get(`${base}/target-123?test=1`, headers)).status,
          503,
        );
        for (const suffix of ['', '/', '/bad_id', '/id/extra', '/%2F']) {
          assert.equal((await get(`${base}${suffix}`, headers)).status, 404);
        }
      }
      assert.equal(
        (
          await get(
            `http://127.0.0.1:${port}/local/${role}/json/unknown/id`,
            headers,
          )
        ).status,
        404,
      );
    }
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
    const operation = /\/json\/(activate|close)\//.exec(req.url)?.[1];
    if (operation) {
      res.writeHead(200, { 'content-type': 'application/json; charset=UTF-8' });
      res.end(
        operation === 'activate' ? 'Target activated' : 'Target is closing',
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('?invalid=1')) {
      res.end('invalid JSON');
      return;
    }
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
    for (const hostname of [
      'localhost',
      'LOCALHOST',
      '127.0.0.1',
      '[::1]',
      'HOST.DOCKER.INTERNAL',
    ]) {
      for (const prefix of ['', '/playwright']) {
        const host = `${hostname}:${relayPort}`;
        const before = seen.length;
        const response = await get(
          `http://127.0.0.1:${relayPort}${prefix}/json/version`,
          { host },
        );
        assert.equal(response.status, 200);
        const ws = new WebSocket(
          `ws://127.0.0.1:${relayPort}${prefix}/devtools/browser/test-id`,
          { headers: { host } },
        );
        await once(ws, 'open');
        const closed = once(ws, 'close');
        ws.close();
        await closed;
        assert.equal(seen.length, before + 2);
      }
    }
    const invalidHeaders = [
      '',
      'Host: localhost\r\n',
      `Host: localhost:${relayPort + 1}\r\n`,
      `Host: localhost.evil:${relayPort}\r\n`,
      `Host: user@localhost:${relayPort}\r\n`,
      `Host: localhost:0${relayPort}\r\n`,
      `Host: localhost:${relayPort}\u0000\r\n`,
      `Host: localhost:${relayPort}, localhost:${relayPort}\r\n`,
      `Host: localhost:${relayPort}\r\nHost: localhost:${relayPort}\r\n`,
      `Host: localhost:${relayPort}\r\nOrigin: null\r\n`,
      `Host: localhost:${relayPort}\r\nOrigin: http://localhost:${relayPort}\r\n`,
      `Host: localhost:${relayPort}\r\nOrigin:\r\n`,
      `Host: localhost:${relayPort}\r\nOrigin: null\r\nOrigin: null\r\n`,
    ];
    for (const prefix of ['', '/playwright']) {
      for (const headers of invalidHeaders) {
        for (const upgrade of [false, true]) {
          const before = seen.length;
          const target = upgrade
            ? `${prefix}/devtools/browser/test-id`
            : `${prefix}/json/version`;
          const upgradeHeaders = upgrade
            ? 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
            : 'Connection: close\r\n';
          const status = await rawStatus(
            relayPort,
            `GET ${target} HTTP/1.1\r\n${headers}${upgradeHeaders}\r\n`,
          );
          assert.ok([400, 403].includes(status), `unexpected status ${status}`);
          assert.equal(seen.length, before);
        }
      }
    }
    // Rejection also precedes reading credentials when the state is absent.
    await fs.rename(stateFile, `${stateFile}.hidden`);
    try {
      for (const upgrade of [false, true]) {
        const target = upgrade ? '/devtools/browser/test-id' : '/json/version';
        const connection = upgrade
          ? 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
          : 'Connection: close\r\n';
        assert.equal(
          await rawStatus(
            relayPort,
            `GET ${target} HTTP/1.1\r\nHost: localhost:${relayPort}\r\nOrigin: null\r\n${connection}\r\n`,
          ),
          403,
        );
      }
    } finally {
      await fs.rename(`${stateFile}.hidden`, stateFile);
    }
    for (const [prefix, role] of [
      ['', 'devtools'],
      ['/playwright', 'playwright'],
    ]) {
      for (const operation of ['activate', 'close']) {
        const base = `http://127.0.0.1:${relayPort}${prefix}/json/${operation}`;
        const response = await get(`${base}/target-123?test=1`);
        assert.equal(response.status, 200);
        assert.equal(
          response.headers['content-type'],
          'application/json; charset=UTF-8',
        );
        assert.equal(
          response.body,
          operation === 'activate' ? 'Target activated' : 'Target is closing',
        );
        assert.deepEqual(seen.at(-1), [
          `/local/${role}/json/${operation}/target-123?test=1`,
          `Bearer ${token}`,
        ]);
        for (const suffix of ['', '/', '/bad_id', '/id/extra', '/%2F']) {
          assert.equal((await get(`${base}${suffix}`)).status, 404);
        }
      }
      assert.equal(
        (await get(`http://127.0.0.1:${relayPort}${prefix}/json/unknown/id`))
          .status,
        404,
      );
      assert.equal(
        (
          await get(
            `http://127.0.0.1:${relayPort}${prefix}/json/version?invalid=1`,
          )
        ).status,
        502,
      );
    }
    assert.ok(!worker.output().includes(token));
  } finally {
    await stop(worker.child);
    for (const ws of wsServer.clients) ws.terminate();
    await new Promise((resolve) => wsServer.close(resolve));
    await new Promise((resolve) => fake.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('relay connects to an IPv6 broker with a valid Host header', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeinfo-relay-ipv6-'));
  const fake = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ host: req.headers.host }));
  });
  const wsServer = new WebSocketServer({ noServer: true });
  let upgradeHost;
  fake.on('upgrade', (req, socket, head) => {
    upgradeHost = req.headers.host;
    wsServer.handleUpgrade(req, socket, head, (ws) =>
      ws.on('message', (data) => ws.send(data)),
    );
  });
  let worker;
  try {
    try {
      await new Promise((resolve, reject) =>
        fake.once('error', reject).listen(0, '::1', resolve),
      );
    } catch (error) {
      if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) {
        t.skip('IPv6 loopback is unavailable');
        return;
      }
      throw error;
    }
    const upstreamPort = fake.address().port;
    const relayPort = await freePort();
    const stateFile = path.join(dir, 'state.json');
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        version: 1,
        port: upstreamPort,
        token: 'b'.repeat(64),
      }),
    );
    worker = start(path.join(here, 'host-browser-relay.mjs'), {
      CODEINFO_HOST_BROWSER_STATE_FILE: stateFile,
      CODEINFO_HOST_BROWSER_SCOPE: 'local',
      CODEINFO_HOST_BROWSER_URL: `http://[::1]:${upstreamPort}`,
      CHROME_REMOTE_DEBUG_PORT: String(relayPort),
    });
    await worker.ready;
    const response = await get(`http://127.0.0.1:${relayPort}/json/version`);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).host, `[::1]:${upstreamPort}`);
    const ws = new WebSocket(
      `ws://127.0.0.1:${relayPort}/devtools/browser/test-id`,
    );
    await once(ws, 'open');
    assert.equal(upgradeHost, `[::1]:${upstreamPort}`);
    const closed = once(ws, 'close');
    ws.close();
    await closed;
  } finally {
    if (worker) await stop(worker.child);
    for (const ws of wsServer.clients) ws.terminate();
    await new Promise((resolve) => wsServer.close(resolve));
    if (fake.listening) await new Promise((resolve) => fake.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
