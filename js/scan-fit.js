/**
 * scan-fit.js
 * 実測スキャン（PLY/OBJ/STL）を写真由来の顔モデルへ位置合わせし、治療変形を乗せ、分析用の点を置き換えるための純粋関数群。
 * three.js に依存せず、node の `node --test tests/scan-fit.test.mjs` で検査できる。
 *
 * 座標の約束（HANDOFF §4 と exports.js の ozaki-face-surface/1 に合わせる）
 *   「モデル枠」= 鼻根（MediaPipe 168）原点、x 患者の左、y 上、z 前、単位 mm、右手系。
 *   顔座標 F（x 左・y 下・z 前・px）からは  M = [F.x, −F.y, F.z] / A.mm  で換算する（y を反転するだけ）。
 *   F は物理的には鏡像の座標系なので、実測スキャン（右手系）へ回転だけで合わせるにはこのモデル枠を使う必要がある。
 *   変換は  model ≈ s·R·scan + t （s 尺度、R 3×3 回転、t 平行移動）で表し、fit = { s, R, t, ... } とする。
 *
 * 位置の配列は Float32Array/number[] の平面配列（[x0,y0,z0,x1,...]）か、[x,y,z] の配列のどちらでも受け付ける。
 */

export const SCAN_FIT_SCHEMA = 'ozaki-scan-fit/1';
/** ICP の対応点が 1 点も無いとき（座標単位の選び間違い・タップ順の誤りなど）の案内 */
export const SCAN_NO_OVERLAP_MESSAGE = 'スキャンと顔モデルが重なりません。座標単位（mm/m）とタップの順序を確認してください。';
const finite = (n) => typeof n === 'number' && Number.isFinite(n);

/** [x,y,z] の配列・平面配列のどちらでも Float32Array(3N) にそろえる */
export function toFlat(positions) {
  if (positions instanceof Float32Array) return positions;
  if (ArrayBuffer.isView(positions)) return Float32Array.from(positions);
  if (!Array.isArray(positions)) throw new Error('点列の形式が不正です。');
  if (positions.length === 0) return new Float32Array(0);
  if (Array.isArray(positions[0]) || ArrayBuffer.isView(positions[0])) {
    const out = new Float32Array(positions.length * 3);
    positions.forEach((p, i) => { out[i * 3] = p[0]; out[i * 3 + 1] = p[1]; out[i * 3 + 2] = p[2]; });
    return out;
  }
  return Float32Array.from(positions);
}
const triplets = (positions) => {
  if (Array.isArray(positions) && (positions.length === 0 || Array.isArray(positions[0]) || ArrayBuffer.isView(positions[0]))) return positions.map((p) => [p[0], p[1], p[2]]);
  const flat = toFlat(positions), out = [];
  for (let i = 0; i < flat.length; i += 3) out.push([flat[i], flat[i + 1], flat[i + 2]]);
  return out;
};

// ---------------------------------------------------------------------------
// 小さな線形代数（3×3・4×4 だけ）
// ---------------------------------------------------------------------------
const mat3 = (f) => [[f(0, 0), f(0, 1), f(0, 2)], [f(1, 0), f(1, 1), f(1, 2)], [f(2, 0), f(2, 1), f(2, 2)]];
const transpose = (R) => mat3((i, j) => R[j][i]);
const det3 = (R) => R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
const mulMV = (R, v) => [R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2], R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2], R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2]];

/** 対称行列の固有分解（巡回ヤコビ法）。小さい行列専用。戻り値 { values, vectors（列が固有ベクトル） } */
export function symmetricEigen(A) {
  const n = A.length, a = A.map((row) => row.slice()), v = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off < 1e-24) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
      for (let k = 0; k < n; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
      for (let k = 0; k < n; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
    }
  }
  return { values: a.map((row, i) => row[i]), vectors: v };
}

