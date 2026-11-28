/**
 * backup-crypto.js — バックアップ（ZIP）をパスワードで暗号化・復号する（2026-11-14、担当 Claude）
 *
 * 院長の指示（2026-10 の引き継ぎ）「バックアップは Dropbox へ暗号化して取ってください」のための仕組み。
 * ブラウザ標準の Web Crypto だけを使う（外部ライブラリ・通信なし）。パスワードは端末に保存せず、どこにも送らない。
 *   鍵: PBKDF2（SHA-256、600,000 回、ランダムな 16 バイトの salt）でパスワードから 256 ビットの AES 鍵を作る。
 *       パスワードは NFC に正規化する（iPhone と PC で濁点などの文字の表し方が違っても同じ鍵になる）。
 *   暗号: AES-GCM。大きなバックアップ（1 個 1.5GB まで）でも携帯のメモリに載るよう、4MB ごとのかたまりに分けて暗号化する。
 *       各かたまりの IV＝ランダムな 8 バイト＋かたまりの番号（4 バイト）。追加認証データ（AAD）＝見出し全体＋番号＋最後かどうか。
 *       見出しの書き換え・かたまりの入れ替え・切り詰めは、復号のときに認証で失敗する。
 * ファイル形式（拡張子 .ozbk）:
 *   "OZBKENC1"（8 バイト）／見出しの長さ（4 バイト、ビッグエンディアン）／見出し（UTF-8 の JSON）／暗号文（かたまりごとに本文＋16 バイトのタグ）
 * パスワードを忘れると誰にも戻せない（開発者にも）。画面で必ず知らせる。
 */
export const ENCRYPTED_MAGIC = 'OZBKENC1';
export const ENCRYPTED_FORMAT = 'ozaki-backup-encrypted/1';
export const ENCRYPTED_EXT = '.ozbk';
export const PBKDF2_ITERATIONS = 600_000;   // OWASP（2023）の PBKDF2-HMAC-SHA256 の目安
export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MIN_PASSWORD = 8;
const MAX_PASSWORD = 256;
const TAG_BYTES = 16;
const BATCH = 32;   // 32 かたまり（128MB）ごとに Blob にまとめ、読み書きした ArrayBuffer を手放す（携帯のメモリ対策）
const enc = new TextEncoder(), dec = new TextDecoder();

function subtle() {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('この画面では暗号化を使えません（HTTPS の公開先か、このPCの設置版で開いてください）。');
  return s;
}
const b64 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const chars = (s) => [...s].length;

/** パスワードの確認。問題があれば日本語の理由を返す（無ければ ''）。 */
export function passwordProblem(password) {
  if (typeof password !== 'string' || !password) return 'パスワードを入れてください。';
  const n = chars(password.normalize('NFC'));
  if (n < MIN_PASSWORD) return `パスワードは ${MIN_PASSWORD} 文字以上にしてください。`;
  if (n > MAX_PASSWORD) return `パスワードは ${MAX_PASSWORD} 文字までにしてください。`;
  return '';
}

