/**
 * multiview.js — 追加写真（左右の横顔・下から）からの奥行き融合（2026-10-21、担当 Claude）
 *
 * 正面写真 1 枚の MediaPipe の z（単眼の相対深度）は、個人差・撮影条件で浅く／不安定になりやすい。
 * 追加写真（斜め 30〜70° 程度の横顔・下から）の検出点を正面の 3D 点列に位置合わせし、
 * 各点の「奥行き（正面の z）」だけを統合して置き換える。x・y（写真上の位置）は変えないので、
 * テクスチャ・2D ワープ・平面の計測はそのまま。鼻根（168）の z も変えない（F 座標の原点を保つ）。
 *
 * 座標の約束（face-engine.detectFace と同じ）:
 *   x 画像右（＝患者の左）、y 画像下、z は MediaPipe 規約で手前（カメラ側）が負。単位はその写真の px。
 *   (x, y, z) は右手系（x 右・y 下・z 奥）。正面・追加写真とも同じ規約なので、写真間の変換は
 *   回転（det = +1）＋尺度＋平行移動（相似変換）で表せる。
 *
 * 数学の要点:
 *   1. 初期位置合わせ: 重み付き Umeyama（相似変換）。view の 3D 点 v_i を正面の 3D 点 m_i へ
 *        m_i ≈ s R v_i + t
 *      を最小二乗で解く（§umeyama）。重みは「view の向きで隠れる側」の点を下げる（§visibility）。
 *   2. 反復の位置合わせ: view の z（単眼推定で信頼できない）を使わず、view の画像内位置 (x', y') だけで
 *      弱透視カメラ
 *        x' ≈ s'·(u1·m) + b1,  y' ≈ s'·(u2·m) + b2
 *      を解く（u1, u2 は正規直交な行ベクトル、u3 = u1 × u2 が view の視線軸。§weakPerspectiveFit）。
 *   3. 奥行きの推定: 上式を正面の z（m_z）について解く。u1z·m_z = α、u2z·m_z = β（α, β は既知量）の最小二乗
 *        m_z = (u1z·α + u2z·β) / (u1z² + u2z²)、 u1z² + u2z² = 1 − u3z² = sin²θ
 *      （θ: view の視線と正面の z 軸のなす角）。推定の分散は 1/sin²θ に比例するので、
 *      重み w = sin²θ × 可視重み とする（真横に近いほど奥行きの情報が多い）。
 *   4. 統合: z = (w0·z_prior + Σ_v w_v·z_v) / (w0 + Σ_v w_v)。z_prior は正面の z を鼻根基準で k 倍したもの
 *      （k は view から最小二乗で推定した奥行き倍率。既存の「奥行き補正」と同じ考え方で、view に写らない側にも
 *      同じ倍率が及ぶ）。補正量の外れ値はメディアン ± 顔幅 × 0.25 に抑える。
 *   5. 2〜4 を数回反復する（浅い正面 z で求めた姿勢は角度が偏るが、融合した z で合わせ直すと収束する。
 *      yaw 45° の 1 枚で奥行き倍率の誤差は 1 反復ごとに約半分になる）。
 *
 * fuseDepth は純粋関数（DOM・MediaPipe 非依存）。検出は detectViewLandmarks に分けてある。
 */
import { detectFace, refineContourDepth } from './face-engine.js';
import { scaledPhotoSize, tryResizeJpeg } from './photo-resize.js';

export const DEPTH_FUSION_SCHEMA = 'ozaki-depth-fusion/1';
export const NASION = 168;
export const VIEW_SLOTS = ['left', 'right', 'basal'];

// --- 調整定数（根拠はそれぞれのコメント） ---------------------------------------------------------
const FRONT_Z_WEIGHT = 0.1;      // 正面写真の単眼 z の重み。視線角 ≈18° の view（sin²18° ≈ 0.095）と同等とみなす
const MIN_VIEW_DEG = 15;         // これより正面に近い view は奥行き情報が乏しい（sin²15° ≈ 0.07、画像内の雑音が 1/sin15° ≈ 3.9 倍に増幅される）
const MAX_VIEW_DEG = 75;         // これより真横に近い写真は MediaPipe の検出点（隠れた側）が信頼できないので使わない
const GROSS_RMS_RATIO = 0.15;    // 反復中の粗い上限: 位置合わせ残差（内れ値の RMS、正面 px）÷ 顔幅（顔幅 140mm で約 21mm）
const MAX_RMS_RATIO = 0.05;      // 収束後の上限: 残差 RMS ÷ 顔幅（約 7mm）
const MAX_MEDIAN_RATIO = 0.03;   // 収束後の上限: 残差のメディアン ÷ 顔幅（約 4mm。半数以上が合わない view は使わない）
const OUTLIER_SIGMA = 4;         // 残差が MAD 推定の σ の 4 倍を超える点は誤検出として除外（下限は顔幅 × OUTLIER_FLOOR）
const OUTLIER_FLOOR = 0.05;
const MIN_INLIER_RATIO = 0.7;    // 見えている点のうち内れ値がこれ未満なら使わない
const MIN_DEPTH_AGREEMENT = 0.7;  // 反復中の緩い下限: view 自身の z' と姿勢の整合 ρ（正面の z が浅い途中段階でも通る値）
const MIN_DEPTH_AGREEMENT_FINAL = 0.93; // 収束後の厳しい下限。実測（2026-10-21）: 同一人物の view は合成で 0.97〜1.0、実写真の同一視点で 0.99。
                                 // 別人（tests/fixtures の 2 枚を互いに view にした例）は 0.80〜0.90
const MAX_DIRECTION_DIFF_DEG = 15; // 収束後、z' だけから見た向きと位置合わせの向きの食い違いの上限。合成の同一人物は ≤7°、別人は 3〜22°（ρ と併用）
const MIN_VISIBLE_POINTS = 120;  // 可視重み > 0.5 の点がこれ未満なら姿勢が不安定なので使わない
const ITERATIONS = 8;            // §5 の反復回数（誤差 0.5^8 ≈ 0.4% まで収束）
const CLAMP_RATIO = 0.25;        // 補正量の外れ値を「メディアン ± 顔幅 × 0.25」に抑える
const VIS_RANGE = 0.4;           // 法線と視線の内積 0 → 0.4 で可視重み 0 → 1（約 24° より浅い入射は信頼しない）
const DEPTH_SCALE_RANGE = [0.5, 2.0]; // 奥行き倍率 k の範囲（既存の奥行き補正つまみ・3 点側貌合わせと同じ）
const MIN_POINTS = 468;          // MediaPipe の顔メッシュ点数（虹彩 10 点は任意）
const ALIGN_WEIGHT_FLOOR = 0.01; // 位置合わせ時だけ、隠れた点にも僅かな重みを残す（条件数の安定）

// --- 横顔での鼻の高さ補正（2026-10-27、担当 Claude。Face Lab v9 の lib/profile-depth.ts から移植） ---
// 鼻の点（v9 の nose と同じ。鼻根 168 は不動なので除く）
export const NOSE_IDS = [6, 197, 195, 5, 4, 1, 19, 94, 2, 98, 327, 97, 326];
const NOSE_TIPS = [1, 4];
// カメラの向きを決める固定アンカー: 額・眼の周り・頬の内側（鼻先・口・輪郭を含まない。v9 の CAMERA_ANCHORS）
export const CAMERA_ANCHORS = [9, 151, 33, 133, 63, 105, 66, 107, 68, 69, 104, 108, 35, 111, 116, 117, 118, 123, 50, 101, 147, 187,
  263, 362, 293, 334, 296, 336, 298, 299, 333, 337, 265, 340, 345, 346, 347, 352, 280, 330, 376, 411];
const NOSE_SMOOTH_SELF = 0.9;    // 鼻の補正量の平滑化は「自分 0.9 ＋ 隣の平均 0.1」だけ（v9 と同じ）。顔全体と同じ 50% の平滑化は
                                 //   鼻尖の山を削り、4mm 低い鼻を 0.5〜0.7mm 低いまま残した（2026-10-27、サンプル写真 2 枚での実測）
const NEAR_SIDE_MARGIN = 0.015;  // 横向き（|yaw| ≥ 20°）のときは、正中から顔幅 × 1.5% より向こう側のアンカーを使わない（v9 と同じ。
                                 //   MediaPipe は隠れた側の点も推測で埋めるため）