const quaternionToMatrix = ([w, x, y, z]) => [
  [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
  [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
  [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
];

// ---------------------------------------------------------------------------
// 相似変換の推定（Horn 1987 の四元数法。3 点でも共面でも安定。det(R)=+1 を保証）
// ---------------------------------------------------------------------------
/**
 * 対応する点列（3 点以上）から model ≈ s·R·scan + t を最小二乗で解く。
 * @param {Array|Float32Array} scanPts  スキャン側の点（スキャンの単位）
 * @param {Array|Float32Array} modelPts モデル側の点（mm）
 * @param {{fixedScale?:number|null}} [o] fixedScale を与えると尺度は固定し回転・平行移動だけ解く
 * @returns {{s:number,R:number[][],t:number[],rmsMm:number,count:number}}
 */
export function alignByLandmarks(scanPts, modelPts, { fixedScale = null } = {}) {
  const X = triplets(scanPts), Y = triplets(modelPts);
  const n = X.length;
  if (n < 3 || Y.length !== n) throw new Error('位置合わせには対応する3点以上が必要です。');
  for (const p of [...X, ...Y]) if (!p.every(finite)) throw new Error('位置合わせの点に不正な数値があります。');
  const mean = (P) => P.reduce((m, p) => [m[0] + p[0] / n, m[1] + p[1] / n, m[2] + p[2] / n], [0, 0, 0]);
  const mx = mean(X), my = mean(Y);
  const Xc = X.map((p) => [p[0] - mx[0], p[1] - mx[1], p[2] - mx[2]]), Yc = Y.map((p) => [p[0] - my[0], p[1] - my[1], p[2] - my[2]]);
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let xx = 0;
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S[i][j] += Xc[k][i] * Yc[k][j];
    xx += Xc[k][0] ** 2 + Xc[k][1] ** 2 + Xc[k][2] ** 2;
  }
  if (xx < 1e-12) throw new Error('スキャン上の点が重なっています。別の場所をタップしてください。');
  // 3 点が一直線上だと回転が定まらない（三角形の面積で確認）
  if (n === 3) {
    const area = (P) => { const u = [P[1][0] - P[0][0], P[1][1] - P[0][1], P[1][2] - P[0][2]], v = [P[2][0] - P[0][0], P[2][1] - P[0][1], P[2][2] - P[0][2]]; return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]); };
    const edge = (P) => Math.max(...[[0, 1], [1, 2], [0, 2]].map(([a, b]) => Math.hypot(P[a][0] - P[b][0], P[a][1] - P[b][1], P[a][2] - P[b][2])));
    if (area(X) < 1e-3 * edge(X) ** 2 || area(Y) < 1e-3 * edge(Y) ** 2) throw new Error('3点が一直線上にあります。鼻根・鼻尖・オトガイを別々にタップしてください。');
  }
  const [[Sxx, Sxy, Sxz], [Syx, Syy, Syz], [Szx, Szy, Szz]] = S;
  const N = [
    [Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
    [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
    [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy],
    [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz],
  ];
  const { values, vectors } = symmetricEigen(N);
  let best = 0;
  for (let i = 1; i < 4; i++) if (values[i] > values[best]) best = i;
  const q = vectors.map((row) => row[best]);
  const norm = Math.hypot(...q) || 1;
  const R = quaternionToMatrix(q.map((v) => v / norm));
  let s = fixedScale;
  if (s == null) {
    let dot = 0;
    for (let k = 0; k < n; k++) { const r = mulMV(R, Xc[k]); dot += r[0] * Yc[k][0] + r[1] * Yc[k][1] + r[2] * Yc[k][2]; }
    s = dot / xx;
  }
  if (!finite(s) || s <= 0) throw new Error('尺度を推定できません。タップの順序（鼻根→鼻尖→オトガイ）を確認してください。');
  const rm = mulMV(R, mx);
  const t = [my[0] - s * rm[0], my[1] - s * rm[1], my[2] - s * rm[2]];
  const fit = { s, R, t };
  let sum = 0;
  for (let k = 0; k < n; k++) { const p = applyFit(fit, X[k]); sum += (p[0] - Y[k][0]) ** 2 + (p[1] - Y[k][1]) ** 2 + (p[2] - Y[k][2]) ** 2; }
  return { s, R, t, rmsMm: Math.sqrt(sum / n), count: n };
}

/** 点 p（スキャン座標）をモデル枠へ */
export function applyFit(fit, p) {
  const r = mulMV(fit.R, p);
  return [fit.s * r[0] + fit.t[0], fit.s * r[1] + fit.t[1], fit.s * r[2] + fit.t[2]];
}
/** 点列全体をモデル枠へ（Float32Array(3N)） */
export function applyFitAll(fit, positions) {
  const P = toFlat(positions), out = new Float32Array(P.length), { s, R, t } = fit;
  for (let i = 0; i < P.length; i += 3) {
    const x = P[i], y = P[i + 1], z = P[i + 2];
    out[i] = s * (R[0][0] * x + R[0][1] * y + R[0][2] * z) + t[0];
    out[i + 1] = s * (R[1][0] * x + R[1][1] * y + R[1][2] * z) + t[1];
    out[i + 2] = s * (R[2][0] * x + R[2][1] * y + R[2][2] * z) + t[2];
  }
  return out;
}
/** 逆変換（モデル枠 → スキャン座標）。R は直交なので転置が逆行列 */
export function invertFit(fit) {
  const Rt = transpose(fit.R), s = 1 / fit.s, rt = mulMV(Rt, fit.t);
  return { s, R: Rt, t: [-s * rt[0], -s * rt[1], -s * rt[2]] };
}

// ---------------------------------------------------------------------------
// 最近傍探索用の一様グリッド（セル幅 ≥ 探索半径なら隣接 27 セルで十分）
// ---------------------------------------------------------------------------
export class PointGrid {
  /** @param {Float32Array|Array} positions @param {number} cellSize 探索半径以上にする */
  constructor(positions, cellSize) {
    this.P = toFlat(positions);
    this.count = this.P.length / 3;
    if (!finite(cellSize) || cellSize <= 0) throw new Error('グリッドのセル幅が不正です。');
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this.P.length; i += 3) for (let a = 0; a < 3; a++) { const v = this.P[i + a]; if (v < min[a]) min[a] = v; if (v > max[a]) max[a] = v; }
    if (!this.count) { min.fill(0); max.fill(0); }
    // セル数が多すぎるときはセルを粗くする（粗くしても隣接 27 セルの探索は正しいまま）
    let cell = cellSize;
    for (;;) {
      const dims = [0, 1, 2].map((a) => Math.floor((max[a] - min[a]) / cell) + 1);
      if (dims[0] * dims[1] * dims[2] <= 2 ** 40) { this.dims = dims; break; }
      cell *= 2;
    }
    this.cell = cell; this.min = min;
    this.cells = new Map();
    for (let i = 0; i < this.count; i++) {
      const key = this._key(this._ix(this.P[i * 3], 0), this._ix(this.P[i * 3 + 1], 1), this._ix(this.P[i * 3 + 2], 2));
      const bucket = this.cells.get(key);
      if (bucket) bucket.push(i); else this.cells.set(key, [i]);
    }
  }
  _ix(v, a) { return Math.max(0, Math.min(this.dims[a] - 1, Math.floor((v - this.min[a]) / this.cell))); }
  _key(ix, iy, iz) { return (ix * this.dims[1] + iy) * this.dims[2] + iz; }
  /** 最近傍 1 点。maxDist 以内に無ければ null */
  nearest(x, y, z, maxDist) {
    const r = this.kNearest(x, y, z, 1, maxDist);
    return r.length ? r[0] : null;
  }
  /** 近い順に最大 k 点（maxDist 以内）。[{ index, dist }] */
  kNearest(x, y, z, k, maxDist) {
    const P = this.P, limit = maxDist * maxDist, out = [];
    const cx = this._ix(x, 0), cy = this._ix(y, 1), cz = this._ix(z, 2);
    const reach = Math.max(1, Math.ceil(maxDist / this.cell));
    for (let ix = Math.max(0, cx - reach); ix <= Math.min(this.dims[0] - 1, cx + reach); ix++)
      for (let iy = Math.max(0, cy - reach); iy <= Math.min(this.dims[1] - 1, cy + reach); iy++)
        for (let iz = Math.max(0, cz - reach); iz <= Math.min(this.dims[2] - 1, cz + reach); iz++) {
          const bucket = this.cells.get(this._key(ix, iy, iz));
          if (!bucket) continue;
          for (const i of bucket) {
            const d2 = (P[i * 3] - x) ** 2 + (P[i * 3 + 1] - y) ** 2 + (P[i * 3 + 2] - z) ** 2;
            if (d2 > limit) continue;
            if (out.length < k || d2 < out[out.length - 1].d2) {
              let pos = out.length;
              while (pos > 0 && out[pos - 1].d2 > d2) pos--;
              out.splice(pos, 0, { index: i, d2 });
              if (out.length > k) out.pop();
            }
          }
        }
    return out.map((e) => ({ index: e.index, dist: Math.sqrt(e.d2) }));
  }
}

// ---------------------------------------------------------------------------
// ICP（点対点）。顔モデルの各頂点からスキャンの最近傍点を探し、対応から相似変換を解き直す
// ---------------------------------------------------------------------------
/**
 * @param {Float32Array|Array} scanPositions スキャン全頂点（スキャン座標）
 * @param {Float32Array|Array} modelPositions 顔モデルの頂点（モデル枠 mm）
 * @param {{s,R,t}} init 初期変換（alignByLandmarks の結果）
 * @param {{iterations?:number,maxDistMm?:number,scale?:boolean,minPairs?:number}} [o] scale=true で尺度も解く（単位不明のとき）。既定は固定
 * @returns {{s,R,t,rmsMm:number,used:number,iterations:number}}
 *   対応点が 1 点も無いときは SCAN_NO_OVERLAP_MESSAGE の例外にする（汎用の「位置合わせデータが不正」にしない）。
 *   minPairs 未満のときは反復せず初期変換のまま返す（used で判別できる。fitScanToModel が fit.warning を付ける）。
 */
export function refineIcp(scanPositions, modelPositions, init, { iterations = 20, maxDistMm = 8, scale = false, minPairs = 12 } = {}) {
  const scan = toFlat(scanPositions), model = toFlat(modelPositions);
  if (!init || !finite(init.s) || init.s <= 0) throw new Error('初期変換が不正です。');
  let fit = { s: init.s, R: init.R.map((r) => r.slice()), t: init.t.slice() };
  // グリッドはスキャン座標で 1 回だけ作る。モデル頂点を逆変換して探す
  const grid = new PointGrid(scan, maxDistMm / fit.s);
  const M = model.length / 3;
  const pairs = (f) => {
    const inv = invertFit(f), X = [], Y = [], reach = maxDistMm / f.s;
    let sum = 0;
    for (let i = 0; i < M; i++) {
      const m = [model[i * 3], model[i * 3 + 1], model[i * 3 + 2]];
      if (!m.every(finite)) continue;
      const q = applyFit(inv, m), hit = grid.nearest(q[0], q[1], q[2], reach);
      if (!hit) continue;
      const p = [scan[hit.index * 3], scan[hit.index * 3 + 1], scan[hit.index * 3 + 2]];
      X.push(p); Y.push(m);
      sum += (hit.dist * f.s) ** 2;
    }
    return { X, Y, rms: X.length ? Math.sqrt(sum / X.length) : Infinity };
  };
  let done = 0, current = pairs(fit);
  for (let it = 0; it < iterations; it++) {
    if (current.X.length < Math.max(3, minPairs)) break;
    const next = alignByLandmarks(current.X, current.Y, { fixedScale: scale ? null : fit.s });
    const moved = Math.hypot(...next.t.map((v, i) => v - fit.t[i])) + Math.abs(next.s - fit.s) * 100 +
      Math.max(...[0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => Math.abs(next.R[i][j] - fit.R[i][j])))) * 100;
    fit = { s: next.s, R: next.R, t: next.t };
    done = it + 1;
    current = pairs(fit);
    if (moved < 1e-5) break;
  }
  if (!current.X.length) throw new Error(SCAN_NO_OVERLAP_MESSAGE);
  return { s: fit.s, R: fit.R, t: fit.t, rmsMm: current.rms, used: current.X.length, iterations: done };
}

