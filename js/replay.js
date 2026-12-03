// リプレイエンジン: 1分足を時間どおりに再生し、表示中の時間足を組み立てる
import { alignTF, Emitter, DAY } from './util.js';
import { sourceFor, dayOffset, aggregate, loadBase, BASE_RES } from './data.js';

export const SPEEDS = [
  { v: 1, label: '実時間' }, { v: 5, label: '5倍' }, { v: 20, label: '20倍' },
  { v: 60, label: '1分/秒' }, { v: 180, label: '3分/秒' }, { v: 600, label: '10分/秒' },
  { v: 1800, label: '30分/秒' }, { v: 3600, label: '1時間/秒' }, { v: 14400, label: '4時間/秒' }, { v: 86400, label: '1日/秒' },
  { v: 259200, label: '3日/秒' }, { v: 604800, label: '1週/秒' }, { v: 2592000, label: '1か月/秒' },
];
const HIST = 1500;
// 元の足の長さ（秒）。d が無いものは1分足
const D = (b) => b.d || 60;
// 1秒あたりに再生する元の足の本数の目安。これを超える速さでは粗い足（5分・15分・1時間…）で再生する
const BASE_PER_SEC = 240;

export class Replay extends Emitter {
  constructor() {
    super();
    this.mode = 'idle'; // idle | replay
    this.bars = [];
    this.view = [];
    this.M = [];
    this.accounts = [];
    this.speed = 60;
    this.playing = false;
    this.loading = false;
    this.ended = false;
    this.token = 0;
  }
  get off() { return dayOffset(this.sym); }
  get src() { return sourceFor(this.sym); }
  bucket(t) { return alignTF(t, this.tf, this.off); }
  // 速さと時間足に合う元の足の長さ。表示中の時間足を割り切れる長さだけ使う
  pickRes(speed = this.speed, tf = this.tf) { return this.pickResFor(this.sym, tf, speed); }
  pickResFor(sym, tf, speed = this.speed) {
    const list = BASE_RES[sym?.type === 'fx' ? 'fx' : 'crypto'].filter((r) => r <= tf && tf % r === 0);
    return list.find((r) => speed / r <= BASE_PER_SEC) ?? list[list.length - 1] ?? 60;
  }
  price() { return this.lastPrice; }

  // ---------- 通常表示（リプレイ外） ----------
  async loadIdle(sym, tf) {
    const tok = ++this.token;
    this.sym = sym; this.tf = tf; this.mode = 'idle'; this.playing = false;
    this.emit('loading', true);
    try {
      const range = await this.src.range(sym);
      if (tok !== this.token) return;
      this.range = range;
      if (!range) throw new Error(`${sym.id} のデータがまだありません`);
      const end = Math.min(range.max, Math.floor(Date.now() / 1000));
      const bars = await this.src.loadTF(sym, tf, this.bucket(end) + (sym.type === 'fx' ? tf : 0), HIST);
      if (tok !== this.token) return;
      this.bars = bars; this.view = bars.slice(); this.M = [];
      this.lastPrice = bars.length ? bars[bars.length - 1].c : null;
      this.T = bars.length ? bars[bars.length - 1].t + tf : end;
      this.emit('reset');
    } finally {
      if (tok === this.token) this.emit('loading', false);
    }
  }

  // 左へスクロールしたときに過去の足を足す
  async loadOlder() {
    if (this.loadingOlder || !this.bars.length || this.noOlder) return 0;
    this.loadingOlder = true;
    const tok = this.token;
    try {
      const older = await this.src.loadTF(this.sym, this.tf, this.bars[0].t, 1000);
      if (tok !== this.token || !older.length) { if (!older.length) this.noOlder = true; return 0; }
      this.bars = older.concat(this.bars);
      this.view = older.concat(this.view);
      if (this.mi != null) this.histLen += older.length;
      this.emit('prepend', older.length);
      return older.length;
    } finally { this.loadingOlder = false; }
  }

