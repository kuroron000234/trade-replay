// ポートフォリオ（多銘柄・日足・資金調達率つき）のストラテジーとバックテスト
// データ: data/pf/panel.json.gz（Binance USDT 無期限先物の暗号資産、上場廃止込みのスナップショット）
//        ＋ スナップショット以降は Binance の公開 API（fapi）から取り足す
const DAY = 86400;
const FAPI = 'https://fapi.binance.com';
const BASE_FUND = 0.0003; // 資金調達率が無い日の仮定（0.01%/8h）

export const isPortfolio = (code) => /function\s+onDay\s*\(/.test(code || '');

export function compilePortfolio(code) {
  let r;
  try {
    // eslint-disable-next-line no-new-func
    r = new Function(`"use strict";\n${code}\n;return { name: typeof name !== 'undefined' ? name : '', inputs: typeof inputs !== 'undefined' ? inputs : {}, onDay: typeof onDay === 'function' ? onDay : null };`)();
  } catch (e) { throw new Error('コードの読み込みに失敗: ' + e.message); }
  if (!r.onDay) throw new Error('onDay(p, inputs) 関数がありません');
  const inputs = {};
  for (const [k, x] of Object.entries(r.inputs || {})) inputs[k] = typeof x === 'object' && x ? { label: x.label || k, value: x.value, step: x.step } : { label: k, value: x };
  return { name: r.name || '無題のポートフォリオ', inputs, onDay: r.onDay };
}

// ---------------- データ ----------------
let panelPromise = null;
export function loadPanel(onProgress) {
  return (panelPromise ||= (async () => {
    onProgress?.('スナップショットを読み込み中…');
    const res = await fetch('data/pf/panel.json.gz');
    if (!res.ok) throw new Error('data/pf/panel.json.gz を読めません (' + res.status + ')');
    const buf = new Uint8Array(await res.arrayBuffer());
    let text;
    if (buf[0] === 0x1f && buf[1] === 0x8b) text = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    else text = new TextDecoder().decode(buf);
    return buildPanel(JSON.parse(text));
  })().catch((e) => { panelPromise = null; throw e; }));
}

export function buildPanel(doc, extraDays = 0) {
  const n = doc.n + extraDays;
  const P = { d0: doc.d0, n, syms: [], idx: {}, snapEnd: doc.n - 1, doc };
  for (const x of doc.syms) {
    const c = new Float64Array(n).fill(NaN), v = new Float64Array(n).fill(NaN), f = new Float64Array(n).fill(NaN);
    for (let j = 0; j < x.c.length; j++) {
      const i = x.i0 + j;
      if (x.c[j] != null && x.c[j] > 0) { c[i] = x.c[j]; v[i] = (x.v[j] ?? 0) * 1000; f[i] = x.f[j] != null ? x.f[j] / 1e6 : BASE_FUND; }
    }
    P.idx[x.s] = P.syms.length;
    P.syms.push({ s: x.s, c, v, f, live: x.live });
  }
  finishPanel(P);
  return P;
}
function finishPanel(P) {
  for (const s of P.syms) {
    s.r = new Float64Array(P.n).fill(NaN);
    for (let i = 1; i < P.n; i++) if (s.c[i] > 0 && s.c[i - 1] > 0) s.r[i] = s.c[i] / s.c[i - 1] - 1;
    s.hist = new Int32Array(P.n); let k = 0;
    for (let i = 0; i < P.n; i++) { if (s.c[i] > 0) k++; s.hist[i] = k; }
    s.vc = {};
  }
  P.dates = Array.from({ length: P.n }, (_, i) => (P.d0 + i) * DAY);
  P.uni = {};
}

// スナップショット以降の日足と資金調達率を Binance から取り足す（直近の出来高上位だけ）
export async function extendPanel(P, onProgress, top = 70) {
  const today = Math.floor(Date.now() / 1000 / DAY);
  const lastDone = today - 1; // 確定している最後の日
  const have = P.d0 + P.n - 1;
  if (lastDone <= have) return { added: 0 };
  const add = lastDone - have;
  const end = P.n - 1;
  const cand = P.syms.filter((s) => s.live && s.c[end] > 0).map((s) => {
    let sum = 0; for (let i = Math.max(0, end - 29); i <= end; i++) sum += s.v[i] || 0; return { s, sum };
  }).sort((a, b) => b.sum - a.sum).slice(0, top).map((x) => x.s);
  const n2 = P.n + add;
  for (const s of P.syms) for (const k of ['c', 'v', 'f']) { const a = new Float64Array(n2).fill(NaN); a.set(s[k]); s[k] = a; }
  P.n = n2;
  const startMs = (have + 1) * DAY * 1000;
  let done = 0;
  const one = async (s) => {
    const k = await (await fetch(`${FAPI}/fapi/v1/klines?symbol=${s.s}&interval=1d&startTime=${startMs}&limit=1000`)).json();
    if (Array.isArray(k)) for (const r of k) { const d = Math.floor(r[0] / 1000 / DAY); if (d > lastDone) continue; const i = d - P.d0; s.c[i] = +r[4]; s.v[i] = +r[7]; s.f[i] = BASE_FUND; }
    const f = await (await fetch(`${FAPI}/fapi/v1/fundingRate?symbol=${s.s}&startTime=${startMs}&limit=1000`)).json();
    if (Array.isArray(f)) {
      const acc = {};
      for (const x of f) { const d = Math.floor((x.fundingTime - 1) / 1000 / DAY); if (d > lastDone) continue; acc[d] = (acc[d] || 0) + +x.fundingRate; }
      for (const [d, val] of Object.entries(acc)) { const i = d - P.d0; if (s.c[i] > 0) s.f[i] = val; }
    }
    onProgress?.(`最新データを取得中… ${++done}/${cand.length}`);
  };
  for (let i = 0; i < cand.length; i += 6) await Promise.all(cand.slice(i, i + 6).map((s) => one(s).catch(() => {})));
  finishPanel(P);
  return { added: add, symbols: cand.length };
}

// ---------------- 計算の道具 ----------------
function ewmVol(s, span) {
  if (s.vc[span]) return s.vc[span];
  const a = 2 / (span + 1), out = new Float64Array(s.r.length).fill(NaN);
  let S = 0, W = 0, cnt = 0;
  for (let i = 0; i < s.r.length; i++) {
    const r = s.r[i];
    if (Number.isFinite(r)) { S = (1 - a) * S + r * r; W = (1 - a) * W + 1; cnt++; }
    if (cnt >= Math.floor(span / 2) && W > 0) out[i] = Math.sqrt((S / W) * 365);
  }
  return (s.vc[span] = out);
}
function median(a) { const b = a.slice().sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; }
// 月初に「前日までの30日の出来高の中央値」上位 N 銘柄を選ぶ（minDays 日以上の履歴があるもの）
function universe(P, N, t, minDays) {
  const key = N + ':' + minDays;
  const cache = (P.uni[key] ||= {});
  const d = new Date(P.dates[t] * 1000), mk = d.getUTCFullYear() * 12 + d.getUTCMonth();
  if (!cache[mk]) {
    let t0 = t; while (t0 > 0 && new Date(P.dates[t0 - 1] * 1000).getUTCMonth() === d.getUTCMonth()) t0--;
    const cand = [];
    for (const s of P.syms) {
      if (!(s.c[t0] > 0) || s.hist[t0] < minDays) continue;
      const vals = []; for (let i = Math.max(0, t0 - 30); i < t0; i++) if (Number.isFinite(s.v[i])) vals.push(s.v[i]);
      if (vals.length < 20) continue;
      cand.push({ s: s.s, m: median(vals) });
    }
    cand.sort((a, b) => b.m - a.m);
    cache[mk] = cand.slice(0, N).map((x) => x.s);
  }
  return cache[mk].filter((sym) => P.syms[P.idx[sym]].c[t] > 0);
}

function makeApi(P, ctx) {
  const S = (sym) => { const i = P.idx[sym]; if (i == null) throw new Error('銘柄がありません: ' + sym); return P.syms[i]; };
  const t = () => ctx.t;
  const api = {
    get date() { return P.dates[ctx.t]; },
    get dayIndex() { return ctx.t; },
    get equity() { return ctx.eq; },
    get peak() { return ctx.peak; },
    get withdrawn() { return ctx.withdrawn; },
    get weights() { return { ...ctx.cur }; },
    state: ctx.state,
    has: (sym) => P.idx[sym] != null && P.syms[P.idx[sym]].c[t()] > 0,
    universe: (N, minDays = 90) => universe(P, N, t(), minDays),
    close: (sym, k = 0) => S(sym).c[t() - k],
    ret: (sym, k = 0) => S(sym).r[t() - k],
    change: (sym, L) => { const s = S(sym), a = s.c[t()], b = s.c[t() - L]; return a > 0 && b > 0 ? a / b - 1 : NaN; },
    volume: (sym, k = 0) => S(sym).v[t() - k],
    funding: (sym, k = 0) => S(sym).f[t() - k],
    fundingAvg: (sym, L) => {
      const s = S(sym); let sum = 0, n = 0;
      for (let k = 0; k < L; k++) { const x = s.f[t() - k]; if (Number.isFinite(x)) { sum += x; n++; } }
      return n >= Math.max(1, Math.floor(L / 2)) ? sum / n : NaN;
    },
    vol: (sym, span = 30, floor = 0) => { const v = ewmVol(S(sym), span)[t()]; return Number.isFinite(v) ? Math.max(v, floor) : NaN; },
    trend: (sym, looks = [20, 40, 80, 160]) => { let x = 0; for (const L of looks) { const c = api.change(sym, L); if (Number.isFinite(c)) x += Math.sign(c); } return x / looks.length; },
    rankPct(obj) { // { sym: 値 } → { sym: 0〜1 の順位（同値は平均）}
      const ks = Object.keys(obj).filter((k) => Number.isFinite(obj[k])).sort((a, b) => obj[a] - obj[b]);
      const out = {}; let i = 0;
      while (i < ks.length) { let j = i; while (j + 1 < ks.length && obj[ks[j + 1]] === obj[ks[i]]) j++; const r = ((i + j) / 2 + 1) / ks.length; for (let q = i; q <= j; q++) out[ks[q]] = r; i = j + 1; }
      return out;
    },
    // 今の重みを過去 win 日に当てはめたときの年率の値動き
    bookVol(w, win = 60) {
      const syms = Object.keys(w).filter((k) => w[k]); if (!syms.length || t() < win) return NaN;
      const h = new Float64Array(win);
      for (const sym of syms) { const r = S(sym).r, x = w[sym]; for (let q = 0; q < win; q++) { const v = r[t() - win + 1 + q]; if (Number.isFinite(v)) h[q] += x * v; } }
      let m = 0; for (const v of h) m += v; m /= win; let s2 = 0; for (const v of h) s2 += (v - m) ** 2;
      return Math.sqrt(s2 / (win - 1)) * Math.sqrt(365);
    },
    scaleToVol(w, target, { win = 60, grossCap = Infinity, wCap = Infinity } = {}) {
      const sd = api.bookVol(w, win); if (!(sd > 0)) return {};
      const out = {}; let g = 0;
      for (const k in w) { out[k] = (w[k] * target) / sd; g += Math.abs(out[k]); }
      const m = g > grossCap ? grossCap / g : 1;
      for (const k in out) out[k] = Math.max(-wCap, Math.min(wCap, out[k] * m));
      return out;
    },
    target(sym, w) { if (Number.isFinite(w)) ctx.tgt[sym] = w; },
    targets(obj) { ctx.tgt = {}; for (const k in obj) api.target(k, obj[k]); },
    withdraw(amount) { const a = Math.max(0, Math.min(amount, ctx.eq)); ctx.eq -= a; ctx.withdrawn += a; ctx.peak = Math.max(ctx.eq, ctx.peak - a); ctx.events.push({ t: ctx.t, msg: `${a.toFixed(0)} を引き出し` }); },
    log(msg) { ctx.logs.push({ t: ctx.t, msg: String(msg) }); },
  };
  return api;
}

// ---------------- バックテスト ----------------
// 日 t の終値で目標の重み（口座に対する想定元本の割合、ショートは負）を決め、t+1 の値動きと資金調達率を受ける
export function runPortfolio(P, compiled, inputs, { start = '2020-01-01', end = null, cost = 0.0008, buffer = 0.02, capital = 1000 } = {}) {
  const t0 = Math.max(1, Math.round(Date.parse(start + 'T00:00:00Z') / 1000 / DAY) - P.d0);
  const t1 = end ? Math.min(P.n - 1, Math.round(Date.parse(end + 'T00:00:00Z') / 1000 / DAY) - P.d0) : P.n - 1;
  const ctx = { t: 0, eq: capital, peak: capital, withdrawn: 0, cur: {}, tgt: {}, state: {}, logs: [], events: [] };
  const api = makeApi(P, ctx);
  const out = { dates: [], eq: [], total: [], held: [], btc: [], orders: [], traded: [], fees: 0, funding: 0, turnover: 0, logs: ctx.logs, events: ctx.events, error: null, capital };
  const btc = P.syms[P.idx.BTCUSDT];
  let bEq = capital;
  // 前の日までは計算だけ（ウォームアップ）: onDay は呼ばずに状態なし
  for (let t = t0; t <= t1; t++) {
    ctx.t = t;
    // 1) 前日の終値から持っていたポジションの損益
    let g = 0, fc = 0;
    for (const sym in ctx.cur) {
      const s = P.syms[P.idx[sym]], w = ctx.cur[sym];
      const r = Number.isFinite(s.r[t]) ? s.r[t] : 0, f = Number.isFinite(s.f[t]) ? s.f[t] : 0;
      g += w * r; fc += w * f;
    }
    const day = g - fc;
    out.funding -= fc * ctx.eq;
    const eqNew = ctx.eq * (1 + day);
    if (eqNew <= 0) { ctx.eq = 0; out.error = `${new Date(P.dates[t] * 1000).toISOString().slice(0, 10)} に口座が 0 になりました（清算）`; pushDay(t); break; }
    for (const sym in ctx.cur) { const s = P.syms[P.idx[sym]]; const r = Number.isFinite(s.r[t]) ? s.r[t] : 0; ctx.cur[sym] = (ctx.cur[sym] * (1 + r)) / (1 + day); }
    ctx.eq = eqNew; ctx.peak = Math.max(ctx.peak, ctx.eq);
    // 2) 終値で目標を決める
    ctx.tgt = {};
    try { compiled.onDay(api, inputs); } catch (e) { out.error = `${new Date(P.dates[t] * 1000).toISOString().slice(0, 10)}: ${e.message}`; pushDay(t); break; }
    // 3) 売買（目標との差が buffer 未満なら据え置き、0 にするのは必ず）
    let traded = 0, nOrd = 0;
    const keys = new Set([...Object.keys(ctx.cur), ...Object.keys(ctx.tgt)]);
    for (const sym of keys) {
      const s = P.syms[P.idx[sym]];
      const tw = ctx.tgt[sym] || 0, cw = ctx.cur[sym] || 0, d = tw - cw;
      if (!(s.c[t] > 0)) { if (!(s.c[t + 1] > 0) && cw) { traded += Math.abs(cw); delete ctx.cur[sym]; } continue; } // 取引できない日（上場廃止は最後の値で決済）
      if (Math.abs(d) < buffer && !(tw === 0 && cw !== 0)) continue;
      traded += Math.abs(d); nOrd++;
      if (tw === 0) delete ctx.cur[sym]; else ctx.cur[sym] = tw;
    }
    const fee = traded * cost * ctx.eq;
    ctx.eq -= fee; out.fees += fee; out.turnover += traded;
    out.orders.push(nOrd); out.traded.push(traded * (ctx.eq + fee));
    pushDay(t);
  }
  function pushDay(t) {
    if (btc && t > t0 && Number.isFinite(btc.r[t])) bEq *= 1 + btc.r[t];
    out.dates.push(P.dates[t]); out.eq.push(ctx.eq); out.total.push(ctx.eq + ctx.withdrawn); out.btc.push(bEq);
    const h = {}; for (const k in ctx.cur) if (Math.abs(ctx.cur[k]) > 1e-4) h[k] = Math.round(ctx.cur[k] * 1e4) / 1e4;
    out.held.push(h);
  }
  out.stats = perf(out.total, out.dates); out.btcStats = perf(out.btc, out.dates);
  return out;
}

export function perf(eq, dates) {
  const r = []; for (let i = 1; i < eq.length; i++) r.push(eq[i - 1] > 0 ? eq[i] / eq[i - 1] - 1 : 0);
  if (r.length < 2) return null;
  const m = r.reduce((a, b) => a + b, 0) / r.length, sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  let pk = eq[0], mdd = 0; for (const v of eq) { pk = Math.max(pk, v); mdd = Math.min(mdd, v / pk - 1); }
  const yrs = r.length / 365, final = eq[eq.length - 1] / eq[0];
  const years = {}; let y0 = null, e0 = eq[0];
  for (let i = 0; i < eq.length; i++) { const y = new Date(dates[i] * 1000).getUTCFullYear(); if (y !== y0) { if (y0 != null) years[y0] = eq[i - 1] / e0 - 1; y0 = y; e0 = i ? eq[i - 1] : eq[0]; } }
  years[y0] = eq[eq.length - 1] / e0 - 1;
  return { cagr: final > 0 ? final ** (1 / yrs) - 1 : -1, vol: sd * Math.sqrt(365), sharpe: sd > 0 ? (m / sd) * Math.sqrt(365) : 0, mdd, final, years };
}

// ---------------- プリセット ----------------
const FT = `const name = 'FADE×TREND';
// Claude の暗号資産戦略。① 資金調達率の逆張り ＋ ② BTC トレンド を同じリスクで持ち、全体を倍率で拡大する。
// 倍率 1.6 = 攻め設定（年率50%の値動き）、4.2 = 4倍狙い。
// 利益が出たら一部を元本に足し（雪だるま）、残りを引き出して確定する（引き出した分は二度と賭けない）。
const inputs = {
  mult:    { label: '倍率（攻め 1.6 / 4倍級 4.2）', value: 1.6, step: 0.1 },
  harvestAt:{ label: '利益の分配: 元本より何%増えたら（0=しない）', value: 100, step: 10 },
  reinvest:{ label: '利益のうち元本に足す%（残りは利確）', value: 50, step: 10 },
  stopAt:  { label: '撤退: 元本の何%まで減ったら（0=しない）', value: 0, step: 10 },
  ddCtrl:  { label: '高値から−25%でリスク半分（1/0）', value: 1 },
  half:    { label: 'BTC 下降時のショートの大きさ', value: 0.5, step: 0.1 },
  grossCap:{ label: '合計レバレッジ上限', value: 4.5, step: 0.5 },
};
const NS = [15, 20, 30], LS = [3, 7, 14];

function onDay(p, inp) {
  const st = p.state;
  // ---- 利益の分配: 元本より harvestAt% 増えたら、利益の reinvest% を元本に足し（雪だるま）、残りを引き出す（利確・戻さない）----
  if (st.basis == null) st.basis = p.equity;
  if (st.out) return;                                   // 撤退後は何もしない
  if (inp.harvestAt > 0 && p.equity >= st.basis * (1 + inp.harvestAt / 100)) {
    const profit = p.equity - st.basis, take = profit * (1 - inp.reinvest / 100);
    if (take > 0) p.withdraw(take);
    p.log('利益 ' + profit.toFixed(0) + ': ' + take.toFixed(0) + ' を利確、' + (profit - take).toFixed(0) + ' を元本へ（元本 ' + p.equity.toFixed(0) + '）');
    st.basis = p.equity;
  }
  if (inp.stopAt > 0 && p.equity <= st.basis * inp.stopAt / 100) { st.out = true; p.log('元本 ' + st.basis.toFixed(0) + ' の' + inp.stopAt + '%まで減ったので撤退'); return; }
  // ---- ① 資金調達率の逆張り: 高いほどショート、低いほどロング（順位に比例、9通りの平均）----
  const sD = {}; let combos = 0;
  for (const N of NS) {
    const mem = p.universe(N);
    for (const L of LS) {
      const f = {}; for (const s of mem) f[s] = p.fundingAvg(s, L);
      const rk = p.rankPct(f), ks = Object.keys(rk); if (!ks.length) continue;
      const mean = ks.reduce((a, k) => a + rk[k], 0) / ks.length;
      let tot = 0; for (const k of ks) tot += Math.abs(rk[k] - mean);
      for (const k of ks) sD[k] = (sD[k] || 0) - (rk[k] - mean) / (tot || 1) * ks.length / 2;
      combos++;
    }
  }
  const rawD = {}; for (const k in sD) rawD[k] = sD[k] / combos / p.vol(k, 30, 0.3);
  const WD = p.scaleToVol(rawD, 0.5, { grossCap: 6, wCap: 2 });
  // ---- ② BTC トレンド: 20/40/80/160日、下降時は半分でショート ----
  const sig = p.trend('BTCUSDT');
  const wA = (sig > 0 ? sig : sig * inp.half) * 0.5 / p.vol('BTCUSDT', 30, 0.2);
  // ---- 合計と倍率 ----
  let m = inp.mult;
  if (inp.ddCtrl && p.equity < p.peak * 0.75) m *= 0.5;
  const w = {};
  for (const k in WD) w[k] = 0.5 * WD[k] * m;
  w.BTCUSDT = (w.BTCUSDT || 0) + 0.5 * wA * m;
  let g = 0; for (const k in w) g += Math.abs(w[k]);
  const cap = inp.grossCap;
  const k2 = g > cap ? cap / g : 1;
  for (const k in w) p.target(k, w[k] * k2);
}
`;
export const PF_PRESETS = [
  { id: 'fadetrend', code: FT.replace("const name = 'FADE×TREND';", "const name = 'FADE×TREND 攻め設定';") },
  { id: 'fadetrend-moon', code: FT.replace("const name = 'FADE×TREND';", "const name = 'FADE×TREND 4倍級';").replace("value: 1.6, step: 0.1 }", "value: 4.2, step: 0.1 }").replace("減ったら（0=しない）', value: 0", "減ったら（0=しない）', value: 30").replace("合計レバレッジ上限', value: 4.5", "合計レバレッジ上限', value: 11.25").replace("（1/0）', value: 1 },\n  half", "（1/0）', value: 0 },\n  half") },
  { id: 'btctrend', code: `const name = 'BTC トレンド（多銘柄の書き方の例）';
// BTC と ETH を 20/40/80/160 日のトレンドで売買する簡単な例。
const inputs = { tv: { label: '目標の値動き（年率%）', value: 50, step: 5 } };
function onDay(p, inp) {
  for (const s of ['BTCUSDT', 'ETHUSDT']) {
    if (!p.has(s)) continue;
    const sig = p.trend(s);
    p.target(s, sig * (inp.tv / 100) / p.vol(s, 30, 0.2) / 2);
  }
}
` }];

export const PF_HELP = `// ポートフォリオ・ストラテジー（多銘柄・日足）の書き方
// 毎日 UTC 0:00（日本時間 9:00）の終値ごとに onDay が呼ばれる。目標の重み（口座に対する想定元本の割合、ショートは負）を出す。
const name = '名前';
const inputs = { x: { label: '入力', value: 1 } };
function onDay(p, inp) {
  // p.universe(N)        その月の出来高上位 N 銘柄（例 'BTCUSDT'）。月初に入れ替え
  // p.close(s, k)  p.ret(s, k)  p.change(s, L)  p.volume(s, k)  （k 日前、L 日間の変化率）
  // p.funding(s, k)      その日の資金調達率の合計（プラスはロングが払う）  p.fundingAvg(s, L)
  // p.vol(s, span, 下限)  年率の値動き（指数平滑）   p.trend(s, [20,40,80,160])  −1〜+1
  // p.rankPct({s: 値})    0〜1 の順位   p.scaleToVol(重み, 0.5)  まとめて年率 50% の値動きに
  // p.target(s, w)       目標の重み（呼ばなかった銘柄は 0 = 決済）
  // p.equity  p.peak  p.state（日をまたいで残る入れ物）  p.withdraw(額)  p.log('メモ')
}`;
