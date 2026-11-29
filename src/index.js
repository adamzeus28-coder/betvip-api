const UPSTREAM_URL =
  'https://wtx.macminim6.online/v1/tx/lite-sessions?cp=R&cl=R&pf=web&at=b2dc5f233f8d3aedabeab53bc009adaf';

const BEARER_TOKEN =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2RlIjowLCJtZXNzYWdlIjoiU3VjY2VzcyIsIm5pY2tOYW1lIjoia2ltbmV0ZGF5ZSIsImFjY2Vzc1Rva2VuIjoiYjJkYzVmMjMzZjhkM2FlZGFiZWFiNTNiYzAwOWFkYWYiLCJpc0xvZ2luIjp0cnVlLCJtb25leSI6MCwiaWQiOiI4MDk3NzE0IiwidXNlcm5hbWUiOiJraW1uZXR2YyIsImlhdCI6MTc5NTk0OTA0OSwiZXhwIjoxNzk1OTc3ODQ5fQ.3hSHJPOb0seQO4Bll6zwcWQdzOJcTXFbq3eNYBaaWVk';

const KV_KEY = 'betvip_tx_unlimited_history';

// Cache trong bộ nhớ isolate của Worker để tránh đọc KV mỗi request
const memStore = {
  loaded: false,
  logs: [],
  knownSessions: new Map(),
  lastLatestId: null,
  lastUpdated: null,
  dirty: false,
  flushing: false
};

async function loadFromKV(env) {
  if (memStore.loaded) return;
  memStore.loaded = true;

  if (!env?.KV_TX) return;
  const saved = await env.KV_TX.get(KV_KEY, { type: 'json' });
  if (saved) {
    if (Array.isArray(saved.logs)) memStore.logs = saved.logs;
    if (Array.isArray(saved.sessions)) {
      for (const s of saved.sessions) {
        memStore.knownSessions.set(s.id, s);
      }
    }
    memStore.lastLatestId = saved.lastLatestId ?? null;
    memStore.lastUpdated = saved.lastUpdated ?? null;
  }
}

async function flushToKV(env) {
  if (!env?.KV_TX || !memStore.dirty || memStore.flushing) return;
  memStore.flushing = true;
  memStore.dirty = false;

  const snapshot = {
    logs: memStore.logs,
    sessions: Array.from(memStore.knownSessions.values()),
    lastLatestId: memStore.lastLatestId,
    lastUpdated: new Date().toISOString()
  };

  try {
    await env.KV_TX.put(KV_KEY, JSON.stringify(snapshot));
  } catch (err) {
    memStore.dirty = true;
  } finally {
    memStore.flushing = false;
  }
}

// --- THUẬT TOÁN GỐC GIỮ NGUYÊN ---
function parseSessions(rawData) {
  const list = Array.isArray(rawData)
    ? rawData
    : rawData?.data || rawData?.list || (rawData?.phien ? [rawData] : []);

  return list
    .map((item) => {
      const id = Number(item.phien ?? item.id ?? item.session);
      const dicesArr = Array.isArray(item.dices) ? item.dices : null;
      const d1 = Number(item.xuc_xac1 ?? item.xuc_xac_1 ?? item.dice1 ?? (dicesArr ? dicesArr[0] : NaN));
      const d2 = Number(item.xuc_xac2 ?? item.xuc_xac_2 ?? item.dice2 ?? (dicesArr ? dicesArr[1] : NaN));
      const d3 = Number(item.xuc_xac3 ?? item.xuc_xac_3 ?? item.dice3 ?? (dicesArr ? dicesArr[2] : NaN));
      const dice = [d1, d2, d3];
      const total =
        item.point !== undefined
          ? Number(item.point)
          : item.tong !== undefined
            ? Number(item.tong)
            : d1 + d2 + d3;

      let outcome = total >= 11 ? 'Tài' : 'Xỉu';
      const rawOutcome = item.resultTruyenThong ?? item.ket_qua;
      if (typeof rawOutcome === 'string') {
        const kq = rawOutcome.trim().toLowerCase();
        if (kq === 'tài' || kq === 'tai') outcome = 'Tài';
        else if (kq === 'xỉu' || kq === 'xiu') outcome = 'Xỉu';
      }

      return {
        id,
        d1,
        d2,
        d3,
        dice,
        maxDice: Math.max(d1, d2, d3),
        total,
        outcome
      };
    })
    .filter((s) => !Number.isNaN(s.id) && s.dice.every((d) => !Number.isNaN(d)));
}