// ---------------------------------------------------------------------------
// 治療変位の受け渡し（顔モデルの近傍 k 点の逆距離重み）
//   顔の表面上のスキャン頂点は、最も近い顔モデルの点から数 mm 離れているのがふつう（検出点の間隔は 5〜8mm）。
//   そこで最近点距離が innerMm 以内なら変位をそのまま（重みの和 1）受け渡し、innerMm〜radiusMm の間で
//   (1−t)^2 で 0 へ減衰させる（t=(d−inner)/(radius−inner)。photo-context の外周の帯と同じ形）。
//   以前は距離 0 から減衰していたため、実在スキャンでは表面の点でも変位が約半分になっていた（2026-10-21 レビューで修正）。
// ---------------------------------------------------------------------------
/**
 * スキャン各頂点に対する顔モデル頂点の重みを前計算する（変位が変わるたびに applyTransfer で使う）。
 * @returns {{indices:Uint32Array,weights:Float32Array,k:number,count:number,reached:Uint8Array}}
 */
export function buildTransfer(scanPositions, modelPositions, { k = 6, radiusMm = 25, innerMm = 8 } = {}) {
  const scan = toFlat(scanPositions), model = toFlat(modelPositions);
  if (!finite(radiusMm) || radiusMm <= 0 || !finite(innerMm) || innerMm < 0 || !Number.isInteger(k) || k < 1) throw new Error('変位の受け渡し条件が不正です。');
  const inner = Math.min(innerMm, radiusMm * 0.9);
  const count = scan.length / 3;
  const grid = new PointGrid(model, radiusMm);
  const indices = new Uint32Array(count * k), weights = new Float32Array(count * k), reached = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const near = grid.kNearest(scan[i * 3], scan[i * 3 + 1], scan[i * 3 + 2], k, radiusMm);
    if (!near.length) continue;
    reached[i] = 1;
    const t = Math.max(0, (near[0].dist - inner) / (radiusMm - inner));
    const f = (1 - Math.min(1, t)) ** 2;   // 表面付近（inner 以内）は 1、そこから外側の半径まで 0 へ減衰
    if (near[0].dist < 1e-4) { indices[i * k] = near[0].index; weights[i * k] = f; continue; }   // 頂点が一致するときはその変位そのもの
    let sum = 0;
    for (const n of near) sum += 1 / n.dist;
    near.forEach((n, j) => { indices[i * k + j] = n.index; weights[i * k + j] = f * (1 / n.dist) / sum; });
  }
  return { indices, weights, k, count, reached };
}
/** 前計算した重みで変位（モデル頂点ごと [dx,dy,dz]、平面配列）をスキャン頂点へ写す */
export function applyTransfer(transfer, displacement, out = null) {
  const D = toFlat(displacement), { indices, weights, k, count } = transfer;
  const result = out && out.length === count * 3 ? out : new Float32Array(count * 3);
  result.fill(0);
  for (let i = 0; i < count; i++) for (let j = 0; j < k; j++) {
    const w = weights[i * k + j];
    if (!w) continue;
    const m = indices[i * k + j] * 3;
    result[i * 3] += w * D[m]; result[i * 3 + 1] += w * D[m + 1]; result[i * 3 + 2] += w * D[m + 2];
  }
  return result;
}
/**
 * スキャン各頂点の治療変位を顔モデルの変位から内挿する（Float32Array(3N)）。
 * @param {Float32Array|Array} scanPositionsModelFrame 位置合わせ済みスキャン（モデル枠 mm）
 * @param {Float32Array|Array} modelPositions 顔モデル頂点（モデル枠 mm）
 * @param {Float32Array|Array} modelDisplacement 顔モデル頂点の変位（同じ枠・mm）
 */
