/**
 * backup.js — 端末内の全症例を ZIP に書き出し、別の端末（または初期化後の同じ端末）で復元する。
 *
 * ■ ZIP の中身（ozaki-backup/1）
 *   index.json                       … 件数・作成日時・part 番号／総 part 数・各症例の caseUid / caseNo / label / savedAt
 *                                       （氏名・写真・base64 は入れない）
 *   cases/<savedAt>_<caseUid>.json   … 既存の再開用 JSON（exports.js の createCaseBlob。写真は JSON 内に base64 で入る。
 *                                       1 件ずつ「症例ファイルを開く」でも読める）
 *   originals/<savedAt>_<caseUid>.<ext> … 再開用 JSON に入れられない形式（HEIC など）の撮影元ファイルをそのまま入れる。
 *                                       復元時に originalPhoto へ戻す（index.json の各症例の original と、件数 originals）。
 * ■ 分割: 1 個の ZIP が PART_BYTES（1.5GB）を超える前に part1・part2… に分ける。各 part は単独で復元でき、
 *   index.json の part / parts で何個中の何番目かを示す。createZip の上限（2GB 未満）までの差は見積もり誤差の余裕。
 * ■ 旧版の保存（clinical なし）には `legacy-<savedAt>-<ラベルの FNV-1a 16進>` の決まった症例IDを振る。
 *   何度バックアップしても同じ値になるので、別々に作った ZIP を順に復元しても重複しない。
 * ■ 復元
 *   目次だけを先に読み、各項目は 1 件ずつ読む（壊れた項目は failed に入れて残りを続ける）。
 *   parseCaseFile で検証してから IndexedDB に保存する。写真は Blob のまま（base64 を DB に入れない）。
 *   同じ caseUid＋savedAt が台帳にあれば飛ばす（重複を作らない。part を何度・どの順で読み込んでもよい）。保存日時は元のまま残す。
 * ■ 通信しない。クラウド同期も行わない。ZIP は AirDrop／USB／院内の許可された経路で運ぶ。
 * ■ 症例ごとに入るかの判定（2026-12-08 点検 B11）: checkCaseBackup（完全レコード）・checkIndexedCase（台帳の索引）。
 *   作る前の画面・台帳の印・estimateBackup・createBackup が同じ関数と同じ上限（BACKUP_LIMITS）を使う。
 *   createBackup は変換の前にこの判定で止め、入らない症例を index.json の failed（今までと同じ形）に理由付きで残す。
 */
import { createCaseBlob, parseCaseFile, MAX_CASE_BYTES, CASE_PHOTO_TYPES } from './exports.js';
import { restoreCase, caseSizes, CASE_SIZES_VERSION } from './cases.js';
import { clinicalRecord, CAPTURE_SLOTS, MAX_CAPTURE_FILE_BYTES } from './studio-data.js';
import { IMAGE_EXT } from './vault-handoff.js';
import { createZip, openZip, MAX_ENTRY_BYTES as ZIP_MAX_ENTRY_BYTES, MAX_TOTAL as ZIP_MAX_TOTAL } from './zip.js';

export const BACKUP_SCHEMA = 'ozaki-backup/1';
export const BACKUP_INDEX = 'index.json';
/** 1 個の ZIP の目安上限（1.5GB）。createZip の上限（2GB 未満）との差 0.5GB を見積もり誤差の余裕にする。 */
export const PART_BYTES = 1.5 * 1024 * 1024 * 1024;
/** 写真・スキャンの見積もりの合計がこれを超える症例は、再開用 JSON に入れず assets/ に別のファイルで入れる（§29）。 */
export const INLINE_BYTES = 64 * 1024 * 1024;
/**
 * バックアップに入る大きさの上限（2026-12-08 点検 B11）。実際に作成・復元で止まる条件と同じ定数を使う。
 *   photo       … 写真 1 枚（正面の処理用・側貌合わせ・撮影元の PNG/JPEG/WebP・追加写真）。exports.js の decodePhoto
 *                 （作成の確かめと復元）と、復元で assets/ の写真を読むときの上限（MAX_CASE_BYTES）。
 *   captureFile … 追加写真の原本・スキャン 1 つ。studio-data.js の validateCapture、exports.js の decodeCapture と
 *                 assets/ の読み取り（MAX_CAPTURE_FILE_BYTES）。スキャンを読む scan-ply.js も同じ 40MB。
 *   original    … originals/ に別に入れる撮影元（HEIC など）。createBackup の確かめと、復元の readOriginal（zip.js の
 *                 1 項目の上限 MAX_ENTRY_BYTES）。
 *   caseFile    … 再開用 JSON 1 個。createCaseBlob・parseCaseFile・復元の entry.read（MAX_CASE_BYTES）。
 *   caseTotal   … 1 症例が ZIP の中で占める合計（1 症例は part に分けない）。ZIP64 を使わない createZip の 2GB 未満。
 * 検査では小さい値を渡せる（checkCaseBackup・estimateBackup・createBackup の limits）。本番は既定のまま。
 */
