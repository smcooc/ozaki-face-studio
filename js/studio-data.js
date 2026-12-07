// 写真由来の概形と、医師が確認した診断・分類を混同しない共通データ契約。
import { validateScanFit } from './scan-fit.js';
export const CATEGORIES = ['上下顎前突', '上顎前突', '下顎前突', '下顎後退', '顔面非対称', '開咬', '過蓋咬合', 'その他'];
export const CAPTURE_SLOTS = { front: '正面・耳から鎖骨', left: '左側面', right: '右側面', basal: '下から・鼻孔' };
const text = (s, max) => typeof s === 'string' ? s.slice(0, max) : '';
/** 院内共通の患者キー。症例番号は治療開始後に付く「英字2文字＋ハイフン＋数字3桁」、院内番号はOD-Worksの先頭0付き最大10桁（文字列で保持）。 */
export const CLINICS = { OOC: '池袋 OOC', HGO: '原宿 HGO' };
const CASE_NO_HINT = '症例番号は英字2文字＋ハイフン＋数字3桁（例 AB-123）で入力してください。';
/**
 * 症例番号を正規化する。NFKC → 空白除去 → 大文字 → 全角・各種ハイフン・アンダースコアを '-' に揃え、AB-123 形式だけを受理する。
 * 空欄は「未登録」として ok。形式外は value '' で ok:false（保存は妨げず、UI が理由を表示する）。
 */
