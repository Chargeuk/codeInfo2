const net = require('node:net');
const { EventEmitter } = require('node:events');

net.createServer = () => {
  const server = new EventEmitter();
  server.listen = ({ port }, callback) => {
    const occupied = (
      process.env.CODEINFO_TEST_RELAY_OCCUPIED_PORTS || ''
    ).split(',');
    process.nextTick(() => {
      if (occupied.includes(String(port))) {
        server.emit(
          'error',
          Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }),
        );
      } else {
        callback();
      }
    });
    return server;
  };
  server.close = (callback) => process.nextTick(callback);
  return server;
};
