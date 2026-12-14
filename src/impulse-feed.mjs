import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const STREAM_URL = 'wss://open-api-swap.bingx.com/swap-market';
const FRAME_LIMIT = 256 * 1_024;
const MAX_TRADE_IDS = 16_384;
const CONNECT_MS = 12_000;
const IDLE_MS = 45_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

function readPacket(data) {
  if (typeof data === 'string' && Buffer.byteLength(data) <= FRAME_LIMIT) return data;
  if (data instanceof ArrayBuffer && data.byteLength <= FRAME_LIMIT) {
    return gunzipSync(Buffer.from(data), { maxOutputLength: FRAME_LIMIT }).toString('utf8');
  }
  throw new Error('Invalid BingX market frame');
}

function positiveNumber(raw) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function readBook(data, symbol) {
  if (data?.s !== symbol) return undefined;
  const bid = positiveNumber(data.b);
  const ask = positiveNumber(data.a);
  const bidQty = positiveNumber(data.B);
  const askQty = positiveNumber(data.A);
  const timestamp = positiveNumber(data.T);
  if (!bid || !ask || ask < bid || !bidQty || !askQty || !Number.isSafeInteger(timestamp)) return undefined;
  return { bid, ask, bidQty, askQty, timestamp };
}

function readTrade(data, symbol) {
  if (data?.s !== symbol || typeof data.m !== 'boolean' || typeof data.t !== 'string'
      || !/^\d{1,64}$/.test(data.t)) return undefined;
  const price = positiveNumber(data.p);
  const quantity = positiveNumber(data.q);
  const timestamp = positiveNumber(data.T);
  if (!price || !quantity || !Number.isSafeInteger(timestamp)) return undefined;
  // BingX m means the buyer is the maker, so the seller was the aggressor.
  return { id: data.t, side: data.m ? 'SELL' : 'BUY', price, quantity, timestamp };
}

/** Two public market streams on one connection. Gaps are reported for unexpected disconnects. */
export class BingXImpulseFeed {
  #symbol;
  #bookTopic;
  #tradeTopic;
  #createSocket;
  #onBook;
  #onTrade;
  #onGap;
  #socket;
  #timer;
  #watchdog;
  #running = false;
  #backoffMs = INITIAL_RECONNECT_MS;
  #latestBook;
  #tradeIds = new Set();

  constructor(symbol, { onBook = () => {}, onTrade = () => {}, onGap = () => {},
    createSocket = (url) => new WebSocket(url) } = {}) {
    if (!/^[A-Z0-9]{1,30}-USDT$/.test(symbol)) throw new Error('Mã hợp đồng WebSocket không hợp lệ.');
    if (![onBook, onTrade, onGap, createSocket].every(callback => typeof callback === 'function')) {
      throw new Error('Cấu hình luồng giao dịch BingX không hợp lệ.');
    }
    this.#symbol = symbol;
    this.#bookTopic = `${symbol}@bookTicker`;
    this.#tradeTopic = `${symbol}@trade`;
    this.#createSocket = createSocket;
    this.#onBook = onBook;
    this.#onTrade = onTrade;
    this.#onGap = onGap;
  }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.#backoffMs = INITIAL_RECONNECT_MS;
    this.#connect();
  }

  close() {
    this.#running = false;
    clearTimeout(this.#timer);
    if (this.#socket) this.#disconnect(this.#socket, 'closed');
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
        for (const dataType of [this.#bookTopic, this.#tradeTopic]) {
          socket.send(JSON.stringify({ id: randomUUID(), reqType: 'sub', dataType }));
        }
        this.#monitor(socket, IDLE_MS);
      } catch {
        this.#disconnect(socket, 'subscribe');
      }
    });
    socket.addEventListener('message', ({ data }) => this.#message(socket, data));
    socket.addEventListener('error', () => this.#disconnect(socket, 'error'));
    socket.addEventListener('close', () => this.#disconnect(socket, 'closed'));
  }

  #monitor(socket, timeout) {
    clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => this.#disconnect(socket, 'timeout'), timeout);
  }

  #disconnect(socket, reason) {
    if (this.#socket !== socket) return;
    clearTimeout(this.#watchdog);
    this.#socket = undefined;
    this.#latestBook = undefined;
    this.#tradeIds.clear();
    if (socket.readyState < 2) socket.close();
    if (this.#running) {
      this.#reconnect();
      this.#onGap(reason);
    }
  }

  #reconnect() {
    this.#timer = setTimeout(() => { if (this.#running) this.#connect(); }, this.#backoffMs);
    this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_RECONNECT_MS);
  }

  #message(socket, raw) {
    if (this.#socket !== socket) return;
    let text;
    try { text = readPacket(raw).trim(); } catch { return; }
    if (text.toLowerCase() === 'ping') {
      try {
        socket.send('Pong');
        this.#monitor(socket, IDLE_MS);
      } catch {
        this.#disconnect(socket, 'pong');
      }
      return;
    }

    let event;
    try { event = JSON.parse(text); } catch { return; }
    if (event?.code !== undefined && event.code !== 0) return;
    if (event?.dataType === this.#bookTopic) {
      this.#acceptBook(socket, readBook(event.data, this.#symbol));
    } else if (event?.dataType === this.#tradeTopic && Array.isArray(event.data)) {
      this.#acceptTrades(socket, event.data);
    }
  }

  #acceptBook(socket, book) {
    const last = this.#latestBook;
    if (!book || (last && book.timestamp < last.timestamp)) return;
    this.#monitor(socket, IDLE_MS);
    this.#backoffMs = INITIAL_RECONNECT_MS;
    if (last && Object.entries(book).every(([key, value]) => last[key] === value)) return;
    this.#latestBook = Object.freeze(book);
    this.#onBook(this.#latestBook);
  }

  #acceptTrades(socket, batch) {
    const trades = batch.map(raw => readTrade(raw, this.#symbol)).filter(Boolean)
      .sort((a, b) => a.timestamp - b.timestamp);
    if (trades.length === 0) return;
    this.#monitor(socket, IDLE_MS);
    this.#backoffMs = INITIAL_RECONNECT_MS;
    for (const trade of trades) {
      if (this.#socket !== socket) return;
      if (this.#tradeIds.has(trade.id)) continue;
      this.#tradeIds.add(trade.id);
      if (this.#tradeIds.size > MAX_TRADE_IDS) this.#tradeIds.delete(this.#tradeIds.values().next().value);
      this.#onTrade(Object.freeze(trade));
    }
  }
}
