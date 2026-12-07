// JPEG の先頭だけを読み、ブラウザに渡す縮小先を決める。未知の形式・不明な寸法は従来の読込へ戻す。
const HEADER_LIMIT = 256 * 1024;
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export function scaledPhotoSize(width, height, limit) {
  const scale = Math.min(1, limit / Math.max(width, height));
  return [Math.round(width * scale), Math.round(height * scale)];
}

function exifOrientation(view, start, end) {
  if (end - start < 14 || view.getUint32(start) !== 0x45786966 || view.getUint16(start + 4) !== 0) return 1;
  const tiff = start + 6, order = view.getUint16(tiff), little = order === 0x4949;
  if ((!little && order !== 0x4d4d) || view.getUint16(tiff + 2, little) !== 42) return null;
  const directory = tiff + view.getUint32(tiff + 4, little);
  if (directory < tiff + 8 || directory + 2 > end) return null;
  const count = view.getUint16(directory, little);
  if (directory + 2 + count * 12 > end) return null;
  for (let i = 0; i < count; i++) {
    const entry = directory + 2 + i * 12;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    if (view.getUint16(entry + 2, little) !== 3 || view.getUint32(entry + 4, little) !== 1) return null;
    const orientation = view.getUint16(entry + 8, little);
    return orientation >= 1 && orientation <= 8 ? orientation : null;
  }
  return 1;
}

export function jpegPhotoSize(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 2 || view.getUint16(0) !== 0xffd8) return null;
  let width, height, orientation = 1;
  for (let offset = 2; offset < view.byteLength;) {
    if (view.getUint8(offset++) !== 0xff) return null;
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset >= view.byteLength) return null;
    const marker = view.getUint8(offset++);
    // 最初のスキャンの直前まで確認する。SOF の後に EXIF が置かれることもある。
    if (marker === 0xda && width && height) {
      return orientation >= 5 ? [height, width] : [width, height];
    }
    if (offset + 2 > view.byteLength) return null;
    const length = view.getUint16(offset), end = offset + length;
    if (length < 2 || end > view.byteLength) return null;
    if (marker === 0xe1 && length >= 8 && view.getUint32(offset + 2) === 0x45786966 && view.getUint16(offset + 6) === 0) {
      orientation = exifOrientation(view, offset + 2, end);
      if (orientation === null) return null;
    }
    if (SOF.has(marker) && length >= 8) {
      height = view.getUint16(offset + 3);
      width = view.getUint16(offset + 5);
    }
    offset = end;
  }
  return null;
}

let probedDecoder, resizeProbe;
async function probeResize(decode) {
  // 関数の存在だけでは判断せず、1px の PNG に 2×3 を指定して戻り値を確かめる。
  const png = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==');
  const blob = new Blob([Uint8Array.from(png, char => char.charCodeAt(0))], { type: 'image/png' });
  try {
    const bitmap = await decode(blob, { imageOrientation: 'from-image', resizeWidth: 2, resizeHeight: 3, resizeQuality: 'low' });
    const supported = bitmap.width === 2 && bitmap.height === 3;
    bitmap.close?.();
    return supported;
  } catch { return false; }
}

/** 原寸の ImageBitmap をアプリ側で作らず、ブラウザに縮小先を渡す。内部のデコーダーの割り当てはブラウザに依存。 */
export async function tryResizeJpeg(file, limit) {
  const decode = globalThis.createImageBitmap;
  if (typeof decode !== 'function' || !(file instanceof Blob) || (file.type && !/^image\/jpe?g$/i.test(file.type))) return null;
  try {
    const size = jpegPhotoSize(await file.slice(0, HEADER_LIMIT).arrayBuffer());
    if (!size || Math.max(...size) <= limit) return null;
    const [resizeWidth, resizeHeight] = scaledPhotoSize(...size, limit);
    if (!resizeWidth || !resizeHeight) return null;
    if (probedDecoder !== decode) {
      probedDecoder = decode;
      resizeProbe = probeResize(decode);
    }
    if (!await resizeProbe) return null;
    const bitmap = await decode(file, { imageOrientation: 'from-image', resizeWidth, resizeHeight, resizeQuality: 'low' });
    if (bitmap.width === resizeWidth && bitmap.height === resizeHeight) return bitmap;
    // 指定どおりの向き・寸法にならない実装では従来と同じ手順で作る。
    bitmap.close?.();
  } catch { /* 壊れたヘッダーや未対応の画像は従来の読込に任せる。 */ }
  return null;
}