export function transferDisplacement(scanPositionsModelFrame, modelPositions, modelDisplacement, options = {}) {
  return applyTransfer(buildTransfer(scanPositionsModelFrame, modelPositions, options), modelDisplacement);
}

// ---------------------------------------------------------------------------
// 分析用: 顔モデルの各ランドマークをスキャン表面の最近傍点へ置き換える
// ---------------------------------------------------------------------------
/**
 * @returns {{positions:Float32Array,matched:Uint8Array,distances:Float32Array}} 未一致の点は元の位置のまま・matched=0
 */
export function snapLandmarks(modelPositions, scanPositions, { maxDistMm = 3 } = {}) {
  const model = toFlat(modelPositions), scan = toFlat(scanPositions);
  if (!finite(maxDistMm) || maxDistMm <= 0) throw new Error('対応点の距離上限が不正です。');
  const count = model.length / 3, grid = new PointGrid(scan, maxDistMm);
  const positions = Float32Array.from(model), matched = new Uint8Array(count), distances = new Float32Array(count).fill(NaN);
  for (let i = 0; i < count; i++) {
    const m = [model[i * 3], model[i * 3 + 1], model[i * 3 + 2]];
    if (!m.every(finite)) continue;
    const hit = grid.nearest(m[0], m[1], m[2], maxDistMm);
    if (!hit) continue;
    positions.set(scan.subarray(hit.index * 3, hit.index * 3 + 3), i * 3);
    matched[i] = 1; distances[i] = hit.dist;
  }
  return { positions, matched, distances };
}