// 確認用の写真（統合に使わない別のフレーム）での判定。v9 は顔幅比で 鼻の平均 +0.001・各点 +0.002 だけの悪化を許した。
// 実際の検出点のばらつき（アンカーの残差の中央値）より厳しくはしない。
const CHECK_MEAN_TOL = 0.002;    // 鼻・顔全体の再投影 RMS が「補正前 + 顔幅 × 0.2%」以下
const CHECK_TIP_TOL = 0.004;     // 鼻尖 1・4 のそれぞれが「補正前 + 顔幅 × 0.4%（約 0.6mm）と アンカー残差の中央値 × 1.5 の大きい方」以下
const CHECK_ABS = 0.012;         // さらに補正後の鼻尖のずれ・鼻の RMS そのものが「顔幅 × 1.2%（約 1.7mm）と アンカー残差の中央値 × 3 の大きい方」以下。
                                 //   「補正前より良い」だけでは、鼻先の誤検出で 3mm 高くしすぎた補正も通った（2026-10-27 の合成例。
                                 //   v9 も全体の確認誤差に顔幅 1.8% の上限を置いていた）
const NOSE_SIDE_DIFF = 0.035;    // 左右の横顔それぞれから求めた鼻の点の奥行きの差の上限（顔幅比、約 5mm。v9 と同じ）。
const NOSE_SIDE_CONFLICTS = 2;   //   これを超える鼻の点が 2 つ以上なら統合しない（v9 の noseConflicts > 1）

// slot から見た「顔 → カメラ」方向の事前値（正面座標、右手系 x 右・y 下・z 奥。カメラは −z 側にある）。
// left＝患者の左側面を撮った写真＝カメラは画像右（+x）側、basal＝下から＝カメラは +y 側。
const SLOT_PRIOR = {
  left: [Math.SQRT1_2, 0, -Math.SQRT1_2],
  right: [-Math.SQRT1_2, 0, -Math.SQRT1_2],
  basal: [0, Math.SQRT1_2, -Math.SQRT1_2],
};
const FRONT_DIR = [0, 0, -1];

// ---------------------------------------------------------------------------------------------
// 小さな線形代数（3×3 まで。依存なし）
// ---------------------------------------------------------------------------------------------
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
const transpose3 = (m) => [[m[0][0], m[1][0], m[2][0]], [m[0][1], m[1][1], m[2][1]], [m[0][2], m[1][2], m[2][2]]];
const matmul3 = (a, b) => a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
const matvec3 = (m, v) => [dot3(m[0], v), dot3(m[1], v), dot3(m[2], v)];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const DEG = 180 / Math.PI;

/** 3×3 の逆行列（余因子法）。特異なら null */
function inv3(m) {
  const d = det3(m);
  if (!Number.isFinite(d) || Math.abs(d) < 1e-300) return null;
  const c = (r, s) => {
    const rows = [0, 1, 2].filter((i) => i !== r), cols = [0, 1, 2].filter((j) => j !== s);
    const minor = m[rows[0]][cols[0]] * m[rows[1]][cols[1]] - m[rows[0]][cols[1]] * m[rows[1]][cols[0]];
    return ((r + s) % 2 ? -1 : 1) * minor;
  };
  // inv = adj / det、adj[i][j] = cofactor(j, i)
  return [0, 1, 2].map((i) => [0, 1, 2].map((j) => c(j, i) / d));
}

/**
 * 対称 3×3 行列の固有分解（Jacobi 回転法）。
 * 戻り値 values[j] と vectors[k][j]（j 番目の固有ベクトルの k 成分）。S = V diag(values) Vᵀ。
 */
function jacobiEigen3(S) {
  const a = S.map((row) => row.slice());
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 60; sweep++) {
    const off = a[0][1] ** 2 + a[0][2] ** 2 + a[1][2] ** 2;
    const diag = a[0][0] ** 2 + a[1][1] ** 2 + a[2][2] ** 2;
    if (off <= 1e-30 * Math.max(diag, 1e-300)) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      // a[p][q] を 0 にする回転角: tan(2φ) = 2 a_pq / (a_qq − a_pp)
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
      for (let k = 0; k < 3; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
      for (let k = 0; k < 3; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
    }
  }
  return { values: [a[0][0], a[1][1], a[2][2]], vectors: v };
}

