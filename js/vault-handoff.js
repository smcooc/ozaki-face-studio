/**
 * vault-handoff.js — 患者資料保管庫（ooc-vault / patient-vault）へ渡す写真 ZIP を 1 症例分作る。
 *
 * 2026-10-21 院長決定: 写真の原本は Clinic Core ではなく保管庫に置く。受け渡しはファイルの手渡し（自動送信はしない）。
 * 保管庫の「取り込み待ちフォルダ」へこの ZIP を展開して置けば、職員が患者へ割り当てる想定。
 *
 * ZIP の中身
 *   <caseNo または caseUid>/photo_face_<YYYY-MM-DD>_front.<jpg|png|...>   撮影元ファイル（無ければ処理用 PNG）
 *   <同>/photo_face_<YYYY-MM-DD>_left|right|basal.<ext>                    追加写真（あるものだけ）
 *   <同>/manifest.json  … ooc-vault-handoff/1
 *     { schema, case_no, chart_no, clinic, case_uid, taken_on, kind:'photo_face', timepoint:'', files:[{ name, slot, sha256, bytes, mime, origin }],
 *       source:'ooc-face-studio', note, created_at }
 * 氏名・患者ID・症例名・コメントは入れない。sha256 は crypto.subtle.digest。
 */
import { CAPTURE_SLOTS, CLINICS, normalizeCaseNo, normalizeChartNo } from './studio-data.js';
import { createZip } from './zip.js';

export const VAULT_SCHEMA = 'ooc-vault-handoff/1';
export const VAULT_KIND = 'photo_face';
/** 画像の MIME → 拡張子。一括バックアップ（backup.js の originals/）も同じ表を使う。 */
export const IMAGE_EXT = Object.freeze({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/tiff': 'tif' });
const EXT = IMAGE_EXT;
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const text = (s, max) => typeof s === 'string' ? s.slice(0, max) : '';
/** 端末のローカル日付 YYYY-MM-DD（UTC に直すと日本では前日になることがある）。 */
const localDate = (ms) => { const d = new Date(ms); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };
const hex = (buffer) => Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(blob) {
  if (!globalThis.crypto?.subtle) throw new Error('この環境ではハッシュを計算できません。');
  return hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
}

/** ZIP 内のフォルダ名。症例番号（AB-123）があればそれ、無ければ症例ID。氏名は使わない。 */
export function vaultFolderName(record) {
  const c = record?.clinical || {};
  const caseNo = normalizeCaseNo(c.caseNo).value;
  const uid = text(c.caseUid, 100).replace(/[^A-Za-z0-9._-]/g, '_');
  return caseNo || uid || `local-${record?.id ?? 'unknown'}`;
}

/** 保存するときの ZIP ファイル名（症例番号または症例IDと日付だけ）。 */
export function vaultHandoffFileName(record) {
  const captured = Date.parse(record?.capture?.camera?.takenAt);
  return `vault-${vaultFolderName(record)}-photo_face-${finite(captured) ? localDate(captured) : 'unknown'}.zip`;
}

/**
 * `createVaultHandoff(fullRecord)` → ZIP Blob。fullRecord は getCase の完全レコード（photo / originalPhoto / capture.photos は Blob）。
 * 正面は撮影元ファイル（originalPhoto）を優先し、無い・画像でない場合は処理用 PNG（photo）を入れる。
 */
export async function createVaultHandoff(record, { now = new Date() } = {}) {
  if (!record || typeof record !== 'object') throw new Error('症例がありません。');
  const c = record.clinical || {};
  const captured = Date.parse(record.capture?.camera?.takenAt);
  const takenOn = finite(captured) ? localDate(captured) : '';
  const folder = vaultFolderName(record);
  const photos = [];
  const original = record.originalPhoto instanceof Blob && EXT[record.originalPhoto.type] ? record.originalPhoto : null;
  const front = original || (record.photo instanceof Blob && EXT[record.photo.type] ? record.photo : null);
  if (front) photos.push({ slot: 'front', blob: front, origin: original ? 'camera-original' : 'processed-png' });
  for (const slot of Object.keys(CAPTURE_SLOTS)) {
    const blob = record.capture?.originalPhotos?.[slot] || record.capture?.photos?.[slot];
    if (slot !== 'front' && blob instanceof Blob && EXT[blob.type]) photos.push({ slot, blob, origin: 'camera-original' });
  }
  if (!photos.length) throw new Error('保管庫へ渡せる写真（JPEG/PNG など）がありません。');
  const files = [];
  for (const p of photos) {
    const name = `${VAULT_KIND}_${takenOn || 'unknown'}_${p.slot}.${EXT[p.blob.type]}`;
    files.push({ name, slot: p.slot, sha256: await sha256Hex(p.blob), bytes: p.blob.size, mime: p.blob.type, origin: p.origin });
  }
  const manifest = {
    schema: VAULT_SCHEMA, case_no: normalizeCaseNo(c.caseNo).value, chart_no: normalizeChartNo(c.chartNo).value,
    clinic: Object.hasOwn(CLINICS, c.clinic) ? c.clinic : '', case_uid: text(c.caseUid, 100),
    taken_on: takenOn, taken_on_basis: takenOn ? 'camera' : 'unknown',
    saved_at: finite(record.savedAt) ? new Date(record.savedAt).toISOString() : '',
    kind: VAULT_KIND, timepoint: '', files, source: 'ooc-face-studio',
    note: '撮影日はカメラの記録を使用します。空欄は撮影日不明です。時期（timepoint）は保管庫側で設定します。',
    created_at: now.toISOString(),
  };
  const json = JSON.stringify(manifest, null, 2);
  if (/base64|data:image/i.test(json)) throw new Error('manifest に画像データが混入しました。出力を中止しました。');
  return createZip([{ name: `${folder}/manifest.json`, data: json }, ...photos.map((p, i) => ({ name: `${folder}/${files[i].name}`, data: p.blob }))], { date: now });
}
