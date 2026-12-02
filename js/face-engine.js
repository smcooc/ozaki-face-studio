/**
 * face-engine.js
 * MediaPipe Face Landmarker による顔ランドマーク検出のラッパー。
 * 2D写真から 478点の3Dランドマーク（正規化座標 + 相対深度z）を取得し、
 * 虹彩間距離から mm→ピクセルの実寸スケールを推定する。
 * すべて端末内（ブラウザ内）で処理され、画像が外部に送信されることはない。
 */

import { FaceLandmarker, FilesetResolver } from '../vendor/mediapipe/vision_bundle.mjs';

// 平均的な瞳孔間距離 (mm)。実寸スケール推定に使用する。
const MEAN_IPD_MM = 63.0;
// 虹彩中心のランドマーク番号（右目・左目）
const IRIS_RIGHT_CENTER = 468;
const IRIS_LEFT_CENTER = 473;
// フォールバック用: 外眼角（目尻）間の平均距離 (mm)
const OUTER_CANTHUS_R = 33;
const OUTER_CANTHUS_L = 263;
const MEAN_OUTER_CANTHUS_MM = 89.0;

let landmarker = null;

/**
 * エンジン初期化（初回のみモデルを読み込む）。
 * 通常配信では vendor/ 以下の WASM とモデルを相対パスで読む。
 * Artifact 配信など fetch が制限される環境では、呼び出し側が
 *   { wasmLoaderPath, wasmBinaryPath?, modelAssetBuffer }
 * を渡して WASM ローダー（バイナリ同梱版）とモデルのバイト列を直接注入する。
 * { preloadedLoader: true, modelAssetBuffer } は、WASM ローダーがページに同梱されていて ModuleFactory が既にある場合
 * （Artifact。MediaPipe はローダーの場所が空なら読みに行かず、既にある ModuleFactory を使う）。
 */
export async function initFaceEngine(opts = {}) {
  if (landmarker) return;
  let fileset;
  if (opts.preloadedLoader) {
    if (typeof self.ModuleFactory !== 'function') throw new Error('同梱の顔認識エンジンがありません');
    fileset = { wasmLoaderPath: '', wasmBinaryPath: 'vision_wasm_internal.wasm' };
  } else if (opts.wasmLoaderPath) {
    fileset = {
      wasmLoaderPath: opts.wasmLoaderPath,
      wasmBinaryPath: opts.wasmBinaryPath || opts.wasmLoaderPath,
    };
  } else {
    fileset = await FilesetResolver.forVisionTasks('vendor/mediapipe/wasm');
  }
  const baseOptions = opts.modelAssetBuffer
    ? { modelAssetBuffer: opts.modelAssetBuffer }
    : { modelAssetPath: 'vendor/models/face_landmarker.task' };
  landmarker = await FaceLandmarker.createFromOptions(fileset, {
    baseOptions,
    runningMode: 'IMAGE',
    numFaces: 2,   // 付き添いなどが写った写真を一人の症例に使わない
    outputFaceBlendshapes: false,
  });
}

/** この端末が WebAssembly SIMD を実行できるか（同梱ローダーは SIMD 版のため） */
export function supportsWasmSimd() {
  try {
    return WebAssembly.validate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
      10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ]));
  } catch {
    return false;
  }
}

/**
 * 画像（canvas）から顔を検出する。
 * @param {HTMLCanvasElement} canvas 顔写真
 * @returns {{
 *   points: {x:number, y:number, z:number}[],  // ピクセル座標 (x,y) + 深度z(px相当, 手前が負)
 *   norm:   {x:number, y:number, z:number}[],  // 正規化座標（テクスチャUV用）
 *   width:  number, height: number,
 *   pxPerMm: number
 * } | null}
 */
export function detectFace(canvas) {
  if (!landmarker) throw new Error('顔認識エンジンが初期化されていません');
  const result = landmarker.detect(canvas);
  if (!result.faceLandmarks || result.faceLandmarks.length === 0) return null;
  if (result.faceLandmarks.length > 1) {
    const err = new Error('写真に複数の顔が写っています。患者さん一人だけの写真を選ぶか、撮り直してください。');
    err.code = 'multiple-faces';
    throw err;
  }

  const lm = result.faceLandmarks[0];
  const W = canvas.width;
  const H = canvas.height;

  const points = lm.map((p) => ({
    x: p.x * W,
    y: p.y * H,
    // MediaPipe の z は x と同スケールの正規化値（手前ほど負）
    z: p.z * W,
  }));
  const norm = lm.map((p) => ({ x: p.x, y: p.y, z: p.z }));

  const pxPerMm = estimateScale(points);
  return { points, norm, width: W, height: H, pxPerMm };
}

