import { createHash } from 'node:crypto';
import { StateFile } from './state.mjs';

const RETRY_MS = 10_000;
const SEND_TIMEOUT_MS = 5_000;
const RECENT_LIMIT = 128;
const DISCLAIMER_FOOTER = '\n\n⚠️ Từ chối trách nhiệm\n'
  + 'Thông báo do bot tạo và chỉ dùng để tham khảo. Giao dịch có thể gây thua lỗ. '
  + 'Bạn tự quyết định và chịu trách nhiệm về giao dịch của mình.';

function reasonLine(mode, aiReason) {
  const reason = aiReason || (mode === 'VST' ? 'Lệnh BingX VST chưa có lý do AI được lưu.' : 'Lệnh này chưa có lý do AI được lưu.');
  return `📝 Lý do: ${reason}`;
}

function displayTicker(base) {
  return base === 'NCCOGOLD2USD' ? 'GOLD' : base;
}

function updatePendingText(text) {
  const renamed = text.replace(/^((?:🟢 LONG|🔴 SHORT) Market  #)([A-Z0-9]{1,30})(?=\n)/,
    (_header, prefix, base) => prefix + displayTicker(base));
  if (renamed.endsWith(DISCLAIMER_FOOTER)) return renamed;
  const message = renamed.replace(/\n\n📌 Đã khớp [^\n]* · BingX (LIVE|VST)\n[^\n]*\nMã lệnh bingx-[a-f0-9]{32}$/,
    (_suffix, mode) => `\n\n${reasonLine(mode)}`);
  return message + DISCLAIMER_FOOTER;
}

function decimal(value) {
  const text = String(value);
  if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(Number(text)) || Number(text) <= 0) {
    throw new Error('Dữ liệu khớp lệnh chưa có giá hoặc khối lượng hợp lệ.');
  }
  return text.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}

export function formatFill(fill) {
  const { symbol, side, mode, clientId, aiReason } = fill;
  if (!/^[A-Z0-9]{1,30}-USDT$/.test(symbol) || !['LONG', 'SHORT'].includes(side)
      || !['LIVE', 'VST'].includes(mode) || !/^bingx-[a-f0-9]{32}$/.test(clientId)) {
    throw new Error('Thông tin lệnh khớp không hợp lệ.');
  }
  const ticker = displayTicker(symbol.slice(0, -5));
  const entry = decimal(fill.entry);
  const stop = decimal(fill.stop);
  const target = decimal(fill.target);
  return [
    `${side === 'LONG' ? '🟢' : '🔴'} ${side} Market  #${ticker}`,
    '', `👉 Entry: ${entry} USDT`, '', `👉 Stoploss: ${stop} USDT`, '', `👉 TP: ${target} USDT`, '',
    reasonLine(mode, aiReason),
  ].join('\n') + DISCLAIMER_FOOTER;
}

export function makeTelegramNotifier({ env, statePath, log, fetchImpl = globalThis.fetch }) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!token && !chatId) return null;
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token ?? '') || !/^-?[1-9]\d{0,15}$/.test(chatId ?? '')
      || !Number.isSafeInteger(Number(chatId))) {
    log('[TELEGRAM_CONFIG] Kiểm tra TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID. Bot giao dịch sẽ tiếp tục chạy.');
    return null;
  }

  const destination = createHash('sha256').update(`${token.split(':')[0]}:${chatId}`).digest('hex').slice(0, 20);
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  let store, state;
  const closeStore = () => {
    try { store?.close(); } catch { log('[TELEGRAM_STATE] Không đóng được tệp hàng đợi Telegram.'); }
  };
  try {
    store = new StateFile(`${statePath}.telegram-${destination}.json`);
    state = store.read() ?? { pending: [], sent: [] };
    if (!Array.isArray(state.pending) || !Array.isArray(state.sent)
        || !state.pending.every(item => item && typeof item.id === 'string' && typeof item.text === 'string' && item.text.length <= 4096)
        || !state.sent.every(id => typeof id === 'string')) throw new Error('Invalid Telegram outbox');
  } catch {
    closeStore();
    log('[TELEGRAM_STATE] Không mở được hàng đợi Telegram. Bot giao dịch sẽ tiếp tục chạy.');
    return null;
  }

  let started = false;
  let closed = false;
  let active;
  let timer;
  const save = next => {
    store.write(next);
    state = next;
  };

  async function deliver() {
    while (!closed && state.pending.length) {
      const { id, text } = state.pending[0];
      let loggedError = 'Không kết nối được Telegram.';
      let delay = RETRY_MS;
      try {
        const response = await fetchImpl(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: updatePendingText(text) }),
        });
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.ok !== true) {
          const code = response.ok ? body?.error_code : response.status;
          if (Number.isInteger(code)) loggedError = `Telegram trả mã ${code}.`;
          const retrySeconds = Number(body?.parameters?.retry_after ?? response.headers.get('Retry-After'));
          if (code === 429 && Number.isFinite(retrySeconds)) delay = Math.max(delay, retrySeconds * 1_000);
          if ([400, 401, 403, 404].includes(code)) delay = 60_000;
          throw new Error('Telegram sendMessage failed');
        }
        loggedError = 'Không lưu được xác nhận gửi Telegram.';
        save({ pending: state.pending.slice(1), sent: [...state.sent, id].slice(-RECENT_LIMIT) });
      } catch {
        log(`[TELEGRAM_RETRY] ${loggedError} Tin khớp lệnh được giữ để gửi lại.`);
        if (!closed) {
          timer = setTimeout(() => { timer = undefined; kick(); }, delay);
          timer.unref();
        }
        return;
      }
    }
  }

  function kick() {
    if (started && !closed && !active && !timer && state.pending.length) {
      active = deliver().finally(() => { active = undefined; kick(); });
    }
  }

  return {
    start() { started = true; kick(); },
    record(fill) {
      if (closed || state.sent.includes(fill.id) || state.pending.some(item => item.id === fill.id)) return;
      try {
        save({ ...state, pending: [...state.pending, { id: fill.id, text: formatFill(fill) }] });
        kick();
      } catch {
        log('[TELEGRAM_QUEUE] Không ghi được thông báo khớp lệnh vào hàng đợi.');
      }
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      try { await active; } finally { closeStore(); }
    },
  };
}