export const BACKUP_LIMITS = Object.freeze({ photo: MAX_CASE_BYTES, captureFile: MAX_CAPTURE_FILE_BYTES, original: ZIP_MAX_ENTRY_BYTES, caseFile: MAX_CASE_BYTES, caseTotal: ZIP_MAX_TOTAL + 1 });
const CASE_DIR = 'cases/', ORIGINAL_DIR = 'originals/';
const ASSET_DIR = 'assets/';
const CASE_NAME = /^cases\/(\d{1,16})_([A-Za-z0-9._-]{1,100})\.json$/;
// createCaseBlob が再開用 JSON に入れられる撮影元の形式は CASE_PHOTO_TYPES（exports.js）。これ以外（HEIC・AVIF など）は originals/ に別に入れる。
const MIME_OF_EXT = Object.fromEntries(Object.entries(IMAGE_EXT).map(([mime, ext]) => [ext, mime]));
const INDEX_RESERVE = 16 * 1024;        // index.json の固定部分・failed・EOCD の目安（part ごと）
const CASE_JSON_RESERVE = 256 * 1024;   // 見積もり用: 検出点・分析値・設定など写真以外の JSON（1 症例の目安）
// 上限の判定用（入らない側に倒す）: 写真以外の JSON の多めの見込み（実際は数百KB）と、ZIP の 1 項目の名前・見出しの多めの見込み
const META_JSON_MAX = 8 * 1024 * 1024, ENTRY_MAX = 1024;
const INDEX_MAX_BYTES = 16 * 1024 * 1024;
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const text = (s, max) => typeof s === 'string' ? s.slice(0, max) : '';
const reasonOf = (e) => String(e?.message || e).slice(0, 200);
const encoder = new TextEncoder();
const utf8Length = (s) => encoder.encode(s).length;
/** ファイル名に使える形へ（caseUid は通常 UUID。それ以外の文字は `_`）。 */
export const safeUid = (uid) => text(uid, 100).replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown';
/** Canvas の代わりに Blob をそのまま返す `toBlob` 互換（createCaseBlob の photoCanvas / profile.src 用）。 */
const blobSource = (blob) => ({ toBlob: (fn) => fn(blob) });
const savedAtOf = (record) => finite(record?.savedAt) ? Math.max(0, Math.round(record.savedAt)) : 0;

/** FNV-1a（32 ビット）を 8 桁の 16 進で返す。UTF-8 のバイト列に掛ける。旧版症例の決まった症例ID用（暗号用途ではない）。 */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (const b of encoder.encode(String(s ?? ''))) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}
/** 旧版の保存（caseUid なし）に振る症例ID。保存日時とラベルだけから決まるので、端末・バックアップの時期が違っても同じ値になる。 */
export const legacyCaseUid = (record) => `legacy-${savedAtOf(record)}-${fnv1a(text(record?.label, 250))}`;
/** バックアップに書く clinical。caseUid が無い旧版の保存には legacyCaseUid を振る（clinicalRecord の乱数 UUID は使わない）。 */
export function backupClinical(record) {
  const c = record?.clinical && typeof record.clinical === 'object' ? record.clinical : {};
  return clinicalRecord(text(c.caseUid, 100) ? c : { ...c, caseUid: legacyCaseUid(record) });
}

/** 症例レコード（getCase の完全レコード）から ZIP 内のファイル名を決める。 */
export function backupEntryName(record, clinical = record?.clinical) {
  return `${CASE_DIR}${savedAtOf(record)}_${safeUid(clinical?.caseUid)}.json`;
}

/**
 * 完全レコード → 再開用 JSON の Blob。保存時の形（photo / originalPhoto / profile.photo は Blob）を createCaseBlob の引数へ写す。
 * 旧版の保存（clinical なし）には、ここで決まった症例ID（legacyCaseUid）を振る（復元後の重複判定に使う）。
 */
export async function caseBlobFromRecord(record, clinical = backupClinical(record), attachment = null) {
  if (!(record?.photo instanceof Blob) || !record.photo.size || (record.profile && !record.profile.photo?.size)) {
    throw new Error('正面または側貌の写真が欠けています。');
  }
  const profile = record.profile?.photo instanceof Blob
    ? { src: blobSource(record.profile.photo), flip: record.profile.flip, scale: record.profile.scale, dy: record.profile.dy, dz: record.profile.dz, rot: record.profile.rot, opacity: record.profile.opacity }
    : null;
  return createCaseBlob({
    label: text(record.label, 250), preset: typeof record.preset === 'string' ? record.preset : 'none', params: record.params || {},
    depth: finite(record.depth) ? record.depth : 100, ratios: record.ratios, lipClosure: record.lipClosure ?? null,
    photoCanvas: blobSource(record.photo), originalPhotoBlob: record.originalPhoto instanceof Blob ? record.originalPhoto : null,
    profile, face: record.faceSnapshot || null, analysis: record.analysis || null, analysisOptions: record.analysisOptions || null,
    clinical, capture: record.capture || null,
  }, { attachment });
}

