import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const STREAM_URL = 'wss://open-api-swap.bingx.com/swap-market';
const FRAME_LIMIT = 64 * 1_024;
const CONNECT_MS = 12_000;
const IDLE_MS = 45_000;
const MAX_RECONNECT_MS = 30_000;

function decode(data) {
  if (typeof data === 'string' && data.length <= FRAME_LIMIT) return data;
  if (data instanceof ArrayBuffer && data.byteLength <= FRAME_LIMIT) {
    return gunzipSync(Buffer.from(data), { maxOutputLength: FRAME_LIMIT }).toString('utf8');
  }
  throw new Error('Invalid BingX price frame');
}

export class BingXPriceFeed {
  #symbol;
  #topic;
  #createSocket;
  #socket;
  #timer;
  #watchdog;
  #running = false;
  #backoffMs = 1_000;
  #latest;
  #version = 0;
  #events = new EventTarget();

  constructor(symbol, { createSocket = url => new WebSocket(url) } = {}) {
    if (!/^[A-Z0-9]{1,30}-USDT$/.test(symbol)) throw new Error('Mã hợp đồng WebSocket không hợp lệ.');
    this.#symbol = symbol;
    this.#topic = `${symbol}@lastPrice`;
    this.#createSocket = createSocket;
  }

  get latest() { return this.#latest; }
  get version() { return this.#version; }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.#connect();
  }

  close() {
    this.#running = false;
    clearTimeout(this.#timer);
    if (this.#socket) this.#disconnect(this.#socket);
  }

  waitForPrice(after, timeoutMs, signal) {
    signal.throwIfAborted();
    if (this.#latest && this.#version > after) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.#events.removeEventListener('price', onPrice);
        signal.removeEventListener('abort', onAbort);
      };
      const onPrice = () => { finish(); resolve(); };
      const onAbort = () => { finish(); reject(signal.reason); };
      const timer = setTimeout(onPrice, timeoutMs);
      this.#events.addEventListener('price', onPrice);
      signal.addEventListener('abort', onAbort);
    });
  }

  #connect() {
    let socket;
    try {
      socket = this.#createSocket(STREAM_URL);
      socket.binaryType = 'arraybuffer';
    } catch {
      this.#reconnect();
      return;
    }
    this.#socket = socket;
    this.#monitor(socket, CONNECT_MS);
    socket.addEventListener('open', () => {
      if (this.#socket !== socket) return;
      try {
        socket.send(JSON.stringify({ id: randomUUID(), reqType: 'sub', dataType: this.#topic }));
        this.#monitor(socket, IDLE_MS);
      } catch {
        this.#disconnect(socket);
      }
    });
    socket.addEventListener('message', event => this.#message(socket, event.data));
    socket.addEventListener('error', () => this.#disconnect(socket));
    socket.addEventListener('close', () => this.#disconnect(socket));
  }

  #monitor(socket, timeout) {
    clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => this.#disconnect(socket), timeout);
  }

  #disconnect(socket) {
    if (this.#socket !== socket) return;
    clearTimeout(this.#watchdog);
    this.#socket = undefined;
    this.#latest = undefined;
    if (socket.readyState < 2) socket.close();
    if (this.#running) this.#reconnect();
  }

  #reconnect() {
    this.#timer = setTimeout(() => { if (this.#running) this.#connect(); }, this.#backoffMs);
    this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_RECONNECT_MS);
  }

  #message(socket, packet) {
    if (this.#socket !== socket) return;
    let data;
    try {
      const text = decode(packet).trim();
      if (text.toLowerCase() === 'ping') {
        socket.send('Pong');
        this.#monitor(socket, IDLE_MS);
        return;
      }
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (data?.dataType !== this.#topic || data.data?.s !== this.#symbol) return;
    const rawPrice = data.data.c;
    const price = Number(rawPrice);
    const timestamp = Number(data.data.E);
    if (!['string', 'number'].includes(typeof rawPrice) || !Number.isFinite(price) || price <= 0
        || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp < (this.#latest?.timestamp ?? 0)) return;

    this.#monitor(socket, IDLE_MS);
    this.#backoffMs = 1_000;
    if (this.#latest?.timestamp === timestamp && this.#latest?.price === price) return;
    this.#latest = Object.freeze({ price, timestamp });
    this.#version++;
    this.#events.dispatchEvent(new Event('price'));
  }
}
