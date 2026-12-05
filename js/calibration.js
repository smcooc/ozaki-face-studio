/**
 * calibration.js — 当院の術前・術後の記録から、軟組織の反応比率（DEFAULT_RATIOS）を合わせる計算（2026-12-05、担当 Claude）。
 * 画面（calibration-ui.js）から切り離した純粋な関数だけを置く。外へは何も送らず、端末の中で計算する。
 *
 * 符号の決まり：術後 − 術前（mm）。前後は「前」、上下は「上」、頬骨は「外側」をプラスにする（骨・歯と軟組織で同じ向き）。
 * 比率 r は「軟組織の変化 y ＝ r × 骨・歯の移動 x」。原点を通る直線の最小二乗（r ＝ Σxy ／ Σx²）を基本にし、
 * 切片ありの直線は参考に出す。設定に入れてよいのは 5 件以上で、0〜5（isValidRatio）に入るときだけ。
 */
import { normalizeChartNo } from './studio-data.js';
import { LM, isValidRatio } from './simulation.js';
import { validateFaceSnapshot } from './exports.js';
import { estimateViewPose } from './multiview.js';
import { frameSummary } from './auto-capture.js';

/** 設定に入れてよい最少の件数。これより少ないときは「まだ合わせない方がよい」と出す。 */
export const MIN_CASES = 5;

// 文献の目安は SOFT_TISSUE_RATIOS_2026-10-21.md §5（鼻下は NOSE_EXTRACTION_2026-11-30.md も同じ幅）。lit は外れの判定に使う数の幅。
// 下顎の回転を伴うときは、部位ごとの骨の前後の動き（回転を含む合計 mm）を「◯◯部の下顎骨前後mm」に書く（共通の列より優先）。
const MAND = '下顎骨前後mm';
export const MEASURES = [
  ['upperLip_per_upperIncisorRetraction', '上顎前歯前後mm', '上唇前後mm', '0.30～0.75', [0.30, 0.75], LM.labraleSup, 'z'],
  ['lowerLip_per_lowerIncisorRetraction', '下顎前歯前後mm', '下唇前後mm', '0.70～0.85', [0.70, 0.85], LM.labraleInf, 'z'],
  ['upperLip_per_maxillaAdvance', '上顎骨前後mm', '上唇前後mm', '0.60～0.90', [0.60, 0.90], LM.labraleSup, 'z'],
  ['noseBase_per_maxillaAdvance', '上顎骨前後mm', '鼻下点前後mm', '0.50～0.60', [0.50, 0.60], LM.subnasale, 'z'],
  ['upperLipY_per_maxillaImpaction', '上顎骨上下mm', '上唇上下mm', '0.25～0.70', [0.25, 0.70], LM.labraleSup, 'y'],
  ['noseBaseY_per_maxillaImpaction', '上顎骨上下mm', '鼻下点上下mm', '報告なし', null, LM.subnasale, 'y'],
  ['chin_per_mandibleSetback', MAND, 'オトガイ前後mm', '0.80～1.05', [0.80, 1.05], LM.pogonion, 'z', 'オトガイ部の下顎骨前後mm'],
  ['lowerLip_per_mandibleSetback', MAND, '下唇前後mm', '後退 0.90～1.05（前後をまとめると 0.75～0.90）', [0.75, 1.05], LM.labraleInf, 'z', '下唇部の下顎骨前後mm'],
  ['jawline_per_mandible', MAND, '下顎下縁前後mm', '0.60～1.00（根拠は弱い）', [0.60, 1.00], null, null, '下縁部の下顎骨前後mm'],
  // オトガイ骨片は向きで比率が違う（前進 0.85～0.95、後退 0.55）。骨片の移動の符号で分ける（2026-12-05、A13）。
  ['chin_per_genioAdvance', 'オトガイ骨片前後mm', 'オトガイ前後mm', '前進 0.85～0.95', [0.85, 0.95], LM.pogonion, 'z', null, 1],
  ['chin_per_genioSetback', 'オトガイ骨片前後mm', 'オトガイ前後mm', '後退 0.55（報告は少ない）', [0.45, 0.65], LM.pogonion, 'z', null, -1],
  ['zygoma_per_boneMove', '頬骨片内外mm', '頬骨部内外mm', '0.53～0.67', [0.53, 0.67], null, null],
].map(([key, hard, soft, range, lit, point, axis, local, sign]) => ({ key, hard, soft, range, lit, point, axis, local: local || null, sign: sign || 0 }));