/** 3×3 の特異値分解 M = U diag(S) Vᵀ（S は降順、U・V は列ベクトルを vectors[k][j] の形で持つ） */
function svd3(M) {
  const { values, vectors } = jacobiEigen3(matmul3(transpose3(M), M));
  const order = [0, 1, 2].sort((i, j) => values[j] - values[i]);
  const V = [0, 1, 2].map((k) => order.map((j) => vectors[k][j]));
  const S = order.map((j) => Math.sqrt(Math.max(values[j], 0)));
  const cols = [];
  for (let j = 0; j < 3; j++) {
    const vj = [V[0][j], V[1][j], V[2][j]];
    const mv = matvec3(M, vj);
    cols.push(S[j] > 1e-9 * Math.max(S[0], 1e-300) ? mv.map((x) => x / S[j]) : null);
  }
  // 階数落ちの列は既存の列に直交する向きで補う
  for (let j = 0; j < 3; j++) {
    if (cols[j]) continue;
    const known = cols.filter(Boolean);
    if (known.length === 2) cols[j] = unit3(cross3(known[0], known[1]));
    else if (known.length === 1) {
      const ref = Math.abs(known[0][0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      cols[j] = unit3(cross3(known[0], ref));
    } else cols[j] = [j === 0 ? 1 : 0, j === 1 ? 1 : 0, j === 2 ? 1 : 0];
  }
  const U = [0, 1, 2].map((k) => cols.map((c) => c[k]));
  return { U, S, V };
}

const xyz = (p) => (Array.isArray(p) ? p : [p.x, p.y, p.z]);

/**
 * 重み付き Umeyama（相似変換）。dst_i ≈ s R src_i + t を最小二乗で解く。
 *   μs, μd: 重み付き平均、 Σ = (1/W) Σ w_i (d_i − μd)(s_i − μs)ᵀ、 σ² = (1/W) Σ w_i |s_i − μs|²
 *   Σ = U D Vᵀ、 R = U diag(1, 1, det(U V ᵀ)) Vᵀ、 s = tr(D diag(1,1,±1)) / σ²、 t = μd − s R μs
 * @param {([x,y,z]|{x,y,z})[]} src
 * @param {([x,y,z]|{x,y,z})[]} dst
 * @param {ArrayLike<number>} [weights]  省略時は等重み
 * @returns {{ s:number, R:number[][], t:number[], rms:number }}  R は行の配列（R[row][col]）
 */
export function umeyama(src, dst, weights = null) {
  const n = Math.min(src.length, dst.length);
  if (n < 3) throw new Error('位置合わせには 3 点以上が必要です。');
  const w = (i) => (weights ? weights[i] : 1);
  let W = 0;
  const mus = [0, 0, 0], mud = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const wi = w(i); if (!(wi > 0)) continue;
    const a = xyz(src[i]), b = xyz(dst[i]);
    W += wi;
    for (let k = 0; k < 3; k++) { mus[k] += wi * a[k]; mud[k] += wi * b[k]; }
  }
  if (!(W > 0)) throw new Error('位置合わせに使える点がありません。');
  for (let k = 0; k < 3; k++) { mus[k] /= W; mud[k] /= W; }
  const Sig = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let var_s = 0;
  for (let i = 0; i < n; i++) {
    const wi = w(i); if (!(wi > 0)) continue;
    const a = xyz(src[i]), b = xyz(dst[i]);
    const as = [a[0] - mus[0], a[1] - mus[1], a[2] - mus[2]], bd = [b[0] - mud[0], b[1] - mud[1], b[2] - mud[2]];
    for (let k = 0; k < 3; k++) for (let l = 0; l < 3; l++) Sig[k][l] += wi * bd[k] * as[l];
    var_s += wi * dot3(as, as);
  }
  for (let k = 0; k < 3; k++) for (let l = 0; l < 3; l++) Sig[k][l] /= W;
  var_s /= W;
  if (!(var_s > 1e-12)) throw new Error('位置合わせの点が一点に集まっています。');
  const { U, S, V } = svd3(Sig);
  const d = det3(U) * det3(V) < 0 ? -1 : 1;           // 鏡映を許さない（det R = +1）
  const Dfix = [1, 1, d];
  const R = [0, 1, 2].map((k) => [0, 1, 2].map((l) => U[k][0] * Dfix[0] * V[l][0] + U[k][1] * Dfix[1] * V[l][1] + U[k][2] * Dfix[2] * V[l][2]));
  const s = (S[0] + S[1] + d * S[2]) / var_s;
  const Rmu = matvec3(R, mus);
  const t = [mud[0] - s * Rmu[0], mud[1] - s * Rmu[1], mud[2] - s * Rmu[2]];
  let err = 0;
  for (let i = 0; i < n; i++) {
    const wi = w(i); if (!(wi > 0)) continue;
    const a = matvec3(R, xyz(src[i])), b = xyz(dst[i]);
    err += wi * ((s * a[0] + t[0] - b[0]) ** 2 + (s * a[1] + t[1] - b[1]) ** 2 + (s * a[2] + t[2] - b[2]) ** 2);
  }
  return { s, R, t, rms: Math.sqrt(err / W) };
}

// ---------------------------------------------------------------------------------------------
// 姿勢（弱透視カメラ）の表現: x' = s'·(u1·m) + b1、y' = s'·(u2·m) + b2、u3 = u1 × u2（view の視線軸、正面座標）
// ---------------------------------------------------------------------------------------------

/** Umeyama の (s, R, t) を弱透視の表現へ。v = (1/s) Rᵀ (m − t) なので s' = 1/s、u_k = R の k 列、b_k = −s'·(u_k·t) */
function poseFromUmeyama({ s, R, t }) {
  const sp = 1 / s;
  const U = [0, 1, 2].map((k) => [R[0][k], R[1][k], R[2][k]]);
  return { s: sp, U, b: [-sp * dot3(U[0], t), -sp * dot3(U[1], t)] };
}

/**
 * 弱透視カメラの重み付き最小二乗（view の画像内位置だけを使う）。
 *   まず線形に x' = A m + b（A は 2×3）を解き、A = (A Aᵀ)^{1/2} Q の極分解で Q（正規直交な行）に射影、
 *   尺度 s' = (σ1 + σ2)/2（Frobenius 最適）。b は重み付き重心で再計算する。
 */
function weakPerspectiveFit(mx, my, mz, vx, vy, w, M) {
  let W = 0, cm = [0, 0, 0], cx = 0, cy = 0;
  for (let i = 0; i < M; i++) { const wi = w[i]; if (!(wi > 0)) continue; W += wi; cm[0] += wi * mx[i]; cm[1] += wi * my[i]; cm[2] += wi * mz[i]; cx += wi * vx[i]; cy += wi * vy[i]; }
  if (!(W > 0)) throw new Error('位置合わせに使える点がありません。');
  cm = cm.map((v) => v / W); cx /= W; cy /= W;
  const Cmm = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], Cxm = [[0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < M; i++) {
    const wi = w[i]; if (!(wi > 0)) continue;
    const m = [mx[i] - cm[0], my[i] - cm[1], mz[i] - cm[2]], dx = vx[i] - cx, dy = vy[i] - cy;
    for (let k = 0; k < 3; k++) {
      for (let l = 0; l < 3; l++) Cmm[k][l] += wi * m[k] * m[l];
      Cxm[0][k] += wi * dx * m[k]; Cxm[1][k] += wi * dy * m[k];
    }
  }
  const inv = inv3(Cmm);
  if (!inv) throw new Error('検出点が平面的で姿勢を決められません。');
  const A = Cxm.map((row) => [0, 1, 2].map((j) => row[0] * inv[0][j] + row[1] * inv[1][j] + row[2] * inv[2][j]));
  // G = A Aᵀ（2×2 対称）の固有分解 → H⁻¹ = G^{-1/2}
  const g00 = dot3(A[0], A[0]), g01 = dot3(A[0], A[1]), g11 = dot3(A[1], A[1]);
  const tr = g00 + g11, det = g00 * g11 - g01 * g01;
  const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const l1 = tr / 2 + disc, l2 = Math.max(tr / 2 - disc, 0);
  if (!(l2 > 1e-12 * l1)) throw new Error('検出点が一直線に並んでいて姿勢を決められません。');
  const cand1 = [g01, l1 - g00], cand2 = [l1 - g11, g01];
  const e1 = unit2(Math.hypot(...cand1) >= Math.hypot(...cand2) ? cand1 : cand2);
  const e2 = [-e1[1], e1[0]];
  const s1 = Math.sqrt(l1), s2 = Math.sqrt(l2);
  // H⁻¹ = e1 e1ᵀ/σ1 + e2 e2ᵀ/σ2
  const Hinv = [[e1[0] * e1[0] / s1 + e2[0] * e2[0] / s2, e1[0] * e1[1] / s1 + e2[0] * e2[1] / s2],
                [e1[1] * e1[0] / s1 + e2[1] * e2[0] / s2, e1[1] * e1[1] / s1 + e2[1] * e2[1] / s2]];
  let u1 = [0, 1, 2].map((j) => Hinv[0][0] * A[0][j] + Hinv[0][1] * A[1][j]);
  let u2 = [0, 1, 2].map((j) => Hinv[1][0] * A[0][j] + Hinv[1][1] * A[1][j]);
  u1 = unit3(u1);
  const p = dot3(u2, u1); u2 = unit3([u2[0] - p * u1[0], u2[1] - p * u1[1], u2[2] - p * u1[2]]);
  const u3 = cross3(u1, u2);
  const sp = (s1 + s2) / 2;
  return { s: sp, U: [u1, u2, u3], b: [cx - sp * dot3(u1, cm), cy - sp * dot3(u2, cm)] };
}
const unit2 = (a) => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };

/** 姿勢での各点の画像内残差の大きさ（正面 px 換算 = view px ÷ s'） */
function inPlaneResiduals(pose, mx, my, mz, vx, vy, M) {
  const [u1, u2] = pose.U, res = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    const px = pose.s * (u1[0] * mx[i] + u1[1] * my[i] + u1[2] * mz[i]) + pose.b[0];
    const py = pose.s * (u2[0] * mx[i] + u2[1] * my[i] + u2[2] * mz[i]) + pose.b[1];
    res[i] = Math.hypot(vx[i] - px, vy[i] - py) / pose.s;
  }
  return res;
}
const weightedRms = (res, w, M) => { let e = 0, W = 0; for (let i = 0; i < M; i++) if (w[i] > 0) { e += w[i] * res[i] * res[i]; W += w[i]; } return W > 0 ? Math.sqrt(e / W) : Infinity; };

/** 姿勢から予測した view 座標の奥行き s'·(u3·m_i) と、view が持つ z'_i の重み付き相関係数（−1〜1。不定なら 0） */
function depthAgreement(pose, mx, my, mz, vz, w, M) {
  const u3 = pose.U[2];
  let W = 0, ma = 0, mb = 0;
  const a = new Float64Array(M);
  for (let i = 0; i < M; i++) { a[i] = pose.s * (u3[0] * mx[i] + u3[1] * my[i] + u3[2] * mz[i]); if (w[i] > 0) { W += w[i]; ma += w[i] * a[i]; mb += w[i] * vz[i]; } }
  if (!(W > 0)) return 0;
  ma /= W; mb /= W;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < M; i++) if (w[i] > 0) { const da = a[i] - ma, db = vz[i] - mb; sab += w[i] * da * db; saa += w[i] * da * da; sbb += w[i] * db * db; }
  return saa > 1e-12 && sbb > 1e-12 ? sab / Math.sqrt(saa * sbb) : 0;
}

/**
 * view 自身の z'（単眼推定）だけから見た視線方向。z'_i ≈ p·x_i + q·y_i + r·z_i + b の重み付き最小二乗で、
 * (p, q, r) は view の z 軸（u3）を正面座標で表したものに比例する（z' の尺度・浅さは方向に影響しない）。
 * 姿勢（画像内位置から求めた u3）と独立な手がかりなので、別人・別表情を「傾けた同じ顔」と解釈する誤りの検出に使う。
 * @returns {{ yawDeg:number, pitchDeg:number, angleDeg:number }|null}
 */
