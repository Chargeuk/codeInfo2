import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const statePath = path.join(root, '.codeinfo-host-browser.json');
const bind = process.env.CODEINFO_HOST_BROWSER_BIND || '127.0.0.1';
const port = Number(process.env.CODEINFO_HOST_BROWSER_PORT || 24876);
const token = randomBytes(32).toString('hex');
const roles = new Map();
const sockets = new Set();
const closingEntries = new Set();
const waiters = [];
const maxInstances =
  process.env.CODEINFO_HOST_BROWSER_MAX_INSTANCES === undefined
    ? 12
    : Number(process.env.CODEINFO_HOST_BROWSER_MAX_INSTANCES);
const queueLimit = 128;
const handoffGraceMs = 5000;
let recycleTimer;
let stopping = false;
let shutdownPromise;
let ownedState;
let chromeExecutable;
let logStream;
let logClosing;
const consoleLog = console.log.bind(console);
const consoleError = console.error.bind(console);
function logLine(output, text) {
  const message = text.split(token).join('[redacted]');
  for (const line of message.split(/\r?\n/)) {
    const stamped = `${new Date().toISOString()} ${line}`;
    output(stamped);
    if (logStream && !logStream.destroyed) logStream.write(`${stamped}\n`);
  }
}
const log = (message) => logLine(consoleLog, message);
const logError = (message) => logLine(consoleError, message);
async function openLog() {
  const directory = path.join(root, 'logs', 'host-browser');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = path.join(
    directory,
    `host-browser-${stamp}-${process.pid}.log`,
  );
  try {
    await fs.mkdir(directory, { recursive: true });
    const file = await fs.open(filename, 'wx', 0o600);
    logStream = file.createWriteStream();
    logStream.on('error', () => {
      logStream = undefined;
      consoleError(
        `${new Date().toISOString()} Host browser file logging unavailable.`,
      );
    });
    log(`Host browser log: ${filename}`);
  } catch {
    logError('Host browser file logging unavailable.');
  }
}
function closeLog() {
  if (!logClosing) {
    const stream = logStream;
    logStream = undefined;
    logClosing =
      !stream || stream.destroyed
        ? Promise.resolve()
        : new Promise((resolve) => {
            stream.once('error', resolve);
            stream.end(resolve);
          });
  }
  return logClosing;
}

