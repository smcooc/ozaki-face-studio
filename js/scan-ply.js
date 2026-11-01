// 同梱ライブラリだけで扱える汎用PLY。入力の頂点・面を変更せず、表示時のみ中心と大きさを調整する。
const TYPES = { char: [1,'getInt8'], int8: [1,'getInt8'], uchar: [1,'getUint8'], uint8: [1,'getUint8'], short: [2,'getInt16'], int16: [2,'getInt16'], ushort: [2,'getUint16'], uint16: [2,'getUint16'], int: [4,'getInt32'], int32: [4,'getInt32'], uint: [4,'getUint32'], uint32: [4,'getUint32'], float: [4,'getFloat32'], float32: [4,'getFloat32'], double: [8,'getFloat64'], float64: [8,'getFloat64'] };
export function parsePly(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > 40 * 1024 * 1024) throw new Error('PLYは40MB以下にしてください。');
  const head = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 65536)));
  const end = /end_header\r?\n/.exec(head);
  if (!head.startsWith('ply') || !end) throw new Error('PLYのヘッダーがありません。');
  const header = head.slice(0, end.index + end[0].length), offset = new TextEncoder().encode(header).length;
  const format = /^format (\S+) 1.0\s*$/m.exec(header)?.[1];
  if (!['ascii','binary_little_endian','binary_big_endian'].includes(format)) throw new Error('対応していないPLY形式です。');
  const elements = []; let current;
  for (const line of header.split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'element') { if (!/^\d+$/.test(p[2]) || +p[2] > 1000000) throw new Error('PLYの要素数が多すぎます。'); current = { name:p[1], count:+p[2], props:[] }; elements.push(current); }
    if (p[0] === 'property') {
      if (!current) throw new Error('PLYの属性が不正です。');
      const prop = p[1] === 'list' ? { countType:p[2], type:p[3], name:p[4] } : { type:p[1], name:p[2] };
      if (!TYPES[prop.type] || prop.countType && !TYPES[prop.countType]) throw new Error('PLYの数値形式が不正です。');
      current.props.push(prop);
    }
  }
  const vertex = elements.find(e => e.name === 'vertex');
  if (!vertex || vertex.count < 3 || vertex.count > 250000 || !['x','y','z'].every(k => vertex.props.some(p => p.name === k && !p.countType))) throw new Error('PLYには3〜250,000頂点のXYZ座標が必要です。');
  if (elements.reduce((s,e)=>s+e.count,0)>1500000 || elements.some(e=>e.props.length>40)) throw new Error('PLYが大きすぎます。');
  const ascii = format === 'ascii', tokens = ascii ? new TextDecoder().decode(buffer.slice(offset)).trim().split(/\s+/) : null;
  const view = new DataView(buffer); let cursor = offset, ti = 0, reads = 0;
  const read = type => {
    if (++reads > 12000000) throw new Error('PLYのデータ量が大きすぎます。');
    let n;
    if (ascii) n = tokens[ti] === undefined ? NaN : Number(tokens[ti++]);
    else { const [size,method] = TYPES[type]; if(cursor+size>buffer.byteLength) throw new Error('PLYデータが途中で切れています。'); n=view[method](cursor, format === 'binary_little_endian'); cursor+=size; }
    if (!Number.isFinite(n)) throw new Error('PLYに不正な数値があります。'); return n;
  };
  const positions = new Float32Array(vertex.count * 3), colors = new Float32Array(vertex.count * 3), indices = [];
  let vi = 0, hasColor = ['red','green','blue'].every(k => vertex.props.some(p => p.name === k));
  for (const e of elements) for (let i = 0; i < e.count; i++) {
    const values = Object.create(null);
    for (const p of e.props) {
      if (p.countType) { const n = read(p.countType); if (!Number.isInteger(n) || n < 0 || n > 1000) throw new Error('PLYの面が不正です。'); values[p.name] = Array.from({length:n},()=>read(p.type)); }
      else values[p.name] = read(p.type);
    }
    if (e.name === 'vertex') {
      const xyz = ['x','y','z'].map(k=>values[k]); if(xyz.some(n=>Math.abs(n)>1e7)) throw new Error('PLYの座標が大きすぎます。');
      positions.set(xyz,vi*3);
      if(hasColor) colors.set(['red','green','blue'].map(k=>Math.max(0,Math.min(255,values[k]))/255),vi*3); vi++;
    }
    if(e.name === 'face') {
      const face=values.vertex_indices || values.vertex_index;
      if(!Array.isArray(face) || face.length<3 || face.some(n=>!Number.isInteger(n)||n<0||n>=vertex.count)) throw new Error('PLYの頂点参照が不正です。');
      for(let j=1;j<face.length-1;j++) indices.push(face[0],face[j],face[j+1]);
      if(indices.length>3000000) throw new Error('PLYの面数が多すぎます。');
    }
  }
  return { positions, colors:hasColor ? colors : null, indices:new Uint32Array(indices), vertexCount:vi, triangleCount:indices.length/3 };
}