/** ひな形の列（院内番号の後ろ）。同じ列を 2 回は並べない。 */
export const CSV_COLUMNS = [...new Set(MEASURES.flatMap((m) => [m.hard, m.local, m.soft]).filter(Boolean))];
/** ひな形の CSV。Excel でも文字化けしないよう BOM 付きの UTF-8・改行は CRLF。例の行は入れない（消し忘れて計算に混ざらないように）。 */
export const csvTemplate = () => '\ufeff' + ['院内番号', ...CSV_COLUMNS].join(',') + '\r\n';

// 以前の「データ設定」の CSV（治療,部位,硬組織移動量mm,軟組織変化量mm）。向きの決まりがなかったので、大きさ（絶対値）で計算する。
const LEGACY_HEADER = ['治療', '部位', '硬組織移動量mm', '軟組織変化量mm'];
const LEGACY = new Map([
  ['抜歯/上唇', 'upperLip_per_upperIncisorRetraction'], ['抜歯/下唇', 'lowerLip_per_lowerIncisorRetraction'],
  ['上顎前進/上唇', 'upperLip_per_maxillaAdvance'], ['上顎前進/鼻下', 'noseBase_per_maxillaAdvance'],
  ['上顎圧下/上唇', 'upperLipY_per_maxillaImpaction'], ['上顎圧下/鼻下', 'noseBaseY_per_maxillaImpaction'],
  ['下顎後退/オトガイ', 'chin_per_mandibleSetback'], ['下顎後退/下唇', 'lowerLip_per_mandibleSetback'],
  ['オトガイ形成/オトガイ', 'chin_per_genioAdvance'], ['頬骨縮小/頬骨', 'zygoma_per_boneMove'],
]);

/**
 * CSV のバイト列を文字にする。UTF-8（BOM の有無を問わない）で読めなければ、日本語版 Excel の既定の Shift_JIS で読む。
 * @param {ArrayBuffer|Uint8Array} bytes
 */
export function decodeCsv(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(view); }
  catch { return new TextDecoder('shift_jis').decode(view); }
}

/** 引用符・全角カンマ・改行（CRLF／LF／CR）に対応して行と欄に分ける。欄は NFKC で正規化して前後の空白を落とす。 */
function csvRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false, closed = false;
  const endField = () => { row.push(field.normalize('NFKC').trim()); field = ''; closed = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
      continue;
    }
    if (c === ',' || c === '，') { endField(); continue; }
    if (c === '\r' || c === '\n') {
      endField(); rows.push(row); row = [];
      if (c === '\r' && text[i + 1] === '\n') i++;
      continue;
    }
    if (c === '"' && !field.trim() && !closed) { field = ''; quoted = true; continue; }
    if (closed && !/\s/.test(c)) throw new Error('CSV の引用符（"）の位置を確かめてください。');
    if (c === '"') throw new Error('CSV の引用符（"）の位置を確かめてください。');
    field += c;
  }
  if (quoted) throw new Error('CSV の引用符（"）が閉じていません。');
  endField(); rows.push(row);
  return rows;
}

const SHORT = (list) => list.slice(0, 3).map((h) => `「${String(h).slice(0, 20)}」`).join('、') + (list.length > 3 ? ' ほか' : '');

/**
 * 1 つの欄を mm の数にする。空欄は null（測っていない）。0 は「変化なし」として数える。
 * 全角の数字・符号、マイナス記号（− ‐ – — ー ▲ △）、末尾の「mm」に対応し、cm・角度・小数点のカンマは理由を返す。
 */
export function millimeters(cell) {
  let value = String(cell ?? '').normalize('NFKC').replace(/\s+/g, '');
  if (!value) return null;
  value = value.replace(/^[−‐‑‒–—―ー▲△]/, '-');
  if (/cm$/i.test(value)) throw new Error('cm ではなく mm で記入してください（1 cm ＝ 10 mm）。');
  if (/[°度]/.test(value)) throw new Error('角度ではなく、動いた長さ（mm）を記入してください。');
  value = value.replace(/mm$/i, '');
  if (/^[+-]?\d+,\d+$/.test(value)) throw new Error('小数点はピリオド（.）で記入してください（例：-2.5）。');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) throw new Error('数として読めません。符号付きの mm の数で記入してください（例：-2.5）。');
  const n = Number(value);
  if (Math.abs(n) > 50) throw new Error('50 mm を超える値があります。単位（mm）と桁を確かめてください。');
  return n === 0 ? 0 : n;   // -0 は 0 にそろえる
}