export function normalizeCaseNo(s) {
  let raw = String(s ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase().replace(/[_‐-―−ー]/g, '-');
  if (!raw) return { value: '', ok: true, reason: '' };
  if (/^[A-Z]{2}\d{3}$/.test(raw)) raw = `${raw.slice(0, 2)}-${raw.slice(2)}`;   // ハイフン無し「AB123」は補う（2026-10-21 院長決定）
  return /^[A-Z]{2}-\d{3}$/.test(raw) ? { value: raw, ok: true, reason: '' } : { value: '', ok: false, reason: CASE_NO_HINT };
}
/**
 * 院内番号を正規化する。NFKC → 空白と区切り（ハイフン類・下線・中黒・斜線）を除去 → 1〜10桁の数字ならその文字列（先頭0を保持）。
 * 空欄は ok。英字・かな漢字・小数点などが混じる入力（例「No. 0012」「AB-123」）は、黙って数字だけを拾うと別の番号が
 * 患者キーとして保存されるため ok:false にして理由を返す。11桁以上も ok:false。
 */
export function normalizeChartNo(s) {
  const raw = String(s ?? '').normalize('NFKC');
  if (!raw.trim()) return { value: '', ok: true, reason: '' };
  const digits = raw.replace(/[\s\-‐‑‒–—―_・/]/g, '');
  if (!digits || /\D/.test(digits)) return { value: '', ok: false, reason: '院内番号は数字だけで入力してください（区切りのハイフン・空白は可）。' };
  return digits.length <= 10 ? { value: digits, ok: true, reason: '' } : { value: '', ok: false, reason: '院内番号は10桁以内の数字で入力してください。' };
}
export function clinicalRecord(input = {}) {
  const val = key => Number.isFinite(input[key]) && Math.abs(input[key]) <= 180 ? input[key] : null;
  // caseNo / chartNo / clinic は任意項目。旧レコードには無く、欠けていれば '' として読む（schema 名は据え置き）。
  const record = { schema: 'ozaki-clinical-record/1', caseUid: text(input.caseUid, 100) || crypto.randomUUID(),
    patientId: text(input.patientId, 80), caseNo: normalizeCaseNo(input.caseNo).value, chartNo: normalizeChartNo(input.chartNo).value,
    clinic: Object.hasOwn(CLINICS, input.clinic) ? input.clinic : '', categories: CATEGORIES.filter(x => input.categories?.includes(x)),
    skeletalClass: ['I', 'II', 'III'].includes(input.skeletalClass) ? input.skeletalClass : 'unknown',
    status: input.status === 'confirmed' ? 'confirmed' : 'draft', reviewer: text(input.reviewer, 80),
    evidence: text(input.evidence, 500), notes: text(input.notes, 2000), reviewedAt: text(input.reviewedAt, 40),
    sna: val('sna'), snb: val('snb'), wits: val('wits') };
  if (record.status === 'confirmed' && (!record.reviewer.trim() || !record.evidence.trim())) record.status = 'draft';
  return record;
}
export function anb(record) { return Number.isFinite(record.sna) && Number.isFinite(record.snb) ? record.sna - record.snb : null; }
export function caseMatches(record, query = '', category = '', status = '') {
  const c = record.clinical || {};
  const hay = [record.label, c.patientId, c.caseNo, c.chartNo, c.clinic, c.caseUid, c.skeletalClass === 'unknown' ? '' : c.skeletalClass, ...(c.categories || []), c.notes, c.evidence].join(' ').normalize('NFKC').toLowerCase();
  return hay.includes(query.trim().normalize('NFKC').toLowerCase()) && (!category || c.categories?.includes(category)) && (!status || (c.status || 'draft') === status);
}
export function registryRows(records) {
  return records.map(r => ({ schema: 'ozaki-case-index/1', localId: r.id, caseUid: r.clinical?.caseUid || '', patientId: r.clinical?.patientId || '',
    caseNo: r.clinical?.caseNo || '', chartNo: r.clinical?.chartNo || '', clinic: r.clinical?.clinic || '',
    label: r.label || '', savedAt: Number.isFinite(r.savedAt) ? new Date(r.savedAt).toISOString() : '', categories: r.clinical?.categories || [],
    skeletalClass: r.clinical?.skeletalClass || 'unknown', status: r.clinical?.status || 'draft', reviewer: r.clinical?.reviewer || '',
    evidence: r.clinical?.evidence || '', notes: r.clinical?.notes || '', sna: r.clinical?.sna ?? null, snb: r.clinical?.snb ?? null,
    anb: anb(r.clinical || {}), wits: r.clinical?.wits ?? null, reviewedAt: r.clinical?.reviewedAt || '',
    captureViews: r.captureViews || [], hasScan: r.hasScan || false }));
}
// 表計算ソフトの数式として解釈される入力は文字列化する。配列は ' / ' 区切り、null は空欄。
export const csvQuote = v => { let s = Array.isArray(v) ? v.join(' / ') : String(v ?? ''); if (typeof v === 'string' && /^[=+@\-\t\r]/.test(s)) s = "'" + s; return '"' + s.replaceAll('"','""') + '"'; };
/** BOM 付き CRLF の CSV 本文。台帳 CSV と Clinic Core 連携 CSV で同じ引用規則を使う。 */
export const csvText = (keys, rows) => '\ufeff' + [keys, ...rows.map(r => keys.map(k => r[k]))].map(r => r.map(csvQuote).join(',')).join('\r\n');
export function registryCsv(records) {
  const keys = ['caseUid','patientId','caseNo','chartNo','clinic','label','savedAt','categories','skeletalClass','status','reviewer','evidence','notes','sna','snb','anb','wits','reviewedAt','captureViews','hasScan'];
  return csvText(keys, registryRows(records));
}
/** 側貌写真上の鼻根→鼻先→顎下面→頸オトガイ点→喉頭前面→胸骨上切痕。 */
export function neckTrace(points, aspect = 1, pogonion = null) {
  if (!Number.isFinite(aspect) || aspect < .1 || aspect > 10) throw new Error('側面写真の縦横比が不正です。');
  if (!Array.isArray(points) || points.length !== 6 || points.some(p => !Array.isArray(p) || p.length !== 2 || p.some(n => !Number.isFinite(n) || n < 0 || n > 1))) throw new Error('写真上で6点を順番に指定してください。');
  const [n, nose, chin, ...neck] = points, h = chin[1] - n[1], direction = Math.sign(nose[0] - n[0]);
  if (h < .08 || Math.abs(nose[0] - n[0]) < .02) throw new Error('横顔を水平にした写真で、鼻根・鼻先・顎下面を確認してください。');
  const knots = [[0, 0], ...neck.map(p => [(p[1] - chin[1]) / h, (chin[0] - p[0]) * direction * aspect / h])];
  if (knots.some((p, i) => i && (p[0] <= knots[i - 1][0] + .015 || p[0] > 3 || p[1] < -.5 || p[1] > 2))) throw new Error('顎下面から鎖骨へ、上から下の順に指定してください。撮影範囲も確認してください。');
  // 任意の軟組織Pgは顎下面に入る接線を補正する。旧6点データはそのまま読める。
  if (pogonion != null) {
    if (!Array.isArray(pogonion) || pogonion.length !== 2 || pogonion.some(n=>!Number.isFinite(n)||n<0||n>1)) throw new Error('顎先を写真の中で指定してください。');
    const pg=[(pogonion[1]-chin[1])/h,(chin[0]-pogonion[0])*direction*aspect/h];
    if (pg[0]>=-.015 || pg[0]<-.6 || pg[1]<-.6 || pg[1]>.1) throw new Error('顎先は顎下面より少し上の、顎の最も前へ出たところを指定してください。');
    knots.unshift(pg);
  }
  return knots;
}
export const DEPTH_FUSION_SCHEMA = 'ozaki-depth-fusion/1';
/**
 * 追加写真（左右側面・下から）からの奥行き融合（multiview の fuseDepth の結果）。
 * z は MediaPipe 規約の z（正面と同じ単位）で長さ 468〜478。不正（schema 違い・長さ違い・非有限）なら null として読み飛ばす（例外にしない）。
 */
export function validateDepthFusion(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.schema !== DEPTH_FUSION_SCHEMA) return null;
  const z = input.z;
  if (!Array.isArray(z) || z.length < 468 || z.length > 478 || !z.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e6)) return null;
  const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const views = (Array.isArray(input.views) ? input.views : []).filter(v => v && typeof v === 'object' && !Array.isArray(v)).slice(0, 8).map(v => ({
    slot: text(v.slot, 20), yawDeg: num(v.yawDeg), pitchDeg: num(v.pitchDeg), rmsPx: num(v.rmsPx), rmsMm: num(v.rmsMm), weight: num(v.weight),
    depthScale: num(v.depthScale), used: v.used === true, reason: text(v.reason, 200) }));
  // frontZ（融合前の正面の z。統合を解除するときに戻す）と stats は任意。z と同じ検証で、無ければ省く
  const frontZ = Array.isArray(input.frontZ) && input.frontZ.length === z.length && input.frontZ.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e6) ? input.frontZ.slice() : null;
  const stats = input.stats && typeof input.stats === 'object' && !Array.isArray(input.stats)
    ? Object.fromEntries(Object.entries(input.stats).filter(([k, v]) => /^[a-zA-Z]+$/.test(k) && typeof v === 'number' && Number.isFinite(v)).slice(0, 12)) : null;
  // depthBefore: 統合前の奥行き補正（%）。解除したときに戻す（側貌合わせで決めた値を失わない）
  const depthBefore = typeof input.depthBefore === 'number' && input.depthBefore >= 50 && input.depthBefore <= 200 ? input.depthBefore : null;
  // 確認用の写真での鼻の判定と、自動撮影で作った統合かどうか（2026-10-27 追加。任意。旧版の保存データには無い）
  const ck = input.check;
  const check = ck && typeof ck === 'object' && !Array.isArray(ck) && ['confirmed','rejected','unchecked'].includes(ck.status)
    ? { status: ck.status, reason: text(ck.reason, 300), frames: num(ck.frames) ?? 0, checkedFrames: num(ck.checkedFrames) ?? 0,
        noseBefore: num(ck.noseBefore), noseAfter: num(ck.noseAfter), noseBeforeMm: num(ck.noseBeforeMm), noseAfterMm: num(ck.noseAfterMm) } : null;
  const source = input.source === 'auto-capture' ? 'auto-capture' : null;
  return { schema: DEPTH_FUSION_SCHEMA, z: z.slice(), ...(frontZ ? { frontZ } : {}), views, ...(stats ? { stats } : {}), ...(depthBefore !== null ? { depthBefore } : {}),
    ...(check ? { check } : {}), ...(source ? { source } : {}) };
}
/**
 * 保存用の検出点。奥行き統合（depthFusion）があれば、z を融合前（frontZ）に戻した複製を返す。
 * 再開時は applyDepthFusion が統合の z を置き換えるので同じ形になり、統合を知らない旧版で開いても
 * 「正面写真だけの形」として一貫する（旧版で保存し直しても統合済みの z だけが残ることがない）。
 */
