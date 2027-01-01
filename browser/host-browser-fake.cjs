// Test-only Playwright replacement. Each persistent context owns an ephemeral CDP server.
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { WebSocketServer } = require(process.env.CODEINFO_TEST_WS);

exports.chromium = {
  async launchPersistentContext(profile) {
    if (process.env.CODEINFO_TEST_FAIL_ONCE) {
      try {
        await fs.unlink(process.env.CODEINFO_TEST_FAIL_ONCE);
        throw new Error('test launch failure');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const context = new EventEmitter();
    const id = randomUUID();
    const pages = new Set();
    let holdClose = false;
    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          profile,
          id,
          webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/${id}`,
        }),
      );
    });
    server.on('upgrade', (req, socket, head) => {
      if (req.url !== `/devtools/browser/${id}`) return socket.destroy();
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          const command = JSON.parse(data);
          let result = {};
          if (command.method === 'Target.createTarget') {
            const targetId = randomUUID();
            pages.add(targetId);
            result = { targetId };
          } else if (command.method === 'Target.closeTarget') {
            result = { success: pages.delete(command.params.targetId) };
          } else if (command.method === 'Target.getTargets') {
            result = {
              targetInfos: [...pages].map((targetId) => ({ targetId })),
            };
          } else if (command.method === 'Test.holdClose') {
            holdClose = true;
          }
          ws.send(JSON.stringify({ id: command.id, result }), () => {
            if (command.method === 'Browser.close') {
              ws.once('close', () => {
                void context.close();
              });
              ws.close();
            }
          });
        });
      });
    });
    await new Promise((resolve, reject) =>
      server.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    await fs.writeFile(
      path.join(profile, 'DevToolsActivePort'),
      `${server.address().port}\n/devtools/browser/${id}\n`,
    );
    let closing;
    context.close = () => {
      if (closing) return closing;
      let release;
      const gate = holdClose
        ? new Promise((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
      if (holdClose) {
        const onMessage = (message) => {
          if (message?.releaseClose === id) {
            process.removeListener('message', onMessage);
            release();
          }
        };
        process.on('message', onMessage);
      }
      closing = gate.then(
        () =>
          new Promise((resolve, reject) => {
            for (const ws of wss.clients) ws.terminate();
            wss.close();
            server.close((error) => (error ? reject(error) : resolve()));
          }),
      );
      context.emit('close');
      if (holdClose) process.send?.({ closeHeld: id });
      return closing;
    };
    return context;
  },
};
