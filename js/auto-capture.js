/**
 * auto-capture.js — 自動撮影（正面＋左右の横顔）（2026-10-27、担当 Claude）
 *
 * Face Lab v9（Codex、2026-09-13）の lib/capture-session.ts・lib/face-detection.ts・components/capture-flow.tsx から移植。
 * カメラの映像から一定間隔でフレームを取り、顔を検出して
 *   ① 正面で止まった 3 枚（いちばんきれいな 1 枚を正面写真にする）
 *   ② 左右それぞれ横顔に近い向きの 3 枚（2 枚を奥行きの統合に、1 枚を確認用に使う）
 *   ③ 左右の斜め（補助。撮れたら統合に足す）
 * を集め、そろったら（または時間切れ・進まないとき）自動で終わる。写真は端末内だけで処理する。
 *
 * 向きは正面の検出点に対する固定アンカー合わせ（multiview.estimateViewPose）で求める。左右の順番は問わない。
 * 撮影の判定（画質・向き・止まっているか）は v9 と同じ考え方の工学的な目安で、臨床の基準ではない。
 * runAutoCapture は DOM に依存しない（フレームの取得・検出・画質の計測・時計を引数で受け取る）ので、合成データで検査できる。
 * 同じ判定で、撮った動画からも選べる（videoCaptureSource。カメラを使えない iPhone の Artifact 向け）。
 */
import { estimateViewPose } from './multiview.js';

export const CAPTURE_LIMIT_MS = 40_000;   // 撮影全体の上限（v9 と同じ）
export const CAPTURE_IDLE_MS = 12_000;    // 正面がそろった後、これだけ新しい写真が増えなければ終える（v9 と同じ）
export const FRAMES_PER_GROUP = 3;        // 各方向の枚数（横顔は 2 枚を統合、1 枚を確認用。v9 と同じ）
export const FRAME_INTERVAL_MS = 180;     // フレームを見る間隔（v9 と同じ）
export const CAPTURE_GROUPS = ['front', 'left-oblique', 'left-profile', 'right-oblique', 'right-profile'];
export const REQUIRED_GROUPS = ['front', 'left-profile', 'right-profile'];
// left/right は Face Studio の追加写真の枠と同じ（left＝写真の右側＝正面の x が大きい側から撮った写真）
export const GROUP_LABELS = { front: '正面', 'left-oblique': '左斜め（補助）', 'left-profile': '左の横顔', 'right-oblique': '右斜め（補助）', 'right-profile': '右の横顔' };
// 向きの区分（固定アンカー合わせで推定した yaw の絶対値、度）。検出点からの推定は実際の角度より小さく出る
//   （2026-10-27 の実測: アプリの 3D 表示を 35°・50°・65° 回した画像で、推定はそれぞれ約 31°・40°・47°）。
//   v9 は「斜め 25〜45°・横顔 55〜75°」を目標にしていた。間（32〜40°）はどちらにも数えない（v9 と同じく区分の間を空ける）
export const YAW_BANDS = { oblique: [20, 32], profile: [40, 80] };
const FRONT_YAW_MAX = 8;                  // 2 枚目以降の正面: 1 枚目に対する向きの差（度）
const MAX_PITCH = 15;                     // 横顔: 正面に対する上下の向きの差（度）。v9 は ±10°（推定のばらつきを見込んで少し広げた）
const MAX_FIT_RMS = 0.04;                 // 横顔: アンカー合わせの残差 ÷ 顔幅。これより大きいと別人・表情の変化・誤検出とみなす
const FRONT_RESTART = 5;                  // 正面が 1 枚目と合わないことがこれだけ続いたら、正面を撮り直す
// 1 枚ごとの画質の目安（v9 の capture-quality.ts と同じ数値）
const QUALITY = {
  frontPixels: 220, turnedPixels: 280,     // 顔の幅（正面）・顔の高さ（横向き）の画素数
  margin: 0.015,                           // 写真の端から 1.5% には顔の点を置かない
  roll: 12, yawAsymmetry: 0.25,            // 正面: 首の傾き（度）、鼻の左右の偏り
  mouthOpen: 0.08,                         // 口の開き（上下唇の内側の距離 ÷ 顔の高さ）。v9 は jawOpen 0.22（口唇閉鎖不全の 3〜6mm は許す）
  eyeOpen: 0.12,                           // 正面: 目の開き（上下まぶた ÷ 目の幅）がこれ未満なら閉眼
  dark: 35, bright: 230, clipped: 0.45, sharpness: 12,
};

