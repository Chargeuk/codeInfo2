// Standalone broker integration tests; the fixture never starts a real browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveConfiguredTestTimeoutMs } from '../server/src/test/support/testTimeouts.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../server/package.json'));
const { WebSocket } = require('ws');
const timeout = resolveConfiguredTestTimeoutMs(10000);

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

async function broker(t, max = 12) {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'codeinfo-instances-test-'),
  );
  let child;
  const sockets = new Set();
  const requests = new Set();
  const profiles = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const request of requests) request.destroy();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    try {
      for (const profile of profiles) {
        await assert.rejects(fs.access(profile), { code: 'ENOENT' });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  await fs.mkdir(path.join(dir, 'browser'));
  await fs.mkdir(path.join(dir, 'node_modules/playwright'), {
    recursive: true,
  });
  await fs.copyFile(
    path.join(here, 'host-browser-server.mjs'),
    path.join(dir, 'browser/host-browser-server.mjs'),
  );
  await fs.copyFile(
    path.join(here, 'host-browser-fake.cjs'),
    path.join(dir, 'node_modules/playwright/index.cjs'),
  );
  await fs.writeFile(
    path.join(dir, 'node_modules/playwright/package.json'),
    '{"main":"index.cjs"}',
  );
  const port = await freePort();
  child = spawn(
    process.execPath,
    [path.join(dir, 'browser/host-browser-server.mjs')],
    {
      env: {
        ...process.env,
        CODEINFO_HOST_BROWSER_BIND: '127.0.0.1',
        CODEINFO_HOST_BROWSER_PORT: String(port),
        CODEINFO_HOST_BROWSER_EXECUTABLE: process.execPath,
        CODEINFO_HOST_BROWSER_MAX_INSTANCES: String(max),
        CODEINFO_TEST_WS: require.resolve('ws'),
        CODEINFO_TEST_FAIL_ONCE: path.join(dir, 'fail-once'),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  );
  let output = '';
  const outputEvents = new EventEmitter();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`broker did not start: ${output}`)),
      timeout,
    );
    child.stdout.on('data', (chunk) => {
      output += chunk;
      outputEvents.emit('output');
      if (output.includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
      outputEvents.emit('output');
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`broker exited ${code}: ${output}`));
    });
  });
  const { token } = JSON.parse(
    await fs.readFile(path.join(dir, '.codeinfo-host-browser.json'), 'utf8'),
  );
  const headers = { authorization: `Bearer ${token}` };
  function waitForOutput(fragment, occurrences = 1, waitMs = timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => finish(new Error(`missing ${fragment}: ${output}`)),
        waitMs,
      );
      function finish(error) {
        clearTimeout(timer);
        outputEvents.removeListener('output', check);
        error ? reject(error) : resolve();
      }
      function check() {
        if (output.split(fragment).length - 1 >= occurrences) finish();
      }
      outputEvents.on('output', check);
      check();
    });
  }
  function request(route, signal) {
    const result = new Promise((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: route, headers, signal },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.once('error', reject);
          res.once('end', () =>
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      requests.add(req);
      req.once('close', () => requests.delete(req));
      req.once('error', reject);
    });
    // A queued request can be cancelled by teardown before its test awaits it.
    void result.catch(() => {});
    return result;
  }
  async function discover(prefix) {
    const response = await request(`${prefix}/json/version/`);
    assert.equal(response.status, 200, response.body);
    const result = JSON.parse(response.body);
    profiles.add(result.profile);
    assert.equal(
      new URL(result.webSocketDebuggerUrl).pathname,
      `${prefix}/devtools/browser/${result.id}`,
    );
    return result;
  }
  async function connect(url) {
    const ws = new WebSocket(url, { headers });
    sockets.add(ws);
    ws.once('close', () => sockets.delete(ws));
    await once(ws, 'open');
    return ws;
  }
  async function stop() {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    return exited;
  }
  return {
    request,
    discover,
    connect,
    waitForOutput,
    hasOutput: (fragment) => output.includes(fragment),
    stop,
    child,
    failOnce: () => fs.writeFile(path.join(dir, 'fail-once'), ''),
  };
}