/** 再開用 JSON に入らない撮影元（HEIC など）。空や非 Blob は null。 */
const separateOriginal = (record) => record?.originalPhoto instanceof Blob && record.originalPhoto.size > 0 && !CASE_PHOTO_TYPES.includes(record.originalPhoto.type) ? record.originalPhoto : null;
const originalExt = (type) => Object.hasOwn(IMAGE_EXT, type) ? IMAGE_EXT[type] : 'bin';
/** ZIP 内の 1 項目が占める大きさ（ローカルヘッダ 30＋目次 46＋名前 2 回＋中身）。 */
const entryBytes = (name, size) => 76 + 2 * utf8Length(name) + size;
const b64 = (size) => Math.ceil(size / 3) * 4;

// ---------------------------------------------------------------------------
// 症例ごとに、バックアップに入るか（2026-12-08 点検 B11）
// ---------------------------------------------------------------------------
const ITEM_NAMES = { photo: '正面の写真（処理用）', profile: '側貌合わせの写真', original: '正面の撮影元の写真', capturePhoto: '追加写真',
  captureOriginal: '追加写真の原本', scan: 'スキャン', caseFile: '再開用の症例ファイル（JSON）', caseTotal: 'この症例の合計' };
/** 大きさの表示（MB は 1,048,576 バイト。アプリのほかの表示と同じ）。ちょうどの値は小数を付けない（40MB）。 */
export function sizeText(bytes) {
  if (!finite(bytes) || bytes < 0) return '不明';
  const [unit, base] = bytes >= 1024 ** 3 ? ['GB', 1024 ** 3] : ['MB', 1024 ** 2];
  const v = bytes / base;
  return `${Number.isInteger(v) ? v : v.toFixed(unit === 'GB' ? 2 : 1)}${unit}`;
}
/** 上限を超えた大きさ。丸めると上限と同じ数になる（100.0MB と 100MB のように少しだけ超えた）ときは、バイトで示す。 */
function overText(bytes, limit) {
  const a = sizeText(bytes), b = sizeText(limit);
  const same = parseFloat(a) === parseFloat(b) && a.slice(-2) === b.slice(-2);
  return same ? `${bytes.toLocaleString('ja-JP')}バイト（上限 ${limit.toLocaleString('ja-JP')}バイト）` : `${a}（上限 ${b}）`;
}
function problemText({ item, slot, kind, type, bytes, limit, estimated }) {
  const name = slot ? `${ITEM_NAMES[item]}（${Object.hasOwn(CAPTURE_SLOTS, slot) ? CAPTURE_SLOTS[slot] : slot}）` : ITEM_NAMES[item];
  if (kind === 'missing') return `${name}がありません`;
  if (kind === 'empty') return `${name}が空です（0バイト）`;
  if (kind === 'type') return `${name}の形式（${type || '不明'}）は入れられません（PNG・JPEG・WebP だけ）`;
  return estimated ? `${name} 約${sizeText(bytes)}（見積もり。上限 ${sizeText(limit)}）` : `${name} ${overText(bytes, limit)}`;
}
/** 上限を既定に重ねる（正の数だけ。検査で小さく・大きくするとき用。本番は既定のまま）。 */
function limitsOf(limits) {
  const out = { ...BACKUP_LIMITS };
  if (limits && typeof limits === 'object') for (const key of Object.keys(out)) if (typeof limits[key] === 'number' && limits[key] > 0) out[key] = limits[key];
  return out;
}
const sizeOf = (info) => finite(info?.size) && info.size > 0 ? info.size : 0;
const countOf = (n) => finite(n) && n > 0 ? n : 0;
const UNKNOWN = Object.freeze({ known: false, ok: null, inline: null, bytes: null, problems: Object.freeze([]), reason: '' });

/**
 * 判定の本体（1 つだけ。checkCaseBackup・checkIndexedCase・estimateBackup・createBackup が使う）。
 * sizes は cases.js の caseSizes の形（完全レコードから作ったもの、または台帳の索引に入れたもの）。Blob の中身は読まない。
 * 作成（createBackup の変換と確かめ）・復元で止まる条件のうち、大きさと形式で決まるものを、同じ上限で調べる。
 *   ・正面の写真（処理用）: 無い・0 バイト（caseBlobFromRecord）、形式（encodePhoto）、上限（decodePhoto）
 *   ・側貌合わせ: 写真が無い・0 バイト（caseBlobFromRecord）、形式（encodePhoto）、上限（decodePhoto）
 *   ・正面の撮影元: PNG/JPEG/WebP は再開用 JSON の中（0 バイト・上限は decodePhoto）。ほかの形式は originals/ に別に入れ、
 *     上限は createBackup の確かめと復元の readOriginal（zip.js の 1 項目の上限）。ほかの形式で 0 バイトのものは今までどおり入れない
 *   ・追加写真: 決まった 4 方向の Blob だけ（validateCapture）。形式（encodePhoto）、0 バイト・上限（decodePhoto）
 *   ・追加写真の原本: 写真のある方向だけ。0 バイト・上限（validateCapture・decodeCapture）
 *   ・スキャン: 上限（validateCapture・decodeCapture）。0 バイトは読めない（parseScan は 3 頂点以上が要る）
 *   ・再開用 JSON（createCaseBlob・parseCaseFile・復元の entry.read）と 1 症例の合計（createBackup・createZip）: 写真以外の JSON を
 *     多め（META_JSON_MAX）に見込んで調べる（入らない側に倒す。写真を assets/ に分けるので本番の上限では起きない）。
 * 中身で決まる条件（写真の先頭の印・スキャンの中身・比率・検出点・輪郭補正の記録など）は、今までどおり作成時の確かめで分かり failed に入る。
 * 戻り値 { known:true, ok, inline（写真を再開用 JSON に入れるか。createBackup と同じ式）, bytes（見積もり。estimateBackup の合計と同じ数え方）,
 *   problems:[{ item, slot?, kind:'missing'|'empty'|'type'|'size', bytes?, limit?, text }], reason（index.json の failed の理由） }
 */