/** 推定した yaw（度）から方向の区分。left＝yaw が正（Face Studio の left 枠と同じ向き） */
export function profileGroup(yawDeg) {
  const a = Math.abs(yawDeg);
  const kind = a >= YAW_BANDS.profile[0] && a <= YAW_BANDS.profile[1] ? 'profile'
    : a >= YAW_BANDS.oblique[0] && a <= YAW_BANDS.oblique[1] ? 'oblique' : null;
  return kind ? `${yawDeg > 0 ? 'left' : 'right'}-${kind}` : null;
}

/** 方向ごとの枚数と終わりの判定（v9 の CaptureCollection） */
export class CaptureCollection {
  constructor(started) { this.started = started; this.lastProgress = started; this.counts = Object.fromEntries(CAPTURE_GROUPS.map((g) => [g, 0])); }
  get ready() { return this.counts.front >= FRAMES_PER_GROUP; }
  get complete() { return REQUIRED_GROUPS.every((g) => this.counts[g] >= FRAMES_PER_GROUP); }
  remaining(now) { return Math.max(0, CAPTURE_LIMIT_MS - (now - this.started)); }
  /** 'complete' | 'time' | 'idle' | null */
  finished(now) {
    if (this.complete) return 'complete';
    if (this.remaining(now) === 0) return 'time';
    if (this.ready && now - this.lastProgress >= CAPTURE_IDLE_MS) return 'idle';
    return null;
  }
  add(group, now) {
    if (!(group in this.counts) || this.counts[group] >= FRAMES_PER_GROUP) return false;
    this.counts[group]++; this.lastProgress = now; return true;
  }
  resetFront(now) { this.counts.front = 0; this.lastProgress = now; }
}

/**
 * ゆっくり向きを変える途中から、止まりかけたフレームを一定間隔で採る（v9 の ProfileSampler）。
 * 直前のフレームと向き・大きさ・位置がほとんど同じで、前に採ってから 180ms 以上たったときだけ採る。
 */
export class PoseSampler {
  constructor() { this.previous = null; this.lastAccepted = -Infinity; }
  accept(pose, now) {
    const a = this.previous; this.previous = pose;
    if (!pose || !a || now - this.lastAccepted < FRAME_INTERVAL_MS) return false;
    if (Math.abs(pose.yaw - a.yaw) > 8 || Math.abs(pose.pitch - a.pitch) > 5 || Math.abs(pose.roll - a.roll) > 5
      || Math.abs(pose.scale / a.scale - 1) > 0.1 || Math.hypot(pose.cx - a.cx, pose.cy - a.cy) / a.scale > 0.07) return false;
    this.lastAccepted = now; return true;
  }
  reset() { this.previous = null; }
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const DEG = 180 / Math.PI;

/** 顔の切り出し枠（正方形、上下左右に 18% の余白。v9 の faceCrop） */
export function faceCrop(points, width, height, padding = 0.18) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const p of points.slice(0, 468)) { left = Math.min(left, p.x); right = Math.max(right, p.x); top = Math.min(top, p.y); bottom = Math.max(bottom, p.y); }
  const side = Math.min(Math.max(right - left, bottom - top) * (1 + padding * 2), width, height);
  return { x: Math.max(0, Math.min(width - side, (left + right - side) / 2)), y: Math.max(0, Math.min(height - side, (top + bottom - side) / 2)), width: side, height: side };
}

/** 画素の明るさ・ピント（ラプラシアンの分散）・白飛び/黒つぶれの割合（v9 の pixelQuality。RGBA の配列） */
export function pixelQuality(data, w, h) {
  const gray = new Float64Array(w * h); let mean = 0, clipped = 0;
  for (let i = 0; i < gray.length; i++) { const v = 0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2]; gray[i] = v; mean += v; if (v < 8 || v > 247) clipped++; }
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x, v = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w]; sum += v; sum2 += v * v; n++; }
  return { brightness: mean / Math.max(1, gray.length), sharpness: n ? Math.max(0, sum2 / n - (sum / n) ** 2) : 0, clipped: clipped / Math.max(1, gray.length) };
}

