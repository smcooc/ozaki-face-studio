/**
 * zip.js — 依存なしの ZIP 書き出し・読み込み（端末内だけで完結。通信しない）。
 *
 * 書き出し: 無圧縮（store）・CRC32・UTF-8 ファイル名（汎用フラグ 0x0800）・ZIP64 なし。合計 2GB 未満、65534 件まで。
 *          写真や JSON のように既に圧縮済み／圧縮効果の薄いものを束ねる用途なので deflate は使わない。
 * 読み込み: store は常に対応。deflate（method 8）は `DecompressionStream('deflate-raw')` が使えるブラウザ／Node でだけ対応。
 *          暗号化・ZIP64・分割 ZIP は拒否。CRC32 と展開後サイズを必ず検証し、`..`・絶対パス・`\` を含む名前は拒否する。
 *          Blob/File を渡したときは末尾（EOCD）と目次だけを先に読み、各項目は必要になったときに slice して読む
 *          （数百MB のバックアップでも全体を 1 つの ArrayBuffer にしない。iPhone のメモリ対策）。
 * 構造（PKWARE APPNOTE 準拠）: 各ファイルのローカルヘッダ＋名前＋データ → セントラルディレクトリ → EOCD。
 */
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
/** CRC32（IEEE 802.3、ZIP と同じ多項式）。途中結果を `seed` に渡せば分割計算できる。 */
export function crc32(bytes, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SIG_LOCAL = 0x04034b50, SIG_CENTRAL = 0x02014b50, SIG_EOCD = 0x06054b50;
// 合計と 1 項目の上限は、バックアップの「入るか」の判定（backup.js の BACKUP_LIMITS）も同じ値を使う（2026-12-08 点検 B11）。
export const MAX_TOTAL = 2 * 1024 * 1024 * 1024 - 1;   // 合計 2GB 未満（ZIP64 を使わない範囲）
const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 256 * 1024 * 1024;   // 読み込みの 1 項目の既定の上限（openZip の read()）
// EOCD の件数 0xFFFF は ZIP64 の印（APPNOTE 4.4.21・4.4.22）。readZip もそれを ZIP64 として拒否するため、書き出しは 65534 件まで。
const MAX_ENTRIES = 0xffff - 1;
const MAX_NAME = 512;
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8');

/**
 * ZIP 内のパスを検査する。相対パスの `..`、絶対パス、ドライブ文字、`\`、制御文字、空の区切りを拒否する。
 * 書き出し・読み込みの両方で同じ規則を使う（読み込んだ名前をそのままファイル名に使っても安全にするため）。
 */
export function validateZipPath(name) {
  if (typeof name !== 'string' || !name || name.length > MAX_NAME) throw new Error('ZIP のファイル名が不正です。');
  if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) throw new Error(`ZIP のファイル名を受け付けません: ${name.slice(0, 80)}`);
  if (name.split('/').some((part) => part === '' || part === '.' || part === '..')) throw new Error(`ZIP のファイル名を受け付けません: ${name.slice(0, 80)}`);
  return name;
}

/** DOS 形式の日時（ローカル時刻、2 秒刻み、1980 年未満は 1980-01-01 に丸める）。 */
function dosDateTime(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | Math.max(1, d.getDate());
  return { time, day };
}

async function toBytes(data) {
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return encoder.encode(data);
  throw new Error('ZIP に入れるデータは Blob・Uint8Array・文字列にしてください。');
}

/**
 * `createZip([{ name, data }], { date })` → Blob（application/zip）。
 * data は Blob | Uint8Array | ArrayBuffer | string。Blob はそのまま結果の Blob に連結し、CRC 計算のためだけに一度読む。
 */