export function faceSnapshotForSave(face, fusion) {
  const copy = structuredClone(face);
  const front = fusion?.frontZ;
  if (copy?.points && Array.isArray(front) && front.length <= copy.points.length) front.forEach((z, i) => { if (Number.isFinite(z)) copy.points[i].z = z; });
  return copy;
}
/** 追加写真の原本・スキャン 1 つの上限（40MB）。保存・再開・バックアップの判定（backup.js の BACKUP_LIMITS）で同じ値を使う。 */
export const MAX_CAPTURE_FILE_BYTES = 40 * 1024 * 1024;
export function validateCapture(input = {}) {
  const out = { photos: {}, trace: null, scan: null, depthFusion: null, sideColor: input.sideColor !== false, sideViews: {} };
  if (['user', 'environment'].includes(input.camera?.facing)) {
    const { facing, mirrored, takenAt } = input.camera;
    out.camera = { facing };
    if (typeof mirrored === 'boolean') out.camera.mirrored = mirrored;
    if (typeof takenAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(takenAt) && Number.isFinite(Date.parse(takenAt))) out.camera.takenAt = takenAt;
  }
  for (const key of Object.keys(CAPTURE_SLOTS)) if (input.photos?.[key] instanceof Blob) out.photos[key] = input.photos[key];
  for (const key of Object.keys(out.photos)) {
    const original = input.originalPhotos?.[key];
    if (!(original instanceof Blob)) continue;
    if (!original.size || original.size > MAX_CAPTURE_FILE_BYTES) throw new Error('追加写真の原本は40MB以下にしてください。');
    (out.originalPhotos ??= {})[key] = original;
  }
  // 自動撮影時の検出点を保つ。旧症例や不完全な補助情報は元写真から再検出できる。
  for (const slot of ['left', 'right']) {
    const v = input.sideViews?.[slot];
    if (!out.photos[slot] || !v || ![v.width, v.height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)) continue;
    if (!Array.isArray(v.points) || ![468, 478].includes(v.points.length)) continue;
    if (!v.points.every(p => p && [p.x, p.y, p.z].every(n => Number.isFinite(n) && Math.abs(n) <= 32768))) continue;
    out.sideViews[slot] = { width: v.width, height: v.height, points: v.points.map(({x,y,z}) => ({x,y,z})) };
  }
  if (input.trace) {
    if (!['left','right'].includes(input.trace.slot)) throw new Error('輪郭補正の撮影方向が不正です。');
    const aspect = input.trace.aspect ?? 1;
    const pogonion = input.trace.pogonion == null ? null : structuredClone(input.trace.pogonion);
    out.trace = { slot: input.trace.slot, points: structuredClone(input.trace.points), aspect, pogonion, knots: neckTrace(input.trace.points, aspect, pogonion) };
    if (!out.photos[out.trace.slot]) throw new Error('輪郭補正に使った側面写真がありません。');
  }
  if (input.scan?.blob instanceof Blob) {
    if (input.scan.blob.size > MAX_CAPTURE_FILE_BYTES) throw new Error('スキャンは40MB以下にしてください。');
    out.scan = { blob: input.scan.blob, name: text(input.scan.name, 120), source: text(input.scan.source, 100), unit: ['mm','m'].includes(input.scan.unit) ? input.scan.unit : 'unknown' };
    // 顔モデルへの位置合わせ（ozaki-scan-fit/1）。旧データには無い。壊れていれば本体と同様に例外
    if (input.scan.fit != null) out.scan.fit = validateScanFit(input.scan.fit);
  }
  out.depthFusion = validateDepthFusion(input.depthFusion);
  return out;
}