async function command(ws, id, method, params = {}) {
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({ id, method, params }));
  const [data] = await reply;
  const result = JSON.parse(data.toString());
  assert.equal(result.id, id);
  return result.result;
}

test(
  'named workers have separate profiles and targets; closing one leaves the other usable',
  { timeout: timeout * 4 },
  async (t) => {
    const b = await broker(t);
    const prefixA = `/main/playwright/instances/${randomUUID()}`;
    const prefixB = `/main/playwright/instances/${randomUUID()}`;
    const [a, other] = await Promise.all([
      b.discover(prefixA),
      b.discover(prefixB),
    ]);
    assert.notEqual(a.profile, other.profile);
    assert.notEqual(a.id, other.id);
    const [wsA, wsB] = await Promise.all([
      b.connect(a.webSocketDebuggerUrl),
      b.connect(other.webSocketDebuggerUrl),
    ]);
    const pageA = await command(wsA, 1, 'Target.createTarget');
    const pageB = await command(wsB, 1, 'Target.createTarget');
    assert.notEqual(pageA.targetId, pageB.targetId);
    assert.deepEqual((await command(wsB, 2, 'Target.getTargets')).targetInfos, [
      { targetId: pageB.targetId },
    ]);
    assert.equal(
      (
        await command(wsA, 2, 'Target.closeTarget', {
          targetId: pageA.targetId,
        })
      ).success,
      true,
    );
    const closed = once(wsA, 'close');
    await command(wsA, 3, 'Browser.close');
    await closed;
    assert.deepEqual((await command(wsB, 3, 'Target.getTargets')).targetInfos, [
      { targetId: pageB.targetId },
    ]);
    const attached = await b.connect(
      (await b.discover(prefixB)).webSocketDebuggerUrl,
    );
    assert.deepEqual(
      (await command(attached, 1, 'Target.getTargets')).targetInfos,
      [{ targetId: pageB.targetId }],
    );
    const disconnected = once(attached, 'close');
    attached.close();
    await disconnected;
    assert.equal(
      (
        await command(wsB, 4, 'Target.closeTarget', {
          targetId: pageB.targetId,
        })
      ).success,
      true,
    );
  },
);

test(
  'concurrent requests share one named allocation and unnamed requests retain their shared baseline',
  { timeout: timeout * 4 },
  async (t) => {
    const b = await broker(t);
    const named = `/local/playwright/instances/${randomUUID()}`;
    const [first, second, unnamed, sameUnnamed] = await Promise.all([
      b.discover(named),
      b.discover(named),
      b.discover('/local/playwright'),
      b.discover('/local/playwright'),
    ]);
    assert.equal(first.id, second.id);
    assert.equal(first.profile, second.profile);
    assert.equal(unnamed.id, sameUnnamed.id);
    assert.notEqual(first.profile, unnamed.profile);
    const otherScope = await b.discover(named.replace('/local/', '/main/'));
    assert.notEqual(first.profile, otherScope.profile);
  },
);

test(
  'invalid names and instance routes outside Playwright are rejected',
  { timeout: timeout * 4 },
  async (t) => {
    const b = await broker(t);
    const id = randomUUID();
    for (const prefix of [
      `/main/playwright/instances/${id.toUpperCase()}`,
      '/main/playwright/instances/not-a-uuid',
      '/main/playwright/instances/00000000-0000-0000-0000-000000000000',
      `/main/devtools/instances/${id}`,
      `/other/playwright/instances/${id}`,
      `/main/playwright/instances/${id}/extra`,
    ]) {
      assert.equal(
        (await b.request(`${prefix}/json/version`)).status,
        404,
        prefix,
      );
    }
  },
);