function judge(sizes, label, { limits, inlineBytes = INLINE_BYTES } = {}) {
  const L = limitsOf(limits), problems = [];
  const add = (p) => problems.push({ ...p, text: problemText(p) });
  const photo = (item, info, slot) => {
    if (!info) { add({ item, slot, kind: 'missing' }); return; }
    if (!CASE_PHOTO_TYPES.includes(info.type)) add({ item, slot, kind: 'type', type: String(info.type || '').slice(0, 60) });
    if (!sizeOf(info)) add({ item, slot, kind: 'empty' });
    else if (info.size > L.photo) add({ item, slot, kind: 'size', bytes: info.size, limit: L.photo });
  };
  photo('photo', sizes.photo);
  if (sizes.profile) photo('profile', sizes.profile.photo);
  const o = sizes.original, inJson = !!o && CASE_PHOTO_TYPES.includes(o.type);
  const separate = o && !inJson ? sizeOf(o) : 0;
  if (inJson && !sizeOf(o)) add({ item: 'original', kind: 'empty' });
  else if (inJson && o.size > L.photo) add({ item: 'original', kind: 'size', bytes: o.size, limit: L.photo });
  else if (separate > L.original) add({ item: 'original', kind: 'size', bytes: separate, limit: L.original });
  const cap = sizes.capture && typeof sizes.capture === 'object' ? sizes.capture : null;
  if (cap) {
    for (const slot of Object.keys(CAPTURE_SLOTS)) {
      const info = cap.photos?.[slot];
      if (!info) continue;
      photo('capturePhoto', info, slot);
      const raw = cap.originals?.[slot];
      if (raw == null) continue;
      if (!countOf(raw)) add({ item: 'captureOriginal', slot, kind: 'empty' });
      else if (raw > L.captureFile) add({ item: 'captureOriginal', slot, kind: 'size', bytes: raw, limit: L.captureFile });
    }
    if (cap.scan != null) {
      if (!countOf(cap.scan)) add({ item: 'scan', kind: 'empty' });
      else if (cap.scan > L.captureFile) add({ item: 'scan', kind: 'size', bytes: cap.scan, limit: L.captureFile });
    }
  }
  // 見積もり（以前の estimateCaseBytes と同じ数え方: 写真は base64 で 4/3 倍、写真以外の JSON は CASE_JSON_RESERVE）
  const capPhotos = Object.values(cap?.photos || {}).map(sizeOf), capOriginals = Object.values(cap?.originals || {}).map(countOf);
  const inJsonSizes = [sizeOf(sizes.photo), sizeOf(sizes.profile?.photo), countOf(cap?.scan), ...capPhotos, ...capOriginals, inJson ? sizeOf(o) : 0];
  const inlineSum = inJsonSizes.reduce((sum, n) => sum + b64(n), 0);
  const bytes = CASE_JSON_RESERVE + inlineSum + (o && !inJson ? sizeOf(o) + 1024 : 0) + 1024;   // 最後は ZIP のヘッダと index.json の 1 行分
  const inline = !(bytes - separate > inlineBytes);
  if (!problems.length) {
    // 再開用 JSON と 1 症例の合計は、写真以外の JSON を多めに見込む（assets/ に分けるときは写真 1 つにつき参照が入る）
    const jsonMax = META_JSON_MAX + (inline ? inlineSum : inJsonSizes.length * 256);
    const unitMax = ENTRY_MAX + jsonMax + (inline ? 0 : inJsonSizes.reduce((sum, n) => sum + ENTRY_MAX + n, 0)) + (separate ? ENTRY_MAX + separate : 0)
      + 2 * (utf8Length(text(label, 250)) + 2048) + 64;
    if (jsonMax > L.caseFile) add({ item: 'caseFile', kind: 'size', bytes: jsonMax, limit: L.caseFile, estimated: true });
    else if (unitMax + INDEX_RESERVE >= L.caseTotal) add({ item: 'caseTotal', kind: 'size', bytes: unitMax + INDEX_RESERVE, limit: L.caseTotal, estimated: true });
  }
  const ok = !problems.length;
  return { known: true, ok, inline, bytes, problems, reason: ok ? '' : `バックアップに入りません：${problems.map((p) => p.text).join('、')}` };
}
/**
 * 1 症例（getCase の完全レコード）がバックアップに入るか → judge の戻り値。Blob の size と type だけを見る（中身は読まない）。
 * options: { limits（検査用。既定 BACKUP_LIMITS）, inlineBytes（createBackup と同じ値を渡す） }
 */
