// ポートフォリオ・タブ: 多銘柄ストラテジーのバックテストと日ごとの再生
import { el, store, toast, fmtNum } from './util.js';
import { modal, form } from './ui.js';
import { loadPanel, extendPanel, runPortfolio, compilePortfolio, isPortfolio, PF_PRESETS, PF_HELP } from './portfolio.js';

const nameOf = (code) => (code.match(/const\s+name\s*=\s*['"`](.+?)['"`]/) || [])[1] || '無題';
const pct = (v, d = 0) => (v > 0 ? '+' : '') + fmtNum(v * 100, d) + '%';
const ymd = (t) => new Date(t * 1000).toISOString().slice(0, 10).replace(/-/g, '/');

export class PortfolioPanel {
  constructor(root, app) {
    this.app = app;
    this.P = null; this.res = null; this.cursor = -1; this.playing = false;
    this.opts = Object.assign({ start: '2020-01-01', capital: 1000, cost: 0.08, buffer: 2 }, store.get('pfOpts', {}));
    this.key = store.get('pfStrat', 'pfpreset:fadetrend');
    this.head = el('div', { class: 'tester-head' });
    this.status = el('span', { class: 'muted' });
    this.left = el('div', { class: 'pf-left' });
    this.right = el('div', { class: 'pf-right' });
    root.append(this.head, el('div', { class: 'pf-body' }, this.left, this.right));
    this.renderHead();
    this.renderEmpty('「▶ 実行」で 2019年からの Binance 先物 673 銘柄（上場廃止込み）の日足と資金調達率を使ってバックテストします。');
  }
  // ---------- ストラテジーの選択 ----------
  list() {
    const app = this.app;
    return [
      ...PF_PRESETS.map((p) => ({ key: 'pfpreset:' + p.id, code: p.code, group: 'プリセット' })),
      ...app.customStrategies().filter((c) => isPortfolio(c.code)).map((c) => ({ key: 'custom:' + c.id, code: c.code, group: '自作' })),
      ...app.homeStrategies().filter((c) => isPortfolio(c.code)).map((c) => ({ key: 'home:' + c.file, code: c.code, group: 'ファイル', file: c.file })),
    ];
  }
  current() { return this.list().find((x) => x.key === this.key) || this.list()[0]; }
  select(key, run = false) {
    this.key = key; store.set('pfStrat', key); this.renderHead();
    if (run) this.run();
  }
  inputsFor(cur, compiled) {
    const v = {}; for (const [k, x] of Object.entries(compiled.inputs)) v[k] = x.value;
    return Object.assign(v, store.get('pfInputs.' + cur.key, {}));
  }
  renderHead() {
    const h = this.head; h.innerHTML = '';
    const items = this.list(), cur = this.current();
    const groups = {};
    for (const x of items) (groups[x.group] ||= []).push(x);
    const sel = el('select', { class: 'strat-sel', onchange: (e) => this.select(e.target.value) },
      ...Object.entries(groups).map(([g, xs]) => el('optgroup', { label: g }, ...xs.map((x) => el('option', { value: x.key, selected: x.key === cur?.key }, nameOf(x.code) + (x.file ? `（${x.file}）` : ''))))));
    const num = (k, label, step, w = 70) => el('label', { class: 'pf-opt' }, label, el('input', { type: 'number', value: this.opts[k], step, style: { width: w + 'px' }, onchange: (e) => { this.opts[k] = +e.target.value; store.set('pfOpts', this.opts); } }));
    h.append(sel,
      el('button', { class: 'btn small', onclick: () => this.settings() }, '⚙ 設定'),
      el('button', { class: 'btn small', title: 'エディターで開いて書き換える（onDay を書くとここで動きます）', onclick: () => this.edit() }, '✎ コード'),
      el('label', { class: 'pf-opt' }, '開始', el('input', { type: 'date', value: this.opts.start, onchange: (e) => { this.opts.start = e.target.value; store.set('pfOpts', this.opts); } })),
      num('capital', '初期資金', 100, 80), num('cost', '手数料 片道%', 0.01, 60), num('buffer', 'バッファ%', 0.5, 50),
      el('button', { class: 'btn small primary', onclick: () => this.run() }, '▶ 実行'),
      el('button', { class: 'btn small', title: 'スナップショット以降の日足と資金調達率を Binance から取り足して、今日の目標まで出します', onclick: () => this.update() }, '⟳ 最新に更新'),
      el('button', { class: 'btn small', onclick: () => modal('ポートフォリオ・ストラテジーの書き方', el('pre', { class: 'help-code' }, PF_HELP), { width: 680 }) }, '書き方'),
      this.status);
  }
  settings() {
    const cur = this.current(); if (!cur) return;
    let c; try { c = compilePortfolio(cur.code); } catch (e) { toast(e.message, 'err'); return; }
    const vals = this.inputsFor(cur, c);
    const f = form(Object.entries(c.inputs).map(([k, x]) => ({ k, label: x.label, value: vals[k], step: x.step })));
    modal(nameOf(cur.code) + ' の設定', f, { buttons: [
      { label: '初期値に戻す', onclick: () => { store.set('pfInputs.' + cur.key, {}); this.run(); } },
      { label: '保存して実行', primary: true, onclick: () => { store.set('pfInputs.' + cur.key, f.values()); this.run(); } }] });
  }
  edit() {
    const cur = this.current(); if (!cur) return;
    const ed = this.app.editor;
    if (cur.key.startsWith('custom:')) ed.open({ kind: 'custom', id: cur.key.slice(7) }, cur.code);
    else if (cur.key.startsWith('home:')) ed.open({ kind: 'home', file: cur.file }, cur.code);
    else ed.open({ kind: 'new' }, cur.code);
    this.app.showBottom(2);
  }
  // ---------- 実行 ----------
  async ensurePanel() {
    if (!this.P) this.P = await loadPanel((m) => (this.status.textContent = m));
    return this.P;
  }
  async update() {
    try {
      const P = await this.ensurePanel();
      const r = await extendPanel(P, (m) => (this.status.textContent = m));
      toast(r.added ? `${r.added} 日分を ${r.symbols} 銘柄について取り足しました` : 'すでに最新です');
      await this.run();
    } catch (e) { this.status.textContent = '⚠ ' + e.message; }
  }
  async run() {
    const cur = this.current(); if (!cur) return;
    this.pause();
    let c; try { c = compilePortfolio(cur.code); } catch (e) { this.status.textContent = '⚠ ' + e.message; return; }
    try {
      const P = await this.ensurePanel();
      this.status.textContent = '計算中…';
      await new Promise((r) => setTimeout(r, 30));
      const t0 = performance.now();
      this.res = runPortfolio(P, c, this.inputsFor(cur, c), { start: this.opts.start, capital: this.opts.capital, cost: this.opts.cost / 100, buffer: this.opts.buffer / 100 });
      this.res.name = c.name;
      this.cursor = this.res.dates.length - 1;
      this.status.textContent = (this.res.error ? '⚠ ' + this.res.error + ' / ' : '') + `${ymd(this.res.dates[0])}〜${ymd(this.res.dates[this.res.dates.length - 1])}（${Math.round(performance.now() - t0)} ms）`;
      this.render();
    } catch (e) { this.status.textContent = '⚠ ' + e.message; }
  }
  renderEmpty(msg) { this.left.innerHTML = ''; this.right.innerHTML = ''; this.left.append(el('div', { class: 'empty' }, msg)); }
  // ---------- 表示 ----------
  render() {
    const r = this.res; if (!r || !r.stats) { this.renderEmpty(r?.error || '結果がありません'); return; }
    const s = r.stats, b = r.btcStats;
    const tile = (k, v, cls = '', sub = '') => el('div', { class: 'tile' }, el('span', {}, k), el('b', { class: cls }, v), sub ? el('small', {}, sub) : null);
    const last = r.total[r.total.length - 1];
    this.left.innerHTML = '';
    this.cv = el('canvas', { class: 'equity pf-eq', title: 'クリック・ドラッグでその日に移動' });
    this.slider = el('input', { type: 'range', min: 0, max: r.dates.length - 1, value: this.cursor, class: 'pf-slider', oninput: (e) => this.setCursor(+e.target.value) });
    this.playBtn = el('button', { class: 'btn small', onclick: () => (this.playing ? this.pause() : this.play()) }, '▶ 再生');
    this.dayLbl = el('span', { class: 'muted' });
    const years = Object.keys(s.years);
    this.left.append(
      el('div', { class: 'tiles' },
        tile('年率', pct(s.cagr), s.cagr >= 0 ? 'up' : 'dn', `BTC ガチホ ${pct(b?.cagr ?? 0)}`),
        tile('Sharpe', fmtNum(s.sharpe, 2), '', `BTC ${fmtNum(b?.sharpe ?? 0, 2)}`),
        tile('最大ドローダウン', pct(s.mdd), 'dn', `BTC ${pct(b?.mdd ?? 0)}`),
        tile('最終資産（引き出し込み）', fmtNum(last, 0), '', `${fmtNum(s.final, 1)} 倍 / 引き出し ${fmtNum(r.total[r.total.length - 1] - r.eq[r.eq.length - 1], 0)}`),
        tile('手数料 / 資金調達率', `${fmtNum(-r.fees, 0)} / ${fmtNum(r.funding, 0)}`, '', `回転 年${fmtNum(r.turnover / (r.dates.length / 365), 0)}倍`)),
      this.cv,
      el('div', { class: 'pf-play' }, this.playBtn, this.slider, this.dayLbl),
      el('div', { class: 'tbl-wrap pf-years' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, el('th', {}, ''), ...years.map((y) => el('th', {}, y)))),
        el('tbody', {},
          el('tr', {}, el('td', {}, r.name), ...years.map((y) => el('td', { class: s.years[y] >= 0 ? 'up' : 'dn' }, pct(s.years[y])))),
          el('tr', {}, el('td', {}, 'BTC ガチホ'), ...years.map((y) => el('td', { class: (b?.years[y] ?? 0) >= 0 ? 'up' : 'dn' }, pct(b?.years[y] ?? 0))))))));
    const drag = (e) => { const rc = this.cv.getBoundingClientRect(); const f = (e.clientX - rc.left - 8) / (rc.width - 16 - 70); this.setCursor(Math.round(Math.max(0, Math.min(1, f)) * (r.dates.length - 1))); };
    this.cv.addEventListener('pointerdown', (e) => { this.pause(); drag(e); const mv = (ev) => drag(ev); const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); }; window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); });
    if (!this.ro) { this.ro = new ResizeObserver(() => this.draw()); }
    this.ro.disconnect(); this.ro.observe(this.cv);
    this.setCursor(this.cursor);
  }
  setCursor(i) {
    const r = this.res; if (!r) return;
    this.cursor = Math.max(0, Math.min(r.dates.length - 1, i));
    if (this.slider) this.slider.value = this.cursor;
    const t = r.dates[this.cursor];
    if (this.dayLbl) this.dayLbl.textContent = `${ymd(t)}  資産 ${fmtNum(r.total[this.cursor], 0)}（${pct(r.total[this.cursor] / r.capital - 1)}）  BTC ${pct(r.btc[this.cursor] / r.capital - 1)}`;
    this.draw(); this.renderPositions();
  }
  play() {
    const r = this.res; if (!r) return;
    if (this.cursor >= r.dates.length - 1) this.cursor = 0;
    this.playing = true; this.playBtn.textContent = '⏸ 停止';
    let last = 0;
    const step = (now) => {
      if (!this.playing) return;
      if (now - last > 40) { last = now; this.setCursor(this.cursor + 3); if (this.cursor >= r.dates.length - 1) { this.pause(); return; } }
      this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }
  pause() { this.playing = false; cancelAnimationFrame(this.raf); if (this.playBtn) this.playBtn.textContent = '▶ 再生'; }
  draw() {
    const cv = this.cv, r = this.res; if (!cv || !r) return;
    const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1; if (!W || !H) return;
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d'); g.scale(dpr, dpr);
    const series = [{ v: r.btc, c: '#f7931a', n: 'BTC' }, { v: r.total, c: '#2962ff', n: r.name }];
    let lo = Infinity, hi = -Infinity;
    for (const s of series) for (const x of s.v) if (x > 0) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
    lo = Math.log(lo * 0.9); hi = Math.log(hi * 1.1);
    const pad = 8, n = r.dates.length, x = (i) => pad + ((W - pad * 2 - 70) * i) / (n - 1), y = (v) => pad + ((H - pad * 2 - 12) * (hi - Math.log(Math.max(v, 1e-9)))) / (hi - lo);
    g.font = '11px sans-serif'; g.fillStyle = '#787b86'; g.strokeStyle = '#2a2e39'; g.lineWidth = 1;
    for (const m of [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500]) { const v = m * r.capital; const yy = y(v); if (yy < pad || yy > H - 14) continue; g.beginPath(); g.moveTo(pad, yy); g.lineTo(W - 70, yy); g.stroke(); g.fillText(m + '倍', W - 64, yy + 4); }
    let py = null;
    for (let i = 0; i < n; i++) { const yr = new Date(r.dates[i] * 1000).getUTCFullYear(); if (yr !== py) { py = yr; g.fillText(String(yr), x(i) + 2, H - 2); } }
    for (const s of series) { g.beginPath(); s.v.forEach((v, i) => (i ? g.lineTo(x(i), y(v)) : g.moveTo(x(i), y(v)))); g.strokeStyle = s.c; g.lineWidth = 1.6; g.stroke(); }
    const cx = x(this.cursor); g.strokeStyle = '#d1d4dc'; g.globalAlpha = 0.6; g.beginPath(); g.moveTo(cx, pad); g.lineTo(cx, H - 12); g.stroke(); g.globalAlpha = 1;
    g.fillStyle = '#2962ff'; g.fillText('■ ' + r.name, pad + 4, pad + 10); g.fillStyle = '#f7931a'; g.fillText('■ BTC ガチホ', pad + 4, pad + 24);
  }
  renderPositions() {
    const r = this.res, P = this.P; if (!r) return;
    const i = this.cursor, held = r.held[i] || {}, eq = r.eq[i], t = r.dates[i];
    const ti = Math.round(t / 86400) - P.d0;
    const rows = Object.entries(held).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
    const gross = rows.reduce((a, [, w]) => a + Math.abs(w), 0), net = rows.reduce((a, [, w]) => a + w, 0);
    const f7 = (sym) => { const s = P.syms[P.idx[sym]]; let a = 0, k = 0; for (let q = 0; q < 7; q++) { const v = s.f[ti - q]; if (Number.isFinite(v)) { a += v; k++; } } return k ? (a / k) * 365 : NaN; };
    this.right.innerHTML = '';
    const isLast = i === r.dates.length - 1;
    this.right.append(el('div', { class: 'pf-pos-head' },
      el('b', {}, `${ymd(t)} 終値後のポジション`), el('span', { class: 'muted' }, ` 合計レバ ${fmtNum(gross, 2)}倍 / 差し引き ${fmtNum(net, 2)}倍`),
      isLast ? el('div', { class: 'muted small' }, '最終日 = 次の日の目標。Hyperliquid で回すなら ~/crypto-strategy/signal.py の出力を使ってください。') : null));
    if (!rows.length) { this.right.append(el('div', { class: 'empty' }, 'ポジションなし')); }
    else {
      const tb = el('tbody');
      for (const [sym, w] of rows) {
        const fr = f7(sym);
        tb.append(el('tr', { class: 'pf-row', title: 'クリックでチャートにこの銘柄を表示', onclick: () => this.openChart(sym, t) },
          el('td', {}, sym.replace(/USDT$/, '')),
          el('td', {}, el('span', { class: 'side ' + (w > 0 ? 'buy' : 'sell') }, w > 0 ? 'ロング' : 'ショート')),
          el('td', { class: 'num' }, fmtNum(Math.abs(w) * 100, 1) + '%'),
          el('td', { class: 'num' }, fmtNum(w * eq, 0)),
          el('td', { class: 'num ' + (fr > 0 ? 'up' : fr < 0 ? 'dn' : '') }, Number.isFinite(fr) ? pct(fr, 0) : '—')));
      }
      this.right.append(el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' }, el('thead', {}, el('tr', {}, ...['銘柄', '方向', '割合', '金額', '資金調達率 7日・年率'].map((x) => el('th', {}, x)))), tb)));
    }
    const notes = [...r.logs].filter((x) => x.t <= Math.round(t / 86400) - P.d0).sort((a, b) => a.t - b.t).slice(-6);
    if (notes.length) this.right.append(el('div', { class: 'pf-notes' }, ...notes.map((x) => el('div', {}, `${ymd(P.dates[x.t])} ${x.msg}`))));
  }
  async openChart(sym, t) {
    const id = sym.replace(/^1000/, '');
    try { await this.app.setSymbol(id); toast(`${id} をチャートに表示（${ymd(t)} 付近）`); this.app.scrollToTime?.(t, t + 86400); }
    catch (e) { toast(`${id} はチャートで開けませんでした: ${e.message}`, 'err'); }
  }
}