async function deriveKey(password, salt, iterations) {
  const base = await subtle().importKey('raw', enc.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
function ivFor(prefix, i) {
  const iv = new Uint8Array(12);
  iv.set(prefix, 0);
  new DataView(iv.buffer).setUint32(8, i);
  return iv;
}
function aadFor(headerBytes, i, last) {
  const aad = new Uint8Array(headerBytes.length + 5);
  aad.set(headerBytes, 0);
  const v = new DataView(aad.buffer);
  v.setUint32(headerBytes.length, i);
  v.setUint8(headerBytes.length + 4, last ? 1 : 0);
  return aad;
}
const chunkCount = (plainBytes, chunkBytes) => Math.max(1, Math.ceil(plainBytes / chunkBytes));

/**
 * ZIP（Blob）を暗号化する。
 * @param {Blob} blob 暗号化する ZIP
 * @param {string} password
 * @param {{name?:string, iterations?:number, chunkBytes?:number, onProgress?:(p:{done:number,total:number})=>void, now?:Date}} [o]
 * @returns {Promise<Blob>} .ozbk の中身
 */
export async function encryptBackup(blob, password, { name = '', iterations = PBKDF2_ITERATIONS, chunkBytes = CHUNK_BYTES, onProgress = null, now = new Date() } = {}) {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  if (!(blob instanceof Blob)) throw new Error('暗号化するバックアップがありません。');
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const ivPrefix = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const size = blob.size, chunks = chunkCount(size, chunkBytes);
  if (chunks > 0xffffffff) throw new Error('バックアップが大きすぎます。');
  const header = {
    format: ENCRYPTED_FORMAT,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: b64(salt) },
    cipher: { name: 'AES-GCM', ivPrefix: b64(ivPrefix), tagBytes: TAG_BYTES },
    chunkBytes, plainBytes: size, chunks,
    name: String(name || '').slice(0, 200), createdAt: now.toISOString(),
  };
  const headerBytes = enc.encode(JSON.stringify(header));
  const lead = new Uint8Array(12);
  lead.set(enc.encode(ENCRYPTED_MAGIC), 0);
  new DataView(lead.buffer).setUint32(8, headerBytes.length);
  const key = await deriveKey(password, salt, iterations);
  const parts = [lead, headerBytes];
  let batch = [];
  for (let i = 0; i < chunks; i++) {
    const plain = await blob.slice(i * chunkBytes, Math.min(size, (i + 1) * chunkBytes)).arrayBuffer();
    const sealed = await subtle().encrypt({ name: 'AES-GCM', iv: ivFor(ivPrefix, i), additionalData: aadFor(headerBytes, i, i === chunks - 1), tagLength: TAG_BYTES * 8 }, key, plain);
    batch.push(new Uint8Array(sealed));
    if (batch.length >= BATCH) { parts.push(new Blob(batch)); batch = []; }
    onProgress?.({ done: i + 1, total: chunks });
  }
  if (batch.length) parts.push(new Blob(batch));
  return new Blob(parts, { type: 'application/octet-stream' });
}

/** 暗号化したバックアップ（.ozbk）か。先頭 8 バイトだけを読む。 */
export async function isEncryptedBackup(blob) {
  if (!(blob instanceof Blob) || blob.size < 12) return false;
  return dec.decode(new Uint8Array(await blob.slice(0, 8).arrayBuffer())) === ENCRYPTED_MAGIC;
}

/** 復元の入口。拡張子が .ozbk なら暗号の印も必須。元の拡張子が失われても印があれば復号する。 */
export async function needsDecryption(file) {
  if (await isEncryptedBackup(file)) return true;
  if (String(file?.name || '').toLowerCase().endsWith(ENCRYPTED_EXT)) {
    const error = new Error('この .ozbk には暗号化の印（OZBKENC1）がありません。元の暗号化バックアップを選び直してください。');
    error.code = 'corrupted';
    throw error;
  }
  return false;
}

/** 見出しを読んで確かめる。返り値の headerBytes は AAD に使う元のバイト列。 */
export async function readEncryptedHeader(blob) {
  if (!(await isEncryptedBackup(blob))) throw new Error('暗号化したバックアップ（.ozbk）ではありません。');
  const length = new DataView(await blob.slice(8, 12).arrayBuffer()).getUint32(0);
  if (length < 2 || length > 65536 || blob.size < 12 + length) throw new Error('暗号化したバックアップの見出しが壊れています。');
  const headerBytes = new Uint8Array(await blob.slice(12, 12 + length).arrayBuffer());
  let header;
  try { header = JSON.parse(dec.decode(headerBytes)); } catch { throw new Error('暗号化したバックアップの見出しが壊れています。'); }
  const k = header?.kdf, c = header?.cipher;
  const ok = header?.format === ENCRYPTED_FORMAT && k?.name === 'PBKDF2' && k?.hash === 'SHA-256'
    && Number.isInteger(k.iterations) && k.iterations >= 1000 && k.iterations <= 10_000_000 && typeof k.salt === 'string'
    && c?.name === 'AES-GCM' && c?.tagBytes === TAG_BYTES && typeof c.ivPrefix === 'string'
    && Number.isInteger(header.chunkBytes) && header.chunkBytes >= 1024 && header.chunkBytes <= 64 * 1024 * 1024
    && Number.isInteger(header.plainBytes) && header.plainBytes >= 0 && header.chunks === chunkCount(header.plainBytes, header.chunkBytes);
  if (!ok) throw new Error('この形式の暗号化バックアップは読めません（新しい版のアプリで作られた可能性があります）。');
  const salt = unb64(k.salt), ivPrefix = unb64(c.ivPrefix);
  if (salt.length !== 16 || ivPrefix.length !== 8) throw new Error('暗号化したバックアップの見出しが壊れています。');
  const expected = 12 + length + header.plainBytes + header.chunks * TAG_BYTES;
  if (blob.size !== expected) throw new Error(blob.size < expected ? 'ファイルが途中で切れています（保存や転送が終わる前のものかもしれません）。' : 'ファイルの後ろに余分なデータがあります（壊れているか、別のファイルです）。');
  return { header, headerBytes, offset: 12 + length, salt, ivPrefix };
}

/**
 * 暗号化したバックアップを復号して ZIP（Blob）に戻す。
 * パスワードが違うときは最初のかたまりで失敗する（error.code = 'wrong-password'）。
 * @returns {Promise<{blob:Blob, name:string, createdAt:string}>}
 */
export async function decryptBackup(blob, password, { onProgress = null } = {}) {
  if (typeof password !== 'string' || !password) {
    const e = new Error('暗号化したバックアップです。作ったときのパスワードを入れてください。'); e.code = 'no-password'; throw e;
  }
  const { header, headerBytes, offset, salt, ivPrefix } = await readEncryptedHeader(blob);
  const key = await deriveKey(password, salt, header.kdf.iterations);
  const { chunks, chunkBytes, plainBytes } = header;
  const parts = [];
  let batch = [], pos = offset;
  for (let i = 0; i < chunks; i++) {
    const plainLen = i === chunks - 1 ? plainBytes - chunkBytes * (chunks - 1) : chunkBytes;
    const sealed = await blob.slice(pos, pos + plainLen + TAG_BYTES).arrayBuffer();
    pos += plainLen + TAG_BYTES;
    let plain;
    try {
      plain = await subtle().decrypt({ name: 'AES-GCM', iv: ivFor(ivPrefix, i), additionalData: aadFor(headerBytes, i, i === chunks - 1), tagLength: TAG_BYTES * 8 }, key, sealed);
    } catch {
      const e = new Error(i === 0 ? 'パスワードが違うか、ファイルが壊れています。' : 'ファイルが壊れているか、書き換えられています（途中から復号できません）。');
      e.code = i === 0 ? 'wrong-password' : 'corrupted';
      throw e;
    }
    batch.push(new Uint8Array(plain));
    if (batch.length >= BATCH) { parts.push(new Blob(batch)); batch = []; }
    onProgress?.({ done: i + 1, total: chunks });
  }
  if (batch.length) parts.push(new Blob(batch));
  return { blob: new Blob(parts, { type: 'application/zip' }), name: header.name, createdAt: header.createdAt };
}