/** 顔の切り出し（256×256）の画素から pixelQuality を測る（ブラウザ用の既定） */
export function measurePixels(canvas, points) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  try {
    const ctx = c.getContext('2d', { willReadFrequently: true }), box = faceCrop(points, canvas.width, canvas.height, 0);
    ctx.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, 256, 256);
    return pixelQuality(ctx.getImageData(0, 0, 256, 256).data, 256, 256);
  } finally { c.width = 0; c.height = 0; }
}

/**
 * 検出点だけから分かる顔の向き・大きさ・位置（止まっているかの判定用）。
 * yawHint は鼻先の左右の偏り（−1〜1）× 60 で、正面付近の首振りを見分ける目安（度に近い大きさ。正面の 2 枚目以降の向きは estimateViewPose で見る）
 */
export function frameSummary(points) {
  const roll = Math.atan2(points[263].y - points[33].y, points[263].x - points[33].x) * DEG;
  const asym = (Math.abs(points[1].x - points[234].x) - Math.abs(points[454].x - points[1].x)) / Math.max(1e-6, Math.abs(points[454].x - points[234].x));
  return { roll, yawHint: asym * 60, scale: Math.max(1, dist(points[10], points[152])), cx: points[1].x, cy: points[1].y };
}

/**
 * 1 枚の画質の確認（v9 の assessFrame と同じ項目。笑顔・まばたきは検出点の形で見る）。
 * @param {{x,y,z}[]} points 検出点（px）
 * @param {{width:number,height:number}} size 写真の寸法
 * @param {{brightness,sharpness,clipped}} pixels measurePixels の結果
 * @param {boolean} turned 横を向いた写真か（顔の大きさは高さで見て、傾き・左右の偏り・目の開きは見ない）
 */