// ---------------------------------------------------------------------------
// OBJ / STL（iPhone の 3D スキャンアプリや院内スキャナの書き出し形式）。上限と拒否規則は PLY と同じ。
// ---------------------------------------------------------------------------
const MAX_BYTES = 40 * 1024 * 1024, MAX_VERTICES = 250000, MAX_ELEMENTS = 1500000, MAX_INDICES = 3000000;
const finishScan = (positions, colors, indices, vertexCount, format) => {
  if (vertexCount < 3 || vertexCount > MAX_VERTICES) throw new Error(`${format.toUpperCase()}には3〜250,000頂点のXYZ座標が必要です。`);
  return { positions: positions.length === vertexCount * 3 ? positions : positions.slice(0, vertexCount * 3), colors, indices: Uint32Array.from(indices), vertexCount, triangleCount: indices.length / 3, format };
};

/** ASCII OBJ。v（任意で頂点色 r g b）と f だけを読み、vn/vt・group・material は無視。多角形は扇状に三角化。負の番号は相対参照 */
export function parseObj(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > MAX_BYTES) throw new Error('OBJは40MB以下にしてください。');
  const text = new TextDecoder().decode(buffer);
  const positions = [], colors = [], indices = [];
  let lines = 0, hasColor = true;
  for (const raw of text.split(/\r?\n/)) {
    if (++lines > MAX_ELEMENTS) throw new Error('OBJが大きすぎます。');
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const p = line.split(/\s+/);
    if (p[0] === 'v') {
      if (p.length < 4) throw new Error('OBJの頂点が不正です。');
      const xyz = p.slice(1, 4).map(Number);
      if (xyz.some((n) => !Number.isFinite(n) || Math.abs(n) > 1e7)) throw new Error('OBJに不正な座標があります。');
      positions.push(...xyz);
      if (positions.length / 3 > MAX_VERTICES) throw new Error('OBJには3〜250,000頂点のXYZ座標が必要です。');
      const rgb = p.length >= 7 ? p.slice(4, 7).map(Number) : null;
      if (rgb && rgb.every(Number.isFinite)) colors.push(...rgb.map((c) => Math.max(0, Math.min(1, c > 1 ? c / 255 : c)))); else hasColor = false;
    } else if (p[0] === 'f') {
      const count = positions.length / 3, face = [];
      for (const token of p.slice(1)) {
        const n = Number(token.split('/')[0]);
        if (!Number.isInteger(n) || n === 0) throw new Error('OBJの頂点参照が不正です。');
        const i = n > 0 ? n - 1 : count + n;
        if (i < 0 || i >= count) throw new Error('OBJの頂点参照が不正です。');
        face.push(i);
      }
      if (face.length < 3 || face.length > 1000) throw new Error('OBJの面が不正です。');
      for (let j = 1; j < face.length - 1; j++) indices.push(face[0], face[j], face[j + 1]);
      if (indices.length > MAX_INDICES) throw new Error('OBJの面数が多すぎます。');
    }
  }
  const vertexCount = positions.length / 3;
  return finishScan(Float32Array.from(positions), hasColor && colors.length === positions.length ? Float32Array.from(colors) : null, indices, vertexCount, 'obj');
}