/**
 * 比率を合わせる CSV を読む。
 * 新しい形：1 行に 1 症例。院内番号（任意）と、ひな形の mm の列（空欄は測っていない）。
 * 以前の形：治療,部位,硬組織移動量mm,軟組織変化量mm（院内番号の列は任意）。大きさ（絶対値）で計算する。
 * @returns {{samples:{key:string,x:number,y:number,label:string}[], notes:string[], old:boolean}}
 *   samples は比率ごとの (骨・歯の移動 x, 軟組織の変化 y)。notes は使わなかった行とその理由。
 */
export function parseCalibrationCsv(text) {
  const rows = csvRows(String(text ?? '').replace(/^\ufeff/, ''));
  const header = rows.shift().map((h) => h.replace(/\s+/g, ''));
  if (!header.some(Boolean)) throw new Error('1 行目に列名がありません。ひな形の 1 行目をそのまま使ってください。');
  const old = LEGACY_HEADER.every((h) => header.includes(h));
  const allowed = old ? [...LEGACY_HEADER, '院内番号'] : ['院内番号', ...CSV_COLUMNS];
  const duplicated = header.filter((h, i) => header.indexOf(h) !== i);
  if (duplicated.length) throw new Error(`同じ列名が 2 回あります：${SHORT([...new Set(duplicated)])}。`);
  const unknown = header.filter((h) => !allowed.includes(h));
  if (unknown.length) {
    const cm = unknown.filter((h) => /cm$/i.test(h) && allowed.includes(h.replace(/cm$/i, 'mm')));
    throw new Error(cm.length
      ? `列名の単位を mm にしてください：${SHORT(cm)}。値も mm で記入します。`
      : `使えない列名があります：${SHORT(unknown)}。列名はひな形のまま使い、氏名などの列は入れないでください。`);
  }
  if (!old && !MEASURES.some((m) => (header.includes(m.hard) || header.includes(m.local)) && header.includes(m.soft))) {
    throw new Error('骨・歯の移動の列と、軟組織の変化の列が、少なくとも 1 組要ります。列名はひな形のまま使ってください。');
  }
  const samples = [], notes = [];
  rows.forEach((cells, i) => {
    if (cells.every((c) => !c)) return;
    const line = i + 2;
    try {
      if (cells.length !== header.length) throw new Error('列の数が 1 行目と合いません。数の中にカンマを入れないでください。');
      const row = Object.fromEntries(header.map((h, j) => [h, cells[j]]));
      const chart = normalizeChartNo(row['院内番号']);
      if (!chart.ok) throw new Error(chart.reason);
      const label = chart.value ? `${line} 行目（${chart.value}）` : `${line} 行目`;
      if (old) {
        const key = LEGACY.get(`${row['治療']}/${row['部位']}`);
        if (!key) throw new Error('治療・部位の組み合わせが読めません。');
        const x = millimeters(row['硬組織移動量mm']), y = millimeters(row['軟組織変化量mm']);
        if (x === null || y === null) throw new Error('移動量が空欄です。');
        if (Math.abs(x) < 0.5) throw new Error('骨・歯の移動が 0.5 mm より小さい行は使いません。');
        samples.push({ key, x: Math.abs(x), y: Math.abs(y), label });
        return;
      }
      const values = {};
      for (const h of header) if (h !== '院内番号') values[h] = millimeters(row[h]);
      let added = 0;
      for (const soft of new Set(MEASURES.map((m) => m.soft))) {
        if (values[soft] == null) continue;
        // 同じ軟組織に 2 つ以上の骨・歯の移動が重なると、1 本の直線ではどちらの比率か分けられないので使わない。
        const moved = MEASURES.filter((m) => m.soft === soft)
          .map((m) => ({ key: m.key, x: values[m.local] ?? values[m.hard], sign: m.sign }))
          // 向きで比率の違う組（オトガイ骨片）は、骨の移動の符号が合う方だけに入れる
          .filter((v) => v.x != null && v.x !== 0 && (!v.sign || Math.sign(v.x) === v.sign))
          .map(({ key, x }) => ({ key, x }));
        if (moved.length === 1) { samples.push({ ...moved[0], y: values[soft], label }); added++; }
        else if (moved.length > 1) notes.push(`${line} 行目：${soft.replace(/mm$/, '')}は 2 つ以上の移動が重なるため使いませんでした。`);
      }
      if (!added) throw new Error('計算に使える組（骨・歯の移動と軟組織の変化の両方）がありません。骨・歯の移動が 0 や空欄の組は使いません。');
    } catch (err) { notes.push(`${line} 行目：${err.message}`); }
  });
  return { samples, notes, old };
}

