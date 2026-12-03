// チャートに描いたもの（線・図形）と表示中のインジケーターを、AI が読める形にする
import { fmtNum, fmtTime } from './util.js';
import { fmtISO } from './journal.js';
import { TOOLS, FIB } from './drawings.js';

const NAME = Object.fromEntries(TOOLS.map((t) => [t.id, t.label]));

function atr(bars, len = 14) {
  const n = bars.length;
  if (n < 2) return null;
  let s = 0, k = 0;
  for (let i = Math.max(1, n - len); i < n; i++) {
    const b = bars[i], p = bars[i - 1].c;
    s += Math.max(b.h - b.l, Math.abs(b.h - p), Math.abs(b.l - p)); k++;
  }
  return k ? s / k : null;
}

// 今の状況（現在時刻・現在値・確定足）
function now(app) {
  const r = app.replay;
  const bars = app.inReplay() ? r.closedBars() : r.bars;
  const last = bars[bars.length - 1];
  return { bars, T: app.inReplay() ? r.T : last?.t, price: app.inReplay() ? r.lastPrice : last?.c, atr: atr(bars) };
}

const side = (price, level, dig) => (price > level ? '上' : price < level ? '下' : '同じ') + (price !== level ? `（${fmtNum(Math.abs(price - level), dig)} 離れている）` : '');

