/**
 * mouth.js
 * 口腔（唇の内側）の表示用メッシュを作る。
 *
 * 写真の口元（歯や口唇の内側）を上半分・下半分に分け、それぞれ上唇・下唇と一緒に動かす。
 * 下顎の回転などで口が開くと上下の間に隙間ができ、奥に置いた暗い「口腔」の面が見える。
 * 口を閉じたままの変化では、分割線で上下がぴったり接するため見た目は元の写真と同じ。
 *
 * 追加頂点は既存頂点の重み付き平均で表す:
 *   pos  … 変形前の位置の重み（[頂点番号, 重み] の配列）
 *   disp … 変位（治療による移動）の重み
 *   back … 奥行き方向への後退量（画像 px）
 */

import { earClip } from './face-engine.js';

const MID_POINTS = 9;

/**
 * @param {{x:number,y:number}[]} points ピクセル座標ランドマーク
 * @param {number[]} ring 口裂を一周する頂点番号
 * @param {number} N 既存頂点数
 * @param {number} pxPerMm
 * @returns {{extra: {pos:number[][], disp:number[][], back:number}[], texTris:number[], darkTris:number[], ring:number[], aperture:object[], normal:number[]} | null}
 */
export function buildMouth(points, ring, N, pxPerMm) {
  if (!ring || ring.length < 6) return null;
  // 口角（x が最小・最大の頂点）で輪を上下2本の鎖に分ける
  let iL = 0, iR = 0;
  ring.forEach((v, k) => {
    if (points[v].x < points[ring[iL]].x) iL = k;
    if (points[v].x > points[ring[iR]].x) iR = k;
  });
  const walk = (from, to) => {
    const out = [];
    for (let k = from; ; k = (k + 1) % ring.length) { out.push(ring[k]); if (k === to) break; }
    return out;
  };
  let a = walk(iL, iR), b = walk(iR, iL).reverse(); // どちらも 左口角 → 右口角
  const meanY = (c) => c.reduce((s, v) => s + points[v].y, 0) / c.length;
  const [upper, lower] = meanY(a) <= meanY(b) ? [a, b] : [b, a];
  if (upper.length < 2 || lower.length < 2) return null;

  // 鎖上で x に対応する点を2頂点の線形補間で表す
  const lerpOn = (chain, x) => {
    for (let k = 1; k < chain.length; k++) {
      const p0 = points[chain[k - 1]], p1 = points[chain[k]];
      const lo = Math.min(p0.x, p1.x), hi = Math.max(p0.x, p1.x);
      if (x >= lo && x <= hi) {
        const t = hi - lo < 1e-6 ? 0.5 : (x - p0.x) / (p1.x - p0.x);
        return [[chain[k - 1], 1 - t], [chain[k], t]];
      }
    }
    const last = chain[chain.length - 1];
    return [[last, 1]];
  };
  const xL = points[upper[0]].x, xR = points[upper[upper.length - 1]].x;

  const extra = [];
  const extraPt = []; // 変形前の2D座標（三角形分割用）
  const add = (pos, disp, back = 0) => {
    extra.push({ pos, disp, back });
    const p = pos.reduce((s, [i, w]) => ({ x: s.x + points[i].x * w, y: s.y + points[i].y * w }), { x: 0, y: 0 });
    extraPt.push(p);
    return N + extra.length - 1;
  };

  // 上下の境目（分割線）に並ぶ点。上側コピーは上唇、下側コピーは下唇とともに動く
  const midU = [], midL = [];
  for (let k = 1; k <= MID_POINTS; k++) {
    const x = xL + (xR - xL) * (k / (MID_POINTS + 1));
    const U = lerpOn(upper, x), L = lerpOn(lower, x);
    const pos = [...U.map(([i, w]) => [i, w * 0.5]), ...L.map(([i, w]) => [i, w * 0.5])];
    midU.push(add(pos, U));
    midL.push(add(pos, L));
  }

  const P = (v) => (v < N ? points[v] : extraPt[v - N]);
  const tri = (poly) => {
    const out = [];
    // earClip は points[v].x / .y を読むだけなので、追加頂点も引ける参照表を渡す
    const lookup = new Proxy({}, { get: (_, k) => P(Number(k)) });
    for (const [p, q, r] of earClip(poly, lookup)) {
      const cr = (P(q).x - P(p).x) * (P(r).y - P(p).y) - (P(r).x - P(p).x) * (P(q).y - P(p).y);
      if (cr > 0) out.push(p, r, q); else out.push(p, q, r); // 表向き（画像座標で外積が負）
    }
    return out;
  };
  // 上半分: 上の鎖（左→右）＋ 分割線（右→左）。下半分も同様
  const texTris = [
    ...tri([...upper, ...midU.slice().reverse()]),
    ...tri([...lower, ...midL.slice().reverse()]),
  ];

  // 奥の口腔（暗色）: 口裂の輪と同じ形で、唇と一緒に動き、4mm 奥に置く
  const back = 4 * pxPerMm;
  const dark = ring.map((v) => add([[v, 1]], [[v, 1]], back));
  const darkTris = tri(dark);

  // 2Dで口裂の内側だけを塗り直すための対応点。輪郭の折れ点をすべて含める。
  // 上下が交差した部分は描画時に閉じ、反転した暗い面を作らない。
  const xs = [...new Set([...upper, ...lower].map((i) => points[i].x))].sort((u, v) => u - v);
  const aperture = xs.map((x) => ({ upper: lerpOn(upper, x), lower: lerpOn(lower, x) }));
  const left = points[upper[0]], right = points[upper[upper.length - 1]];
  const dx = right.x - left.x, dy = right.y - left.y, length = Math.hypot(dx, dy) || 1;
  return { extra, texTris, darkTris, ring: [...ring], aperture, normal: [-dy / length, dx / length] };
}
