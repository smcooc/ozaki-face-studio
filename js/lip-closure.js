/**
 * 口唇閉鎖の表示補助。
 *
 * 元写真の口裂を広げない範囲で、変形後の上下唇を近づける幾何学的な拘束。
 * 筋活動・口唇閉鎖能や治療結果を予測する生体モデルではない。
 * 軟組織反応比率と computeField の結果は変更せず、modelField に保持する。
 */

const UPPER = [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308];
const LOWER = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308];
const OUTER_UPPER = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291];
const OUTER_LOWER = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291];
const CORNERS = new Set([61, 291, 78, 308]);
const supportCache = new WeakMap();
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 唇の赤い部分は一緒に移し、その周囲だけ滑らかに補間する。
// 鼻下より上・オトガイ・口角の外は固定し、鼻や顎の治療変位を上書きしない。
function getSupport(A) {
  if (supportCache.has(A)) return supportCache.get(A);
  const lipIds = new Set([...UPPER, ...LOWER, ...OUTER_UPPER, ...OUTER_LOWER, ...A.ulCore, ...A.llCore]);
  const xLeft = Math.min(A.F[61][0], A.F[291][0]);
  const xRight = Math.max(A.F[61][0], A.F[291][0]);
  const margin = Math.max(3 * A.mm, (xRight - xLeft) * 0.3);
  const top = A.F[2][1], bottom = A.F[199][1];
  const free = [];
  for (let i = 0; i < A.N; i++) {
    const f = A.F[i];
    if (!lipIds.has(i) && f[1] > top && f[1] < bottom && f[0] >= xLeft - margin && f[0] <= xRight + margin) free.push(i);
  }
  const result = { free, lipIds };
  supportCache.set(A, result);
  return result;
}

function interpolate(samples, x) {
  if (x <= samples[0].x) return samples[0].v;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    if (x <= b.x) {
      const t = clamp((x - a.x) / (b.x - a.x || 1), 0, 1);
      return [a.v[0] + (b.v[0] - a.v[0]) * t, a.v[1] + (b.v[1] - a.v[1]) * t];
    }
  }
  return samples[samples.length - 1].v;
}

const gapMm = (A, dF) => Math.max(0,
  A.F[14][1] + (dF?.[14]?.[1] || 0) - A.F[13][1] - (dF?.[13]?.[1] || 0)) / A.mm;

/**
 * @param {object} A buildAnatomy の返り値
 * @param {object} field computeField の未補正変位場。破壊的な変更は行わない。
 * @param {{enabled?:boolean,strength?:number}} options 強さは0〜1。0は完全に未補正。
 * @returns {object} 表示用 d3 / d2 / dF、未補正 modelField、補正の概要 lipClosure。
 *   元から開いた写真は、その開口量を上限として扱う。無変形の術前写真は閉じない。
 */
