const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  next();
});

const PORT = process.env.PORT || 3001;
const UPSTREAM_URL =
  process.env.TX_API_URL ||
  'https://wtx.macminim6.online/v1/tx/lite-sessions?cp=R&cl=R&pf=web&at=b2dc5f233f8d3aedabeab53bc009adaf';

const BEARER_TOKEN =
  process.env.BETVIP_BEARER_TOKEN ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2RlIjowLCJtZXNzYWdlIjoiU3VjY2VzcyIsIm5pY2tOYW1lIjoia2ltbmV0ZGF5ZSIsImFjY2Vzc1Rva2VuIjoiYjJkYzVmMjMzZjhkM2FlZGFiZWFiNTNiYzAwOWFkYWYiLCJpc0xvZ2luIjp0cnVlLCJtb25leSI6MCwiaWQiOiI4MDk3NzE0IiwidXNlcm5hbWUiOiJraW1uZXR2YyIsImlhdCI6MTc5NTk0OTA0OSwiZXhwIjoxNzk1OTc3ODQ5fQ.3hSHJPOb0seQO4Bll6zwcWQdzOJcTXFbq3eNYBaaWVk';

const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || '';
const CF_NAMESPACE_ID = process.env.CF_NAMESPACE_ID || '';
const CF_API_TOKEN = process.env.CF_API_TOKEN || '';
const KV_KEY = process.env.KV_KEY_TX || 'betvip_tx_unlimited_history';
const USE_CF_KV = Boolean(CF_ACCOUNT_ID && CF_NAMESPACE_ID && CF_API_TOKEN);

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const LOCAL_FILE = path.join(DATA_DIR, 'history_tx.json');

const store = {
  logs: [],
  knownSessions: new Map(),
  lastLatestId: null,
  lastUpdated: null,
  dirty: false,
  flushTimer: null
};

async function readStorage() {
  if (USE_CF_KV) {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_NAMESPACE_ID}/values/${encodeURIComponent(KV_KEY)}`;
    const res = await fetch(endpoint, { headers: { Authorization: `Bearer ${CF_API_TOKEN}` } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`KV read failed (${res.status})`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  if (fs.existsSync(LOCAL_FILE)) {
    const raw = fs.readFileSync(LOCAL_FILE, 'utf8');
    return raw ? JSON.parse(raw) : null;
  }
  return null;
}

async function writeStorage(payload) {
  const serialized = JSON.stringify(payload);
  fs.writeFileSync(LOCAL_FILE, serialized, 'utf8');

  if (USE_CF_KV) {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_NAMESPACE_ID}/values/${encodeURIComponent(KV_KEY)}`;
    const res = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${CF_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: serialized
    });
    if (!res.ok) throw new Error(`KV write failed (${res.status}): ${await res.text()}`);
  }
}

function scheduleFlush() {
  store.dirty = true;
  if (store.flushTimer) return;

  store.flushTimer = setTimeout(async () => {
    store.flushTimer = null;
    if (!store.dirty) return;
    store.dirty = false;

    const snapshot = {
      logs: store.logs,
      sessions: Array.from(store.knownSessions.values()),
      lastLatestId: store.lastLatestId,
      lastUpdated: new Date().toISOString()
    };

    try {
      await writeStorage(snapshot);
    } catch (err) {
      console.error('[TX] Lỗi ghi KV:', err.message);
      store.dirty = true;
    }
  }, 2500);
}

async function initStore() {
  try {
    const saved = await readStorage();
    if (saved) {
      if (Array.isArray(saved.logs)) store.logs = saved.logs;
      if (Array.isArray(saved.sessions)) {
        for (const s of saved.sessions) store.knownSessions.set(s.id, s);
      }
      store.lastLatestId = saved.lastLatestId ?? null;
      store.lastUpdated = saved.lastUpdated ?? null;
    }
    console.log(`[TX] Đã tải ${store.logs.length} dự đoán, ${store.knownSessions.size} phiên.`);
  } catch (err) {
    console.error('[TX] Lỗi khởi tạo lịch sử:', err.message);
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

async function handleTX(req, res) {
  try {
    const response = await fetch(UPSTREAM_URL, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${BEARER_TOKEN}`
      },
      cache: 'no-store'
    });

    if (!response.ok) throw new Error(`Upstream TX HTTP ${response.status}`);

    const rawData = await response.json();
    const parsedBatch = parseSessions(rawData);
    if (!parsedBatch.length) throw new Error('Upstream TX trả về danh sách rỗng');

    let hasNewSession = false;
    for (const s of parsedBatch) {
      if (!store.knownSessions.has(s.id)) {
        store.knownSessions.set(s.id, s);
        hasNewSession = true;
      }
    }

    const allSessions = Array.from(store.knownSessions.values()).sort((a, b) => b.id - a.id);
    const latest = allSessions[0];

    let logChanged = false;
    for (const log of store.logs) {
      if (log.status === 'WAIT') {
        const actual = store.knownSessions.get(log.targetSessionId);
        if (actual) {
          log.actualText = `${actual.outcome.toUpperCase()} (${actual.d1}-${actual.d2}-${actual.d3}, ${actual.total}đ)`;
          log.status = log.prediction === actual.outcome ? 'WIN' : 'LOSE';
          logChanged = true;
        }
      }
    }

    const calc = evaluateFormula(latest, allSessions);

    if (calc.valid && latest.id !== store.lastLatestId) {
      store.lastLatestId = latest.id;
      const exists = store.logs.some((item) => item.targetSessionId === calc.nextId);
      if (!exists) {
        store.logs.unshift({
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
      store.lastUpdated = new Date().toISOString();
      scheduleFlush();
    }

    const win = store.logs.filter((x) => x.status === 'WIN').length;
    const lose = store.logs.filter((x) => x.status === 'LOSE').length;

    res.json({
      ok: true,
      game: 'BETVIP_TX',
      phien_tiep_theo: calc.nextId,
      du_doan: calc.valid ? calc.prediction : '',
      win,
      lose
    });
  } catch (err) {
    res.status(502).json({
      ok: false,
      game: 'BETVIP_TX',
      phien_tiep_theo: null,
      du_doan: '',
      win: store.logs.filter((x) => x.status === 'WIN').length,
      lose: store.logs.filter((x) => x.status === 'LOSE').length,
      error: err.message
    });
  }
}

app.get('/', handleTX);
app.get('/api/tx', handleTX);

initStore().then(() => {
  app.listen(PORT, () => {
    console.log(`[TX API] Đang chạy tại http://localhost:${PORT}`);
  });
});
