import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatFill, makeTelegramNotifier } from '../src/telegram.mjs';

const ID = 'bingx-abcdef0123456789abcdef0123456789';
const TOKEN = '123456:abcdefghijklmnopqrstuvwxyzABC123';
const CHAT = '-1001001001001';
const DISCLAIMER = '⚠️ Từ chối trách nhiệm\n'
  + 'Thông báo do bot tạo và chỉ dùng để tham khảo. Giao dịch có thể gây thua lỗ. '
  + 'Bạn tự quyết định và chịu trách nhiệm về giao dịch của mình.';
const fill = { id: `account:${ID}`, clientId: ID, symbol: 'BTC-USDT', side: 'LONG', mode: 'LIVE',
  entry: '47421.000', stop: '47280.0', target: '47650.0', quantity: '0.0020', protectionConfirmed: true,
  aiReason: 'Nhịp hồi giữ vùng M15 và giá xác nhận trên M1.' };

test('formats actual market fills with the AI entry reason and disclaimer', () => {
  const long = formatFill(fill);
  assert.match(long, /^🟢 LONG Market  #BTC\n\n👉 Entry: 47421 USDT/);
  assert.match(long, /👉 Stoploss: 47280 USDT\n\n👉 TP: 47650 USDT/);
  assert.ok(long.endsWith(`📝 Lý do: ${fill.aiReason}\n\n${DISCLAIMER}`));
  assert.doesNotMatch(long, /Đã khớp|BingX LIVE|Mã lệnh|đối soát/);
  const short = formatFill({ ...fill, side: 'SHORT', mode: 'VST', aiReason: undefined });
  assert.match(short, /^🔴 SHORT Market  #BTC\n/);
  assert.ok(short.endsWith(`📝 Lý do: Lệnh BingX VST chưa có lý do AI được lưu.\n\n${DISCLAIMER}`));
  assert.match(formatFill({ ...fill, symbol: 'NCCOGOLD2USD-USDT' }), /^🟢 LONG Market  #GOLD\n/);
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
    assert.equal(data.text, formatFill(fill));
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

test('upgrades a queued legacy fill when only its old text was saved', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-notifier-legacy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'live.json');
  const destination = createHash('sha256').update(`123456:${CHAT}`).digest('hex').slice(0, 20);
  const legacy = `🔴 SHORT Market  #NCCOGOLD2USD\n\n👉 Entry: 100 USDT\n\n👉 Stoploss: 101 USDT\n\n👉 TP: 98 USDT\n\n📌 Đã khớp 0.002 · BingX LIVE\n⚠️ SL/TP gửi kèm · BingX đang được đối soát\nMã lệnh ${ID}`;
  writeFileSync(`${statePath}.telegram-${destination}.json`, JSON.stringify({ pending: [{ id: ID, text: legacy }], sent: [] }));
  const messages = [];
  const notifier = makeTelegramNotifier({ env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT }, statePath,
    log() {}, async fetchImpl(_url, init) {
      messages.push(JSON.parse(init.body).text);
      return Response.json({ ok: true });
    } });
  notifier.start();
  await notifier.close();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^🔴 SHORT Market  #GOLD\n/);
  assert.ok(messages[0].endsWith(`TP: 98 USDT\n\n📝 Lý do: Lệnh này chưa có lý do AI được lưu.\n\n${DISCLAIMER}`));
  assert.doesNotMatch(messages[0], /Đã khớp|đối soát|Mã lệnh/);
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