export async function createZip(entries, { date = new Date() } = {}) {
  if (!Array.isArray(entries)) throw new Error('ZIP に入れる一覧がありません。');
  if (entries.length > MAX_ENTRIES) throw new Error(`ZIP のファイル数が上限（${MAX_ENTRIES}）を超えました。`);
  const names = new Set();
  const parts = [], central = [];
  const { time, day } = dosDateTime(date);
  let offset = 0;
  for (const entry of entries) {
    const name = validateZipPath(entry?.name);
    if (names.has(name)) throw new Error(`ZIP 内でファイル名が重複しています: ${name}`);
    names.add(name);
    const bytes = await toBytes(entry.data);
    const nameBytes = encoder.encode(name);
    if (nameBytes.length > 0xffff) throw new Error('ZIP のファイル名が長すぎます。');
    const checksum = crc32(bytes), size = bytes.length;
    if (size > 0xffffffff || offset + 30 + nameBytes.length + size > MAX_TOTAL) throw new Error('ZIP の合計サイズが 2GB を超えます。分けて保存してください。');
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, SIG_LOCAL, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
    local.setUint16(10, time, true); local.setUint16(12, day, true); local.setUint32(14, checksum, true);
    local.setUint32(18, size, true); local.setUint32(22, size, true); local.setUint16(26, nameBytes.length, true); local.setUint16(28, 0, true);
    const header = new DataView(new ArrayBuffer(46));
    header.setUint32(0, SIG_CENTRAL, true); header.setUint16(4, 20, true); header.setUint16(6, 20, true); header.setUint16(8, 0x0800, true); header.setUint16(10, 0, true);
    header.setUint16(12, time, true); header.setUint16(14, day, true); header.setUint32(16, checksum, true);
    header.setUint32(20, size, true); header.setUint32(24, size, true); header.setUint16(28, nameBytes.length, true);
    header.setUint16(30, 0, true); header.setUint16(32, 0, true); header.setUint16(34, 0, true); header.setUint16(36, 0, true); header.setUint32(38, 0, true);
    header.setUint32(42, offset, true);
    // Blob はコピーせずそのまま連結する（大きな写真を二重に持たない）。
    parts.push(local.buffer, nameBytes, typeof Blob !== 'undefined' && entry.data instanceof Blob ? entry.data : bytes);
    central.push(header.buffer, nameBytes);
    offset += 30 + nameBytes.length + size;
  }
  const centralStart = offset;
  let centralSize = 0;
  for (const part of central) centralSize += part.byteLength;
  if (centralStart + centralSize + 22 > MAX_TOTAL) throw new Error('ZIP の合計サイズが 2GB を超えます。分けて保存してください。');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, SIG_EOCD, true); end.setUint16(4, 0, true); end.setUint16(6, 0, true);
  end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, centralStart, true); end.setUint16(20, 0, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

async function inflateRaw(bytes, expected) {
  if (typeof DecompressionStream !== 'function') throw new Error('この環境では圧縮された ZIP を展開できません。無圧縮の ZIP を使ってください。');
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const out = new Uint8Array(expected);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > expected) throw new Error('ZIP を展開した大きさが目次の記録を超えました。');
      out.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== expected) throw new Error('ZIP の項目サイズが一致しません。');
    return out;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * 読み込み元を「範囲 [start, end) を読む関数」にそろえる。
 * Blob/File は slice した部分だけを読む（全体を 1 つの ArrayBuffer にしない）。Uint8Array などは従来どおり subarray（複製なし）。
 */
async function zipSource(input) {
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return { size: input.size, read: async (start, end) => new Uint8Array(await input.slice(start, end).arrayBuffer()) };
  }
  const bytes = await toBytes(input);
  return { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
}
const le = (bytes) => { const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); return { u16: (p) => view.getUint16(p, true), u32: (p) => view.getUint32(p, true) }; };

/**
 * `openZip(blob)` → `[{ name, size, read(): Promise<Uint8Array> }]`（セントラルディレクトリの順）。
 * 末尾の EOCD と目次だけを読み、各項目の中身は read() を呼んだときに読んで CRC32・サイズを検証する。
 * ZIP 全体の例外（ここで投げる）: ZIP でない・終端/目次の破損・分割 ZIP・ZIP64・暗号化・不正なパス。
 * 項目ごとの例外（read() が投げる）: ローカルヘッダの破損・サイズ不一致・展開の失敗・未対応の圧縮方式・CRC 不一致。
 * フォルダ項目（名前が `/` で終わり中身なし）は飛ばす。
 */