export function frameQuality(points, size, pixels, turned = false) {
  const issues = [];
  if (!Array.isArray(points) || points.length < 468 || points.slice(0, 468).some((p) => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    return { usable: false, issues: ['顔全体をカメラに向けてください'], facePixels: 0, roll: 0, yawAsymmetry: 0, score: -Infinity, sharpness: 0 };
  }
  const width = dist(points[234], points[454]), height = dist(points[10], points[152]);
  const roll = turned ? Math.atan2(points[10].x - points[152].x, points[152].y - points[10].y) * DEG
    : Math.atan2(points[454].y - points[234].y, points[454].x - points[234].x) * DEG;
  const yawAsymmetry = Math.abs(Math.abs(points[1].x - points[234].x) - Math.abs(points[454].x - points[1].x)) / Math.max(1e-6, Math.abs(points[454].x - points[234].x));
  const facePixels = turned ? height : width;
  if (facePixels < (turned ? QUALITY.turnedPixels : QUALITY.frontPixels)) issues.push('カメラに少し近づくか、高い解像度で撮ってください（顔が小さすぎます）');
  const m = QUALITY.margin, inside = (p) => p.x >= m * size.width && p.x <= (1 - m) * size.width && p.y >= m * size.height && p.y <= (1 - m) * size.height;
  if (!(turned ? [points[10], points[1], points[152]] : points.slice(0, 468)).every(inside)) issues.push('顔の上下左右に余白を入れてください');
  if (!turned && Math.abs(roll) > QUALITY.roll) issues.push('首を傾けず、目の高さを水平にしてください');
  if (!turned && yawAsymmetry > QUALITY.yawAsymmetry) issues.push('鼻をカメラへ向けて、正面を保ってください');
  if (dist(points[13], points[14]) / Math.max(1, height) > QUALITY.mouthOpen) issues.push('口を閉じて、口元を楽にしてください');
  if (!turned) {
    const ear = (u, d, a, b) => dist(points[u], points[d]) / Math.max(1, dist(points[a], points[b]));
    if (Math.min(ear(159, 145, 33, 133), ear(386, 374, 263, 362)) < QUALITY.eyeOpen) issues.push('目を開けてください');
  }
  if (pixels) {
    if (pixels.brightness < QUALITY.dark) issues.push('顔に光が当たる明るい場所で撮ってください');
    else if (pixels.brightness > QUALITY.bright || pixels.clipped > QUALITY.clipped) issues.push('強い逆光や白飛びを避けてください');
    if (pixels.sharpness < QUALITY.sharpness) issues.push('レンズを拭き、ピントを合わせてください');
  }
  const sharp = pixels?.sharpness ?? 0;
  return { usable: issues.length === 0, issues, facePixels, roll, yawAsymmetry, sharpness: sharp,
    score: Math.log1p(sharp) - Math.abs(roll) / 30 - (turned ? 0 : yawAsymmetry * 2) };
}

/** 手動取込は、大きな横向きと暗い写真を撮り直す案内に使う。 */
export function frontPhotoIssue(points, canvas, pixels = measurePixels(canvas, points)) {
  const quality = frameQuality(points, canvas, pixels);
  const [rightEye, leftEye] = [points[33], points[263]];
  // 鼻の偏りだけでは顔の非対称でも引っかかる。両目の推定奥行き差も大きいときに横向きとみなす。
  // 正面用の公開サンプルでは鼻の偏り 0.28・目の傾き約10°の例がある。
  const eyeYaw = Math.atan2(Math.abs(leftEye.z - rightEye.z), dist(leftEye, rightEye)) * DEG;
  if ((quality.yawAsymmetry > QUALITY.yawAsymmetry && eyeYaw >= 15) || Math.abs(quality.roll) >= 45) {
    return '横向きの写真は正面用に使えません。患者さんが正面を向いた写真を選んでください。';
  }
  return quality.issues.find(issue => issue.includes('明るい場所')) || '';
}

/** 案内文（左右どちらからでもよい。終わった方向は数で示す） */
export function captureGuide(collection, hint = '') {
  const c = collection.counts;
  if (!collection.ready) return `まず正面を向いて、口元を楽にして止まってください（正面 ${c.front}/${FRAMES_PER_GROUP}）${hint ? `。${hint}` : ''}`;
  if (collection.complete) return '必要な写真がそろいました。3D を作っています…';
  const left = c['left-profile'] >= FRAMES_PER_GROUP, right = c['right-profile'] >= FRAMES_PER_GROUP;
  const base = left || right ? '片側が撮れました。今度は正面を通って、反対側へゆっくり横を向いてください'
    : 'ゆっくり横を向いてください（左右どちらからでも）。横顔に近いところで少し止まります';
  return hint ? `${base}。${hint}` : base;
}

/**
 * 自動撮影の本体。必要な写真がそろうか、時間切れ（40 秒）・正面のあと 12 秒進まない・中止まで、フレームを見続ける。
 * @param {object} o
 * @param {() => (HTMLCanvasElement|{width,height})|null} o.grab  いまのフレーム（新しいフレームが無ければ null）
 * @param {(canvas) => ({points:{x,y,z}[]}|null)} o.detect  顔の検出（face-engine.detectFace）
 * @param {(canvas, points) => {brightness,sharpness,clipped}} [o.pixels]  画質の計測（既定は measurePixels）
 * @param {(canvas) => void} [o.release]  使わなかったフレームの片付け
 * @param {() => number} [o.now]  時計（ms）
 * @param {(ms:number) => Promise} [o.wait]
 * @param {() => boolean} [o.isCurrent]  false になったら中止（カメラを止めた・別の写真を開いた）
 * @param {(u:{counts, guide, remainingMs, issue}) => void} [o.onUpdate]
 * @returns {Promise<null|{ reason:'complete'|'time'|'idle', counts, fronts:{canvas,points,quality}[], groups:Record<string,{canvas,points,pose,quality}[]> }>}
 *   中止なら null。正面がそろわなかったときは fronts が 3 枚未満のまま返す（呼び出し側で案内）。
 */
export async function runAutoCapture({ grab, detect, pixels = measurePixels, release = (c) => { c.width = 0; c.height = 0; },
  now = () => performance.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), isCurrent = () => true, onUpdate = () => {} }) {
  const collection = new CaptureCollection(now());
  const fronts = [], groups = Object.fromEntries(CAPTURE_GROUPS.filter((g) => g !== 'front').map((g) => [g, []]));
  const samplers = Object.fromEntries(Object.keys(groups).map((g) => [g, new PoseSampler()]));
  const frontSampler = new PoseSampler();
  let anchor = null, frontMisses = 0, issue = '';
  let lastFrameAt = now(), lastWaitUpdate = -Infinity;
  const update = (stalled = false) => onUpdate({ counts: { ...collection.counts },
    guide: stalled ? 'カメラ映像が停止しています。中止してから撮り直してください。' : captureGuide(collection, issue),
    remainingMs: collection.remaining(now()), issue });
  const releaseAll = () => [...fronts, ...Object.values(groups).flat()].forEach((f) => { if (f.canvas) release(f.canvas); f.canvas = null; });
  // 画像は使うものだけ残す（携帯のメモリを節約。1920×1440 の画像は 1 枚約 11MB）。
  // 正面はいちばん点数の高い 1 枚、左右はそれぞれピントがいちばん合った横顔 1 枚（横顔が無い間は斜め 1 枚）。他は検出点だけ持つ
  const keepBest = (list, key) => {
    const withImage = list.filter((f) => f.canvas);
    const best = withImage.reduce((a, b) => (b.quality[key] > a.quality[key] ? b : a), withImage[0]);
    for (const f of withImage) if (f !== best) { release(f.canvas); f.canvas = null; }
  };
  const pruneSide = (side) => {
    const profile = groups[`${side}-profile`], oblique = groups[`${side}-oblique`];
    if (profile.length) { keepBest(profile, 'sharpness'); oblique.forEach((f) => { if (f.canvas) release(f.canvas); f.canvas = null; }); }
    else keepBest(oblique, 'sharpness');
  };
  /** 1 フレームを調べる。採用したら true（呼び出し側はそのフレームを片付けない） */
  const step = (canvas) => {
    issue = '';
    let face;
    try { face = detect(canvas); }
    catch (err) {
      if (err.code !== 'multiple-faces') throw err;
      issue = '患者さん一人だけが映るようにしてください';
      return false;
    }
    if (!face || !face.points || face.points.length < 468) { issue = '顔が見つかりません。顔全体をカメラに向けてください'; return false; }
    const t = now(), points = face.points, size = { width: canvas.width, height: canvas.height };
    if (!collection.ready) {
      // 正面: 画質と、止まっていること（直前のフレームとの差）、1 枚目と同じ向き（2 枚目以降）
      const q = frameQuality(points, size, pixels(canvas, points), false);
      if (!q.usable) { issue = q.issues[0]; frontSampler.reset(); return false; }
      const summary = frameSummary(points);
      if (!frontSampler.accept({ yaw: summary.yawHint, pitch: 0, ...summary }, t)) { issue = 'そのまま止まってください'; return false; }
      if (fronts.length) {
        const pose = estimateViewPose(fronts[0].points, points);
        if (!pose || Math.abs(pose.yawDeg) > FRONT_YAW_MAX || Math.abs(pose.pitchDeg) > FRONT_YAW_MAX) {
          issue = '正面のまま動かないでください';
          if (++frontMisses >= FRONT_RESTART) { fronts.splice(0).forEach((f) => { if (f.canvas) release(f.canvas); }); collection.resetFront(t); frontMisses = 0; }
          return false;
        }
      }
      frontMisses = 0;
      if (!collection.add('front', t)) return false;
      fronts.push({ canvas, width: canvas.width, height: canvas.height, points, quality: q });
      if (collection.ready) { anchor = fronts.reduce((a, b) => (b.quality.score > a.quality.score ? b : a)); keepBest(fronts, 'score'); }
      return true;
    }
    // 横向き: 正面に対する向きで区分し、止まりかけたフレームを採る
    const pose = estimateViewPose(anchor.points, points);
    if (!pose || pose.rmsRatio > MAX_FIT_RMS) { issue = '顔の形を合わせられません。口元を楽にして、ゆっくり向きを変えてください'; return false; }
    const group = profileGroup(pose.yawDeg);
    if (!group || collection.counts[group] >= FRAMES_PER_GROUP) return false;
    if (Math.abs(pose.pitchDeg) > MAX_PITCH) { issue = '顎を上げ下げせず、水平に横を向いてください'; return false; }
    const q = frameQuality(points, size, pixels(canvas, points), true);
    if (!q.usable) { issue = q.issues[0]; samplers[group].reset(); return false; }
    if (!samplers[group].accept({ yaw: pose.yawDeg, pitch: pose.pitchDeg, ...frameSummary(points) }, t)) { issue = group.endsWith('profile') ? 'そのまま少し止まってください' : ''; return false; }
    if (!collection.add(group, t)) return false;
    groups[group].push({ canvas, width: canvas.width, height: canvas.height, points, pose, quality: q });
    pruneSide(group.split('-')[0]);
    return true;
  };
  update();
  let ended = null;
  while (!(ended = collection.finished(now()))) {
    if (!isCurrent()) { releaseAll(); return null; }
    const canvas = grab();
    if (!canvas) {
      const t = now();
      if (t - lastWaitUpdate >= 250) {
        lastWaitUpdate = t;
        update(t - lastFrameAt >= 3000);
      }
      await wait(FRAME_INTERVAL_MS / 3);
      continue;
    }
    lastFrameAt = now();
    let kept = false;
    try { kept = step(canvas); } finally { if (!kept) release(canvas); }   // 採ったフレームの画像は keepBest・pruneSide が片付ける
    if (!isCurrent()) { releaseAll(); return null; }
    update();
    if (!collection.finished(now())) await wait(FRAME_INTERVAL_MS);
  }
  return { reason: ended, counts: { ...collection.counts }, fronts, groups };
}