// 両側 95% の Student の t（自由度 1〜30）。31 以上は正規分布の分位点からの展開（誤差 0.001 未満）。
const T975 = [NaN, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131,
  2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
export function tCritical(df) {
  const z = 1.959964;
  return T975[df] ?? z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2);
}

/**
 * 1 つの比率を合わせる。
 * @param {{x:number,y:number,label?:string}[]} samples 骨・歯の移動 x と軟組織の変化 y（mm）。x が 0・数でない組は除く
 * @returns {null|{n, slope, interval:[number,number]|null, r2:number|null, free:{slope,intercept}|null,
 *   outliers:{label,residual}[], eligible:boolean, reason:'few'|'range'|null}}
 *   slope：原点を通る直線の傾き。interval：その 95% の幅（t 分布、自由度 n−1）。r2：原点を通る直線の決定係数（1 − 残差² ／ Σy²）。
 *   free：切片ありの直線（参考。x がすべて同じなら null）。outliers：残差を標準化して 2 を超える組（計算からは除かない）。
 */
export function fitRatio(samples) {
  const data = (samples || []).filter((s) => Number.isFinite(s?.x) && s.x !== 0 && Number.isFinite(s?.y));
  const n = data.length;
  if (!n) return null;
  const sum = (fn) => data.reduce((s, p) => s + fn(p), 0);
  const sxx = sum((p) => p.x ** 2), syy = sum((p) => p.y ** 2);
  const slope = sum((p) => p.x * p.y) / sxx;
  const residual = (p) => p.y - slope * p.x;
  const sse = sum((p) => residual(p) ** 2);
  const sd = n > 1 ? Math.sqrt(sse / (n - 1)) : null;
  const half = sd == null ? null : tCritical(n - 1) * sd / Math.sqrt(sxx);
  const mx = sum((p) => p.x) / n, my = sum((p) => p.y) / n;
  const centered = sum((p) => (p.x - mx) ** 2);
  const b = n > 1 && centered > 1e-9 * sxx ? sum((p) => (p.x - mx) * (p.y - my)) / centered : null;
  // てこ比 h = x² ／ Σx² を使って標準化した残差（内部スチューデント化残差）が 2 を超える組に印を付ける。
  const outliers = n < 3 || !(sd > 1e-12) ? [] : data.filter((p) => {
    const h = p.x ** 2 / sxx;
    return h < 1 && Math.abs(residual(p)) / (sd * Math.sqrt(1 - h)) > 2;
  }).map((p) => ({ label: p.label ?? '', residual: residual(p) }));
  const reason = n < MIN_CASES ? 'few' : isValidRatio(slope) ? null : 'range';
  return {
    n, slope, interval: half == null ? null : [slope - half, slope + half],
    r2: syy > 0 ? 1 - sse / syy : null,
    free: b == null ? null : { slope: b, intercept: my - b * mx },
    outliers, eligible: !reason, reason,
  };
}

/**
 * 文献の目安と比べる。'inside'＝幅の中、'outside'＝幅の外、'far'＝幅の半分より小さいか 1.5 倍より大きい（単位・符号・測り方の誤りを疑う）。
 * 文献の報告がない比率は null。
 */
export function literatureCheck(measure, slope) {
  if (!measure?.lit || !Number.isFinite(slope)) return null;
  const [lo, hi] = measure.lit, eps = 1e-9;
  if (slope >= lo - eps && slope <= hi + eps) return 'inside';
  return slope < lo / 2 || slope > hi * 1.5 ? 'far' : 'outside';
}

/** 同じ医院・同じ院内番号の、別々の記録か。 */
export function sameChart(a, b) {
  const chart = normalizeChartNo(a?.clinical?.chartNo).value;
  return !!chart && chart === normalizeChartNo(b?.clinical?.chartNo).value
    && (a.clinical.clinic || '') === (b.clinical.clinic || '') && a.id !== b.id;
}