export async function openZip(input) {
  const src = await zipSource(input);
  if (src.size < 22) throw new Error('ZIP ファイルではありません。');
  if (src.size > MAX_TOTAL) throw new Error('ZIP の合計サイズが上限を超えています。');
  // EOCD はコメント（最大 0xFFFF バイト）の前にあるので、末尾 22+0xFFFF バイトだけを読んで後ろから探す。
  const tailStart = Math.max(0, src.size - 22 - 0xffff);
  const tail = await src.read(tailStart, src.size), t = le(tail);
  let at = -1;
  for (let p = tail.length - 22; p >= 0; p--) if (t.u32(p) === SIG_EOCD) { at = p; break; }
  if (at < 0) throw new Error('ZIP の終端が見つかりません。壊れているか ZIP ファイルではありません。');
  const eocd = tailStart + at;
  if (t.u16(at + 4) !== 0 || t.u16(at + 6) !== 0) throw new Error('分割された ZIP には対応していません。');
  const count = t.u16(at + 10), centralSize = t.u32(at + 12), centralStart = t.u32(at + 16);
  if (count === 0xffff || centralSize === 0xffffffff || centralStart === 0xffffffff) throw new Error('ZIP64 形式には対応していません。');
  if (t.u16(at + 8) !== count || centralStart + centralSize > eocd) throw new Error('ZIP の目次が壊れています。');
  if (centralSize > MAX_DIRECTORY_BYTES) throw new Error('ZIP の目次が大きすぎます。');
  const dir = await src.read(centralStart, centralStart + centralSize), d = le(dir);
  const entries = [];
  const names = new Set();
  let p = 0, expandedTotal = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > dir.length || d.u32(p) !== SIG_CENTRAL) throw new Error('ZIP の目次が壊れています。');
    const flags = d.u16(p + 8), method = d.u16(p + 10), checksum = d.u32(p + 16), compressedSize = d.u32(p + 20), size = d.u32(p + 24);
    const nameLength = d.u16(p + 28), extraLength = d.u16(p + 30), commentLength = d.u16(p + 32), localOffset = d.u32(p + 42);
    if (p + 46 + nameLength + extraLength + commentLength > dir.length) throw new Error('ZIP の目次が壊れています。');
    const name = decoder.decode(dir.subarray(p + 46, p + 46 + nameLength));
    p += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') && size === 0) continue;   // フォルダ項目
    validateZipPath(name);
    if (names.has(name)) throw new Error(`ZIP 内でファイル名が重複しています: ${name}`);
    names.add(name);
    if (flags & 0x0001) throw new Error('暗号化された ZIP には対応していません。');
    if (compressedSize === 0xffffffff || size === 0xffffffff) throw new Error('ZIP64 形式には対応していません。');
    expandedTotal += size;
    if (expandedTotal > MAX_TOTAL) throw new Error('ZIP を展開した合計サイズが上限を超えています。');
    const read = async (maxBytes = MAX_ENTRY_BYTES) => {
      const limit = Math.min(MAX_ENTRY_BYTES, maxBytes);
      if (size > limit || compressedSize > limit + 1024 * 1024) throw new Error(`ZIP の項目が大きすぎます: ${name}`);
      if (method === 0 && compressedSize !== size) throw new Error(`ZIP の項目サイズが一致しません: ${name}`);
      if (localOffset + 30 > centralStart) throw new Error(`ZIP の項目が壊れています: ${name}`);
      const local = le(await src.read(localOffset, localOffset + 30));
      if (local.u32(0) !== SIG_LOCAL) throw new Error(`ZIP の項目が壊れています: ${name}`);
      const dataStart = localOffset + 30 + local.u16(26) + local.u16(28);
      if (dataStart + compressedSize > centralStart) throw new Error(`ZIP の項目が壊れています: ${name}`);
      const stored = await src.read(dataStart, dataStart + compressedSize);
      let data;
      if (method === 0) data = stored;
      else if (method === 8) data = await inflateRaw(stored, size);
      else throw new Error(`対応していない圧縮方式です（${method}）: ${name}`);
      if (data.length !== size || crc32(data) !== checksum) throw new Error(`ZIP の内容が壊れています（CRC 不一致）: ${name}`);
      return data;
    };
    entries.push({ name, size, read });
  }
  return entries;
}

/**
 * `readZip(blob, { lenient })` → `[{ name, data: Uint8Array }]`（セントラルディレクトリの順）。
 * 既定（厳格）: 1 件でも CRC32・サイズ不一致・展開の失敗があれば ZIP 全体を例外にする。
 * `lenient: true`: 項目ごとの失敗（openZip の read() が投げるもの）は例外にせず `{ name, error }` として返し、残りを続ける。
 *   目次・EOCD の破損・不正パス・暗号化・ZIP64 は寛容モードでも ZIP 全体の例外のまま。
 * Blob/File を渡すと、各項目は slice して読む（結果は Uint8Array を渡したときと同じ）。
 */
export async function readZip(input, { lenient = false } = {}) {
  const entries = [];
  for (const entry of await openZip(input)) {
    try { entries.push({ name: entry.name, data: await entry.read() }); }
    catch (e) {
      if (!lenient) throw e;
      entries.push({ name: entry.name, error: String(e?.message || e).slice(0, 200) });
    }
  }
  return entries;
}
