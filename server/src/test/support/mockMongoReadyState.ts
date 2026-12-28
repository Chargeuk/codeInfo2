import type { TestContext } from 'node:test';
import mongoose from 'mongoose';

export function mockMongoReadyState(t: TestContext, readyState: number) {
  const connection = mongoose.connection;
  const original = Object.getOwnPropertyDescriptor(connection, 'readyState');
  // Shadow the inherited accessor because Node's getter mock can hang when
  // restoring the Mongoose connection prototype.
  Object.defineProperty(connection, 'readyState', {
    configurable: true,
    get: () => readyState,
  });
  t.after(() => {
    if (original) {
      Object.defineProperty(connection, 'readyState', original);
    } else {
      Reflect.deleteProperty(connection, 'readyState');
    }
  });
}