/**
 * 台帳の術前・術後の 2 つの記録の、保存した検出点から軟組織の変化（mm、術後 − 術前）を測る。
 * 縮尺は各記録の保存した px/mm（アプリの縮尺の決め方。瞳孔間距離の実測があればそれ）。
 * 原点は鼻根（治療で動かない）。上下は目尻の線で傾きを直し、前後は検出点の奥行き（写真 1 枚からの推定）を使う。
 * 顔の向き・傾きが違いすぎる組、縮尺の決め方が違う組、検出点がない記録は理由付きで断る。
 * @returns {{values:Object<string,number>, pose:{yawDeg,pitchDeg,rollDiff,rmsRatio}}} values は軟組織の列名 → mm
 */
export function measurePair(before, after) {
  if (!sameChart(before, after)) throw new Error('同じ医院・同じ院内番号の、別々の記録を選んでください。');
  if (!before.faceSnapshot || !after.faceSnapshot) throw new Error('顔の検出点が保存されていない記録です。この組は使えません。');
  const faces = [before, after].map((r) => validateFaceSnapshot(r.faceSnapshot));
  const [a, b] = faces.map((f) => f.points);
  const measured = (r) => r.analysisOptions?.measuredIPD != null;
  if (a.length !== b.length) throw new Error('2 つの記録で検出点の数が違います。この組は使えません。');
  if (measured(before) !== measured(after)) throw new Error('2 つの記録で縮尺の決め方（瞳孔間距離の実測の有無）が違います。そろえてから測ってください。');
  const poses = faces.map((f) => frameSummary(f.points)), pose = estimateViewPose(a, b);
  const rollDiff = Math.abs(poses[0].roll - poses[1].roll);
  // 横向きの写真：アプリが正面写真を受け付けるときと同じ目安（auto-capture.js の frontPhotoIssue。
  // 鼻の左右の偏り 0.25 超で、両目の奥行きの差も 15° 以上。鼻の偏りだけでは顔の左右差でも引っかかる）か、傾き 45° 以上。
  const sideways = faces.some((f, i) => {
    const r = f.points[LM.eyeOuterR], l = f.points[LM.eyeOuterL];
    const eyeYaw = Math.atan2(Math.abs(l.z - r.z), Math.hypot(l.x - r.x, l.y - r.y)) * 180 / Math.PI;
    return (Math.abs(poses[i].yawHint) / 60 > 0.25 && eyeYaw >= 15) || Math.abs(poses[i].roll) >= 45;
  });
  if (sideways) throw new Error('横を向いた写真が入っています。正面から撮った記録を選んでください。');
  // 2 枚の向きの差は、自動撮影で正面を 2 枚以上そろえるときと同じ 8° まで（FRONT_YAW_MAX）。合わせの誤差は顔幅の 4% まで。
  // 画面の中の傾きは目尻の線で直すが、差が 8° を超えるときは撮り方の差とみて使わない。
  if (!pose || rollDiff > 8 || Math.max(Math.abs(pose.yawDeg), Math.abs(pose.pitchDeg)) > 8 || pose.rmsRatio > 0.04) {
    throw new Error('2 枚の顔の向き・傾きが違いすぎるため、この組は使えません。正面から同じように撮った記録を選んでください。');
  }
  const coord = (face, m, roll) => {
    const p = face.points[m.point], o = face.points[LM.nasion], angle = roll * Math.PI / 180;
    // 前後：検出点の z は手前ほど小さい。上下：画像の y は下ほど大きいので、目尻の線に垂直な上向きへ直す。
    const d = m.axis === 'z' ? o.z - p.z : (p.x - o.x) * Math.sin(angle) - (p.y - o.y) * Math.cos(angle);
    return d / face.pxPerMm;
  };
  const values = {};
  for (const m of MEASURES) {
    if (m.point == null || Object.hasOwn(values, m.soft)) continue;
    const change = coord(faces[1], m, poses[1].roll) - coord(faces[0], m, poses[0].roll);
    values[m.soft] = Math.abs(change) < 1e-9 ? 0 : change;
  }
  return { values, pose: { yawDeg: pose.yawDeg, pitchDeg: pose.pitchDeg, rollDiff, rmsRatio: pose.rmsRatio } };
}