// ---------------------------------------------------------------------------
// 単位と全体の手順
// ---------------------------------------------------------------------------
/** スキャンの単位 → mm への尺度（不明は null） */
export function unitScale(unit) { return unit === 'mm' ? 1 : unit === 'm' ? 1000 : unit === 'cm' ? 10 : null; }
/** 推定した尺度から単位を推定（±20% の範囲）。合わなければ 'unknown' */
export function estimateUnit(s) {
  for (const [unit, k] of [['mm', 1], ['m', 1000], ['cm', 10], ['inch', 25.4]]) if (finite(s) && Math.abs(s / k - 1) < 0.2) return unit;
  return 'unknown';
}

/**
 * 3 点タップ → 相似変換 → ICP をまとめて行い、保存用の fit を返す。
 * @param {object} o
 * @param {Float32Array|Array} o.scanPositions スキャン全頂点（スキャン座標）
 * @param {Array} o.taps スキャン上の 3 点 [鼻根, 鼻尖, オトガイ]（スキャン座標）
 * @param {Array} o.modelLandmarks 顔モデルの対応 3 点（モデル枠 mm）
 * @param {Float32Array|Array} o.modelPositions 顔モデル全頂点（モデル枠 mm）
 * @param {string} [o.unit='unknown'] mm/m/cm なら尺度を固定、unknown なら 3 点と ICP で推定
 * @param {number} [o.pxPerMm] 位置合わせに使ったモデル枠の px/mm（A.mm）。fit.fitPxPerMm に残し、後で瞳孔間距離の換算が変わったときに
 *   fitAtScale で写真 px 上の一致を保つ換算をする（2026-10-22 レビュー指摘: IPD を変えると overlay がずれていた）
 * @param {number} [o.minPairs=12] ICP の対応点がこれ未満なら fit.warning を付ける
 */