function poseFromDepth(mx, my, mz, vz, w, M) {
  let W = 0; const cm = [0, 0, 0]; let cz = 0;
  for (let i = 0; i < M; i++) if (w[i] > 0) { W += w[i]; cm[0] += w[i] * mx[i]; cm[1] += w[i] * my[i]; cm[2] += w[i] * mz[i]; cz += w[i] * vz[i]; }
  if (!(W > 0)) return null;
  for (let k = 0; k < 3; k++) cm[k] /= W; cz /= W;
  const Cmm = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], Czm = [0, 0, 0];
  for (let i = 0; i < M; i++) {
    if (!(w[i] > 0)) continue;
    const m = [mx[i] - cm[0], my[i] - cm[1], mz[i] - cm[2]], dz = vz[i] - cz;
    for (let k = 0; k < 3; k++) { for (let l = 0; l < 3; l++) Cmm[k][l] += w[i] * m[k] * m[l]; Czm[k] += w[i] * dz * m[k]; }
  }
  const inv = inv3(Cmm);
  if (!inv) return null;
  const coef = matvec3(inv, Czm);
  const len = Math.hypot(coef[0], coef[1], coef[2]);
  if (!(len > 1e-12)) return null;
  const cam = [-coef[0] / len, -coef[1] / len, -coef[2] / len];
  return { yawDeg: Math.atan2(cam[0], -cam[2]) * DEG, pitchDeg: Math.atan2(cam[1], Math.hypot(cam[0], cam[2])) * DEG, angleDeg: Math.acos(clamp(-cam[2], -1, 1)) * DEG };
}
/** yaw/pitch（度）→ 顔 → カメラ の単位ベクトル（poseFromDepth・報告値の逆変換） */
function camOf({ yawDeg, pitchDeg }) {
  const y = yawDeg / DEG, p = pitchDeg / DEG;
  return [Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)];
}

/** 補正量 delta の外れ値を「メディアン ± 顔幅 × CLAMP_RATIO」に抑える（検査のために公開。新しい配列を返す） */
export function clampDeltas(delta, faceWidth) {
  const med = median(delta), band = CLAMP_RATIO * faceWidth;
  return Float64Array.from(delta, (d) => clamp(d, med - band, med + band));
}

/**
 * 各点の奥行き推定（§3）。view の (x', y') と正面の (x, y) から正面座標の z を解く。
 *   α = (x' − b1)/s' − u1x·x − u1y·y、 β = (y' − b2)/s' − u2x·x − u2y·y
 *   z = (u1z·α + u2z·β) / (u1z² + u2z²)
 */
function estimateDepth(pose, mx, my, vx, vy, M) {
  const [u1, u2] = pose.U, sin2 = u1[2] * u1[2] + u2[2] * u2[2];
  const z = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    const a = (vx[i] - pose.b[0]) / pose.s - u1[0] * mx[i] - u1[1] * my[i];
    const b = (vy[i] - pose.b[1]) / pose.s - u2[0] * mx[i] - u2[1] * my[i];
    z[i] = (u1[2] * a + u2[2] * b) / sin2;
  }
  return z;
}

/**
 * 可視重み（§visibility）。顔を「中心が頭の中にある楕円体」とみなし、法線 n ∝ ((x−cx)/a², (y−cy)/b², (z−zBack)/c²) と
 * 顔→カメラ方向 cam の内積が 0 → VIS_RANGE で 0 → 1（smoothstep）。隠れた側（内積 < 0）は 0。
 * 顔メッシュは頭の前半分なので、楕円体の中心 zBack は最も奥の点より顔幅 × 0.3 だけ奥に置く。
 */
function visibility(fx, fy, z, cam, faceWidth, N, M) {
  let cx = 0, cy = 0, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < N; i++) { cx += fx[i]; cy += fy[i]; minY = Math.min(minY, fy[i]); maxY = Math.max(maxY, fy[i]); minZ = Math.min(minZ, z[i]); maxZ = Math.max(maxZ, z[i]); }
  cx /= N; cy /= N;
  const a = Math.max(faceWidth / 2, 1e-6), b = Math.max((maxY - minY) / 2, 1e-6);
  const zBack = maxZ + 0.3 * faceWidth, c = Math.max(zBack - minZ, 1e-6);
  const vis = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    const n = unit3([(fx[i] - cx) / (a * a), (fy[i] - cy) / (b * b), (z[i] - zBack) / (c * c)]);
    const t = clamp(dot3(n, cam) / VIS_RANGE, 0, 1);
    vis[i] = t * t * (3 - 2 * t);
  }
  return vis;
}

const median = (arr) => { const s = Float64Array.from(arr).sort(); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };

/** view 入力の検証と typed array 化 */
function prepareView(v, N) {
  const slot = typeof v?.slot === 'string' ? v.slot.slice(0, 20) : '';
  const report = { slot, yawDeg: null, pitchDeg: null, rmsPx: null, rmsMm: null, medianPx: null, weight: 0, used: false, reason: '', depthScale: null, visiblePoints: 0, depthAgreement: null, poseFromDepth: null, directionDiffDeg: null };
  const pts = v?.points;
  if (!Array.isArray(pts) || pts.length < MIN_POINTS) return { ok: false, report: { ...report, reason: '追加写真の検出点がありません（468 点以上が必要）。' } };
  const M = Math.min(N, pts.length);
  const vx = new Float64Array(M), vy = new Float64Array(M), vz = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    const p = pts[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return { ok: false, report: { ...report, reason: '追加写真の検出点に不正な値があります。' } };
    vx[i] = p.x; vy[i] = p.y; vz[i] = p.z;
  }
  return { ok: true, slot, M, vx, vy, vz, report, cam: null };
}

/**
 * 追加写真の検出点から奥行きを融合する（純粋関数。入力は変更しない）。
 * @param {object} o
 * @param {{x,y,z}[]} o.front  正面の検出点（face-engine.detectFace の points。MediaPipe 規約の z、px）
 * @param {{slot?:'left'|'right'|'basal', points:{x,y,z}[], width?:number, height?:number}[]} [o.views]
 * @param {number} [o.pxPerMm]  正面の px/mm（mm 表示用。省略可）
 * @param {number[][]} [o.adjacency]  指定すると融合後の z に face-engine.refineContourDepth（輪郭の平滑化）を同じ条件で掛ける
 *   （鼻 NOSE_IDS だけは平滑化を弱める）
 * @param {{slot?:string, points:{x,y,z}[]}[]} [o.checks]  確認用の写真（統合には使わない別のフレーム。自動撮影の各方向の 3 枚目）。
 *   渡すと、補正後の鼻が補正前より合わなくなっていないかを固定アンカーで合わせて確かめ、悪化していれば統合しない（z は正面のまま）
 * @returns {{
 *   schema:'ozaki-depth-fusion/1',
 *   z: Float32Array,        // 融合後の z（MediaPipe 規約、正面と同じ px 単位、長さ = front.length）
 *   frontZ: Float32Array,   // 入力の z の写し（再融合のときに front として戻すため）
 *   views: { slot, yawDeg, pitchDeg, rmsPx, rmsMm, weight, used, reason, depthScale, visiblePoints,
 *            depthAgreement, poseFromDepth:{yawDeg,pitchDeg,angleDeg}|null, directionDiffDeg }[],
 *          // yawDeg: 患者の左から撮ると正、pitchDeg: 下から撮ると正。weight = sin²θ。rmsPx: 画像内残差（正面 px）。
 *          // depthScale: この view から見た奥行き倍率 k_v。depthAgreement: view の z' と姿勢の整合 ρ（−1〜1）。
 *          // poseFromDepth: view の z' だけから見た向き、directionDiffDeg: それと位置合わせの向きの差（度）
 *   stats: { faceWidthPx, depthScale, usedViews, changedRmsPx, changedRmsMm, maxChangePx, iterations, frontWeight },
 *   check: null | { status:'confirmed'|'rejected'|'unchecked', reason, frames, checkedFrames, noseBefore, noseAfter（顔幅比）,
 *                   noseBeforeMm, noseAfterMm, views:{slot, ok, yawDeg, noseBefore, noseAfter, reason}[] },
 * }}
 */