/**
 * 撮った動画を、自動撮影の「フレームの取得と時計」にする（2026-10-27、iPhone の Artifact 向け）。
 * Artifact（claude.ai の枠）はカメラの映像を許さないが、iPhone のカメラで撮った動画のファイルは選べるため、
 * 動画の時刻を時計にして runAutoCapture へ渡す。wait(ms) は待たずに動画をその分だけ進め（シーク）、次の grab で 1 フレームを描く。
 * 判定（止まっているか・向き・画質・40 秒・12 秒）はカメラの自動撮影と同じで、フレームの間隔も同じ 180ms（動画の時刻）。
 * 上限（40 秒）か動画の終わりまで来たら、残り時間を 0 にして終わらせる（ended が true になる）。
 * @param {{duration:number, seek:(seconds:number)=>Promise, draw:()=>any}} o  draw は「いま表示しているフレーム」の画像
 */
export function videoCaptureSource({ duration, seek, draw }) {
  const end = Math.min(Number.isFinite(duration) ? duration : 0, CAPTURE_LIMIT_MS / 1000);
  let t = 0, fresh = false, ended = !(end > 0);
  return {
    get position() { return t; },
    get end() { return end; },
    get ended() { return ended; },
    async start() { if (!ended) { await seek(0); fresh = true; } },
    grab() { if (!fresh || ended) return null; fresh = false; return draw(); },
    now: () => (ended ? Infinity : t * 1000),
    async wait(ms) {
      if (ended) return;
      t += ms / 1000;
      if (t > end) { ended = true; return; }
      await seek(t); fresh = true;
    },
  };
}