function authorized(req) {
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function route(url) {
  const match =
    /^\/(main|local)\/(devtools|playwright)(?:\/instances\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?(\/.*)$/.exec(
      url || '',
    );
  if (
    !match ||
    (match[3] && match[2] !== 'playwright') ||
    !/^\/(?:json(?:(?:\/(?:version|list|new))?\/?|\/(?:activate|close)\/[a-zA-Z0-9-]+)(?:[?].*)?|devtools\/(?:browser|page)\/[a-zA-Z0-9-]+(?:[?].*)?)$/.test(
      match[4],
    )
  )
    return null;
  // Playwright MCP appends a slash to /json/version; Chrome expects the canonical path.
  const target = match[4].replace(
    /^(\/json\/(?:version|list))\/(\?|$)/,
    '$1$2',
  );
  const prefix = `/${match[1]}/${match[2]}${match[3] ? `/instances/${match[3]}` : ''}`;
  return {
    key: prefix.slice(1),
    role: match[2],
    uuid: match[3],
    prefix,
    target,
  };
}
async function executable() {
  const override = process.env.CODEINFO_HOST_BROWSER_EXECUTABLE;
  const candidates = override
    ? [override]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : process.platform === 'win32'
        ? [
            process.env.PROGRAMFILES,
            process.env['PROGRAMFILES(X86)'],
            process.env.LOCALAPPDATA,
          ]
            .filter(Boolean)
            .flatMap((p) => [
              path.join(p, 'Google/Chrome/Application/chrome.exe'),
              path.join(p, 'Chromium/Application/chrome.exe'),
            ])
        : (process.env.PATH || '')
            .split(path.delimiter)
            .flatMap((p) =>
              [
                'google-chrome',
                'google-chrome-stable',
                'chromium',
                'chromium-browser',
              ].map((n) => path.join(p, n)),
            );
  for (const candidate of candidates) {
    try {
      await fs.access(
        candidate,
        process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK,
      );
      if ((await fs.stat(candidate)).isFile()) return path.resolve(candidate);
    } catch {
      /* try next */
    }
  }
  throw new Error(
    'Chrome or Chromium not found; set CODEINFO_HOST_BROWSER_EXECUTABLE.',
  );
}
function armIdle(entry) {
  clearTimeout(entry.timer);
  if (!entry.active && !entry.closing && !stopping) {
    entry.timer = setTimeout(() => {
      void closeEntry(entry, 'idle timeout');
    }, 30000);
    entry.timer.unref();
  }
  if (entry.uuid) pumpQueue();
}
function cleanupError(entry, operation, error) {
  if (entry.uuid)
    logError(
      `Host browser instance ${entry.uuid} ${operation} failed: ${error.code || 'unknown error'}`,
    );
}
function closeEntry(entry, reason = 'browser closed') {
  if (entry.closing) return entry.closing;
  if (roles.get(entry.key) !== entry) return Promise.resolve();
  if (!entry.uuid) roles.delete(entry.key);
  clearTimeout(entry.timer);
  const closing = (async () => {
    const instance = await entry.promise.catch(() => null);
    if (instance) {
      const started = Date.now();
      if (entry.uuid)
        log(`Host browser instance ${entry.uuid} context close started`);
      await instance.context
        .close()
        .catch((error) => cleanupError(entry, 'context close', error));
      if (entry.uuid)
        log(
          `Host browser instance ${entry.uuid} context close finished in ${Date.now() - started}ms`,
        );
    }
    if (entry.profile) {
      const started = Date.now();
      if (entry.uuid)
        log(`Host browser instance ${entry.uuid} profile removal started`);
      await fs
        .rm(entry.profile, { recursive: true, force: true })
        .catch((error) => cleanupError(entry, 'profile removal', error));
      if (entry.uuid)
        log(
          `Host browser instance ${entry.uuid} profile removal finished in ${Date.now() - started}ms`,
        );
    }
    if (roles.get(entry.key) === entry) roles.delete(entry.key);
    if (entry.uuid) {
      log(
        `Host browser instance ${entry.uuid} closed: ${reason}; instances=${namedCount()} queued=${waiters.length}`,
      );
      pumpQueue();
    }
  })();
  entry.closing = closing;
  closingEntries.add(closing);
  void closing.finally(() => closingEntries.delete(closing));
  return closing;
}
async function start(entry, role) {
  let context;
  try {
    const chrome = chromeExecutable;
    let chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      throw new Error(
        'Playwright dependency missing; install the repository dependencies first.',
      );
    }
    entry.profile = await fs.mkdtemp(
      path.join(os.tmpdir(), 'codeinfo-host-browser-'),
    );
    if (role === 'devtools') {
      const { startChromium } = await import('./start-chromium.mjs');
      context = await startChromium(chromium, {
        CODEINFO_BROWSER_RENDERER: 'host_browser',
        CHROME_BIN: chrome,
        CHROME_USER_DATA_DIR: entry.profile,
      });
    } else {
      context = await chromium.launchPersistentContext(entry.profile, {
        executablePath: chrome,
        headless: true,
        chromiumSandbox: true,
        cdpPort: 0,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: ['--remote-debugging-address=127.0.0.1', '--enable-gpu'],
        timeout: 18000,
      });
    }
    context.once('close', () => {
      void closeEntry(entry, 'browser closed');
    });
    const deadline = Date.now() + 2000;
    let contents;
    while (Date.now() < deadline) {
      try {
        contents = await fs.readFile(
          path.join(entry.profile, 'DevToolsActivePort'),
          'utf8',
        );
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const cdpPort = Number(contents?.split('\n')[0]);
    if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535)
      throw new Error('Chrome did not provide a CDP port.');
    if (stopping || entry.closing) throw new Error('Broker is shutting down.');
    return { context, port: cdpPort };
  } catch (error) {
    if (context)
      await context
        .close()
        .catch((cleanup) =>
          cleanupError(entry, 'startup context close', cleanup),
        );
    if (entry.profile)
      await fs
        .rm(entry.profile, { recursive: true, force: true })
        .catch((cleanup) =>
          cleanupError(entry, 'startup profile removal', cleanup),
        );
    throw error;
  }
}
function namedCount() {
  return [...roles.values()].filter((entry) => entry.uuid).length;
}
function capacityError(message) {
  const error = new Error(
    `Host browser capacity ${message} (limit ${maxInstances}).`,
  );
  error.capacity = true;
  return error;
}
function pumpQueue() {
  clearTimeout(recycleTimer);
  if (stopping) return;
  while (waiters.length) {
    // Requests for an already allocated instance share it even when another
    // instance is ahead of them in the allocation queue.
    for (const pending of [...waiters]) {
      const allocated = roles.get(pending.info.key);
      if (allocated && !allocated.closing)
        pending.finish(null, () => leaseEntry(allocated));
    }
    if (!waiters.length) break;
    const waiter =
      namedCount() < maxInstances
        ? waiters.find((pending) => !roles.has(pending.info.key))
        : undefined;
    if (waiter) {
      waiter.finish(null, () => createLease(waiter.info));
      continue;
    }
    if (
      [...roles.values()].some(
        (candidate) => candidate.uuid && candidate.closing,
      )
    )
      break;
    const now = Date.now();
    const idle = [...roles.values()].filter(
      (candidate) => candidate.uuid && !candidate.closing && !candidate.active,
    );
    const recyclable = idle.find((candidate) => candidate.handoffUntil <= now);
    if (recyclable) {
      void closeEntry(recyclable, 'capacity recycling');
    } else {
      const next = Math.min(...idle.map((candidate) => candidate.handoffUntil));
      if (Number.isFinite(next)) {
        recycleTimer = setTimeout(pumpQueue, Math.max(1, next - now));
        recycleTimer.unref();
      }
    }
    break;
  }
}
function acquire(info, signal) {
  if (stopping) throw new Error('Broker is shutting down.');
  if (signal.aborted) return Promise.reject(new Error('Client disconnected.'));
  if (!info.uuid) return Promise.resolve(createLease(info));
  // Reusing an allocated instance must not wait behind a new allocation: in
  // particular, discovery's WebSocket handoff needs its existing browser.
  const existing = roles.get(info.key);
  if (existing && !existing.closing)
    return Promise.resolve(leaseEntry(existing));
  return new Promise((resolve, reject) => {
    if (waiters.length >= queueLimit) {
      reject(capacityError('queue is full'));
      return;
    }
    const waiter = { info };
    let timer;
    const abort = () => {
      if (waiters.includes(waiter))
        log(
          `Host browser instance ${info.uuid} cancelled; instances=${namedCount()} queued=${waiters.length - 1}`,
        );
      waiter.finish(new Error('Client disconnected.'));
      pumpQueue();
    };
    waiter.finish = (error, makeLease) => {
      const index = waiters.indexOf(waiter);
      if (index < 0) return;
      waiters.splice(index, 1);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(makeLease());
    };
    waiters.push(waiter);
    timer = setTimeout(() => {
      const waitingForClose = roles.get(info.key)?.closing;
      const error = waitingForClose
        ? Object.assign(
            new Error(
              'Host browser waiting for prior instance close timed out after 30 seconds.',
            ),
            { capacity: true },
          )
        : capacityError('queue timed out after 30 seconds');
      waiter.finish(error);
      pumpQueue();
    }, 30000);
    timer.unref();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    pumpQueue();
    if (waiters.includes(waiter))
      log(
        `Host browser instance ${info.uuid} queued; reason=${roles.get(info.key)?.closing ? 'waiting for close' : 'capacity'}; instances=${namedCount()} queued=${waiters.length}`,
      );
  });
}
function createLease(info) {
  let entry = roles.get(info.key);
  if (!entry) {
    entry = { key: info.key, uuid: info.uuid, active: 0, handoffUntil: 0 };
    roles.set(info.key, entry);
    const started = Date.now();
    entry.promise = start(entry, info.role).catch((error) => {
      void closeEntry(entry, 'startup failure');
      throw error;
    });
    if (entry.uuid) {
      log(
        `Host browser instance ${entry.uuid} allocating; instances=${namedCount()} queued=${waiters.length}`,
      );
      void entry.promise.then(
        () => {
          log(
            `Host browser instance ${entry.uuid} allocated in ${Date.now() - started}ms; instances=${namedCount()} queued=${waiters.length}`,
          );
        },
        () => {},
      );
    }
  }
  return leaseEntry(entry);
}
function leaseEntry(entry) {
  clearTimeout(entry.timer);
  entry.active++;
  let released = false;
  return {
    entry,
    release(handoff = false) {
      if (released) return;
      released = true;
      entry.active--;
      if (handoff && entry.uuid)
        entry.handoffUntil = Date.now() + handoffGraceMs;
      armIdle(entry);
    },
  };
}
function rewrite(value, prefix, host) {
  if (Array.isArray(value)) return value.map((v) => rewrite(v, prefix, host));
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'webSocketDebuggerUrl' && typeof v === 'string') {
        const url = new URL(v);
        value[key] = `ws://${host}${prefix}${url.pathname}${url.search}`;
      } else value[key] = rewrite(v, prefix, host);
    }
  }
  return value;
}
function clientHost(req) {
  const host = req.headers.host || '';
  return /^[a-zA-Z0-9.:[\]-]+$/.test(host) ? host : `127.0.0.1:${port}`;
}
const server = http.createServer(async (req, res) => {
  if (!authorized(req)) {
    res.writeHead(401).end();
    return;
  }
  if (req.method === 'GET' && req.url === '/health') {
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ version: 1 }));
    return;
  }
  const info = route(req.url);
  if (!info || !['GET', 'PUT'].includes(req.method)) {
    res.writeHead(404).end();
    return;
  }
  const controller = new AbortController();
  let lease;
  let handoff = false;
  res.once('close', () => {
    controller.abort();
    if (info.uuid && lease && !res.writableFinished)
      log(
        `Host browser instance ${info.uuid} cancelled; instances=${namedCount()} queued=${waiters.length}`,
      );
    lease?.release(handoff);
  });
  try {
    lease = await acquire(info, controller.signal);
    if (res.destroyed) {
      if (info.uuid)
        log(
          `Host browser instance ${info.uuid} cancelled; instances=${namedCount()} queued=${waiters.length}`,
        );
      lease.release();
      return;
    }
    const browser = await lease.entry.promise;
    if (res.destroyed) return;
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: browser.port,
        path: info.target,
        method: req.method,
        headers: { host: `127.0.0.1:${browser.port}` },
        timeout: 3000,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1024 * 1024) upstream.destroy();
          else chunks.push(chunk);
        });
        response.on('error', () => res.destroy());
        response.on('aborted', () => res.destroy());
        response.on('end', () => {
          if (res.destroyed) return;
          let body = Buffer.concat(chunks);
          try {
            body = Buffer.from(
              JSON.stringify(
                rewrite(JSON.parse(body), info.prefix, clientHost(req)),
              ),
            );
          } catch {
            /* non-JSON CDP response */
          }
          res.writeHead(response.statusCode || 502, {
            'content-type':
              response.headers['content-type'] || 'application/json',
            'content-length': body.length,
          });
          handoff = response.statusCode >= 200 && response.statusCode < 300;
          res.end(body);
        });
      },
    );
    upstream.on('timeout', () => upstream.destroy());
    res.once('close', () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    upstream.end();
  } catch (error) {
    if (res.destroyed) return;
    logError(
      `Host browser${info.uuid ? ` instance ${info.uuid}` : ''} request failed: ${error.message}`,
    );
    if (!res.headersSent) res.writeHead(503, { 'content-type': 'text/plain' });
    res.end(error.capacity ? error.message : 'Host browser unavailable.');
  }
});
server.on('upgrade', async (req, socket, head) => {
  if (!authorized(req)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  const info = route(req.url);
  if (!info || !info.target.startsWith('/devtools/')) {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }
  const controller = new AbortController();
  let lease;
  let attached = false;
  socket.once('end', () => socket.destroy());
  socket.once('close', () => {
    controller.abort();
    if (info.uuid && lease && !attached)
      log(
        `Host browser instance ${info.uuid} cancelled; instances=${namedCount()} queued=${waiters.length}`,
      );
    lease?.release();
  });
  try {
    lease = await acquire(info, controller.signal);
    if (socket.destroyed) {
      if (info.uuid)
        log(
          `Host browser instance ${info.uuid} cancelled; instances=${namedCount()} queued=${waiters.length}`,
        );
      lease.release();
      return;
    }
    const browser = await lease.entry.promise;
    if (socket.destroyed) return;
    const headers = { ...req.headers, host: `127.0.0.1:${browser.port}` };
    delete headers.authorization;
    delete headers.origin;
    const upstream = http.request({
      host: '127.0.0.1',
      port: browser.port,
      path: info.target,
      headers,
      timeout: 10000,
    });
    socket.once('close', () => upstream.destroy());
    upstream.on('upgrade', (response, peer, upstreamHead) => {
      if (socket.destroyed) {
        peer.destroy();
        return;
      }
      if (info.uuid) {
        attached = true;
        log(
          `Host browser instance ${info.uuid} WebSocket attached; instances=${namedCount()} queued=${waiters.length}`,
        );
        socket.once('close', () =>
          log(
            `Host browser instance ${info.uuid} WebSocket disconnected; instances=${namedCount()} queued=${waiters.length}`,
          ),
        );
      }
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\n${response.rawHeaders.reduce((s, v, i, a) => (i % 2 ? s : `${s}${v}: ${a[i + 1]}\r\n`), '')}\r\n`,
      );
      if (head.length) peer.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      socket.on('error', () => peer.destroy());
      peer.on('error', () => socket.destroy());
      socket.on('close', () => peer.destroy());
      peer.on('close', () => socket.destroy());
      peer.on('end', () => socket.destroy());
      socket.pipe(peer).pipe(socket);
    });
    upstream.on('response', () => socket.destroy());
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.end();
  } catch (error) {
    if (socket.destroyed) return;
    logError(
      `Host browser${info.uuid ? ` instance ${info.uuid}` : ''} request failed: ${error.message}`,
    );
    if (error.capacity) {
      const body = error.message;
      socket.end(
        `HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    } else socket.destroy();
  }
});
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => sockets.delete(socket));
});
const stateGuidance =
  'Host browser state cannot be safely recovered. Check the existing helper and state file before removing or changing it.';