function invertOutcome(outcome) {
  return outcome === 'Tài' ? 'Xỉu' : 'Tài';
}

function evaluateFormula(latest, sessions) {
  const id10 = latest.id - 10;
  const id9 = latest.id - 9;
  const nextId = latest.id + 1;

  const s10 = sessions.find((s) => s.id === id10);
  const s9 = sessions.find((s) => s.id === id9);

  if (!s10 || !s9) {
    return { valid: false, nextId };
  }

  const str10 = String(s10.id);
  const last10 = Number(str10[str10.length - 1]);
  const max10 = s10.maxDice;
  const isEven10 = (last10 + max10) % 2 === 0;

  const result9 = s9.outcome;

  const strNext = String(nextId);
  const firstNext = Number(strNext[0]);
  const lastNext = Number(strNext[strNext.length - 1]);
  const maxLatest = latest.maxDice;
  const isEvenNext = (firstNext + lastNext + maxLatest) % 2 === 0;

  if (max10 === maxLatest) {
    return { valid: true, nextId, prediction: result9 };
  }

  if (isEven10 === isEvenNext) {
    return { valid: true, nextId, prediction: result9 };
  }

  return { valid: true, nextId, prediction: invertOutcome(result9) };
}
// --- HẾT THUẬT TOÁN GỐC ---

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Origin, X-Requested-With, Content-Type, Accept, Authorization',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    try {
      await loadFromKV(env);

      const url = env?.TX_API_URL || UPSTREAM_URL;
      const token = env?.BETVIP_BEARER_TOKEN || BEARER_TOKEN;

      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        cache: 'no-store'
      });

      if (!response.ok) {
        throw new Error(`Upstream TX HTTP ${response.status}`);
      }

      const rawData = await response.json();
      const parsedBatch = parseSessions(rawData);
      if (!parsedBatch.length) {
        throw new Error('Upstream TX trả về danh sách rỗng');
      }

      let hasNewSession = false;
      for (const s of parsedBatch) {
        if (!memStore.knownSessions.has(s.id)) {
          memStore.knownSessions.set(s.id, s);
          hasNewSession = true;
        }
      }

      const allSessions = Array.from(memStore.knownSessions.values()).sort((a, b) => b.id - a.id);
      const latest = allSessions[0];

      let logChanged = false;
      for (const log of memStore.logs) {
        if (log.status === 'WAIT') {
          const actual = memStore.knownSessions.get(log.targetSessionId);
          if (actual) {
            log.actualText = `${actual.outcome.toUpperCase()} (${actual.d1}-${actual.d2}-${actual.d3}, ${actual.total}đ)`;
            log.status = log.prediction === actual.outcome ? 'WIN' : 'LOSE';
            logChanged = true;
          }
        }
      }

      const calc = evaluateFormula(latest, allSessions);

      if (calc.valid && latest.id !== memStore.lastLatestId) {
        memStore.lastLatestId = latest.id;
        const exists = memStore.logs.some((item) => item.targetSessionId === calc.nextId);
        if (!exists) {
          memStore.logs.unshift({
            targetSessionId: calc.nextId,
            prediction: calc.prediction,
            actualText: 'Đang chờ...',
            status: 'WAIT',
            createdAt: new Date().toISOString()
          });
          logChanged = true;
        }
      }

      if (hasNewSession || logChanged) {
        memStore.lastUpdated = new Date().toISOString();
        memStore.dirty = true;
        ctx.waitUntil(flushToKV(env));
      }

      const win = memStore.logs.filter((x) => x.status === 'WIN').length;
      const lose = memStore.logs.filter((x) => x.status === 'LOSE').length;

      return new Response(
        JSON.stringify({
          ok: true,
          game: 'BETVIP_TX',
          phien_tiep_theo: calc.nextId,
          du_doan: calc.valid ? calc.prediction : '',
          win,
          lose
        }),
        { status: 200, headers: corsHeaders() }
      );
    } catch (err) {
      const win = memStore.logs.filter((x) => x.status === 'WIN').length;
      const lose = memStore.logs.filter((x) => x.status === 'LOSE').length;

      return new Response(
        JSON.stringify({
          ok: false,
          game: 'BETVIP_TX',
          phien_tiep_theo: null,
          du_doan: '',
          win,
          lose,
          error: err.message
        }),
        { status: 502, headers: corsHeaders() }
      );
    }
  }
};