/**
 * 集めた写真の使い道を決める。
 *   正面: 画質の点数がいちばん高い 1 枚。
 *   左右の追加写真の枠: 横顔の中でいちばんピントの合った 1 枚（無ければ斜め）。
 *   奥行きの統合: 横顔の 1・2 枚目と斜め（補助）。確認用: 横顔の 3 枚目（統合には使わない）。
 */
export function planCaptureUse(result) {
  // 画像が残っているフレーム（runAutoCapture が使うものだけ残す）から選ぶ
  const best = (list, key) => { const xs = list.filter((f) => f.canvas); return xs.length ? xs.reduce((a, b) => (b.quality[key] > a.quality[key] ? b : a)) : null; };
  const front = best(result.fronts, 'score');
  const slots = {}, views = [], checks = [];
  for (const side of ['left', 'right']) {
    const profile = result.groups[`${side}-profile`] || [], oblique = result.groups[`${side}-oblique`] || [];
    const pick = best(profile, 'sharpness') || best(oblique, 'sharpness');
    if (pick) slots[side] = pick;
    const train = profile.length >= FRAMES_PER_GROUP ? profile.slice(0, FRAMES_PER_GROUP - 1) : profile;
    for (const f of [...train, ...oblique]) views.push({ slot: side, frame: f });
    if (profile.length >= FRAMES_PER_GROUP) checks.push({ slot: side, frame: profile[FRAMES_PER_GROUP - 1] });
  }
  return { front, slots, views: views.slice(0, 8), checks };
}

/** 撮影結果の説明（院長・スタッフ向けのやさしい文） */
export function captureSummary(result) {
  const c = result.counts, n = (g) => `${GROUP_LABELS[g]} ${c[g]}/${FRAMES_PER_GROUP}`;
  const why = result.reason === 'complete' ? '必要な写真がそろいました' : result.reason === 'video' ? '動画の終わり（長い動画は最初の 40 秒）まで調べました'
    : result.reason === 'time' ? '撮影時間（40 秒）が過ぎたので終えました' : '12 秒間新しい写真が増えなかったので終えました';
  return `${why}（${REQUIRED_GROUPS.map(n).join('・')}、斜め 左${c['left-oblique']}・右${c['right-oblique']}）。`;
}