  // ---------- リプレイ ----------
  // T0: この時刻の直前までが見えている状態から始める
  async start(T0, sym = this.sym, tf = this.tf) {
    const tok = ++this.token;
    this.playing = false;
    this.emit('loading', true);
    try {
      // 読み込みに成功するまで状態（mode / sym / tf）は変えない。失敗したときに中途半端なリプレイ状態が残らないように
      const anchor = alignTF(T0, tf, dayOffset(sym));
      const src = sourceFor(sym);
      const res = this.pickResFor(sym, tf);
      const [hist, M] = await Promise.all([
        src.loadTF(sym, tf, anchor, HIST),
        loadBase(sym, res, anchor, Math.max(T0, anchor) + Math.max((sym.type === 'fx' ? 7 : 2) * DAY, res * 500)),
      ]);
      if (tok !== this.token) return;
      if (!M.length || M[M.length - 1].t < T0) throw new Error('この日時以降のデータがありません');
      this.sym = sym; this.tf = tf; this.mode = 'replay'; this.ended = false; this.noOlder = false;
      this.startT = T0;
      this.M = M;
      this.T = T0;
      this.rebuild(hist, anchor);
      this.emit('reset');
      this.emit('started');
    } finally {
      if (tok === this.token) this.emit('loading', false);
    }
  }

  // hist と 1分足（anchor 〜 T）から足の配列を組み立てる
  rebuild(hist, anchor) {
    this.bars = hist.slice();
    this.histLen = hist.length;
    this.mi = this.M.findIndex((b) => b.t + D(b) > this.T);
    if (this.mi < 0) this.mi = this.M.length;
    for (let i = 0; i < this.mi; i++) if (this.M[i].t >= anchor) this.applyMinute(this.M[i]);
    this.inMinute = this.mi < this.M.length && this.M[this.mi].t < this.T;
    const prev = this.mi > 0 ? this.M[this.mi - 1] : hist[hist.length - 1];
    this.lastPrice = this.inMinute ? this.pathPrice(this.M[this.mi], (this.T - this.M[this.mi].t) / D(this.M[this.mi])) : prev?.c ?? this.M[0]?.o;
    this.view = this.bars.slice();
    this.closedCount = this.countClosed();
    this.updateLive();
    for (const a of this.accounts) { a.bid ??= this.lastPrice; a.t = this.T; }
  }

  async setTF(tf) {
    if (this.mode !== 'replay') return this.loadIdle(this.sym, tf);
    const tok = ++this.token;
    this.playing = false;
    this.emit('loading', true);
    try {
      // 読み込みに失敗したら今の時間足のままにする（this.tf は成功してから変える）
      const anchor = alignTF(this.T, tf, this.off);
      // 今の時間足を割り切れない粗い足が混ざっていたら、新しい時間足に合う足で読み直す
      const res = this.pickRes(this.speed, tf);
      const coarse = this.M.some((b) => b.t + D(b) > anchor && tf % D(b) !== 0);
      const need = coarse ? loadBase(this.sym, res, anchor, Math.max(this.T, anchor) + Math.max(2 * DAY, res * 500))
        : anchor < this.M[0].t ? this.src.load1m(this.sym, anchor, this.M[0].t) : Promise.resolve([]);
      const [hist, pre] = await Promise.all([this.src.loadTF(this.sym, tf, anchor, HIST), need]);
      if (tok !== this.token) return;
      this.tf = tf;
      if (coarse) { this.M = pre; this.ended = false; }
      else if (pre.length) this.M = pre.concat(this.M);
      this.rebuild(hist, anchor);
      this.emit('reset');
    } finally {
      if (tok === this.token) this.emit('loading', false);
    }
  }

