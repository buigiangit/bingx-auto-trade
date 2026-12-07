import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { BingXPriceFeed } from '../src/price-feed.mjs';

class MockSocket extends EventTarget {
  readyState = 1;
  sent = [];
  send(message) { this.sent.push(message); }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  packet(value) {
    const bin = gzipSync(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
    const data = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

const topic = 'BTC-USDT@lastPrice';
const quote = (E, c, s = 'BTC-USDT') => ({ dataType: topic, data: { s, E, c } });

test('subscribes to public prices, handles compressed Ping, and wakes only for valid quotes', async t => {
  const socket = new MockSocket();
  const feed = new BingXPriceFeed('BTC-USDT', { createSocket: url => {
    assert.equal(url, 'wss://open-api-swap.bingx.com/swap-market');
    return socket;
  } });
  t.after(() => feed.close());
  feed.start();
  socket.dispatchEvent(new Event('open'));
  assert.equal(socket.binaryType, 'arraybuffer');
  assert.equal(JSON.parse(socket.sent[0]).dataType, topic);
  socket.packet('Ping');
  assert.equal(socket.sent.at(-1), 'Pong');

  socket.packet(quote(2000, '100', 'ETH-USDT'));
  assert.equal(feed.version, 0);
  const wait = feed.waitForPrice(0, 5000, new AbortController().signal);
  socket.packet(quote(2001, '102'));
  await wait;
  assert.deepEqual(feed.latest, { price: 102, timestamp: 2001 });
  socket.packet(quote(2000, '99'));
  socket.packet(quote(2001, '102'));
  assert.equal(feed.version, 1);

  socket.close();
  assert.equal(feed.latest, undefined);
});

test('waiting for a stream price can time out to REST or abort for shutdown', async () => {
  const feed = new BingXPriceFeed('BTC-USDT');
  const control = new AbortController();
  await feed.waitForPrice(0, 5, control.signal);
  assert.equal(feed.latest, undefined);
  const pending = feed.waitForPrice(0, 5000, control.signal);
  control.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
