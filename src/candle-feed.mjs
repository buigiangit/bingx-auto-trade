import { setTimeout as pause } from 'node:timers/promises';
import { PUBLICATION_GRACE_MS } from './bingx.mjs';
import { H1_MS, H4_MS, M1_MS, M5_MS, M15_MS } from './strategy.mjs';

const RETRY_MS = 2_000;
const ERROR_RETRY_MS = 10_000;
const FRAMES = [['m5', M5_MS], ['m1', M1_MS], ['m15', M15_MS], ['h1', H1_MS], ['h4', H4_MS]];
const boundary = (time, width) => Math.floor(time / width) * width;
const displayTime = time => new Date(time).toISOString();

function missingFrame(snapshot, time) {
  for (const [frame, width] of FRAMES) {
    if (frame === 'h4' && snapshot?.skipH4) continue;
    const reference = frame === 'm1' ? boundary(time, M5_MS) : time;
    const expected = boundary(reference, width) - width;
    if (snapshot?.[frame]?.at(-1)?.openTime !== expected) return { frame: frame.toUpperCase(), expected };
  }
  return undefined;
}

export class LiveCandleFeed {
  #symbol;
  #read;
  #now;
  #log;
  #wait;
  #shutdown = new AbortController();
  #events = new EventTarget();
  #latest;
  #version = 0;
  #error;
  #startedAt;
  #running;

  constructor({ symbol, read, now, log, wait = pause }) {
    this.#symbol = symbol;
    this.#read = read;
    this.#now = now;
    this.#log = log;
    this.#wait = wait;
  }

  get latest() { return this.#latest; }
  get version() { return this.#version; }

  onUpdate(listener) {
    this.#events.addEventListener('update', listener);
    return () => this.#events.removeEventListener('update', listener);
  }

  forTime(time = this.#now()) {
    const missing = missingFrame(this.#latest, time);
    if (!missing) return { snapshot: this.#latest };
    const from = this.#latest ? boundary(time, M5_MS) : this.#startedAt ?? time;
    const elapsed = Math.max(0, time - from);
    const detail = this.#error ? ` · ${this.#error}` : '';
    return { message: `[MARKET_SYNC] ${this.#symbol} chờ nến ${missing.frame} mở lúc ${displayTime(missing.expected)} đóng · đã chờ ${elapsed} ms${detail}.` };
  }

  start() {
    if (!this.#running) {
      this.#startedAt = this.#now();
      this.#running = this.#refresh();
    }
  }

  async close() {
    this.#shutdown.abort();
    await this.#running;
  }

  async #refresh() {
    const { signal } = this.#shutdown;
    while (!signal.aborted) {
      let delay = RETRY_MS;
      try {
        const snapshot = await this.#read(signal);
        if (signal.aborted) return;
        const latestM5 = snapshot.m5?.at(-1)?.openTime;
        const previousM5 = this.#latest?.m5.at(-1).openTime;
        if (!Number.isFinite(latestM5) || missingFrame(snapshot, latestM5 + M5_MS)) {
          throw new Error('Các khung nến đã đóng chưa cùng mốc M5.');
        }
        const now = this.#now();
        if (previousM5 === undefined || latestM5 > previousM5) {
          this.#latest = snapshot;
          this.#version++;
          this.#events.dispatchEvent(new Event('update'));
          if (!missingFrame(snapshot, now)) {
            const from = previousM5 === undefined ? this.#startedAt : latestM5 + M5_MS;
            const elapsed = Math.max(0, now - from);
            this.#log(`[MARKET_SYNC_READY] ${this.#symbol} nến M5 ${displayTime(latestM5)} đã sẵn sàng · chờ ${elapsed} ms.`);
          }
        }
        this.#error = undefined;
        const next = latestM5 + 2 * M5_MS + PUBLICATION_GRACE_MS - now;
        if (next > 0) delay = next;
      } catch (error) {
        if (signal.aborted) return;
        this.#error = error.message;
        if (!error.missingClosedInterval) delay = Math.max(ERROR_RETRY_MS, error.retryAfterMs ?? 0);
      }
      try { await this.#wait(delay, undefined, { signal }); } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }
}