/** STL（ASCII・バイナリ）。同じ座標の頂点は結合して共有頂点にする。色は持たない */
export function parseStl(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > MAX_BYTES) throw new Error('STLは40MB以下にしてください。');
  const bytes = new Uint8Array(buffer);
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  // ASCII は "solid" で始まり facet を含む。バイナリでもヘッダーが "solid" で始まることがあるので大きさでも判定する
  const binarySize = bytes.length >= 84 ? 84 + new DataView(buffer).getUint32(80, true) * 50 : -1;
  const ascii = /^\s*solid/.test(head) && /facet|endsolid/.test(head) && binarySize !== bytes.length;
  const positions = [], indices = [], shared = new Map();
  const vertex = (x, y, z) => {
    if (![x, y, z].every((n) => Number.isFinite(n) && Math.abs(n) <= 1e7)) throw new Error('STLに不正な座標があります。');
    const key = `${x},${y},${z}`;
    let i = shared.get(key);
    if (i === undefined) {
      i = positions.length / 3;
      if (i >= MAX_VERTICES) throw new Error('STLには3〜250,000頂点のXYZ座標が必要です。');
      shared.set(key, i); positions.push(x, y, z);
    }
    return i;
  };
  const triangle = (a, b, c) => { if (a !== b && b !== c && a !== c) indices.push(a, b, c); if (indices.length > MAX_INDICES) throw new Error('STLの面数が多すぎます。'); };
  if (ascii) {
    const text = new TextDecoder().decode(buffer), re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
    let m, face = [], faces = 0;
    while ((m = re.exec(text))) {
      face.push(vertex(Number(m[1]), Number(m[2]), Number(m[3])));
      if (face.length === 3) { triangle(...face); face = []; if (++faces > MAX_ELEMENTS / 3) throw new Error('STLが大きすぎます。'); }
    }
    if (face.length) throw new Error('STLデータが途中で切れています。');
    if (!faces) throw new Error('STLの面がありません。');
  } else {
    if (bytes.length < 84) throw new Error('STLのヘッダーがありません。');
    const view = new DataView(buffer), count = view.getUint32(80, true);
    if (count < 1 || count > MAX_ELEMENTS / 3) throw new Error('STLの面数が多すぎます。');
    if (84 + count * 50 > bytes.length) throw new Error('STLデータが途中で切れています。');
    for (let f = 0; f < count; f++) {
      const base = 84 + f * 50 + 12, v = [];
      for (let k = 0; k < 3; k++) v.push(vertex(view.getFloat32(base + k * 12, true), view.getFloat32(base + k * 12 + 4, true), view.getFloat32(base + k * 12 + 8, true)));
      triangle(...v);
    }
  }
  return finishScan(Float32Array.from(positions), null, indices, positions.length / 3, 'stl');
}

/** 拡張子（無ければ内容）で PLY/OBJ/STL を振り分ける。戻り値は parsePly と同形＋ format */
export function parseScan(buffer, name = '') {
  if (!(buffer instanceof ArrayBuffer)) throw new Error('スキャンの読み込み形式が不正です。');
  const ext = /\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1]?.toLowerCase();
  const head = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16)));
  const kind = ext === 'ply' || ext === 'obj' || ext === 'stl' ? ext : head.startsWith('ply') ? 'ply' : /^\s*(v |#|o |g |mtllib)/.test(head) ? 'obj' : 'stl';
  if (kind === 'ply') return { ...parsePly(buffer), format: 'ply' };
  return kind === 'obj' ? parseObj(buffer) : parseStl(buffer);
}
export const SCAN_EXTENSIONS = ['.ply', '.obj', '.stl'];
