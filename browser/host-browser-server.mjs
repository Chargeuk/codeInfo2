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
let stopping = false;
let ownsState = false;
let chromeExecutable;

function authorized(req) {
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function route(url) {
  const match = /^\/(main|local)\/(devtools|playwright)(\/.*)$/.exec(url || '');
  if (
    !match ||
    !/^\/(?:json(?:(?:\/(?:version|list|new))?\/?|\/(?:activate|close)\/[a-zA-Z0-9-]+)(?:[?].*)?|devtools\/(?:browser|page)\/[a-zA-Z0-9-]+(?:[?].*)?)$/.test(
      match[3],
    )
  )
    return null;
  // Playwright MCP appends a slash to /json/version; Chrome expects the canonical path.
  const target = match[3].replace(
    /^(\/json\/(?:version|list))\/(\?|$)/,
    '$1$2',
  );
  return {
    key: `${match[1]}/${match[2]}`,
    role: match[2],
    prefix: `/${match[1]}/${match[2]}`,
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
  if (!entry.active && !stopping) {
    entry.timer = setTimeout(() => {
      void closeEntry(entry);
    }, 30000);
    entry.timer.unref();
  }
}
function closeEntry(entry) {
  if (entry.closing) return entry.closing;
  if (roles.get(entry.key) !== entry) return Promise.resolve();
  roles.delete(entry.key);
  clearTimeout(entry.timer);
  const closing = (async () => {
    try {
      const instance = await entry.promise;
      await instance.context.close();
    } catch {
      /* startup or browser already failed */
    }
    if (entry.profile)
      await fs
        .rm(entry.profile, { recursive: true, force: true })
        .catch(() => {});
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
      void closeEntry(entry);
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
    if (context) await context.close().catch(() => {});
    if (entry.profile)
      await fs
        .rm(entry.profile, { recursive: true, force: true })
        .catch(() => {});
    throw error;
  }
}
function acquire(info) {
  if (stopping) throw new Error('Broker is shutting down.');
  let entry = roles.get(info.key);
  if (!entry) {
    entry = { key: info.key, active: 0 };
    roles.set(info.key, entry);
    entry.promise = start(entry, info.role).catch((error) => {
      if (roles.get(info.key) === entry) roles.delete(info.key);
      throw error;
    });
  }
  clearTimeout(entry.timer);
  entry.active++;
  let released = false;
  return {
    entry,
    release() {
      if (released) return;
      released = true;
      entry.active--;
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
  const lease = acquire(info);
  res.once('close', lease.release);
  try {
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
    console.error(`Host browser launch failed: ${error.message}`);
    if (!res.headersSent) res.writeHead(503);
    res.end();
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
  const lease = acquire(info);
  socket.once('close', lease.release);
  try {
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
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\n${response.rawHeaders.reduce((s, v, i, a) => (i % 2 ? s : `${s}${v}: ${a[i + 1]}\r\n`), '')}\r\n`,
      );
      if (head.length) peer.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      socket.on('error', () => peer.destroy());
      peer.on('error', () => socket.destroy());
      socket.on('close', () => peer.destroy());
      peer.on('close', () => socket.destroy());
      socket.pipe(peer).pipe(socket);
    });
    upstream.on('response', () => socket.destroy());
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.end();
  } catch (error) {
    console.error(`Host browser launch failed: ${error.message}`);
    socket.destroy();
  }
});
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => sockets.delete(socket));
});
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  for (const socket of sockets) socket.destroy();
  await Promise.all([...roles.values()].map(closeEntry));
  await Promise.all([...closingEntries]);
  if (ownsState) await fs.unlink(statePath).catch(() => {});
}
async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid CODEINFO_HOST_BROWSER_PORT.');
  chromeExecutable = await executable();
  // Exclusive creation prevents two helpers from silently replacing each other's credentials.
  const state = await fs.open(statePath, 'wx', 0o600);
  ownsState = true;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, bind, resolve);
    });
    await state.writeFile(JSON.stringify({ version: 1, port, token }));
  } finally {
    await state.close();
  }
  console.log(`Host browser helper listening on ${bind}:${port}`);
}
const startup = main();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.once(signal, () => {
    void startup
      .catch(() => {})
      .then(shutdown)
      .then(() => process.exit(0));
  });
startup.catch(async (error) => {
  console.error(`Host browser helper failed: ${error.message}`);
  await shutdown();
  process.exitCode = 1;
});