// 顔輪郭（フェイスオーバル）のランドマーク番号
const FACE_OVAL = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288,
  397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
  172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
];

/**
 * 輪郭部の深度ノイズを平滑化する。
 * MediaPipe の z 推定は顔輪郭で不安定になり、3D表示を回転させたときに
 * シルエットが鋸歯状に乱れるため、輪郭点の z を内側の隣接点で置き換え、
 * さらに全体に弱い平滑化を1回かける。x, y は変更しない。
 * @param {{x,y,z}[]} points  ピクセル座標ランドマーク（zをその場で更新）
 * @param {number[][]} adjacency 頂点の隣接リスト
 */
export function refineContourDepth(points, adjacency) {
  const oval = new Set(FACE_OVAL);
  for (let pass = 0; pass < 2; pass++) {
    const updated = new Map();
    for (const i of FACE_OVAL) {
      if (i >= points.length || !adjacency[i]) continue;
      const inner = adjacency[i].filter((j) => !oval.has(j));
      const src = inner.length ? inner : adjacency[i];
      if (!src.length) continue;
      updated.set(i, src.reduce((s, j) => s + points[j].z, 0) / src.length);
    }
    for (const [i, z] of updated) points[i].z = z;
  }
  const smoothed = points.map((p, i) => {
    const nb = adjacency[i];
    if (!nb || !nb.length) return p.z;
    const avg = nb.reduce((s, j) => s + points[j].z, 0) / nb.length;
    return p.z * 0.5 + avg * 0.5;
  });
  smoothed.forEach((z, i) => { points[i].z = z; });
}

/** 虹彩間距離（なければ外眼角間距離）から 1mm あたりのピクセル数を推定 */
function estimateScale(points) {
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  if (points.length > IRIS_LEFT_CENTER) {
    const ipdPx = dist(points[IRIS_RIGHT_CENTER], points[IRIS_LEFT_CENTER]);
    if (ipdPx > 1) return ipdPx / MEAN_IPD_MM;
  }
  const canthusPx = dist(points[OUTER_CANTHUS_R], points[OUTER_CANTHUS_L]);
  return canthusPx / MEAN_OUTER_CANTHUS_MM;
}

// ---------------------------------------------------------------------------
// 顔メッシュの位相（三角形構造）
// ---------------------------------------------------------------------------

/**
 * MediaPipe 標準の顔メッシュ三角形（468点）を返す。
 * 単純な Delaunay 分割と違い、口裂・眼裂が「穴」として分かれているため
 * 上唇と下唇を独立に動かせる。表示用には穴（口・目）を別途埋めた三角形も返す。
 *
 * @param {{x:number,y:number}[]} points ピクセル座標ランドマーク（向きの判定と穴埋めに使用）
 * @returns {{
 *   tess: Uint32Array,     // 標準メッシュの三角形（変形計算の隣接関係に使う）
 *   render: Uint32Array,   // 表示用（標準メッシュ＋目の穴埋め）
 *   mouthRing: number[]|null, // 口裂（内側の唇の縁）の頂点を一周の順に並べたもの
 *   lips: number[],        // 口唇ランドマーク番号（上下唇の分類に使う）
 *   faceOval: number[],
 * } | null}  取得できない場合は null（呼び出し側で Delaunay にフォールバック）
 */
export function getMeshTopology(points) {
  const conn = FaceLandmarker.FACE_LANDMARKS_TESSELATION;
  if (!conn || conn.length < 300) return null;

  // 接続リストは「三角形ごとに3辺」の順で並んでいる: (a,b)(b,c)(c,a)
  const tris = [];
  for (let k = 0; k + 2 < conn.length; k += 3) {
    const a = conn[k].start, b = conn[k].end, c = conn[k + 1].end;
    if (conn[k + 1].start !== b || conn[k + 2].start !== c || conn[k + 2].end !== a) return null;
    tris.push(a, b, c);
  }

  // 表示向きをそろえる（three.js では画面上で反時計回り＝表）。
  // 画像座標（y 下向き）では外積が負のものが表向きになる。
  let neg = 0;
  const cross = (a, b, c) =>
    (points[b].x - points[a].x) * (points[c].y - points[a].y) -
    (points[c].x - points[a].x) * (points[b].y - points[a].y);
  for (let i = 0; i < tris.length; i += 3) if (cross(tris[i], tris[i + 1], tris[i + 2]) < 0) neg++;
  if (neg < tris.length / 6) {
    for (let i = 0; i < tris.length; i += 3) [tris[i + 1], tris[i + 2]] = [tris[i + 2], tris[i + 1]];
  }

  const { fills, mouthRing } = fillHoles(tris, points);
  const flat = (list) => [...new Set(list.flatMap((c) => [c.start, c.end]))];
  return {
    tess: new Uint32Array(tris),
    render: new Uint32Array([...tris, ...fills]),
    mouthRing,
    lips: flat(FaceLandmarker.FACE_LANDMARKS_LIPS || []),
    faceOval: [...FACE_OVAL], // 外周に帯をつなぐため、一周する順序を保持する
  };
}