export function checkCaseBackup(record, options = {}) { return judge(caseSizes(record), record?.label, options); }
/**
 * 台帳の索引の 1 行（listCases の summary。写真は読まない）がバックアップに入るか。
 * 大きさの記録（sizes）が無い・形の違う行（この版より前に保存した症例）は { known:false, ok:null }（分からない。印を出さない）。
 */
export function checkIndexedCase(summary, options = {}) {
  const sizes = summary?.sizes;
  if (!sizes || typeof sizes !== 'object' || sizes.v !== CASE_SIZES_VERSION) return UNKNOWN;
  return judge(sizes, summary?.label, options);
}

/**
 * 変換を始める前の見積もり → `{ bytes, parts, cases, total, problems }`。records は getCase の完全レコード（Blob の size だけを見る。読み込まない）。
 * 症例ごとに checkCaseBackup で判定し、入らない症例は problems（{ index, id, label, caseNo, savedAt, check }）に入れ、件数・合計・part に数えない
 * （createBackup も同じ判定で止める）。cases は入る件数、total は全件数。parts は createBackup と同じ規則で分けたときの個数の目安
 * （実際の分割は変換後の大きさで決まる）。
 */
export function estimateBackup(records, { partBytes = PART_BYTES, limits, inlineBytes = INLINE_BYTES } = {}) {
  const list = Array.isArray(records) ? records : [];
  const limit = finite(partBytes) && partBytes > 0 ? partBytes : PART_BYTES;
  let bytes = INDEX_RESERVE, parts = 1, current = INDEX_RESERVE, inPart = 0;
  const problems = [];
  for (const [index, record] of list.entries()) {
    const check = checkCaseBackup(record, { limits, inlineBytes });
    if (!check.ok) {
      problems.push({ index, id: record?.id ?? null, label: text(record?.label, 250), caseNo: text(record?.clinical?.caseNo, 60),
        savedAt: finite(record?.savedAt) ? record.savedAt : null, check });
      continue;
    }
    const unit = check.bytes;
    if (inPart && current + unit > limit) { parts++; current = INDEX_RESERVE; inPart = 0; bytes += INDEX_RESERVE; }
    current += unit; inPart++; bytes += unit;
  }
  return { bytes, parts, cases: list.length - problems.length, total: list.length, problems };
}

/**
 * `createBackup({ records, onProgress, partBytes })` → `{ parts: [ZIP Blob], count, keys, failed, originals, createdAt }`。
 * records は getCase の完全レコードの配列。1 件が変換できなくても残りを続け、index.json の `failed` と onProgress に理由を残す。
 * 1 個の ZIP が partBytes（既定 1.5GB、検査では小さい値を渡す）を超える前に次の part に分ける（1 症例は分けない）。
 * 変換の前に、症例ごとの判定（checkCaseBackup。作る前の画面・台帳の印と同じ関数・同じ上限 limits）で入らない症例を止め、
 * failed に判定の理由を残す（2026-12-08 B11。表示と実際をずらさない）。limits は検査用（既定 BACKUP_LIMITS）。
 * onProgress({ phase:'case', done, total, name, failed, part }) と、part ごとに onProgress({ phase:'zip', part, parts, done, total, failed })。
 */