  applyMinute(b) {
    const k = this.bucket(b.t);
    const bars = this.bars;
    const last = bars[bars.length - 1];
    if (last && last.t === k) {
      if (b.h > last.h) last.h = b.h;
      if (b.l < last.l) last.l = b.l;
      last.c = b.c; last.v += b.v;
    } else if (!last || k > last.t) {
      bars.push({ t: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    }
    const i = bars.length - 1;
    this.view[i] = bars[i];
    if (this.dirtyFrom == null || i < this.dirtyFrom) this.dirtyFrom = i;
  }

  pathPrice(b, f) {
    const P = b.c >= b.o ? [b.o, b.l, b.h, b.c] : [b.o, b.h, b.l, b.c];
    if (f >= 1) return b.c;
    const x = Math.max(0, f) * 3, k = Math.min(2, Math.floor(x));
    return P[k] + (P[k + 1] - P[k]) * (x - k);
  }
  partial(b, f) {
    const P = b.c >= b.o ? [b.o, b.l, b.h, b.c] : [b.o, b.h, b.l, b.c];
    const c = this.pathPrice(b, f);
    let h = Math.max(b.o, c), l = Math.min(b.o, c);
    for (let k = 1; k <= 2; k++) if (f * 3 >= k) { h = Math.max(h, P[k]); l = Math.min(l, P[k]); }
    return { t: b.t, o: b.o, h, l, c, v: b.v * Math.min(1, f) };
  }

  // 形成中の1分足を表示用の最後の足に重ねる
  updateLive() {
    const n = this.bars.length;
    if (this.inMinute) {
      const b = this.M[this.mi];
      const p = this.partial(b, (this.T - b.t) / D(b));
      const k = this.bucket(b.t);
      const last = this.bars[n - 1];
      if (last && last.t === k) {
        this.view[n - 1] = { t: k, o: last.o, h: Math.max(last.h, p.h), l: Math.min(last.l, p.l), c: p.c, v: last.v + p.v };
        this.view.length = n;
        this.markDirty(n - 1);
      } else {
        this.view[n] = { t: k, o: p.o, h: p.h, l: p.l, c: p.c, v: p.v };
        this.view.length = n + 1;
        this.markDirty(n);
      }
    } else {
      if (this.view.length > n) { this.view.length = n; this.structural = true; }
      if (n) { this.view[n - 1] = this.bars[n - 1]; }
    }
  }
  markDirty(i) { if (this.dirtyFrom == null || i < this.dirtyFrom) this.dirtyFrom = i; }

  countClosed() {
    const n = this.bars.length;
    if (!n) return 0;
    const last = this.bars[n - 1];
    return last.t + this.tf <= this.T ? n : n - 1;
  }

  // 確定足（ストラテジー用）
  closedBars() { return this.bars.slice(0, this.countClosed()); }

  emitSeg(b0, b1, jump) {
    for (const a of this.accounts) a.segment(b0, b1, this.T, jump);
    this.lastPrice = b1;
  }

  checkClose() {
    const c = this.countClosed();
    if (c > this.closedCount) {
      const from = this.closedCount;
      this.closedCount = c;
      this.emit('barclose', from, c);
    }
  }

  // シミュレーション時間を進める。gapSkip のとき、データの隙間（週末など）は時間を消費しない
  advance(limit, gapSkip = true) {
    let target = limit;
    let guard = 0;
    while (this.T < target && guard++ < 200000) {
      if (this.mi >= this.M.length) { this.needData = true; break; }
      const b = this.M[this.mi];
      if (!this.inMinute) {
        if (this.T < b.t) {
          if (gapSkip) target += b.t - this.T;
          if (b.t > target) { this.T = target; break; }
          this.T = b.t;
        }
        this.checkClose();
        this.emitSeg(this.lastPrice ?? b.o, b.o, true);
        this.inMinute = true;
      }
      const d = D(b);
      const f0 = (this.T - b.t) / d;
      const end = Math.min(target, b.t + d);
      const f1 = (end - b.t) / d;
      // 経路の頂点ごとに区切って口座へ渡す
      let fa = f0;
      for (const v of [1 / 3, 2 / 3, 1]) {
        if (v <= fa) continue;
        const fb = Math.min(v, f1);
        this.T = b.t + fb * d;
        this.emitSeg(this.pathPrice(b, fa), this.pathPrice(b, fb), false);
        fa = fb;
        if (fb >= f1) break;
      }
      this.T = end;
      if (end >= b.t + d) {
        this.applyMinute(b);
        this.mi++;
        this.inMinute = false;
        this.lastPrice = b.c;
      }
    }
    this.checkCloseAtBoundary();
    this.updateLive();
    this.prefetch();
  }
  // 次の1分足がまだ無くても、足の終わりの時刻に達していれば確定扱い
  checkCloseAtBoundary() {
    if (this.inMinute) return;
    const next = this.M[this.mi];
    if (next && next.t > this.T) return; // 隙間の途中: 次の足が始まるときに確定
    this.checkClose();
  }

  // 実時間 dt 秒ぶん再生
  tick(dt) {
    if (this.mode !== 'replay' || !this.playing) return;
    if (this.mi >= this.M.length) { this.prefetch(); if (this.ended) { this.playing = false; this.emit('ended'); } return; }
    this.advance(this.T + dt * this.speed, true);
  }

  // 1本進める（表示中の時間足）
  step() {
    if (this.mode !== 'replay') return;
    if (this.mi >= this.M.length) { this.prefetch(); return; }
    const b = this.M[this.mi];
    const t = Math.max(this.T, b.t);
    const end = this.bucket(t) + this.tf;
    this.advance(end, false);
    // 足の終わりに1分足が無い場合（取引時間外）でも確定させる
    if (this.T < end) {
      const nb = this.M[this.mi];
      if (nb && nb.t >= end) { this.T = end; this.checkClose(); this.updateLive(); }
    }
  }

  // 先の足を読み足す。速さに合う足の長さが変わったら、切りのいい時刻から先をその長さの足に差し替える
  async prefetch() {
    if (this.mode !== 'replay' || this.loading || this.ended) return;
    const last = this.M[this.M.length - 1];
    if (!last) return;
    const res = this.pickRes();
    if (res !== D(last)) return this.switchRes(res);
    const ahead = last.t + D(last) - this.T;
    const want = Math.max(3 * 3600, this.speed * 20);
    if (ahead > want) return;
    this.loading = true;
    const tok = this.token;
    try {
      const fx = this.sym.type === 'fx';
      const span = fx ? Math.max(20 * DAY, res * 1000) : res * 1000;
      const maxT = this.range?.max ?? Date.now() / 1000;
      let from = last.t + D(last);
      let got = [];
      // 足りない分が多ければ並べて読む（暗号資産は1回1000本まで）
      const par = fx ? 1 : Math.max(1, Math.min(4, Math.ceil((want - ahead) / span)));
      // データが空の期間（長期休場など）を少し先まで探す
      for (let k = 0; k < 6 && !got.length && from < maxT; k++) {
        const starts = [];
        for (let j = 0; j < par && from < maxT; j++, from += span) starts.push(from);
        const parts = await Promise.all(starts.map((f) => loadBase(this.sym, res, f, f + span)));
        if (tok !== this.token) return;
        for (const p of parts) { if (!p.length && got.length) break; got.push(...p); }
      }
      if (tok !== this.token) return;
      if (!got.length) { this.ended = true; return; }
      this.M.push(...got.filter((b) => b.t >= last.t + D(last)));
      this.needData = false;
      this.trim();
    } catch (e) {
      this.emit('error', e);
    } finally {
      this.loading = false;
    }
  }

  // 元の足の長さを res に切り替える。境目 B より前は今の足のまま、B から先を res の足にする
  async switchRes(res) {
    this.loading = true;
    const tok = this.token;
    const off = this.off;
    const up = (x, r) => alignTF(x - 1, r, off) + r;
    try {
      for (let tries = 0; tries < 4; tries++) {
        const cur = this.M[Math.min(this.mi, this.M.length - 1)];
        const old = D(cur);
        // 再生中の足の終わり＋読み込みの間に進む分の余裕を、新旧どちらの足でも切れ目になる時刻に切り上げる
        const pos = this.inMinute ? cur.t + old : Math.max(this.T, this.M[this.mi]?.t ?? this.T);
        const last = this.M[this.M.length - 1];
        const lastEnd = last.t + D(last);
        // 読み込み済みの足の終わりより先にはしない（間を今の細かい足で大量に読むことになる）。
        // 読み込み済みの足を使い切ると再生は止まるので、その場合は境目を過ぎることもない
        const B = up(Math.min(lastEnd, pos + (this.playing ? this.speed * 1.5 * 2 ** tries : 0)), Math.max(res, old));
        const span = this.sym.type === 'fx' ? Math.max(20 * DAY, res * 1000) : res * 1000;
        const [fill, next] = await Promise.all([
          lastEnd < B ? loadBase(this.sym, old, lastEnd, B) : [],
          loadBase(this.sym, res, B, B + span),
        ]);
        if (tok !== this.token) return;
        const now = this.M[Math.min(this.mi, this.M.length - 1)];
        const posNow = this.inMinute ? now.t + D(now) : this.T;
        if (posNow > B) continue; // 読み込みの間に境目を過ぎた。もっと先で切り替える
        this.M = this.M.filter((b) => b.t < B).concat(fill.filter((b) => b.t >= lastEnd && b.t < B), next);
        if (!next.length && !fill.length && lastEnd <= B) this.ended = true;
        else this.ended = false;
        this.needData = this.mi >= this.M.length;
        return;
      }
    } catch (e) {
      this.emit('error', e);
    } finally {
      this.loading = false;
    }
  }

  // 再生済みの元の足が溜まりすぎたら捨てる（時間足を変えるときは必要な分を読み直す）
  trim() {
    if (this.mi < 30000) return;
    const k = this.mi - 10000;
    this.M.splice(0, k);
    this.mi -= k;
  }

  // ended は「これ以上読み込むデータがない」だけ。読み込み済みの足を再生し切ったら finished
  get finished() { return this.ended && this.mi >= this.M.length; }

  stop() {
    this.token++;
    this.mode = 'idle';
    this.playing = false;
  }
}

export { aggregate };