// 1 本の描画 → { 機械向けの値, 日本語の説明 }
function describe(d, cv, ctx, sym) {
  const dig = sym.digits;
  const P = (p) => +p.toFixed(dig + 1);
  const pt = (q) => ({ time: fmtISO(q.t), unix: q.t, price: P(q.p) });
  const o = { type: d.type, name: NAME[d.type] || d.type, color: d.color, points: d.pts.map(pt) };
  let text = '';
  const { price, T, bars } = ctx;
  const atrTol = ctx.atr ? ctx.atr * 0.15 : 0;
  switch (d.type) {
    case 'trend': case 'ray': {
      let [a, b] = d.pts;
      if (b.t < a.t) [a, b] = [b, a];
      const la = cv.timeToLogical(a.t), lb = cv.timeToLogical(b.t), lt = cv.timeToLogical(T);
      const dl = lb - la;
      const perBar = dl ? (b.p - a.p) / dl : 0;
      const at = (l) => a.p + perBar * (l - la);
      o.points = [pt(a), pt(b)];
      o.direction = perBar > 0 ? 'up' : perBar < 0 ? 'down' : 'flat';
      o.slopePerBar = P(perBar);
      o.slopePctPerBar = +((perBar / a.p) * 100).toFixed(4);
      o.lengthBars = Math.round(dl);
      o.extendsRight = d.type === 'ray';
      // 今の時刻での線の値（トレンドラインは区間の外なら「延長した値」）
      if (lt != null) {
        o.valueNow = P(at(lt));
        o.valueNowIsExtension = d.type === 'trend' && (lt > lb || lt < la);
        o.priceVsLine = price > o.valueNow ? 'above' : price < o.valueNow ? 'below' : 'on';
      }
      // 区間内（レイは今まで）の足と線の関係。支持線（終値の多くが上）なら安値、抵抗線なら高値が線に届いた本数を接触とする
      if (bars.length && atrTol) {
        const end = d.type === 'ray' ? T : b.t;
        const rows = [];
        for (const k of bars) if (k.t >= a.t && k.t <= end) rows.push([k, at(cv.timeToLogical(k.t))]);
        const closesAbove = rows.filter(([k, v]) => k.c > v).length, closesBelow = rows.filter(([k, v]) => k.c < v).length;
        const support = closesAbove >= closesBelow;
        let touches = 0, crosses = 0, lastTouch = null, prev = null;
        for (const [k, v] of rows) {
          if (Math.abs((support ? k.l : k.h) - v) <= atrTol) { touches++; lastTouch = k.t; }
          const sd = Math.sign(k.c - v);
          if (prev != null && sd && sd !== prev) crosses++;
          if (sd) prev = sd;
        }
        Object.assign(o, { role: support ? 'support' : 'resistance', touches, closesAbove, closesBelow, closeCrosses: crosses });
        if (lastTouch) o.lastTouch = fmtISO(lastTouch);
      }
      const dirJ = o.direction === 'up' ? '右上がり' : o.direction === 'down' ? '右下がり' : '水平';
      text = `${o.name}（${dirJ}）: ${fmtTime(a.t)} の ${fmtNum(a.p, dig)} → ${fmtTime(b.t)} の ${fmtNum(b.p, dig)}（${o.lengthBars} 本、1 本あたり ${fmtNum(perBar, dig + 1)}）`;
      if (o.valueNow != null) text += `。今の時刻での線の値は ${fmtNum(o.valueNow, dig)}${o.valueNowIsExtension ? '（線を延長した場合）' : ''}で、現在値はその${side(price, o.valueNow, dig)}`;
      if (o.touches != null) text += `。区間内では${o.role === 'support' ? '支持線（終値の多くが線より上）で、安値' : '抵抗線（終値の多くが線より下）で、高値'}が線に触れた足 ${o.touches} 本（ATR の 15% 以内）、終値が上 ${o.closesAbove} 本・下 ${o.closesBelow} 本、終値で線をまたいだ回数 ${o.closeCrosses}`;
      break;
    }
    case 'hline': case 'hray': {
      const p = d.pts[0].p;
      o.price = P(p);
      if (d.type === 'hray') o.from = fmtISO(d.pts[0].t);
      o.priceVsLine = price > p ? 'above' : price < p ? 'below' : 'on';
      if (ctx.atr) o.distanceATR = +((price - p) / ctx.atr).toFixed(2);
      if (bars.length && atrTol) {
        let touches = 0;
        for (const k of bars) if ((d.type === 'hline' || k.t >= d.pts[0].t) && (Math.abs(k.l - p) <= atrTol || Math.abs(k.h - p) <= atrTol)) touches++;
        o.touches = touches;
      }
      text = `${o.name}: ${fmtNum(p, dig)}${d.type === 'hray' ? `（${fmtTime(d.pts[0].t)} から右へ）` : ''}。現在値はその${side(price, p, dig)}${o.distanceATR != null ? `、ATR の ${Math.abs(o.distanceATR)} 倍` : ''}${o.touches != null ? `。高値か安値がこの価格に届いた足 ${o.touches} 本（ATR の 15% 以内）` : ''}`;
      break;
    }
    case 'vline':
      o.time = fmtISO(d.pts[0].t);
      text = `${o.name}: ${fmtTime(d.pts[0].t)}${d.pts[0].t > T ? '（現在より先）' : ''}`;
      break;
    case 'rect': {
      const [a, b] = d.pts;
      const t0 = Math.min(a.t, b.t), t1 = Math.max(a.t, b.t), hi = Math.max(a.p, b.p), lo = Math.min(a.p, b.p);
      Object.assign(o, { from: fmtISO(t0), to: fmtISO(t1), high: P(hi), low: P(lo), priceVsBox: price > hi ? 'above' : price < lo ? 'below' : 'inside' });
      text = `${o.name}: ${fmtTime(t0)} 〜 ${fmtTime(t1)}、価格 ${fmtNum(lo, dig)} 〜 ${fmtNum(hi, dig)}。現在値は箱の${o.priceVsBox === 'above' ? '上' : o.priceVsBox === 'below' ? '下' : '中'}`;
      break;
    }
    case 'fib': {
      const [a, b] = d.pts; // 1 点目が 100%、2 点目が 0%（描画と同じ）
      o.levels = FIB.map((lv) => ({ level: lv, price: P(b.p + (a.p - b.p) * lv) }));
      o.direction = b.p > a.p ? 'up' : 'down';
      const near = o.levels.reduce((m, x) => (Math.abs(x.price - price) < Math.abs(m.price - price) ? x : m));
      o.nearestLevel = near.level;
      text = `${o.name}（${o.direction === 'up' ? '上昇' : '下降'}の波に引いた）: ${fmtTime(a.t)} の ${fmtNum(a.p, dig)}（100%）→ ${fmtTime(b.t)} の ${fmtNum(b.p, dig)}（0%）。各水準 ${o.levels.map((x) => `${x.level}=${fmtNum(x.price, dig)}`).join(', ')}。現在値に一番近いのは ${near.level}`;
      break;
    }
    case 'long': case 'short': {
      const e = d.pts[0].p;
      Object.assign(o, { entry: P(e), takeProfit: P(d.tp), stopLoss: P(d.sl), riskReward: +(Math.abs(d.tp - e) / (Math.abs(e - d.sl) || 1)).toFixed(2), time: fmtISO(d.pts[0].t) });
      text = `${o.name}: ${fmtTime(d.pts[0].t)} にエントリー ${fmtNum(e, dig)}、利確 ${fmtNum(d.tp, dig)}（${fmtNum(Math.abs(d.tp - e), dig)}）、損切 ${fmtNum(d.sl, dig)}（${fmtNum(Math.abs(e - d.sl), dig)}）、RR ${o.riskReward}`;
      break;
    }
    default:
      text = `${o.name}: ${d.pts.map((q) => `${fmtTime(q.t)} ${fmtNum(q.p, dig)}`).join(' → ')}`;
  }
  o.text = text;
  return o;
}