export function applyLipClosure(A, field, { enabled = true, strength = 1 } = {}) {
  const modelField = field.modelField || field;
  const amount = enabled && Number.isFinite(strength) ? clamp(strength, 0, 1) : 0;
  const beforeGapMm = gapMm(A);
  const info = {
    mode: 'preserve-baseline', enabled: Boolean(enabled), strength: amount, applied: false,
    beforeGapMm, modelGapMm: gapMm(A, modelField.dF), displayGapMm: gapMm(A, modelField.dF),
    maxCorrectionMm: 0, limited: false, projectionAligned: false,
  };
  const unchanged = () => ({ ...modelField, modelField, lipClosure: info });
  if (amount === 0) return unchanged();
  if (!(A.mm > 0) || !Number.isFinite(A.mm)) throw new RangeError('口唇補助に必要な画像の縮尺が不正です。');
  if (modelField.dF.length !== A.N || modelField.dF.some((v) => !v || v.length !== 3 || v.some((n) => !Number.isFinite(n)))) {
    throw new RangeError('口唇補助に必要な変位が不正です。');
  }
  // 無操作時の丸め誤差は補正しない。術前・適用度0の画素と形を保持する。
  if (modelField.dF.every((v) => v.every((n) => Math.abs(n) < 1e-7))) return unchanged();

  const { free, lipIds } = getSupport(A);
  const cy = new Float64Array(A.N), cz = new Float64Array(A.N);
  const samplesU = [], samplesL = [];
  // 1点の補助変位を顔面高の30%までに制限し、極端な入力の新たな折れ返りを抑える。
  // 30%は描画の安定化用上限であり、臨床反応率や治療可能量を表す値ではない。
  const maxShift = Math.max(1, Math.abs(A.F[152][1] - A.F[168][1])) * 0.3;
  for (let k = 0; k < UPPER.length; k++) {
    const u = UPPER[k], l = LOWER[k], fu = A.F[u], fl = A.F[l];
    const du = modelField.dF[u], dl = modelField.dF[l];
    const baseline = Math.max(0, fl[1] - fu[1]);
    const afterGap = fl[1] + dl[1] - fu[1] - du[1];
    const target = clamp(afterGap, 0, baseline);
    let y = (afterGap - target) * 0.5;
    // 側面で上下唇が離れないよう、前後の相対的な変位だけを打ち消す。
    // 元写真にある上唇・下唇の突出差と、両唇共通の前後移動は維持する。
    let z = (dl[2] - du[2]) * 0.5;
    const length = Math.hypot(y, z);
    if (length > maxShift) { const s = maxShift / length; y *= s; z *= s; info.limited = true; }
    cy[u] = y; cz[u] = z; cy[l] = -y; cz[l] = -z;
    samplesU.push({ x: fu[0], v: [y, z] });
    samplesL.push({ x: fl[0], v: [-y, -z] });
  }
  samplesU.sort((a, b) => a.x - b.x);
  samplesL.sort((a, b) => a.x - b.x);
  const upperSet = new Set([...OUTER_UPPER, ...A.ulCore]);
  const lowerSet = new Set([...OUTER_LOWER, ...A.llCore]);
  const innerSet = new Set([...UPPER, ...LOWER]);
  for (const i of lipIds) {
    if (innerSet.has(i) || CORNERS.has(i)) continue;
    const samples = upperSet.has(i) ? samplesU : lowerSet.has(i) ? samplesL : null;
    if (!samples) continue;
    const v = interpolate(samples, A.F[i][0]);
    cy[i] = v[0]; cz[i] = v[1];
  }
  // 隣接関係は口裂を横断しない標準メッシュ。拘束点を固定して周囲の変位を補間する。
  for (let iteration = 0; iteration < 180; iteration++) {
    let difference = 0;
    for (const i of free) {
      const neighbors = A.adjacency[i];
      if (!neighbors?.length) continue;
      let y = 0, z = 0;
      for (const j of neighbors) { y += cy[j]; z += cz[j]; }
      y /= neighbors.length; z /= neighbors.length;
      difference = Math.max(difference, Math.abs(y - cy[i]), Math.abs(z - cz[i]));
      cy[i] = y; cz[i] = z;
    }
    if (difference < 1e-6) break;
  }

  const dF = modelField.dF.map((d, i) => [d[0], d[1] + cy[i] * amount, d[2] + cz[i] * amount]);
  const d3 = new Float32Array(A.N * 3), d2 = new Float32Array(A.N * 2);
  let changed = false;
  for (let i = 0; i < A.N; i++) {
    const s = A.vecFromF(dF[i]);
    d3.set(s, i * 3);
    // ONでは3DのXY投影を共用する。既存の2D専用「赤唇を薄くする」近似は
    // 接触後に口裂を再び開くことがあるため、補助の強さに応じて取り除く。
    for (let axis = 0; axis < 2; axis++) {
      const approximation = modelField.d2[i * 2 + axis] - modelField.d3[i * 3 + axis];
      d2[i * 2 + axis] = d3[i * 3 + axis] + approximation * (1 - amount);
      if (Math.abs(d2[i * 2 + axis] - modelField.d2[i * 2 + axis]) > 1e-7) changed = true;
    }
    info.maxCorrectionMm = Math.max(info.maxCorrectionMm, Math.hypot(cy[i], cz[i]) * amount / A.mm);
  }
  info.applied = changed || info.maxCorrectionMm > 1e-7;
  info.displayGapMm = gapMm(A, dF);
  info.projectionAligned = amount === 1;
  return { ...modelField, d3, d2, dF, modelField, lipClosure: info };
}