/**
 * メッシュの境界ループのうち、最も長い外周（顔の輪郭）以外＝穴（口・目）を
 * 耳切り法で三角形に埋める。埋めた三角形は表示専用。
 */
function fillHoles(tris, points) {
  const key = (a, b) => (a < b ? a * 1000 + b : b * 1000 + a);
  const count = new Map();
  for (let i = 0; i < tris.length; i += 3) {
    for (const [a, b] of [[tris[i], tris[i + 1]], [tris[i + 1], tris[i + 2]], [tris[i + 2], tris[i]]]) {
      count.set(key(a, b), (count.get(key(a, b)) || 0) + 1);
    }
  }
  // 境界辺（1つの三角形にしか属さない辺）を向き付きでたどる
  const next = new Map();
  for (let i = 0; i < tris.length; i += 3) {
    for (const [a, b] of [[tris[i], tris[i + 1]], [tris[i + 1], tris[i + 2]], [tris[i + 2], tris[i]]]) {
      if (count.get(key(a, b)) === 1) next.set(a, b);
    }
  }
  const loops = [];
  const seen = new Set();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop = [];
    let v = start;
    while (v !== undefined && !seen.has(v) && loop.length < 500) {
      seen.add(v);
      loop.push(v);
      v = next.get(v);
    }
    if (loop.length >= 3) loops.push(loop);
  }
  if (loops.length < 2) return { fills: [], mouthRing: null };
  loops.sort((a, b) => b.length - a.length);

  const out = [];
  let mouthRing = null;
  for (const hole of loops.slice(1)) {
    // 口裂（上下の内側唇 13/14 を含む輪）は穴埋めしない。口腔は別に作る
    if (hole.includes(13) || hole.includes(14)) { mouthRing = hole; continue; }
    for (const t of earClip(hole, points)) {
      // 表向き（画像座標で外積が負）にそろえる
      const [a, b, c] = t;
      const cr = (points[b].x - points[a].x) * (points[c].y - points[a].y) -
                 (points[c].x - points[a].x) * (points[b].y - points[a].y);
      if (cr > 0) out.push(a, c, b); else out.push(a, b, c);
    }
  }
  return { fills: out, mouthRing };
}

/** 単純多角形の耳切り三角形分割（2D 画像座標） */
export function earClip(poly, points) {
  const idx = poly.slice();
  const area = idx.reduce((s, v, i) => {
    const w = idx[(i + 1) % idx.length];
    return s + points[v].x * points[w].y - points[w].x * points[v].y;
  }, 0);
  const orient = area > 0 ? 1 : -1;
  const out = [];
  const inTri = (p, a, b, c) => {
    const s = (u, v, w) => (v.x - u.x) * (w.y - u.y) - (w.x - u.x) * (v.y - u.y);
    const d1 = s(a, b, p), d2 = s(b, c, p), d3 = s(c, a, p);
    return (d1 * orient > 0) && (d2 * orient > 0) && (d3 * orient > 0);
  };
  let guard = 0;
  while (idx.length > 3 && guard++ < 2000) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const a = idx[(i - 1 + idx.length) % idx.length], b = idx[i], c = idx[(i + 1) % idx.length];
      const pa = points[a], pb = points[b], pc = points[c];
      const cr = (pb.x - pa.x) * (pc.y - pa.y) - (pc.x - pa.x) * (pb.y - pa.y);
      if (cr * orient <= 0) continue; // 凹頂点
      let ear = true;
      for (const v of idx) {
        if (v === a || v === b || v === c) continue;
        if (inTri(points[v], pa, pb, pc)) { ear = false; break; }
      }
      if (!ear) continue;
      out.push([a, b, c]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // 退化した多角形：残りは扇形で埋める
  }
  for (let i = 1; i + 1 < idx.length; i++) out.push([idx[0], idx[i], idx[i + 1]]);
  return out;
}