export function fuseDepth({ front, views = [], pxPerMm = null, adjacency = null, checks = [], sameSession = false } = {}) {
  if (!Array.isArray(front) || front.length < MIN_POINTS) throw new Error('正面の検出点がありません（468 点以上が必要）。');
  // 同じ撮影（自動撮影）の写真で、統合に使わない確認用の写真もあるときは、view 自身の z′（MediaPipe が横顔で推測する奥行き）を
  // 使う判定（整合 ρ・z′ から見た向き）の代わりに、確認用の写真での再投影と左右の鼻の一致で確かめる（v9 と同じく横顔の z を読まない）。
  // 2026-10-27 の実測: 3D 表示を回した画像（サンプル写真の顔）の 45〜60° では ρ が 0.84〜0.96 にばらつき、半数以上が下限 0.93 で外れた。
  // 手動で追加した写真（別の日・別人の可能性がある）では従来どおり ρ で確かめる。
  const verifiedByChecks = sameSession === true && Array.isArray(checks) && checks.length > 0;
  const N = front.length;
  const fx = new Float64Array(N), fy = new Float64Array(N), fz = new Float64Array(N);
  let minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < N; i++) {
    const p = front[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) throw new Error('正面の検出点に不正な値があります。');
    fx[i] = p.x; fy[i] = p.y; fz[i] = p.z; minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
  }
  const faceWidth = maxX - minX;
  if (!(faceWidth > 1)) throw new Error('正面の検出点が狭すぎます。');
  if (!Array.isArray(views)) throw new Error('views は配列で渡してください。');
  const mm = Number.isFinite(pxPerMm) && pxPerMm > 0 ? pxPerMm : null;
  const nasZ = fz[NASION];
  const cands = views.map((v) => prepareView(v, N));

  let z = Float64Array.from(fz);
  let depthScale = 1, usedViews = 0, iterations = 0;
  /** §5 の反復を最初から実行する（c.ok が false の view は使わない） */
  const run = () => {
  z = Float64Array.from(fz); depthScale = 1; usedViews = 0; iterations = 0;
  for (const c of cands) c.cam = null;
  for (let it = 0; it < ITERATIONS; it++) {
    iterations = it + 1;
    const sumW = new Float64Array(N), sumWZ = new Float64Array(N);
    let kNum = 0, kDen = 0;
    usedViews = 0;
    for (const c of cands) {
      if (!c.ok) continue;
      const r = c.report;
      r.used = false; r.reason = '';
      // 可視重み: 初回は slot の事前方向、2 回目以降は前回に求めた視線方向
      // 前の反復で位置合わせに失敗した view（c.cam が無い）は事前方向でやり直す（null のまま渡すと例外で統合全体が止まる）
      const cam = (it === 0 ? null : c.cam) || SLOT_PRIOR[c.slot] || FRONT_DIR;
      const vis = visibility(fx, fy, z, cam, faceWidth, N, c.M);
      const inlier = new Uint8Array(c.M).fill(1);   // 誤検出点の除外は反復ごとにやり直す（初回の粗い姿勢で外した点を引きずらない）
      const fit = (wts) => {
        if (it === 0) {
          const src = [], dst = [];
          for (let i = 0; i < c.M; i++) { src.push([c.vx[i], c.vy[i], c.vz[i]]); dst.push([fx[i], fy[i], z[i]]); }
          return poseFromUmeyama(umeyama(src, dst, wts));
        }
        return weakPerspectiveFit(fx, fy, z, c.vx, c.vy, wts, c.M);
      };
      const alignW = vis.map((v, i) => (inlier[i] ? Math.max(v, ALIGN_WEIGHT_FLOOR) : 0));
      let pose, res;
      try {
        pose = fit(alignW);
        // 誤検出点の除外（ロバスト化）: 残差が MAD 推定の σ の OUTLIER_SIGMA 倍（下限 顔幅 × OUTLIER_FLOOR）を超える点を外して 1 回だけ合わせ直す
        res = inPlaneResiduals(pose, fx, fy, z, c.vx, c.vy, c.M);
        const visRes = []; for (let i = 0; i < c.M; i++) if (vis[i] > 0.5 && inlier[i]) visRes.push(res[i]);
        const tau = Math.max(OUTLIER_SIGMA * 1.4826 * median(visRes), OUTLIER_FLOOR * faceWidth);
        let changed = false;
        for (let i = 0; i < c.M; i++) if (inlier[i] && res[i] > tau) { inlier[i] = 0; changed = true; }
        if (changed) {
          pose = fit(vis.map((v, i) => (inlier[i] ? Math.max(v, ALIGN_WEIGHT_FLOOR) : 0)));
          res = inPlaneResiduals(pose, fx, fy, z, c.vx, c.vy, c.M);
        }
      } catch (err) { r.reason = `位置合わせに失敗しました（${err.message}）`; continue; }
      const u3 = pose.U[2];
      if (!pose.U.flat().every(Number.isFinite) || !Number.isFinite(pose.s) || !(pose.s > 0)) { r.reason = '位置合わせの結果が不正です。'; continue; }
      // 視線方向（顔 → カメラ）＝ −u3。yaw は患者の左（+x）が正、pitch は下から（+y）が正
      c.cam = [-u3[0], -u3[1], -u3[2]];
      r.yawDeg = Math.atan2(c.cam[0], -c.cam[2]) * DEG;
      r.pitchDeg = Math.atan2(c.cam[1], Math.hypot(c.cam[0], c.cam[2])) * DEG;
      const cosT = clamp(u3[2], -1, 1), angleDeg = Math.acos(cosT) * DEG;
      const sin2 = Math.max(0, 1 - cosT * cosT);
      r.weight = sin2;
      let visible = 0, inliers = 0; const visInRes = [];
      for (let i = 0; i < c.M; i++) if (vis[i] > 0.5) { visible++; if (inlier[i]) { inliers++; visInRes.push(res[i]); } }
      r.visiblePoints = visible;
      const inW = vis.map((v, i) => (inlier[i] ? v : 0));
      const rmsPx = weightedRms(res, inW, c.M), medPx = median(visInRes);
      r.rmsPx = Number.isFinite(rmsPx) ? rmsPx : null;
      r.rmsMm = mm && Number.isFinite(rmsPx) ? rmsPx / mm : null;
      r.medianPx = Number.isFinite(medPx) ? medPx : null;
      // view 自身の z'（単眼推定）との整合: 姿勢から予測した view 座標の奥行き zv_i = s'·(u3·m_i) と z'_i の重み付き相関 ρ。
      // 弱透視の 2D-3D 合わせは「別人の正面写真」を「傾けた同じ顔」と解釈できてしまう（bas-relief の曖昧さ）ので、
      // 向きの情報を持つ view の z' と食い違う姿勢は採用しない。
      r.depthAgreement = depthAgreement(pose, fx, fy, z, c.vz, inW, c.M);
      r.poseFromDepth = poseFromDepth(fx, fy, z, c.vz, inW, c.M);
      if (cosT <= 0 || angleDeg > MAX_VIEW_DEG) { r.reason = `真横に近い写真（視線角 ${angleDeg.toFixed(0)}°）は検出点の信頼性が低いため使いません。斜め 30〜70° の写真か、従来の 3 点側貌合わせを使ってください。`; continue; }
      if (angleDeg < MIN_VIEW_DEG) { r.reason = `正面とほぼ同じ向き（視線角 ${angleDeg.toFixed(0)}°）のため奥行きの情報がありません。`; continue; }
      if (visible < MIN_VISIBLE_POINTS) { r.reason = `見えている検出点が少なすぎます（${visible} 点）。`; continue; }
      if (inliers < MIN_INLIER_RATIO * visible) { r.reason = `検出点の多くが正面と合いません（${visible} 点中 ${inliers} 点）。同じ人の同じ表情の写真か確認してください。`; continue; }
      // 反復中は粗い基準だけ（初回の姿勢は view の z' と浅い正面 z に偏るので、厳しい基準は収束後の最終判定で掛ける）
      if (!Number.isFinite(rmsPx) || rmsPx > GROSS_RMS_RATIO * faceWidth) { r.reason = `位置合わせの残差が大きすぎます（RMS ${rmsPx.toFixed(1)} px）。同じ人の同じ表情の写真か確認してください。`; continue; }
      if (!verifiedByChecks && !(r.depthAgreement >= MIN_DEPTH_AGREEMENT)) { r.reason = `写真の奥行きの向きと、位置合わせで推定した向き（yaw ${r.yawDeg.toFixed(0)}°, pitch ${r.pitchDeg.toFixed(0)}°）が一致しません（整合 ${r.depthAgreement.toFixed(2)}）。別人・別の表情・鏡像の写真の可能性があります。`; continue; }
      if ((c.slot === 'left' && r.yawDeg < 0) || (c.slot === 'right' && r.yawDeg > 0) || (c.slot === 'basal' && r.pitchDeg < 0)) {
        r.reason = `枠の名前（${c.slot}）と推定した向き（yaw ${r.yawDeg.toFixed(0)}°, pitch ${r.pitchDeg.toFixed(0)}°）が一致しないため使いません。左右の取り違えか、鏡像の写真の可能性があります。`; continue;
      }
      // 奥行き推定と、この view の奥行き倍率 k_v（zEst ≈ k_v (fz − nasZ) + c_v。c_v は水準の差で、鼻根の水準に揃える）
      const zEst = estimateDepth(pose, fx, fy, c.vx, c.vy, c.M);
      const w = new Float64Array(c.M);
      let Wv = 0, su = 0, suu = 0, sz = 0, suz = 0;
      for (let i = 0; i < c.M; i++) {
        if (!Number.isFinite(zEst[i]) || !inlier[i]) { w[i] = 0; continue; }
        w[i] = vis[i] * sin2;
        const u = fz[i] - nasZ;
        Wv += w[i]; su += w[i] * u; suu += w[i] * u * u; sz += w[i] * zEst[i]; suz += w[i] * u * zEst[i];
      }
      const den = suu - su * su / Wv;
      if (!(Wv > 0) || !(den > 1e-9)) { r.reason = '奥行き倍率を推定できませんでした。'; continue; }
      const kv = (suz - su * sz / Wv) / den, cv = (sz - kv * su) / Wv;
      r.depthScale = kv;
      c.zEst = zEst; c.wEst = w; c.cv = cv;   // 左右の横顔での鼻の奥行きの食い違いの検査に使う（最後の反復の値が残る）
      for (let i = 0; i < c.M; i++) {
        if (!(w[i] > 0)) continue;
        sumW[i] += w[i]; sumWZ[i] += w[i] * (zEst[i] - cv + nasZ);
      }
      kNum += Wv * kv; kDen += Wv;
      r.used = true; usedViews++;
    }
    if (!usedViews) { z = Float64Array.from(fz); depthScale = 1; break; }
    depthScale = clamp(kNum / kDen, DEPTH_SCALE_RANGE[0], DEPTH_SCALE_RANGE[1]);
    // 統合（§4）: 事前形状 = 鼻根基準で k 倍した正面の z
    const zNew = new Float64Array(N), prior = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      prior[i] = nasZ + depthScale * (fz[i] - nasZ);
      zNew[i] = (FRONT_Z_WEIGHT * prior[i] + sumWZ[i]) / (FRONT_Z_WEIGHT + sumW[i]);
    }
    // 鼻根を固定し、補正量の外れ値をメディアン ± 顔幅 × 0.25 に抑える
    const shift = nasZ - zNew[NASION];
    const delta = new Float64Array(N);
    for (let i = 0; i < N; i++) { zNew[i] += shift; delta[i] = zNew[i] - prior[i]; }
    const clamped = clampDeltas(delta, faceWidth);
    for (let i = 0; i < N; i++) zNew[i] = prior[i] + clamped[i];
    zNew[NASION] = nasZ;
    z = zNew;
  }
  };
  // 最終判定（別人・別表情・鏡像の除外）。反復の途中では正面の z が浅いままなので緩い基準で進め、
  // 収束した結果に対して、view 自身の z' との整合 ρ と、z' だけから見た向きとの食い違いを厳しく検査する。
  // 失格した view を外して最初からやり直す（他の view の結果が失格 view に引きずられないように）。
  for (let pass = 0; pass <= cands.length; pass++) {
    run();
    let dropped = false;
    for (const c of cands) {
      const r = c.report;
      if (!c.ok || !r.used) continue;
      const d = r.poseFromDepth;
      const diffDeg = d ? Math.acos(clamp(dot3(c.cam, camOf(d)), -1, 1)) * DEG : null;
      r.directionDiffDeg = diffDeg;
      let reason = '';
      if (r.rmsPx > MAX_RMS_RATIO * faceWidth || r.medianPx > MAX_MEDIAN_RATIO * faceWidth) reason = `位置合わせの残差が大きい（RMS ${r.rmsPx.toFixed(1)} px・中央値 ${r.medianPx.toFixed(1)} px）ため使いません。同じ人の同じ表情の写真か確認してください。`;
      else if (verifiedByChecks) reason = '';   // 横顔の z′ による判定は使わない（下の確認用の写真・左右の鼻の一致で確かめる）
      else if (!(r.depthAgreement >= MIN_DEPTH_AGREEMENT_FINAL)) reason = `写真の奥行きの形と、位置合わせ後の顔の奥行きの整合が低い（ρ=${r.depthAgreement.toFixed(2)}、下限 ${MIN_DEPTH_AGREEMENT_FINAL}）ため使いません。別人・別の表情・鏡像の写真の可能性があります。`;
      else if (diffDeg == null || diffDeg > MAX_DIRECTION_DIFF_DEG) reason = `写真の奥行きから見た向き（yaw ${d?.yawDeg.toFixed(0)}°, pitch ${d?.pitchDeg.toFixed(0)}°）と位置合わせで推定した向き（yaw ${r.yawDeg.toFixed(0)}°, pitch ${r.pitchDeg.toFixed(0)}°）の差が ${diffDeg?.toFixed(0)}° あるため使いません。別人・別の表情の写真の可能性があります。`;
      if (reason) { c.ok = false; r.used = false; r.reason = reason; dropped = true; }
    }
    if (!dropped) break;
  }
  // 左右の横顔で鼻の奥行きが食い違うなら、どちらかの鼻先の検出がずれている。どちらが正しいか分からないので統合しない（v9 と同じ）
  const sideConflicts = usedViews ? noseSideConflicts(cands, nasZ, faceWidth) : [];
  if (sideConflicts.length >= NOSE_SIDE_CONFLICTS) {
    const reason = `左右の横顔で鼻の奥行きが一致しないため使いません（鼻の ${sideConflicts.length} 点で顔幅の ${Math.round(NOSE_SIDE_DIFF * 100 * 10) / 10}% 超の差）。鼻先の検出がずれた可能性があります。撮り直してください。`;
    z = Float64Array.from(fz); usedViews = 0; depthScale = 1;
    for (const c of cands) if (c.report.used) { c.report.used = false; c.report.reason = reason; }
  }
  if (usedViews && adjacency) {
    // 正面の z は setupFaceModel で既に平滑化済み。z 全体をもう一度平滑化すると事前形状（k 倍した正面）の輪郭が
    // 二重に丸まるため、事前形状からの補正量だけを同じ平滑化に通す（refineContourDepth は z について線形）。2026-10-21 レビューで修正
    const prior = (i) => nasZ + depthScale * (fz[i] - nasZ);
    const raw = Float64Array.from({ length: N }, (_, i) => z[i] - prior(i));
    const tmp = Array.from({ length: N }, (_, i) => ({ x: fx[i], y: fy[i], z: raw[i] }));
    refineContourDepth(tmp, adjacency);
    // 鼻は平滑化を弱める（v9 と同じ「自分 0.9 ＋ 隣 0.1」）。鼻尖の山を残して横顔で測った鼻の高さを保つ（2026-10-27）
    for (const i of NOSE_IDS) {
      const nb = i < N ? adjacency[i] : null;
      if (!nb?.length) continue;
      tmp[i].z = NOSE_SMOOTH_SELF * raw[i] + (1 - NOSE_SMOOTH_SELF) * nb.reduce((s, j) => s + raw[j], 0) / nb.length;
    }
    const shift = tmp[NASION].z;
    for (let i = 0; i < N; i++) z[i] = prior(i) + tmp[i].z - shift;
  }
  // 確認用の写真（統合に使っていない別のフレーム）で、補正後の鼻が補正前より合わなくなっていないか確かめる（v9 の考え方）
  const check = usedViews && Array.isArray(checks) && checks.length ? checkFrames(checks, fx, fy, fz, z, N, faceWidth, mm) : null;
  if (check?.status === 'rejected') {
    z = Float64Array.from(fz); usedViews = 0; depthScale = 1;
    for (const c of cands) if (c.report.used) { c.report.used = false; c.report.reason = check.reason; }
  }
  let sq = 0, maxChange = 0;
  for (let i = 0; i < N; i++) { const d = Math.abs(z[i] - fz[i]); sq += d * d; maxChange = Math.max(maxChange, d); }
  const changedRmsPx = Math.sqrt(sq / N);
  return {
    schema: DEPTH_FUSION_SCHEMA,
    z: Float32Array.from(z),
    frontZ: Float32Array.from(fz),
    views: cands.map((c) => ({ ...c.report })),
    stats: { faceWidthPx: faceWidth, depthScale, usedViews, changedRmsPx, changedRmsMm: mm ? changedRmsPx / mm : null, maxChangePx: maxChange, iterations, frontWeight: FRONT_Z_WEIGHT },
    check,
  };
}