const named = (id) => `/main/playwright/instances/${id}`;
const version = (id) => `${named(id)}/json/version`;

test(
  'a closing instance does not block a fresh instance with spare capacity',
  { timeout: timeout * 8 },
  async (t) => {
    const b = await broker(t, 2);
    const a = randomUUID();
    const first = await b.discover(named(a));
    try {
      const ws = await b.connect(first.webSocketDebuggerUrl);
      await command(ws, 1, 'Test.holdClose');
      const held = once(b.child, 'message');
      const closed = once(ws, 'close');
      await command(ws, 2, 'Browser.close');
      await closed;
      assert.deepEqual((await held)[0], { closeHeld: first.id });
      const queued = b.waitForOutput(`instance ${a} queued`);
      const again = b.request(version(a));
      await queued;
      const fresh = await b.discover(named(randomUUID()));
      const freshWs = await b.connect(fresh.webSocketDebuggerUrl);
      assert.notEqual(fresh.id, first.id);
      assert.equal(b.hasOutput(`instance ${a} closed: browser closed`), false);
      await fs.access(first.profile);
      b.child.send({ releaseClose: first.id });
      const response = await again;
      assert.equal(response.status, 200, response.body);
      const replacement = JSON.parse(response.body);
      assert.notEqual(replacement.id, first.id);
      await assert.rejects(fs.access(first.profile), { code: 'ENOENT' });
      await command(freshWs, 1, 'Target.getTargets');
    } finally {
      if (b.child.connected) b.child.send({ releaseClose: first.id });
    }
  },
);

test(
  'capacity queue shares A around B and removes cancelled waiters',
  { timeout: timeout * 10 },
  async (t) => {
    const b = await broker(t, 1);
    const holderId = randomUUID();
    const holder = await b.discover(named(holderId));
    const held = await b.connect(holder.webSocketDebuggerUrl);
    const a = randomUUID(),
      next = randomUUID(),
      cancelled = randomUUID();
    const enqueue = async (id, signal, occurrences = 1) => {
      const queued = b.waitForOutput(`instance ${id} queued`, occurrences);
      const result = b.request(version(id), signal);
      await queued;
      return { result };
    };
    const first = await enqueue(a);
    const controller = new AbortController();
    const cancelledRequest = await enqueue(cancelled, controller.signal);
    const cancelledResult = assert.rejects(cancelledRequest.result, {
      name: 'AbortError',
    });
    const cancelledLog = b.waitForOutput(`instance ${cancelled} cancelled`);
    controller.abort();
    await Promise.all([cancelledResult, cancelledLog]);
    const second = await enqueue(next);
    const third = await enqueue(a, undefined, 2);
    const heldClosed = once(held, 'close');
    await command(held, 1, 'Browser.close');
    await heldClosed;
    await b.waitForOutput(`instance ${holderId} closed:`);
    await assert.rejects(fs.access(holder.profile), { code: 'ENOENT' });
    const firstResult = await first.result;
    const thirdResult = await third.result;
    assert.equal(firstResult.status, 200);
    assert.equal(thirdResult.status, 200);
    const firstInfo = JSON.parse(firstResult.body);
    const thirdInfo = JSON.parse(thirdResult.body);
    assert.equal(thirdInfo.id, firstInfo.id);
    assert.equal(thirdInfo.profile, firstInfo.profile);
    const firstWs = await b.connect(firstInfo.webSocketDebuggerUrl);
    assert.equal(b.hasOutput(`instance ${next} allocating`), false);
    const firstClosed = once(firstWs, 'close');
    await command(firstWs, 1, 'Browser.close');
    await firstClosed;
    await b.waitForOutput(`instance ${a} closed:`);
    await assert.rejects(fs.access(firstInfo.profile), { code: 'ENOENT' });
    const secondResult = await second.result;
    assert.equal(secondResult.status, 200);
    const secondInfo = JSON.parse(secondResult.body);
    const secondWs = await b.connect(secondInfo.webSocketDebuggerUrl);
    const secondClosed = once(secondWs, 'close');
    await command(secondWs, 1, 'Browser.close');
    await secondClosed;
    await b.waitForOutput(`instance ${next} closed:`);
    await assert.rejects(fs.access(secondInfo.profile), { code: 'ENOENT' });
  },
);