export async function createBackup({ records, onProgress = null, now = new Date(), partBytes = PART_BYTES, inlineBytes = INLINE_BYTES, limits = BACKUP_LIMITS } = {}) {
  if (!Array.isArray(records)) throw new Error('バックアップする症例の一覧がありません。');
  const limit = finite(partBytes) && partBytes > 0 ? partBytes : PART_BYTES;
  const parts = [], failed = [], names = new Set();
  const newPart = () => { const p = { entries: [], cases: [], originals: 0, bytes: INDEX_RESERVE }; parts.push(p); return p; };
  let part = newPart();
  const total = records.length;
  for (let i = 0; i < total; i++) {
    const record = records[i];
    const clinical = backupClinical(record);
    const base = backupEntryName(record, clinical);
    let name = base;
    // 同じ症例を同じミリ秒に 2 回保存することはないが、万一重なったら連番で分ける。
    for (let k = 2; names.has(name); k++) name = base.replace(/\.json$/, `-${k}.json`);
    try {
      // 作る前の画面・台帳の印と同じ判定で止める（入らない症例は変換しない。理由は index.json の failed に残る）
      const check = checkCaseBackup(record, { limits, inlineBytes });
      if (!check.ok) throw new Error(check.reason);
      const original = separateOriginal(record);
      // 既定の上限では上の判定で止まる。検査で limits を大きくしたときも、復元の上限（zip.js の 1 項目）を超えるものは入れない
      if (original?.size > ZIP_MAX_ENTRY_BYTES) throw new Error('撮影元の写真が大きすぎます。');
      const assets = new Map();
      const prefix = `${ASSET_DIR}${stemOf(name, CASE_DIR)}/`;
      const attach = !check.inline ? data => {
        const file = `${prefix}${assets.size + 1}.bin`;
        assets.set(file, data);
        return file;
      } : null;
      const blob = await caseBlobFromRecord(record, clinical, attach);
      await parseCaseFile(blob, { attachment: file => assets.get(file) });
      const originalName = original ? `${ORIGINAL_DIR}${name.slice(CASE_DIR.length, -'.json'.length)}.${originalExt(original.type)}` : null;
      const meta = { file: name, caseUid: clinical.caseUid, caseNo: clinical.caseNo, clinic: clinical.clinic, label: text(record.label, 250),
        savedAt: finite(record.savedAt) ? record.savedAt : null, savedAtIso: finite(record.savedAt) ? new Date(record.savedAt).toISOString() : '',
        preset: typeof record.preset === 'string' ? record.preset : 'none', bytes: blob.size,
        ...(record.saveUid ? { saveUid: record.saveUid } : {}),
        ...(original ? { original: { file: originalName, mime: original.type, bytes: original.size } } : {}) };
      // index.json の 1 行は整形で長くなるので、詰めた JSON の 2 倍＋余白で見込む。
      const assetBytes = [...assets].reduce((sum, [file, data]) => sum + entryBytes(file, data.size), 0);
      const unit = entryBytes(name, blob.size) + assetBytes + (original ? entryBytes(originalName, original.size) : 0) + 2 * utf8Length(JSON.stringify(meta)) + 64;
      if (unit + INDEX_RESERVE >= ZIP_MAX_TOTAL + 1) throw new Error('1症例がバックアップの上限を超えています。');
      if (part.cases.length && part.bytes + unit > limit) part = newPart();
      names.add(name);
      part.entries.push({ name, data: blob });
      for (const [file, data] of assets) part.entries.push({ name: file, data });
      if (original) { part.entries.push({ name: originalName, data: original }); part.originals++; }
      part.cases.push(meta); part.bytes += unit;
    } catch (e) {
      failed.push({ caseUid: clinical.caseUid, label: text(record?.label, 250), localId: record?.id ?? null, reason: reasonOf(e) });
    }
    onProgress?.({ phase: 'case', done: i + 1, total, name, failed, part: parts.length });
  }
  const count = parts.reduce((n, p) => n + p.cases.length, 0), originals = parts.reduce((n, p) => n + p.originals, 0);
  const zips = [];
  for (const [k, p] of parts.entries()) {
    const index = { schema: BACKUP_SCHEMA, app: 'OZAKI Face Studio', createdAt: now.toISOString(), part: k + 1, parts: parts.length,
      count: p.cases.length, totalCount: count, originals: p.originals, cases: p.cases, failed,
      note: '端末内の症例台帳の一括バックアップ。各 cases/*.json は単独でも「症例ファイルを開く」で読める。originals/ は再開用 JSON に入らない形式の撮影元。'
        + (parts.length > 1 ? `全 ${parts.length} 個の ZIP（part）に分けてあり、どの順に復元してもよい。` : '') + '氏名は含めない。クラウド同期・外部送信は行わない。' };
    onProgress?.({ phase: 'zip', part: k + 1, parts: parts.length, done: total, total, failed });
    zips.push(await createZip([{ name: BACKUP_INDEX, data: JSON.stringify(index, null, 2) }, ...p.entries], { date: now }));
    p.entries.length = 0;   // 症例 JSON の Blob は ZIP の Blob が持つので、ここでは参照を手放す
  }
  // 目次に載った行だけを数える。旧版の症例にもここではすでに決まった症例IDがある。
  const keys = parts.flatMap((p) => p.cases.map((c) => duplicateKey({ clinical: c, savedAt: c.savedAt, saveUid: c.saveUid })));
  return { parts: zips, count, keys, failed, originals, createdAt: now.toISOString() };
}

/** index.json を読む（無ければ null、形式違いは例外。中身が壊れて読めなければ failed に入れて null）。 */
async function readIndex(entries, failed) {
  const entry = entries.find((e) => e.name === BACKUP_INDEX);
  if (!entry) return null;
  let data;
  // 目次ファイルの CRC が合わなくても、各症例は parseCaseFile で検証するので続けられる。
  try { data = await entry.read(INDEX_MAX_BYTES); } catch (e) { failed.push({ name: BACKUP_INDEX, reason: reasonOf(e) }); return null; }
  let index;
  try { index = JSON.parse(new TextDecoder().decode(data)); } catch { throw new Error('index.json を読めません。'); }
  if (index?.schema !== BACKUP_SCHEMA) throw new Error('対応している Face Studio のバックアップ ZIP ではありません。');
  return index;
}