const yawOfPose = (pose) => { const u3 = pose.U[2]; return Math.atan2(-u3[0], u3[2]) * DEG; };
const pitchOfPose = (pose) => { const u3 = pose.U[2]; return Math.atan2(-u3[1], Math.hypot(u3[0], u3[2])) * DEG; };

/**
 * 固定アンカー（額・眼の周り・頬の内側）だけで弱透視カメラを合わせる（view の画像内位置だけを使い、view の z は読まない）。
 * 横向き（|yaw| ≥ 20°）なら、近い側のアンカーだけで合わせ直す。鼻・口の形が向きの推定に混ざらないので、
 * 鼻の高さの違いがそのまま再投影のずれとして残る（v9 の fitProfileCamera と同じ考え方。v9 の格子探索の代わりに線形解）。
 */
function anchorPose(fx, fy, z, vx, vy, M, faceWidth, midX) {
  const ids = CAMERA_ANCHORS.filter((i) => i < M);
  const fit = (use) => { const w = new Float64Array(M); for (const i of use) w[i] = 1; return weakPerspectiveFit(fx, fy, z, vx, vy, w, M); };
  let pose = fit(ids), used = ids;
  const yaw = yawOfPose(pose);
  if (Math.abs(yaw) >= 20) {
    const near = ids.filter((i) => (fx[i] - midX) * Math.sign(yaw) > -NEAR_SIDE_MARGIN * faceWidth);
    if (near.length >= 12) { pose = fit(near); used = near; }
  }
  if (!pose.U.flat().every(Number.isFinite) || !(pose.s > 0)) throw new Error('向きを決められません。');
  return { pose, anchors: used };
}