async function stateSnapshot() {
  const before = await fs.lstat(statePath);
  if (!before.isFile() || before.isSymbolicLink())
    throw new Error(stateGuidance);
  const contents = await fs.readFile(statePath, 'utf8');
  const after = await fs.lstat(statePath);
  if (!after.isFile() || after.isSymbolicLink() || !sameStat(before, after))
    throw new Error(stateGuidance);
  return { stat: after, contents };
}
function sameStat(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function sameSnapshot(a, b) {
  return sameStat(a.stat, b.stat) && a.contents === b.contents;
}
function deadPid(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}
async function reclaimState(address) {
  try {
    const snapshot = await stateSnapshot();
    const state = JSON.parse(snapshot.contents);
    if (
      !state ||
      state.version !== 1 ||
      state.port !== port ||
      state.bind !== address ||
      typeof state.token !== 'string' ||
      !/^[a-f0-9]{64}$/.test(state.token) ||
      !Number.isSafeInteger(state.pid) ||
      state.pid <= 0 ||
      !deadPid(state.pid)
    )
      throw new Error(stateGuidance);
    const current = await stateSnapshot();
    if (!sameSnapshot(snapshot, current) || !deadPid(state.pid))
      throw new Error(stateGuidance);
    await fs.unlink(statePath);
  } catch {
    throw new Error(stateGuidance);
  }
}
function shutdown() {
  if (!shutdownPromise) shutdownPromise = performShutdown();
  return shutdownPromise;
}
async function performShutdown() {
  stopping = true;
  log('Host browser helper shutting down');
  clearTimeout(recycleTimer);
  for (const waiter of [...waiters])
    waiter.finish(new Error('Broker is shutting down.'));
  server.close();
  for (const socket of sockets) socket.destroy();
  await Promise.all(
    [...roles.values()].map((entry) => closeEntry(entry, 'shutdown')),
  );
  await Promise.all([...closingEntries]);
  if (ownedState) {
    try {
      if (sameSnapshot(ownedState, await stateSnapshot()))
        await fs.unlink(statePath);
      else logError(stateGuidance);
    } catch (error) {
      if (error.code !== 'ENOENT') logError(stateGuidance);
    }
  }
  log('Host browser helper shutdown complete');
}
async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid CODEINFO_HOST_BROWSER_PORT.');
  if (
    !Number.isSafeInteger(maxInstances) ||
    maxInstances < 1 ||
    (process.env.CODEINFO_HOST_BROWSER_MAX_INSTANCES !== undefined &&
      !/^[1-9][0-9]*$/.test(process.env.CODEINFO_HOST_BROWSER_MAX_INSTANCES))
  )
    throw new Error(
      'Invalid CODEINFO_HOST_BROWSER_MAX_INSTANCES; expected a positive integer.',
    );
  chromeExecutable = await executable();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, bind, resolve);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE')
      throw new Error(
        'Host browser endpoint is already in use. Check for an active helper before changing the state file.',
      );
    throw error;
  }
  const address = server.address().address;
  let state;
  try {
    state = await fs.open(statePath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    await reclaimState(address);
    state = await fs.open(statePath, 'wx', 0o600);
  }
  try {
    const contents = JSON.stringify({
      version: 1,
      port,
      token,
      pid: process.pid,
      bind: address,
    });
    try {
      await state.writeFile(contents);
    } catch (error) {
      try {
        const opened = await state.stat();
        const current = await fs.lstat(statePath);
        if (
          current.isFile() &&
          !current.isSymbolicLink() &&
          sameStat(opened, current)
        )
          await fs.unlink(statePath);
        else logError(stateGuidance);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') logError(stateGuidance);
      }
      throw error;
    }
    const stat = await state.stat();
    const snapshot = await stateSnapshot();
    if (!sameStat(stat, snapshot.stat) || snapshot.contents !== contents)
      throw new Error(stateGuidance);
    ownedState = snapshot;
  } finally {
    await state.close();
  }
  log(`Host browser helper listening on ${bind}:${port}`);
}
const startup = openLog().then(() => {
  log('Host browser helper starting');
  return main();
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.once(signal, () => {
    void startup
      .catch(() => {})
      .then(shutdown)
      .finally(closeLog);
  });
startup.catch(async (error) => {
  logError(`Host browser helper failed: ${error.message}`);
  try {
    await shutdown();
  } finally {
    await closeLog();
    process.exitCode = 1;
  }
});