/** 台帳の 1 行（listCases の summary）から重複判定キーを作る。旧版の保存（caseUid なし）はラベル＋日時で判定する。 */
export function duplicateKey(summary) {
  if (summary?.saveUid) return `save|${summary.saveUid}`;
  const uid = summary?.clinical?.caseUid;
  const savedAt = finite(summary?.savedAt) ? summary.savedAt : null;
  return uid ? `uid|${uid}|${savedAt}` : `legacy|${text(summary?.label, 250)}|${savedAt}`;
}
/**
 * 既存の台帳の 1 行が一致するキーの一覧。旧版の行（caseUid なし）は、ラベル＋日時のキーに加えて、
 * バックアップで振られる決まった症例ID（legacyCaseUid）のキーも持つ（別の端末で作った ZIP の旧版症例とも照合できる）。
 */
export function duplicateKeys(summary) {
  if (summary?.clinical?.caseUid) return [duplicateKey(summary)];
  const savedAt = finite(summary?.savedAt) ? summary.savedAt : null;
  return [duplicateKey(summary), `uid|${legacyCaseUid(summary)}|${savedAt}`];
}
const isDuplicate = (keys, probe) => keys.has(duplicateKey(probe)) ||
  (!probe.saveUid && keys.has(`legacy|${text(probe.label, 250)}|${probe.savedAt}`));

/** 顔の検出点の範囲（faceCrop と同じ余白）から 96×120 のサムネイルを作る。Node など Canvas のない環境では ''。 */
export async function makeThumb(photo, face = null) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined' || !(photo instanceof Blob)) return '';
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(photo);
    let x0 = 0, y0 = 0, x1 = bitmap.width, y1 = bitmap.height;
    const points = Array.isArray(face?.points) ? face.points.slice(0, 468) : [];
    if (points.length && points.every((p) => finite(p?.x) && finite(p?.y))) {
      x0 = Infinity; y0 = Infinity; x1 = -Infinity; y1 = -Infinity;
      for (const p of points) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
      const padX = (x1 - x0) * 0.1, padY = (y1 - y0) * 0.06;
      x0 -= padX; x1 += padX; y0 -= padY; y1 += padY;
    }
    let w = x1 - x0, h = y1 - y0;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, aspect = 4 / 5;
    if (w / h < aspect) w = h * aspect; else h = w / aspect;
    const canvas = document.createElement('canvas');
    canvas.width = 96; canvas.height = 120;
    canvas.getContext('2d').drawImage(bitmap, cx - w / 2, cy - h / 2, w, h, 0, 0, 96, 120);
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch { return ''; }
  finally { bitmap?.close?.(); }
}

/** parseCaseFile の結果 → IndexedDB に保存する形（app.js の doSaveCase と同じキー。写真は Blob のまま）。 */
export async function recordFromCaseFile(parsed, { savedAt, source = null, thumb = makeThumb } = {}) {
  return {
    label: parsed.label, clinical: parsed.clinical, capture: parsed.capture, preset: parsed.preset, params: parsed.params, depth: parsed.depth,
    photo: parsed.photo, originalPhoto: parsed.originalPhotoBlob || null, faceSnapshot: parsed.faceSnapshot || null, ratios: parsed.ratios,
    lipClosure: parsed.lipClosure ? parsed.lipClosure.enabled === true : true,
    analysisOptions: parsed.analysisOptions, analysis: parsed.snapshot?.analysis || null,
    thumb: await thumb(parsed.photo, parsed.faceSnapshot),
    profile: parsed.profile ? { photo: parsed.profile.photo, flip: parsed.profile.flip, scale: parsed.profile.scale, dy: parsed.profile.dy, dz: parsed.profile.dz, rot: parsed.profile.rot, opacity: parsed.profile.opacity } : null,
    savedAt, restoredFrom: source,
  };
}

/** originals/ の撮影元を読み、MIME を決めて Blob にする（index.json の mime を優先。無ければ拡張子から）。 */
async function readOriginal(entry, meta) {
  if (!entry?.size || (meta?.original?.bytes != null && entry.size !== meta.original.bytes)) {
    throw new Error('目次に記録された撮影元の写真が見つからないか、大きさが一致しません。');
  }
  const data = await entry.read();
  const ext = entry.name.slice(entry.name.lastIndexOf('.') + 1).toLowerCase();
  const mime = typeof meta?.original?.mime === 'string' && /^image\/[a-z0-9.+-]{1,60}$/.test(meta.original.mime) ? meta.original.mime
    : Object.hasOwn(MIME_OF_EXT, ext) ? MIME_OF_EXT[ext] : '';
  return new Blob([data], { type: mime });
}
const stemOf = (name, dir) => { const rest = name.slice(dir.length); const dot = rest.lastIndexOf('.'); return dot > 0 ? rest.slice(0, dot) : rest; };
const positiveInt = (n) => Number.isInteger(n) && n > 0 && n < 100000 ? n : 0;

/**
 * `restoreBackup(zipBlob, { existing, saveCase, onProgress })`
 *   → `{ restored, skipped, failed:[{ name, reason }], total, originals, backupCreatedAt, part, parts }`。
 * existing は listCases の summary 配列。saveCase(record) は savedAt を保って保存する関数（既定は saveRestoredCase）。
 * 目次だけを先に読み、各項目は 1 件ずつ読む（寛容モード）。CRC 不一致など 1 件が壊れていても failed に入れて残りを続ける。
 * ZIP 自体（終端・目次）が読めない・不正なパス・暗号化・ZIP64 のときは例外。分割した part は 1 個ずつ渡す（どの順でもよい）。
 */