export function fitScanToModel({ scanPositions, taps, modelLandmarks, modelPositions, unit = 'unknown', iterations = 20, maxDistMm = 8, pxPerMm = null, minPairs = 12 }) {
  if (!Array.isArray(taps) || taps.length !== 3) throw new Error('鼻根・鼻尖・オトガイの3点をタップしてください。');
  const fixed = unitScale(unit);
  const landmark = alignByLandmarks(taps, modelLandmarks, { fixedScale: fixed });
  const icp = refineIcp(scanPositions, modelPositions, landmark, { iterations, maxDistMm, scale: fixed == null, minPairs });   // 対応点 0 件は SCAN_NO_OVERLAP_MESSAGE の例外
  const fit = {
    schema: SCAN_FIT_SCHEMA, s: icp.s, R: icp.R, t: icp.t, rmsMm: icp.rmsMm, landmarkRmsMm: landmark.rmsMm,
    taps: taps.map((p) => [p[0], p[1], p[2]]), unitAssumed: fixed != null ? unit : estimateUnit(icp.s),
    usedVertices: icp.used, iterations: icp.iterations, maxDistMm, frame: 'ozaki-face-surface/1', createdAt: new Date().toISOString(),
  };
  if (finite(pxPerMm) && pxPerMm > 0) fit.fitPxPerMm = pxPerMm;
  if (icp.used < Math.max(3, minPairs)) fit.warning = `ICPで対応した顔モデルの点が少ない（${icp.used}点）ため、${icp.iterations ? '位置合わせが不確かです' : '3点タップだけの位置合わせです'}。座標単位（mm/m）とタップの順序を確認してください。`;
  return validateScanFit(fit);
}

/**
 * 位置合わせ時の px/mm（fit.fitPxPerMm）と現在の px/mm が違うとき、写真 px 上の位置を保つように換算した fit を返す。
 *   モデル枠 M = F / mm なので、同じ写真 px に置くには M' = M · (mm_fit / mm_now)。つまり s' = s·k、t' = t·k（k = fitPxPerMm / pxPerMm）。
 *   fitPxPerMm の無い旧版の fit は換算しない（従来どおり現在の px/mm で表示）。
 * @returns {{fit:object,k:number,rescaled:boolean}} rescaled=false のときは fit は元のオブジェクトそのもの
 */
export function fitAtScale(fit, pxPerMm) {
  const from = fit?.fitPxPerMm;
  if (!fit || !finite(from) || from <= 0 || !finite(pxPerMm) || pxPerMm <= 0) return { fit, k: 1, rescaled: false };
  const k = from / pxPerMm;
  if (Math.abs(k - 1) < 1e-9) return { fit, k: 1, rescaled: false };
  return { fit: { ...fit, s: fit.s * k, t: fit.t.map((v) => v * k) }, k, rescaled: true };
}