// 表示中のインジケーターと今の値
function indicators(app) {
  const cv = app.cv;
  const n = cv.all?.length || cv.view?.length || 0; // インジケーターの値は全部の足の番号
  return cv.inds.filter((i) => i.visible).map((ind) => {
    const vals = {};
    for (const p of ind.def.plots) {
      const sh = p.shift ? p.shift(ind.inputs) : 0;
      const arr = ind.out[p.k];
      const v = arr?.[n - 1 - sh];
      if (v != null && Number.isFinite(v)) vals[p.label] = +v.toFixed(app.sym.digits + 2);
    }
    return { id: ind.id, name: ind.def.name, inputs: ind.inputs, valuesAtLastBar: vals };
  });
}

// AI に渡すチャートの中身（JSON と文章）
export function chartShare(app) {
  const ctx = now(app), sym = app.sym;
  const drawings = app.ov.drawings.map((d) => describe(d, app.cv, ctx, sym));
  const inds = indicators(app);
  return {
    symbol: sym.id, timeframeMinutes: app.replay.tf / 60, time: ctx.T != null ? fmtISO(ctx.T) : null, price: ctx.price,
    atr14: ctx.atr != null ? +ctx.atr.toFixed(sym.digits + 1) : null,
    hidden: !!app.ov.hidden, drawings, indicators: inds,
  };
}

export function chartShareText(app, s = chartShare(app)) {
  const out = [];
  if (s.drawings.length) {
    out.push(`- チャートに描いたもの（${s.drawings.length} 個、時刻は日本時間）:`);
    s.drawings.forEach((d, i) => out.push(`  ${i + 1}. ${d.text}`));
  } else out.push('- チャートに描いたもの: なし');
  if (s.indicators.length) out.push(`- 表示中のインジケーター: ${s.indicators.map((x) => `${x.name} ${JSON.stringify(x.inputs)} → ${Object.entries(x.valuesAtLastBar).map(([k, v]) => `${k} ${v}`).join(', ') || '値なし'}`).join(' / ')}`);
  return out.join('\n');
}

// 取引記録に残す小さな形（建玉した瞬間の線）
export function chartShareCompact(app) {
  try {
    const s = chartShare(app);
    return s.drawings.map((d) => {
      const { text, color, name, ...rest } = d;
      return rest;
    });
  } catch { return null; }
}

// チャートの画像（ローソク足＋インジケーター＋描画を重ねた PNG の data URL）
export function chartScreenshot(app) {
  try {
    const base = app.cv.chart.takeScreenshot();
    const ov = app.ov.canvas;
    const g = base.getContext('2d');
    // 描画レイヤーはメインペインの左上に重なっている（DPR 込みの実ピクセルで合わせる）
    const sx = base.width / app.cv.chart.chartElement().clientWidth || 1;
    const ox = ov.getBoundingClientRect(), cx = app.cv.chart.chartElement().getBoundingClientRect();
    if (ov.width && ov.height) g.drawImage(ov, (ox.left - cx.left) * sx, (ox.top - cx.top) * sx, ov.width * (sx / (ov.width / ox.width || 1)), ov.height * (sx / (ov.height / ox.height || 1)));
    return base.toDataURL('image/png');
  } catch { return null; }
}