/**
 * 写真（検出点）の向きの目安。正面の検出点に対して固定アンカーで合わせた yaw（患者の左から撮ると正）・pitch（下からが正）。
 * 自動撮影で「正面・斜め・横顔」を見分けるために使う。正面の奥行きが浅いと角度はやや大きめに出る（統合の本計算は fuseDepth）。
 * @returns {{ yawDeg:number, pitchDeg:number, rmsRatio:number }|null}  rmsRatio はアンカーの残差 RMS ÷ 顔幅
 */
export function estimateViewPose(front, points, { registration = false } = {}) {
  if (!Array.isArray(front) || front.length < MIN_POINTS) return null;
  const N = front.length, fx = new Float64Array(N), fy = new Float64Array(N), fz = new Float64Array(N);
  let minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < N; i++) {
    const p = front[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
    fx[i] = p.x; fy[i] = p.y; fz[i] = p.z; minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
  }
  const faceWidth = maxX - minX, v = prepareView({ points }, N);
  if (!(faceWidth > 1) || !v.ok) return null;
  try {
    const { pose, anchors } = anchorPose(fx, fy, fz, v.vx, v.vy, v.M, faceWidth, (fx[10] + fx[152]) / 2);
    const res = inPlaneResiduals(pose, fx, fy, fz, v.vx, v.vy, v.M);
    const rms = Math.sqrt(anchors.reduce((s, i) => s + res[i] * res[i], 0) / anchors.length);
    const result = { yawDeg: yawOfPose(pose), pitchDeg: pitchOfPose(pose), rmsRatio: rms / faceWidth };
    // 色合わせでは視線と各点の残差も使う。
    if (registration) Object.assign(result, { direction: pose.U[2].map(v => -v), errors: res.map(v => v / faceWidth), faceWidth });
    return result;
  } catch { return null; }
}

/**
 * 確認用の写真での判定。各写真で、補正前（正面の z）と補正後（融合の z）をそれぞれ固定アンカーで合わせ、
 * 見えている鼻の点・全体の点の再投影 RMS と、鼻尖 1・4 のずれを比べる。
 *   rejected: どれかの写真で、鼻尖のどちらか・鼻の RMS・全体の RMS が補正前より許容幅を超えて悪化（v9:「平均の改善で鼻尖の悪化を隠さない」）
 *   confirmed: 確認できた写真すべてで悪化なし、かつ鼻尖 1・4 をどこかの写真で確認できた
 *   unchecked: 確認用の写真で鼻を確認できなかった（統合は従来どおり適用）
 */
function checkFrames(checks, fx, fy, zBefore, zAfter, N, faceWidth, mm) {
  const midX = (fx[10] + fx[152]) / 2;
  const frames = [];
  const rmsOf = (r, ids) => (ids.length ? Math.sqrt(ids.reduce((s, i) => s + r[i] * r[i], 0) / ids.length) : NaN);
  const ratio = (v) => (Number.isFinite(v) ? v / faceWidth : null);
  for (const c of checks) {
    const v = prepareView(c, N);
    const slot = v.ok ? v.slot : (typeof c?.slot === 'string' ? c.slot.slice(0, 20) : '');
    if (!v.ok) { frames.push({ slot, ok: false, reason: v.report.reason }); continue; }
    let before, after;
    try { before = anchorPose(fx, fy, zBefore, v.vx, v.vy, v.M, faceWidth, midX); after = anchorPose(fx, fy, zAfter, v.vx, v.vy, v.M, faceWidth, midX); }
    catch (err) { frames.push({ slot, ok: false, reason: `向きを決められませんでした（${err.message}）` }); continue; }
    const rb = inPlaneResiduals(before.pose, fx, fy, zBefore, v.vx, v.vy, v.M);
    const ra = inPlaneResiduals(after.pose, fx, fy, zAfter, v.vx, v.vy, v.M);
    const u3 = after.pose.U[2], vis = visibility(fx, fy, zAfter, [-u3[0], -u3[1], -u3[2]], faceWidth, N, v.M);
    const seen = (i) => i < v.M && vis[i] > 0.5;
    const nose = NOSE_IDS.filter(seen), all = [];
    for (let i = 0; i < v.M; i++) if (seen(i)) all.push(i);
    const anchorRes = after.anchors.filter(seen).map((i) => ra[i]);
    const noise = anchorRes.length ? median(anchorRes) : 0;
    const tips = NOSE_TIPS.filter(seen).map((i) => ({ i, before: rb[i], after: ra[i] }));
    frames.push({ slot, ok: nose.length >= 3, yawDeg: yawOfPose(after.pose), noise, tips,
      noseBefore: rmsOf(rb, nose), noseAfter: rmsOf(ra, nose), allBefore: rmsOf(rb, all), allAfter: rmsOf(ra, all),
      reason: nose.length >= 3 ? '' : '鼻の点がほとんど見えていません。' });
  }
  const valid = frames.filter((f) => f.ok);
  const worse = valid.filter((f) => {
    const tolMean = Math.max(CHECK_MEAN_TOL * faceWidth, f.noise), tolTip = Math.max(CHECK_TIP_TOL * faceWidth, 1.5 * f.noise);
    const abs = Math.max(CHECK_ABS * faceWidth, 3 * f.noise);
    return f.tips.some((t) => t.after > t.before + tolTip || t.after > abs) || f.noseAfter > f.noseBefore + tolMean || f.noseAfter > abs
      || f.allAfter > f.allBefore + tolMean;
  });
  const tipsSeen = NOSE_TIPS.every((i) => valid.some((f) => f.tips.some((t) => t.i === i)));
  const toMm = (px) => (mm && Number.isFinite(px) ? px / mm : null);
  const sum = (key) => { const xs = valid.map((f) => f[key]).filter(Number.isFinite); return xs.length ? Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length) : NaN; };
  const status = worse.length ? 'rejected' : valid.length && tipsSeen ? 'confirmed' : 'unchecked';
  const reason = status === 'rejected'
    ? `確認用の写真（統合に使わない別のフレーム）で、補正後の鼻の形が補正前より合わなかったため使いません（${worse.map((f) => slotName(f.slot)).join('・')}）。撮影中に顔や口元が動いた可能性があります。撮り直すか、正面写真だけの形のままお使いください。`
    : status === 'confirmed' ? '確認用の写真で、補正後の鼻の形が補正前より合っていることを確かめました。'
    : '確認用の写真で鼻先を確認できなかったため、鼻の確認は未実施です。';
  return {
    status, reason, frames: frames.length, checkedFrames: valid.length,
    noseBefore: ratio(sum('noseBefore')), noseAfter: ratio(sum('noseAfter')),
    noseBeforeMm: toMm(sum('noseBefore')), noseAfterMm: toMm(sum('noseAfter')),
    views: frames.map((f) => ({ slot: f.slot, ok: f.ok, yawDeg: Number.isFinite(f.yawDeg) ? f.yawDeg : null, noseBefore: ratio(f.noseBefore), noseAfter: ratio(f.noseAfter),
      tipAfter: f.tips?.length ? ratio(Math.max(...f.tips.map((t) => t.after))) : null, noise: ratio(f.noise), reason: f.reason || '' })),
  };
}
const slotName = (slot) => ({ left: '左', right: '右', basal: '下から' }[slot] || slot || '写真');

