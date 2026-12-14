import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { BingXImpulseFeed } from '../src/impulse-feed.mjs';

const symbol = 'BTC-USDT';
const bookTopic = `${symbol}@bookTicker`;
const tradeTopic = `${symbol}@trade`;

class MockSocket extends EventTarget {
  readyState = 1;
  sent = [];

  send(message) { this.sent.push(message); }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  packet(value) {
    const bytes = gzipSync(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
    const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

function book(timestamp, data = {}) {
  return { dataType: bookTopic, data: { s: symbol, b: '100', a: '100.1', B: '12', A: '4.1', T: timestamp, ...data } };
}

function trade(id, timestamp, data = {}) {
  return { s: symbol, t: id, p: '100.1', q: '1', T: timestamp, m: false, ...data };
}

test('subscribes to both public streams, responds to Ping, and forwards validated best prices and sizes', t => {
  const socket = new MockSocket();
  const books = [];
  const feed = new BingXImpulseFeed(symbol, {
    createSocket(url) {
      assert.equal(url, 'wss://open-api-swap.bingx.com/swap-market');
      return socket;
    },
    onBook: value => books.push(value),
  });
  t.after(() => feed.close());
  feed.start();
  feed.start();
  socket.dispatchEvent(new Event('open'));
  assert.equal(socket.binaryType, 'arraybuffer');
  assert.deepEqual(socket.sent.map(value => JSON.parse(value).dataType), [bookTopic, tradeTopic]);
  socket.packet('Ping');
  assert.equal(socket.sent.at(-1), 'Pong');
  socket.packet(book(1100, { a: '99' }));
  socket.packet(book(1100, { s: 'ETH-USDT' }));
  socket.packet(book(1100, { B: '0' }));
  socket.packet(book(1100));
  socket.packet(book(1100));
  socket.packet(book(1099));
  assert.deepEqual(books, [{ bid: 100, ask: 100.1, bidQty: 12, askQty: 4.1, timestamp: 1100 }]);
});

test('preserves 64-bit trade IDs, maps buyer maker to SELL, and deduplicates timestamp-ordered batches', t => {
  const socket = new MockSocket();
  const trades = [];
  const feed = new BingXImpulseFeed(symbol, { createSocket: () => socket, onTrade: value => trades.push(value) });
  t.after(() => feed.close());
  feed.start();
  socket.dispatchEvent(new Event('open'));
  socket.packet({ dataType: tradeTopic, data: [
    trade('9223372036854775807', 2501, { m: true }),
    trade('9223372036854775806', 2500),
    trade('9223372036854775806', 2500),
    trade(1234, 2500),
    trade('9223372036854775810', 2501, { m: 'false' }),
    trade('9223372036854775805', 2499, { s: 'ETH-USDT' }),
  ] });
  socket.packet({ dataType: tradeTopic, data: [trade('9223372036854775806', 2500)] });
  socket.packet({ dataType: tradeTopic, data: [trade('9223372036854775808', 2499)] });
  assert.deepEqual(trades, [
    { id: '9223372036854775806', side: 'BUY', price: 100.1, quantity: 1, timestamp: 2500 },
    { id: '9223372036854775807', side: 'SELL', price: 100.1, quantity: 1, timestamp: 2501 },
    { id: '9223372036854775808', side: 'BUY', price: 100.1, quantity: 1, timestamp: 2499 },
  ]);
});

test('signals one unexpected gap, reconnects, and discards frames from an old socket', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  const books = [];
  const gaps = [];
  const feed = new BingXImpulseFeed(symbol, {
    createSocket() {
      const socket = new MockSocket();
      sockets.push(socket);
      return socket;
    },
    onBook: value => books.push(value.timestamp),
    onGap: reason => gaps.push(reason),
  });
  t.after(() => feed.close());
  feed.start();
  sockets[0].dispatchEvent(new Event('open'));
  sockets[0].packet(book(3000));
  sockets[0].dispatchEvent(new Event('error'));
  assert.deepEqual(gaps, ['error']);
  t.mock.timers.tick(1_000);
  sockets[1].dispatchEvent(new Event('open'));
  sockets[0].packet(book(3200));
  sockets[1].packet(book(3050));
  assert.deepEqual(books, [3000, 3050]);
  feed.close();
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 2);
  assert.deepEqual(gaps, ['error']);
});
