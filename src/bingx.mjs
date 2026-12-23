import { createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS } from './strategy.mjs';

const HOSTS = {
  paper: 'https://open-api.bingx.com',
  vst: 'https://open-api-vst.bingx.com',
  live: 'https://open-api.bingx.com',
};
const SERVER_TIME = '/openApi/swap/v2/server/time';
const KLINES = '/openApi/swap/v3/quote/klines';
const TRADE_ORDER = '/openApi/swap/v2/trade/order';
const INTERVAL_MS = { '4h': H4_MS, '1h': H1_MS, '15m': M15_MS, '5m': M5_MS, '1m': M1_MS };
const HISTORY = 320;
const KLINE_SPACING_MS = 1_500;
const KLINE_BACKOFF_MS = 5_000;
const KLINE_MAX_WAIT_MS = 10_000;
export const PUBLICATION_GRACE_MS = 3_000;
const CLOCK_MAX_AGE_MS = 30_000;
const MAX_RESPONSE_BYTES = 1_048_576;

export class BingXError extends Error {
  constructor(message, { apiCode = null, httpStatus = null, retryAfterMs = null, missingClosedInterval = null } = {}) {
    super(message);
    this.name = 'BingXError';
    this.apiCode = apiCode;
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
    this.missingClosedInterval = missingClosedInterval;
  }
}

function retryAfterMs(header) {
  if (!header) return null;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : null;
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function price(value) {
  if ((typeof value !== 'number' && typeof value !== 'string')
      || (typeof value === 'string' && !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value))) {
    throw new BingXError('BingX trả giá nến không hợp lệ.');
  }
  const number = Number(value);
  if (number <= 0 || !Number.isFinite(number)) {
    throw new BingXError('BingX trả giá nến ngoài phạm vi.');
  }
  return number;
}

function latestClosedOpen(cutoff, interval) {
  const width = INTERVAL_MS[interval];
  return cutoff - cutoff % width - width;
}

function closedCandles(rows, interval, cutoff) {
  if (!Array.isArray(rows)) {
    throw new BingXError('BingX trả danh sách nến không hợp lệ cho khung ' + interval + '.');
  }
  const width = INTERVAL_MS[interval];
  const candles = new Map();
  for (const row of rows) {
    if (!asObject(row) || !Number.isSafeInteger(row.time) || row.time <= 0 || row.time % width !== 0) {
      throw new BingXError('BingX trả thời điểm mở nến không hợp lệ cho khung ' + interval + '.');
    }
    if (row.time + width > cutoff) continue;
    const candle = {
      openTime: row.time, open: price(row.open), high: price(row.high),
      low: price(row.low), close: price(row.close),
    };
    if (typeof row.volume === 'number' || (typeof row.volume === 'string' && row.volume.trim())) {
      const volume = Number(row.volume);
      if (Number.isFinite(volume) && volume >= 0) candle.volume = volume;
    }
    if (candle.low > Math.min(candle.open, candle.close)
        || candle.high < Math.max(candle.open, candle.close) || candles.has(row.time)) {
      throw new BingXError('BingX trả dữ liệu nến không nhất quán cho khung ' + interval + '.');
    }
    candles.set(row.time, Object.freeze(candle));
  }
  if (!candles.has(latestClosedOpen(cutoff, interval))) {
    throw new BingXError('BingX chưa có nến ' + interval + ' đã đóng theo giờ máy chủ.',
      { missingClosedInterval: interval });
  }
  return Object.freeze([...candles.values()].sort((first, second) => first.openTime - second.openTime));
}

function canonicalEntries(params) {
  return Object.keys(params).sort().map(key => {
    const value = params[key];
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)
        || !['string', 'number', 'boolean'].includes(typeof value)
        || (typeof value === 'number' && !Number.isFinite(value))
        || /[&=?#\x00-\x1f\x7f]/.test(String(value))) {
      throw new BingXError('Tham số BingX không hợp lệ.');
    }
    return [key, String(value)];
  });
}

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new BingXError('BingX không trả nội dung.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new BingXError('Phản hồi BingX vượt giới hạn dữ liệu.');
      }
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(json, (_key, value, context) => {
    // Large numeric order IDs have already been rounded by JSON.parse.
    if (typeof value === 'number' && !Number.isSafeInteger(value)
        && /^-?\d+$/.test(context.source ?? '')) {
      return context.source;
    }
    return value;
  });
}

