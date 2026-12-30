import http from 'node:http';
import { readFile } from 'node:fs/promises';

const stateFile =
  process.env.CODEINFO_HOST_BROWSER_STATE_FILE ||
  '/run/codeinfo/host-browser.json';
const scope = process.env.CODEINFO_HOST_BROWSER_SCOPE;
const address = process.env.CODEINFO_HOST_BROWSER_URL;
const port = Number(process.env.CHROME_REMOTE_DEBUG_PORT || 9222);
if (
  !['main', 'local'].includes(scope) ||
  !address ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
) {
  throw new Error('Host browser relay requires a valid URL, scope, and port.');
}
const endpoint = new URL(address);
if (
  endpoint.protocol !== 'http:' ||
  endpoint.username ||
  endpoint.password ||
  endpoint.pathname !== '/' ||
  endpoint.search ||
  endpoint.hash
)
  throw new Error('Host browser relay URL must be an HTTP origin.');

function route(url) {
  let role = 'devtools';
  let target = url || '';
  if (target.startsWith('/playwright/')) {
    role = 'playwright';
    target = target.slice('/playwright'.length);
  }
  if (
    !/^\/(?:json(?:(?:\/(?:version|list|new))?\/?|\/(?:activate|close)\/[a-zA-Z0-9-]+)(?:[?].*)?|devtools\/(?:browser|page)\/[a-zA-Z0-9-]+(?:[?].*)?)$/.test(
      target,
    )
  )
    return null;
  return {
    role,
    target,
    prefix: `/${scope}/${role}`,
    localPrefix: role === 'playwright' ? '/playwright' : '',
  };
}
function allowedRequest(req) {
  const hosts = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (name === 'origin') return false;
    if (name === 'host') hosts.push(req.rawHeaders[i + 1]);
  }
  return (
    hosts.length === 1 &&
    ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'].some(
      (hostname) => hosts[0].toLowerCase() === `${hostname}:${port}`,
    )
  );
}
async function credentials() {
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  if (
    state.version !== 1 ||
    !Number.isInteger(state.port) ||
    state.port < 1 ||
    state.port > 65535 ||
    typeof state.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(state.token)
  )
    throw new Error('Invalid host browser state.');
  return state;
}
function rewrite(value, info) {
  if (Array.isArray(value)) return value.map((v) => rewrite(v, info));
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'webSocketDebuggerUrl' && typeof v === 'string') {
        const url = new URL(v);
        if (!url.pathname.startsWith(`${info.prefix}/devtools/`))
          throw new Error('Invalid browser endpoint.');
        value[key] =
          `ws://127.0.0.1:${port}${info.localPrefix}${url.pathname.slice(info.prefix.length)}${url.search}`;
      } else value[key] = rewrite(v, info);
    }
  }
  return value;
}
function options(info, state, method, headers = {}) {
  return {
    hostname: endpoint.hostname.replace(/^\[|\]$/g, ''),
    port: endpoint.port || state.port,
    method,
    path: `${info.prefix}${info.target}`,
    headers: {
      ...headers,
      host: endpoint.host,
      authorization: `Bearer ${state.token}`,
    },
  };
}
const server = http.createServer(async (req, res) => {
  if (!allowedRequest(req)) {
    res.writeHead(403).end();
    return;
  }
  const info = route(req.url);
  if (!info || !['GET', 'PUT'].includes(req.method)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const state = await credentials();
    if (res.destroyed) return;
    const upstream = http.request(
      options(info, state, req.method),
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
          if (!/^\/json\/(?:activate|close)\//.test(info.target)) {
            try {
              body = Buffer.from(
                JSON.stringify(rewrite(JSON.parse(body), info)),
              );
            } catch {
              if (response.headers['content-type']?.includes('json')) {
                res.writeHead(502).end();
                return;
              }
            }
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
    // Allow the broker's launch, XR, and CDP readiness windows, but stay
    // below the pinned MCP client's 30s connection timeout.
    const deadline = setTimeout(() => upstream.destroy(), 27000);
    res.once('close', () => {
      clearTimeout(deadline);
      upstream.destroy();
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    upstream.end();
  } catch {
    if (!res.headersSent) res.writeHead(503);
    res.end();
  }
});
server.on('upgrade', async (req, socket, head) => {
  if (!allowedRequest(req)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const info = route(req.url);
  if (!info || !info.target.startsWith('/devtools/')) {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }
  try {
    const state = await credentials();
    if (socket.destroyed) return;
    const headers = { ...req.headers };
    delete headers.authorization;
    const upstream = http.request(options(info, state, 'GET', headers));
    const deadline = setTimeout(() => upstream.destroy(), 27000);
    socket.once('close', () => {
      clearTimeout(deadline);
      upstream.destroy();
    });
    upstream.on('upgrade', (response, peer, upstreamHead) => {
      clearTimeout(deadline);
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
    upstream.on('error', () => socket.destroy());
    upstream.end();
  } catch {
    socket.destroy();
  }
});
const sockets = new Set();
server.on('connection', (socket) => {
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.once('close', () => sockets.delete(socket));
});
server.listen(port, '127.0.0.1', () =>
  console.log(`Host browser relay listening on 127.0.0.1:${port}`),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    server.close(() => process.exit(0));
    for (const socket of sockets) socket.destroy();
  });
