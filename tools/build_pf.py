#!/usr/bin/env python3
"""ポートフォリオ用の日足スナップショットを作る（Binance USDT 無期限先物の暗号資産・上場廃止込み）。
使い方: python3 -I tools/build_pf.py <klines_1d と funding と universe_meta.json がある data フォルダ> <出力 .json.gz>
データの取り方は ~/crypto-strategy/backtest/dl_klines.py・dl_funding.py を参照。"""
import json, os, sys, gzip, math
src, out = sys.argv[1], sys.argv[2]
EXCL = {'USDCUSDT','BUSDUSDT','TUSDUSDT','USDPUSDT','FDUSDUSDT','USD1USDT','USDEUSDT','DAIUSDT','PYUSDUSDT','RLUSDUSDT',
        'EURUSDT','BTCDOMUSDT','DEFIUSDT','FOOTBALLUSDT','BLUEBIRDUSDT','PAXGUSDT','XAUTUSDT','USDBUSDT','BFUSDUSDT','USDSUSDT','USDTUSDT'}
m = json.load(open(os.path.join(src, 'universe_meta.json'))); info = m['info']
DAY = 86400000; d0 = 1567900800000 // DAY  # 2019-09-08
syms = []; last = 0
def sig(x):
    if x == 0 or not math.isfinite(x): return 0
    return float(f'{x:.6g}')
for s in m['symbols']:
    if info.get(s, {}).get('underlyingType', 'COIN') != 'COIN' or s in EXCL: continue
    fn = os.path.join(src, 'klines_1d', s + '.json')
    if not os.path.exists(fn): continue
    k = [r for r in json.load(open(fn)) if r[0] // DAY >= d0]
    if len(k) < 2: continue
    k = [r for r in k if r[0] // DAY < max(r[0] // DAY for r in k)] if info.get(s, {}).get('status') == 'TRADING' else k  # 未確定の当日足を除く
    if len(k) < 2: continue
    i0 = k[0][0] // DAY - d0; n = k[-1][0] // DAY - d0 - i0 + 1
    c = [None] * n; v = [None] * n
    for r in k: j = r[0] // DAY - d0 - i0; c[j] = sig(r[4]); v[j] = round(r[6] / 1000)
    f = [None] * n
    ff = os.path.join(src, 'funding', s + '.json')
    if os.path.exists(ff):
        acc = {}
        for t, rate in json.load(open(ff)):
            j = (t - 1) // DAY - d0 - i0
            if 0 <= j < n: acc[j] = acc.get(j, 0) + rate
        for j, x in acc.items(): f[j] = round(x * 1e6)
    syms.append({'s': s, 'i0': i0, 'c': c, 'v': v, 'f': f, 'live': info.get(s, {}).get('status') == 'TRADING'})
    last = max(last, i0 + n)
doc = {'d0': d0, 'n': last, 'src': 'Binance USDT-M perpetual (crypto only, incl. delisted). v=quote volume in kUSD, f=daily funding sum x1e6', 'syms': syms}
raw = json.dumps(doc, separators=(',', ':')).encode()
with gzip.open(out, 'wb', compresslevel=9) as g: g.write(raw)
print(len(syms), 'symbols', last, 'days', len(raw) // 1024, 'KB raw ->', os.path.getsize(out) // 1024, 'KB gz')
