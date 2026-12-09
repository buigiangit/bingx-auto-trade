import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatFill, makeTelegramNotifier } from '../src/telegram.mjs';

const ID = 'bingx-abcdef0123456789abcdef0123456789';
const TOKEN = '123456:abcdefghijklmnopqrstuvwxyzABC123';
const CHAT = '-1001001001001';
const fill = { id: `account:${ID}`, clientId: ID, symbol: 'BTC-USDT', side: 'LONG', mode: 'LIVE',
  leverage: 10, entry: '47421.000', stop: '47280.0', target: '47650.0', quantity: '0.0020', protectionConfirmed: true };

test('formats actual market fill and shows an accurate protection status', () => {
  assert.match(formatFill(fill), /^🟢 LONG Market  #BTC x10\n\n👉 Entry: 47421 USDT/);
  assert.match(formatFill(fill), /👉 Stoploss: 47280 USDT\n\n👉 TP: 47650 USDT/);
  assert.match(formatFill(fill), /Đã khớp 0\.002 BTC · BingX LIVE\n✅ SL\/TP đã xác nhận/);
  const short = formatFill({ ...fill, side: 'SHORT', leverage: undefined, protectionConfirmed: false });
  assert.match(short, /^🔴 SHORT Market  #BTC\n/);
  assert.match(short, /đang được đối soát/);
});

test('keeps an unsent fill across restart and sends one message per confirmed fill', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-notifier-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logs = [];
  const config = { env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT },
    statePath: join(directory, 'live.json'), log: message => logs.push(message) };
  let tries = 0;
  const first = makeTelegramNotifier({ ...config, async fetchImpl(url) {
    tries++;
    throw new Error(`request to ${url} failed`);
  } });
  first.start();
  first.record(fill);
  first.record(fill);
  await first.close();
  assert.equal(tries, 1);
  assert.match(logs[0], /TELEGRAM_RETRY/);
  assert.doesNotMatch(logs.join('\n'), new RegExp(TOKEN));

  const delivered = [];
  const fakeTelegram = async (url, init) => {
    assert.equal(url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
    assert.equal(init.redirect, 'error');
    const data = JSON.parse(init.body);
    assert.equal(data.chat_id, CHAT);
    assert.match(data.text, /Entry: 47421 USDT/);
    delivered.push(data.text);
    return Response.json({ ok: true, result: { message_id: 50 } });
  };
  const second = makeTelegramNotifier({ ...config, fetchImpl: fakeTelegram });
  second.start();
  second.record(fill);
  await second.close();
  assert.equal(delivered.length, 1);

  const third = makeTelegramNotifier({ ...config, fetchImpl: fakeTelegram });
  third.start();
  third.record({ ...fill, protectionConfirmed: false });
  await third.close();
  assert.equal(delivered.length, 1);
});

test('Telegram stays optional and a partial config reports only its variable names', () => {
  const logs = [];
  const log = message => logs.push(message);
  assert.equal(makeTelegramNotifier({ env: {}, log }), null);
  assert.deepEqual(logs, []);
  assert.equal(makeTelegramNotifier({ env: { TELEGRAM_BOT_TOKEN: TOKEN }, log }), null);
  assert.match(logs[0], /TELEGRAM_CONFIG/);
  assert.doesNotMatch(logs[0], new RegExp(TOKEN));
});