export class BingXClient {
  #mode;
  #apiKey;
  #secret;
  #fetch;
  #clock;
  #nextKlineAt = 0;
  #candleCache = new Map();
  #klineQueue = Promise.resolve();

  constructor({ mode = 'paper', apiKey, secret, fetchImpl = globalThis.fetch } = {}) {
    if (!Object.hasOwn(HOSTS, mode) || typeof fetchImpl !== 'function') {
      throw new BingXError('Chế độ hoặc kết nối BingX không hợp lệ.');
    }
    this.#mode = mode;
    this.#apiKey = apiKey;
    this.#secret = secret;
    this.#fetch = fetchImpl;
  }

  get mode() {
    return this.#mode;
  }

  async syncClock() {
    const start = performance.now();
    const data = await this.publicGet(SERVER_TIME);
    const end = performance.now();
    if (!Number.isSafeInteger(data?.serverTime) || data.serverTime <= INTERVAL_MS['4h']
        || end - start > 2_000) {
      throw new BingXError('Không xác nhận được giờ máy chủ BingX.');
    }
    this.#clock = { serverTime: data.serverTime, midpoint: (start + end) / 2 };
  }

  now() {
    if (!this.#clock) throw new BingXError('Cần đồng bộ giờ máy chủ BingX.');
    return this.#clock.serverTime + Math.floor(performance.now() - this.#clock.midpoint);
  }

  async snapshot(symbol, { includeH4 = true, includeM5 = false, includeM1 = false,
    reuseClock = false, rollingM1 = false, signal } = {}) {
    if (typeof symbol !== 'string' || !/^[A-Z0-9]+-USDT$/.test(symbol)) {
      throw new BingXError('Cặp BingX phải có dạng BTC-USDT.');
    }
    signal?.throwIfAborted();
    if (!reuseClock || !this.#clock || performance.now() - this.#clock.midpoint > CLOCK_MAX_AGE_MS) {
      await this.syncClock();
    }
    const cutoff = (reuseClock ? this.now() : this.#clock.serverTime) - PUBLICATION_GRACE_MS;
    const candles = (interval, end = cutoff, suffix = '') => this.#candles(interval, symbol, end, suffix, signal);
    const context = includeH4 ? { h4: await candles('4h') } : { skipH4: true };
    const h1 = await candles('1h');
    const m15 = await candles('15m');
    if (!includeM5 && !includeM1) return { ...context, h1, m15 };
    const m5 = await candles('5m');
    if (!includeM1) return { ...context, h1, m15, m5 };
    // Anchor M1 to the current M5 boundary so the approved trigger stays fixed.
    const m5Boundary = cutoff - cutoff % M5_MS;
    const m1 = await candles('1m', rollingM1 ? cutoff : m5Boundary, rollingM1 ? ':rolling' : '');
    return { ...context, h1, m15, m5, m1 };
  }

  #candles(interval, symbol, cutoff, cacheSuffix, signal) {
    signal?.throwIfAborted();
    const latestOpen = latestClosedOpen(cutoff, interval);
    const key = `${symbol}:${interval}${cacheSuffix}`;
    const cached = this.#candleCache.get(key);
    if (cached?.latestOpen === latestOpen) return cached.candles;
    const load = this.#klineQueue.then(async () => {
      signal?.throwIfAborted();
      const cached = this.#candleCache.get(key);
      if (cached?.latestOpen === latestOpen) return cached.candles;

      const rows = await this.#readKlines({ interval, symbol, limit: HISTORY }, signal);
      const candles = closedCandles(rows, interval, cutoff);
      this.#candleCache.set(key, { latestOpen, candles });
      return candles;
    });
    this.#klineQueue = load.catch(() => {});
    return load;
  }

  async #readKlines(params, signal) {
    for (let attempt = 0; ; attempt++) {
      const wait = this.#nextKlineAt - performance.now();
      if (wait > KLINE_MAX_WAIT_MS) {
        throw new BingXError('BingX đang giới hạn truy vấn nến. Bot sẽ chờ vòng sau.');
      }
      if (wait > 0) await sleep(Math.ceil(wait), undefined, { signal });

      try {
        return await this.publicGet(KLINES, params, signal);
      } catch (error) {
        if (error.apiCode !== 100410 && error.httpStatus !== 429) throw error;
        const backoff = Math.max(KLINE_BACKOFF_MS * (attempt + 1), error.retryAfterMs ?? 0);
        this.#nextKlineAt = performance.now() + backoff;
        if (attempt > 0 || backoff > KLINE_MAX_WAIT_MS) throw error;
      } finally {
        this.#nextKlineAt = Math.max(this.#nextKlineAt, performance.now() + KLINE_SPACING_MS);
      }
    }
  }

  publicGet(path, params = {}, signal) {
    return this.#request('GET', path, params, false, signal);
  }

  signedGet(path, params = {}) {
    return this.#request('GET', path, params, true);
  }

  async signedPost(path, params = {}) {
    if (path !== TRADE_ORDER) throw new BingXError('Endpoint gửi lệnh BingX không hợp lệ.');
    return this.#request('POST', path, params, true);
  }

  async #request(method, path, params, signed, signal) {
    if (typeof path !== 'string' || !/^\/openApi\/swap\/v\d+(?:\/[A-Za-z0-9]+)+$/.test(path)) {
      throw new BingXError('Endpoint BingX không hợp lệ.');
    }
    const headers = { Accept: 'application/json', 'X-SOURCE-KEY': 'BX-AI-SKILL' };
    const values = { ...params };
    if (signed) {
      if (this.#mode === 'paper' || typeof this.#apiKey !== 'string' || !this.#apiKey.trim()
          || typeof this.#secret !== 'string' || !this.#secret.trim()) {
        throw new BingXError('Cần chế độ giao dịch và thông tin API BingX.');
      }
      if (!this.#clock || performance.now() - this.#clock.midpoint > CLOCK_MAX_AGE_MS) {
        await this.syncClock();
      }
      delete values.signature;
      values.timestamp = this.now();
      values.recvWindow = 5_000;
      headers['X-BX-APIKEY'] = this.#apiKey;
    }
    const entries = canonicalEntries(values);
    const encoded = new URLSearchParams(entries).toString();
    let wire = encoded;
    if (signed) {
      // BingX signs the raw query for GET and the exact encoded form for POST.
      const canonical = method === 'POST' ? encoded : entries.map(pair => pair.join('=')).join('&');
      const signature = createHmac('sha256', this.#secret).update(canonical).digest('hex');
      wire += '&signature=' + signature;
    }

    const url = HOSTS[this.#mode] + path + (method === 'GET' && wire ? '?' + wire : '');
    const timeout = AbortSignal.timeout(8_000);
    const init = { method, headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = wire;
    }
    let response;
    try {
      response = await this.#fetch(url, init);
    } catch {
      throw new BingXError('Lỗi kết nối BingX tại ' + path + '.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new BingXError('BingX trả HTTP ' + response.status + ' tại ' + path + '.',
        { httpStatus: response.status, retryAfterMs: retryAfterMs(response.headers.get('Retry-After')) });
    }
    let payload;
    try {
      payload = await readJson(response);
    } catch (error) {
      if (error instanceof BingXError) throw error;
      throw new BingXError('BingX trả nội dung không hợp lệ tại ' + path + '.');
    }
    const code = typeof payload?.code === 'string' && /^\d{1,9}$/.test(payload.code)
      ? Number(payload.code) : payload?.code;
    if (!asObject(payload) || !Number.isSafeInteger(code)) {
      throw new BingXError('BingX không trả mã phản hồi hợp lệ tại ' + path + '.');
    }
    if (code !== 0) {
      throw new BingXError('BingX trả mã ' + code + ' tại ' + path + '.', {
        apiCode: code, retryAfterMs: retryAfterMs(response.headers.get('Retry-After')),
      });
    }
    if (!Object.hasOwn(payload, 'data')) {
      throw new BingXError('BingX không trả dữ liệu tại ' + path + '.');
    }
    return payload.data;
  }
}