/**
 * 保存・復元時の検証。既知のキーだけを数値として写し、直交でない R や非有限値は拒否する。
 * 保存形式 ozaki-scan-fit/1: { schema, s, R(3×3), t(3), rmsMm, landmarkRmsMm?, taps([x,y,z]×3), unitAssumed, usedVertices?, iterations?, maxDistMm?,
 *   fitPxPerMm?（位置合わせ時の px/mm。2026-10-22 追加）, warning?（対応点が少ないときの案内。2026-10-22 追加）, frame, createdAt? }
 *   追加した 2 つは任意のキーなので、旧版（既知のキーだけを写す）でもそのまま読める。
 */
export function validateScanFit(fit) {
  const bad = () => new Error('スキャンの位置合わせデータが不正です。');
  if (!fit || typeof fit !== 'object' || Array.isArray(fit) || fit.schema !== SCAN_FIT_SCHEMA) throw bad();
  if (!finite(fit.s) || fit.s <= 1e-6 || fit.s >= 1e6) throw bad();
  if (!Array.isArray(fit.R) || fit.R.length !== 3 || !fit.R.every((r) => Array.isArray(r) && r.length === 3 && r.every((v) => finite(v) && Math.abs(v) <= 1.001))) throw bad();
  const R = fit.R.map((r) => r.map(Number)), RtR = mat3((i, j) => R[0][i] * R[0][j] + R[1][i] * R[1][j] + R[2][i] * R[2][j]);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (Math.abs(RtR[i][j] - (i === j ? 1 : 0)) > 1e-3) throw bad();
  if (Math.abs(det3(R) - 1) > 1e-3) throw bad();   // 鏡像（det −1）は受け付けない
  if (!Array.isArray(fit.t) || fit.t.length !== 3 || !fit.t.every((v) => finite(v) && Math.abs(v) < 1e7)) throw bad();
  if (!finite(fit.rmsMm) || fit.rmsMm < 0 || fit.rmsMm > 1e5) throw bad();
  if (!Array.isArray(fit.taps) || fit.taps.length !== 3 || !fit.taps.every((p) => Array.isArray(p) && p.length === 3 && p.every((v) => finite(v) && Math.abs(v) < 1e9))) throw bad();
  const out = { schema: SCAN_FIT_SCHEMA, s: fit.s, R, t: fit.t.map(Number), rmsMm: fit.rmsMm, taps: fit.taps.map((p) => p.map(Number)),
    unitAssumed: ['mm', 'm', 'cm', 'inch'].includes(fit.unitAssumed) ? fit.unitAssumed : 'unknown', frame: 'ozaki-face-surface/1' };
  if (finite(fit.landmarkRmsMm) && fit.landmarkRmsMm >= 0) out.landmarkRmsMm = fit.landmarkRmsMm;
  if (Number.isInteger(fit.usedVertices) && fit.usedVertices >= 0) out.usedVertices = fit.usedVertices;
  if (Number.isInteger(fit.iterations) && fit.iterations >= 0) out.iterations = fit.iterations;
  if (finite(fit.maxDistMm) && fit.maxDistMm > 0) out.maxDistMm = fit.maxDistMm;
  if (finite(fit.fitPxPerMm) && fit.fitPxPerMm > 0 && fit.fitPxPerMm < 1e6) out.fitPxPerMm = fit.fitPxPerMm;
  if (typeof fit.warning === 'string' && fit.warning) out.warning = fit.warning.slice(0, 300);
  if (typeof fit.createdAt === 'string') out.createdAt = fit.createdAt.slice(0, 40);
  return out;
}

/** 顔座標 F（px、y 下）の点列 → モデル枠（mm、y 上）。A.F と A.mm から作る */
export function modelFrameFromF(F, mm) {
  const out = new Float32Array(F.length * 3);
  F.forEach((f, i) => {
    const ok = f && finite(f[0]) && finite(f[1]) && finite(f[2]);
    out[i * 3] = ok ? f[0] / mm : NaN; out[i * 3 + 1] = ok ? -f[1] / mm : NaN; out[i * 3 + 2] = ok ? f[2] / mm : NaN;
  });
  return out;
}
/** モデル枠（mm）の 1 点 → 顔座標 F（px、y 下） */
export function fFromModelFrame(p, mm) { return [p[0] * mm, -p[1] * mm, p[2] * mm]; }