test(
  'full queue and queue deadline return capacity diagnostics',
  { timeout: Math.max(timeout * 15, 90000) },
  async (t) => {
    const b = await broker(t, 1);
    const held = await b.connect(
      (await b.discover(named(randomUUID()))).webSocketDebuggerUrl,
    );
    const pending = [];
    for (let i = 0; i < 128; i++) {
      const id = randomUUID();
      const queued = b.waitForOutput(`instance ${id} queued`);
      const controller = new AbortController();
      const result = b.request(version(id), controller.signal);
      pending.push({ controller, result });
      await queued;
    }
    const full = await b.request(version(randomUUID()));
    assert.equal(full.status, 503);
    assert.match(full.body, /capacity.*full/i);
    const expired = await pending[0].result;
    assert.equal(expired.status, 503);
    assert.match(expired.body, /capacity.*timed out/i);
    await Promise.all(
      pending.slice(1).map(async ({ controller, result }) => {
        controller.abort();
        try {
          await result;
        } catch (error) {
          assert.equal(error.name, 'AbortError');
        }
      }),
    );
    held.terminate();
  },
);

test(
  'failed launch releases capacity and a browser exit permits replacement',
  { timeout: timeout * 8 },
  async (t) => {
    const b = await broker(t, 1);
    const id = randomUUID();
    await b.failOnce();
    assert.equal((await b.request(version(id))).status, 503);
    const first = await b.discover(named(id));
    const ws = await b.connect(first.webSocketDebuggerUrl);
    const closed = once(ws, 'close');
    const browserClosed = b.waitForOutput(
      `instance ${id} closed: browser closed`,
    );
    await command(ws, 1, 'Browser.close');
    await closed;
    await browserClosed;
    await assert.rejects(fs.access(first.profile), { code: 'ENOENT' });
    const replacement = await b.discover(named(id));
    assert.notEqual(replacement.id, first.id);
  },
);

test(
  'idle instances are reclaimed under pressure and after their idle deadline',
  { timeout: Math.max(timeout * 12, 90000) },
  async (t) => {
    const b = await broker(t, 1);
    const firstId = randomUUID();
    const first = await b.discover(named(firstId));
    const recycled = b.waitForOutput(
      `instance ${firstId} closed: capacity recycling`,
    );
    const secondId = randomUUID();
    const second = await b.discover(named(secondId));
    await recycled;
    assert.notEqual(second.profile, first.profile);
    await assert.rejects(fs.access(first.profile), { code: 'ENOENT' });
    await b.waitForOutput(
      `instance ${secondId} closed: idle timeout`,
      1,
      Math.max(timeout * 5, 45000),
    );
    await assert.rejects(fs.access(second.profile), { code: 'ENOENT' });
  },
);

test(
  'shutdown releases an active browser and a pending request',
  { timeout: timeout * 6 },
  async (t) => {
    const b = await broker(t, 1);
    const active = await b.discover(named(randomUUID()));
    const ws = await b.connect(active.webSocketDebuggerUrl);
    const id = randomUUID();
    const queued = b.waitForOutput(`instance ${id} queued`);
    const pending = b.request(version(id)).then(
      () => 'response',
      () => 'disconnected',
    );
    await queued;
    const closed = once(ws, 'close');
    const exit = b.stop();
    await Promise.all([closed, exit]);
    assert.equal(await pending, 'disconnected');
    await assert.rejects(fs.access(active.profile), { code: 'ENOENT' });
  },
);