export async function restoreBackup(zipBlob, { existing = [], saveCase = saveRestoredCase, onProgress = null, thumb = makeThumb } = {}) {
  const entries = await openZip(zipBlob);
  const result = { restored: 0, skipped: 0, failed: [], total: 0, originals: 0, backupCreatedAt: '', part: 1, parts: 1 };
  const index = await readIndex(entries, result.failed);
  const indexed = new Map((Array.isArray(index?.cases) ? index.cases : []).map((c) => [c?.file, c]));
  result.backupCreatedAt = text(index?.createdAt, 40);
  result.parts = positiveInt(index?.parts) || 1;
  result.part = Math.min(positiveInt(index?.part) || 1, result.parts);
  const keys = new Set((Array.isArray(existing) ? existing : []).flatMap(duplicateKeys));
  const files = new Map(entries.map(e => [e.name, e]));
  const names = new Set(entries.filter(e => e.name.startsWith(CASE_DIR) && e.name.endsWith('.json')).map(e => e.name));
  for (const name of indexed.keys()) {
    if (typeof name !== 'string' || !CASE_NAME.test(name)) {
      result.failed.push({ name: BACKUP_INDEX, reason: '目次の症例名が不正です。' });
      continue;
    }
    names.add(name);
  }
  const originals = new Map(entries.filter((e) => e.name.startsWith(ORIGINAL_DIR)).map((e) => [stemOf(e.name, ORIGINAL_DIR), e]));
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  if (!sorted.length && !result.failed.length) throw new Error('この ZIP に症例（cases/*.json）が入っていません。');
  result.total = sorted.length;
  for (const [i, name] of sorted.entries()) {
    try {
      const meta = indexed.get(name), fromName = name.match(CASE_NAME);
      const entry = files.get(name);
      if (!entry || (meta?.bytes != null && entry.size !== meta.bytes)) throw new Error('目次に記録された症例が見つからないか、大きさが一致しません。');
      const prefix = `${ASSET_DIR}${stemOf(name, CASE_DIR)}/`;
      const attachment = async (file, size, limit) => {
        const asset = typeof file === 'string' && file.startsWith(prefix) && files.get(file);
        if (!asset?.size || asset.size !== size) throw new Error('バックアップに写真・スキャンの一部が見つかりません。');
        return new Blob([await asset.read(limit)]);
      };
      const parsed = await parseCaseFile(new Blob([await entry.read(MAX_CASE_BYTES)], { type: 'application/json' }), { attachment });
      if (meta?.caseUid && parsed.clinical.caseUid !== meta.caseUid) throw new Error('目次と症例の識別番号が一致しません。');
      const savedAt = finite(meta?.savedAt) ? meta.savedAt : fromName ? Number(fromName[1]) : Date.parse(parsed.restoredFrom?.createdAt) || Date.now();
      const saveUid = typeof meta?.saveUid === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(meta.saveUid) ? meta.saveUid : undefined;
      const externalOriginal = meta?.original ? files.get(meta.original.file) : originals.get(stemOf(name, CASE_DIR));
      if (meta?.original && (!externalOriginal || !externalOriginal.name.startsWith(ORIGINAL_DIR) ||
          stemOf(externalOriginal.name, ORIGINAL_DIR) !== stemOf(name, CASE_DIR))) {
        throw new Error('目次に記録された撮影元の写真が見つからないか、症例と一致しません。');
      }
      const originalPhoto = externalOriginal ? await readOriginal(externalOriginal, meta) : null;
      // 重複はサムネイルを作る前に判定する（part を読み直すときに無駄な処理をしない）
      if (saveCase !== saveRestoredCase && isDuplicate(keys, { clinical: parsed.clinical, label: parsed.label, savedAt, saveUid })) { result.skipped++; }
      else {
        const record = await recordFromCaseFile(parsed, { savedAt, thumb, source: { backup: BACKUP_SCHEMA, backupCreatedAt: result.backupCreatedAt, file: name, createdAt: parsed.restoredFrom?.createdAt || '' } });
        if (originalPhoto) record.originalPhoto = originalPhoto;
        if (saveUid) record.saveUid = saveUid;
        if (await saveCase(record) === false) { result.skipped++; }
        else {
          keys.add(duplicateKey(record)); result.restored++;
          if (originalPhoto) result.originals++;
        }
      }
    } catch (e) {
      result.failed.push({ name, reason: reasonOf(e) });
    }
    onProgress?.({ phase: 'case', done: i + 1, name, ...result });
  }
  return result;
}

// 照合と書き込みを同じ IndexedDB トランザクションで行う。原本だけ欠けた症例は補える。
export function saveRestoredCase(record) {
  if (!finite(record?.savedAt)) throw new Error('復元する症例の保存日時がありません。');
  return restoreCase(record, row => isDuplicate(new Set(duplicateKeys(row)), record));
}