/** 左右の横顔それぞれから求めた鼻の点の奥行き（水準をそろえた zEst − c_v）の中央値が、顔幅 × NOSE_SIDE_DIFF を超えて食い違う点 */
function noseSideConflicts(cands, nasZ, faceWidth) {
  const used = cands.filter((c) => c.ok && c.report.used && c.zEst && Number.isFinite(c.report.yawDeg) && Math.abs(c.report.yawDeg) >= MIN_VIEW_DEG);
  const out = [];
  for (const i of NOSE_IDS) {
    // 見えている側の推定だけ（可視重みが半分以上）
    const side = (sign) => used.filter((c) => Math.sign(c.report.yawDeg) === sign && i < c.M && c.wEst[i] > 0.5 * c.report.weight).map((c) => c.zEst[i] - c.cv + nasZ);
    const a = side(1), b = side(-1);
    if (a.length && b.length && Math.abs(median(a) - median(b)) > NOSE_SIDE_DIFF * faceWidth) out.push(i);
  }
  return out;
}

/**
 * fuseDepth の結果を JSON・IndexedDB に保存できる素のオブジェクトにする（state.capture.depthFusion の形）。
 * z は number[]（app.js の applyDepthFusion は Array.isArray で判定する）。
 */
export function depthFusionRecord(result) {
  const record = { schema: DEPTH_FUSION_SCHEMA, z: Array.from(result.z), frontZ: Array.from(result.frontZ), views: result.views.map((v) => ({ ...v, poseFromDepth: v.poseFromDepth ? { ...v.poseFromDepth } : null })), stats: { ...result.stats } };
  if (result.check) record.check = { ...result.check, views: result.check.views.map((v) => ({ ...v })) };
  if (result.source) record.source = result.source;
  return record;
}

/**
 * 保存データの検証（再開用 JSON・症例保存から読むとき）。既知の項目だけを写し、不正なら例外。
 * @param {object} input
 * @param {number} pointCount  正面の検出点数（468 または 478）
 */
export function validateDepthFusion(input, pointCount) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('奥行き融合の保存データが不正です。');
  if (input.schema !== DEPTH_FUSION_SCHEMA) throw new Error('奥行き融合の保存形式が対応していません。');
  const nums = (arr, name) => {
    if (!Array.isArray(arr) && !ArrayBuffer.isView(arr)) throw new Error(`奥行き融合の ${name} が不正です。`);
    if (arr.length < MIN_POINTS || arr.length > pointCount) throw new Error(`奥行き融合の ${name} の点数が一致しません。`);
    const out = new Array(arr.length);
    for (let i = 0; i < arr.length; i++) { const v = arr[i]; if (!Number.isFinite(v) || Math.abs(v) > 1e5) throw new Error(`奥行き融合の ${name} に不正な値があります。`); out[i] = v; }
    return out;
  };
  const z = nums(input.z, 'z');
  const frontZ = input.frontZ == null ? null : nums(input.frontZ, 'frontZ');
  if (frontZ && frontZ.length !== z.length) throw new Error('奥行き融合の frontZ の点数が一致しません。');
  const num = (v) => (Number.isFinite(v) && Math.abs(v) < 1e6 ? v : null);
  const text = (s, max) => (typeof s === 'string' ? s.slice(0, max) : '');
  const views = Array.isArray(input.views) ? input.views.slice(0, 8).map((v) => ({
    slot: text(v?.slot, 20), yawDeg: num(v?.yawDeg), pitchDeg: num(v?.pitchDeg), rmsPx: num(v?.rmsPx), rmsMm: num(v?.rmsMm), medianPx: num(v?.medianPx),
    weight: num(v?.weight) ?? 0, used: v?.used === true, reason: text(v?.reason, 300), depthScale: num(v?.depthScale), visiblePoints: num(v?.visiblePoints) ?? 0,
    depthAgreement: num(v?.depthAgreement), directionDiffDeg: num(v?.directionDiffDeg),
    poseFromDepth: v?.poseFromDepth && typeof v.poseFromDepth === 'object' ? { yawDeg: num(v.poseFromDepth.yawDeg), pitchDeg: num(v.poseFromDepth.pitchDeg), angleDeg: num(v.poseFromDepth.angleDeg) } : null,
  })) : [];
  const st = input.stats && typeof input.stats === 'object' ? input.stats : {};
  const stats = Object.fromEntries(['faceWidthPx', 'depthScale', 'usedViews', 'changedRmsPx', 'changedRmsMm', 'maxChangePx', 'iterations', 'frontWeight'].map((k) => [k, num(st[k])]));
  const out = { schema: DEPTH_FUSION_SCHEMA, z, frontZ, views, stats };
  // 確認用の写真での鼻の判定（2026-10-27 追加。古い保存データには無い）
  const ck = input.check;
  if (ck && typeof ck === 'object' && !Array.isArray(ck) && ['confirmed', 'rejected', 'unchecked'].includes(ck.status)) {
    out.check = {
      status: ck.status, reason: text(ck.reason, 300), frames: num(ck.frames) ?? 0, checkedFrames: num(ck.checkedFrames) ?? 0,
      noseBefore: num(ck.noseBefore), noseAfter: num(ck.noseAfter), noseBeforeMm: num(ck.noseBeforeMm), noseAfterMm: num(ck.noseAfterMm),
      views: Array.isArray(ck.views) ? ck.views.slice(0, 8).map((v) => ({ slot: text(v?.slot, 20), ok: v?.ok === true, yawDeg: num(v?.yawDeg), noseBefore: num(v?.noseBefore), noseAfter: num(v?.noseAfter),
        tipAfter: num(v?.tipAfter), noise: num(v?.noise), reason: text(v?.reason, 300) })) : [],
    };
  }
  // 自動撮影で作った統合か（2026-10-27 追加）
  if (input.source === 'auto-capture') out.source = 'auto-capture';
  return out;
}

/**
 * 追加写真（Blob）に face-engine の detectFace を掛ける補助。initFaceEngine 済みであること。
 * createImageBitmap（EXIF の向きを反映）→ canvas（最大辺 maxSize）→ detectFace。
 * @returns {Promise<{ view: {points, norm, width, height, pxPerMm}|null, reason: string }>}
 *   検出できない（真横の写真など）ときは view が null で reason に理由。
 */
export async function detectViewLandmarks(blob, { maxSize = 2048 } = {}) {
  if (!(blob instanceof Blob)) return { view: null, reason: '追加写真がありません。' };
  let bmp = await tryResizeJpeg(blob, maxSize);
  if (!bmp) {
    try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch {
      try { bmp = await createImageBitmap(blob); } catch { return { view: null, reason: '追加写真を読み込めませんでした（対応していない画像形式の可能性）。' }; }
    }
  }
  const canvas = document.createElement('canvas');
  try {
    [canvas.width, canvas.height] = scaledPhotoSize(bmp.width, bmp.height, maxSize).map(n => Math.max(1, n));
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  } finally { bmp.close?.(); }
  try {
    let face;
    try { face = detectFace(canvas); } catch (err) { return { view: null, reason: `顔検出を実行できませんでした（${err.message}）。` }; }
    if (!face) return { view: null, reason: '追加写真で顔を検出できませんでした。真横（90°）に近い写真は検出できないため、斜め 30〜70° の写真を使うか、従来の 3 点側貌合わせを使ってください。' };
    return { view: { points: face.points, norm: face.norm, width: face.width, height: face.height, pxPerMm: face.pxPerMm }, reason: '' };
  } finally {
    canvas.width = 0;
  }
}
