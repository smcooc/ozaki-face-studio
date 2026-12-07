import { clinicalRecord, validateCapture, CAPTURE_SLOTS, MAX_CAPTURE_FILE_BYTES } from './studio-data.js';
import { parseScan } from './scan-ply.js';
/**
 * exports.js
 * 写真・推定顔表面・検出点・分析・症例を、通信せず端末内で汎用形式にする。
 * GLBは標準のm、PLY/CSVは推定mm。写真からの開いた表面であり、頭蓋スキャンではない。
 */
import { PARAMS, DEFAULT_RATIOS, isValidRatio, MAX_RATIO, withSetbackFallback } from './simulation.js';
import { standardizedScore } from './analysis-charts.js';

export const CASE_FORMAT = 'ozaki-facial-simulator-case';
const CASE_VERSION = 1;
export const MAX_CASE_BYTES = 100 * 1024 * 1024;
/** 再開用 JSON に入れられる写真の形式。バックアップの判定（backup.js）も同じ一覧を使う（2026-12-08 点検 B11）。 */
export const CASE_PHOTO_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
export const PATIENT_IMAGE_NOTICE = '参考の予測です。実際の治療結果を保証するものではありません。本アプリは医療機器ではありません。';

export function labelPredictionImage(source, stage) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(900, source.width);
  canvas.height = source.height + 100;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, (canvas.width - source.width) / 2, 0);
  ctx.fillStyle = '#17232c';
  ctx.font = 'bold 24px sans-serif';
  ctx.fillText(stage === 'before' ? '術前（表示用）' : 'シミュレーション後', 24, source.height + 38);
  ctx.font = '18px sans-serif';
  ctx.fillText(PATIENT_IMAGE_NOTICE, 24, source.height + 72, canvas.width - 48);
  return canvas;
}
const MODEL_NOTICE = '正面写真から推定した開いた顔表面。実測3Dスキャン、頭蓋骨・歯列・完全な頭部のモデルではありません。治療結果を保証する医療機器ではありません。';
// 位置合わせ済みの実測スキャンを GLB/PLY/再開用 JSON に含めるときの上限（validateSnapshot の positions ≤ 30000・indices ≤ 100000 に合わせる）
const SCAN_EXPORT_MAX_VERTICES = 10000, SCAN_EXPORT_MAX_INDICES = 100000;
const SCAN_NOTICE = '実測スキャン（PLY/OBJ/STL）を3点タップ＋ICPで顔モデルへ位置合わせしたもの。術後は顔モデルの変位を近傍の重みで写した表示で、スキャン自体の術後実測ではありません。';
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const numberText = (n) => finite(n) ? String(Math.round(n * 1e6) / 1e6) : '';
const plainCopy = (value) => JSON.parse(JSON.stringify(value, (_, v) => ArrayBuffer.isView(v) ? Array.from(v) : v));
const closureOptions = (value) => typeof value === 'boolean' ? { enabled: value, strength: 1 } : value;

/** 写真のローカル保存。処理用Canvasの場合、撮影した元ファイルそのものではない。 */
export function canvasBlob(canvas, type = 'image/png', quality = 0.95) {
  return new Promise((resolve, reject) => {
    if (!canvas || typeof canvas.toBlob !== 'function') return reject(new Error('保存する写真がありません。'));
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('写真を保存用に変換できませんでした。')), type, quality);
  });
}

/**
 * 表示の回転や一時的な「術前に戻す」状態に影響されない保存モデル。
 * 選択対象を顔・口内・写真周辺だけに限定し、側貌の板・つまみ・治療前の線は含めない。
 */
export function buildExportModel({ viewer, pxPerMm, stage = 'after', includeContext = true, lipClosure = null, measuredIPD = null, includeScan = true, scanFit = null }) {
  lipClosure = closureOptions(lipClosure);
  if (!viewer?.mesh || !finite(pxPerMm) || pxPerMm <= 0) throw new Error('保存する3Dモデルがありません。');
  if (!['before', 'after'].includes(stage)) throw new Error('術前・シミュレーション後を選んでください。');
  const origin = Array.from(viewer.basePositions.slice(168 * 3, 168 * 3 + 3));
  if (origin.length !== 3 || !origin.every(finite)) throw new Error('鼻根の基準座標を取得できません。');
  const t = stage === 'after' ? 1 : 0;
  const meshes = [];
  function add(name, geometry, base, displacement, displayOnly) {
    const positions = new Float32Array(base.length);
    for (let i = 0; i < base.length; i++) positions[i] = (base[i] + displacement(i) * t - origin[i % 3]) / pxPerMm;
    const attribute = geometry.getAttribute('uv');
    const uv = new Float32Array(attribute.count * 2);
    for (let i = 0; i < attribute.count; i++) { uv[i * 2] = attribute.getX(i); uv[i * 2 + 1] = 1 - attribute.getY(i); }
    const indices = Array.from(geometry.index.array);
    const groups = (geometry.groups.length ? geometry.groups : [{ start: 0, count: indices.length, materialIndex: 0 }])
      .filter((g) => g.count > 0).map((g) => ({ material: g.materialIndex === 1 ? 'cavity' : 'photo', indices: new Uint32Array(indices.slice(g.start, g.start + g.count)) }));
    meshes.push({ name, positions, uv, groups, displayOnly });
  }
  add('estimated_face_surface', viewer.mesh.geometry, viewer.basePositions, (i) => viewer.displacement?.[i] || 0, false);
  if (includeContext && viewer.contextMesh && viewer.contextBase && viewer.photoContext) {
    add('photo_context_display_only', viewer.contextMesh.geometry, viewer.contextBase, (i) => {
      const v = viewer.photoContext.vertices[Math.floor(i / 3)];
      return (viewer.displacement?.[v.anchor * 3 + i % 3] || 0) * v.follow;
    }, true);
  }
  // 位置合わせ済みの実測スキャン（viewer.setScanOverlay）。術後は顔モデルの変位を写したもの。
  // 上限（頂点 10,000・三角形番号 100,000）を超えるときは均等に間引き、面を省いた点群として出す。
  let measuredScan = null;
  const overlay = includeScan ? (viewer.scanOverlayForExport?.() ?? viewer.scanOverlay) : null;
  if (overlay?.base && Number.isInteger(overlay.count) && overlay.count >= 3) {
    const count = overlay.count, indexCount = overlay.indices ? overlay.indices.length : 0;
    const step = Math.max(1, Math.ceil(count / SCAN_EXPORT_MAX_VERTICES));
    const keepMesh = step === 1 && indexCount > 0 && indexCount <= SCAN_EXPORT_MAX_INDICES;
    const kept = step === 1 ? count : Math.ceil(count / step);
    const positions = new Float32Array(kept * 3);
    for (let j = 0; j < kept; j++) {
      const i = j * step;
      for (let a = 0; a < 3; a++) positions[j * 3 + a] = (overlay.base[i * 3 + a] + (overlay.disp?.[i * 3 + a] || 0) * t - origin[a]) / pxPerMm;
    }
    const groups = [keepMesh ? { material: 'scan', indices: Uint32Array.from(overlay.indices), mode: 4 } : { material: 'scan', indices: new Uint32Array(0), mode: 0 }];
    measuredScan = { source: 'measured-scan', units: 'mm', vertexCount: count, triangleCount: indexCount / 3, exportedVertices: kept,
      exportedAs: keepMesh ? 'mesh' : 'points', decimated: step > 1, droppedFaces: !keepMesh && indexCount > 0,
      fit: scanFit ? plainCopy(scanFit) : null, notice: SCAN_NOTICE };
    meshes.push({ name: 'measured_scan', positions, uv: new Float32Array(kept * 2), groups, displayOnly: false, source: 'measured-scan', units: 'mm' });
  }
  return {
    schemaVersion: 'ozaki-face-surface/1', stage, units: 'estimated_mm',
    coordinateSystem: { origin: '元写真の推定鼻根（MediaPipe 168）', x: '患者の左', y: '上', z: '前', handedness: 'right' },
    scale: { pxPerMm, measuredIPD: finite(measuredIPD) && measuredIPD > 0 ? measuredIPD : null,
      basis: finite(measuredIPD) && measuredIPD > 0 ? '入力された瞳孔間距離による換算（奥行きは写真からの推定）' : '虹彩中心間63mm、取得できない場合は外眼角間89mmと仮定した推定' },
    notice: MODEL_NOTICE, lipClosure: lipClosure ? { ...plainCopy(lipClosure), appliedToExport: stage === 'after' && lipClosure.enabled === true } : null,
    contextNotice: includeContext ? '顔の周辺は写真の表示用補間。額・耳・頸部の計測用形状ではありません。' : null,
    ...(measuredScan ? { measuredScan } : {}),
    meshes,
  };
}

function validateMesh(mesh) {
  const count = mesh.positions.length / 3;
  if (!Number.isInteger(count) || count < 3 || !Array.from(mesh.positions).every(finite)) throw new Error('3D座標が不正です。');
  if (mesh.uv.length !== count * 2 || !Array.from(mesh.uv).every(finite)) throw new Error('写真の座標が不正です。');
  for (const g of mesh.groups) {
    if (g.indices.length % 3 || !Array.from(g.indices).every((i) => Number.isInteger(i) && i >= 0 && i < count)) throw new Error('3Dの三角形が不正です。');
  }
}

function vertexNormals(positions, groups) {
  const normals = new Float32Array(positions.length);
  for (const group of groups) for (let k = 0; k < group.indices.length; k += 3) {
    const [a, b, c] = Array.from(group.indices.slice(k, k + 3), (i) => i * 3);
    const u = [0, 1, 2].map((i) => positions[b + i] - positions[a + i]);
    const v = [0, 1, 2].map((i) => positions[c + i] - positions[a + i]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    for (const j of [a, b, c]) for (let i = 0; i < 3; i++) normals[j + i] += n[i];
  }
  for (let j = 0; j < normals.length; j += 3) {
    const length = Math.hypot(normals[j], normals[j + 1], normals[j + 2]);
    if (length) for (let i = 0; i < 3; i++) normals[j + i] /= length;
    else normals[j + 2] = 1;
  }
  return normals;
}

/** 写真を同梱した単一GLB。glTF 2.0の単位はmなので推定mmを1/1000する。 */
export async function createGlb(model, textureBlob) {
  if (!(textureBlob instanceof Blob) || !['image/png', 'image/jpeg'].includes(textureBlob.type)) throw new Error('3D保存にはPNGまたはJPEGの写真が必要です。');
  const json = { asset: { version: '2.0', generator: 'Ozaki Face Lab', extras: { notice: MODEL_NOTICE } },
    scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], accessors: [], bufferViews: [], buffers: [],
    extensionsUsed: ['KHR_materials_unlit'],
    materials: [
      { name: '写真', doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 }, extensions: { KHR_materials_unlit: {} } },
      { name: '口腔の表示用暗色', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.043735, 0.007499, 0.009134, 1], metallicFactor: 0, roughnessFactor: 1 }, extensions: { KHR_materials_unlit: {} } },
      { name: '実測スキャン', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.345, 0.665, 0.586, 1], metallicFactor: 0, roughnessFactor: 1 }, extensions: { KHR_materials_unlit: {} } },
    ], images: [], textures: [{ source: 0, sampler: 0 }], samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
    extras: { ...plainCopy({ ...model, meshes: undefined }), units: 'meters', originalUnits: model.units },
  };
  const chunks = []; let byteLength = 0;
  function bufferView(data, target) {
    const bytes = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
    const id = json.bufferViews.length;
    json.bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: bytes.length, ...(target ? { target } : {}) });
    chunks.push(bytes); byteLength += bytes.length;
    const padding = (4 - byteLength % 4) % 4;
    if (padding) { chunks.push(new Uint8Array(padding)); byteLength += padding; }
    return id;
  }
  function accessor(data, type, components, componentType, target, bounds = false) {
    const id = json.accessors.length;
    const a = { bufferView: bufferView(data, target), componentType, count: data.length / components, type };
    if (bounds) {
      a.min = Array(components).fill(Infinity); a.max = Array(components).fill(-Infinity);
      for (let i = 0; i < data.length; i++) { const k = i % components; a.min[k] = Math.min(a.min[k], data[i]); a.max[k] = Math.max(a.max[k], data[i]); }
    }
    json.accessors.push(a); return id;
  }
  for (const mesh of model.meshes) {
    validateMesh(mesh);
    const positions = Float32Array.from(mesh.positions, (n) => n / 1000);
    const attributes = {
      POSITION: accessor(positions, 'VEC3', 3, 5126, 34962, true),
      NORMAL: accessor(vertexNormals(positions, mesh.groups), 'VEC3', 3, 5126, 34962),
      TEXCOORD_0: accessor(Float32Array.from(mesh.uv), 'VEC2', 2, 5126, 34962),
    };
    const meshId = json.meshes.length;
    const extras = { displayOnly: mesh.displayOnly, ...(mesh.source ? { source: mesh.source, units: mesh.units } : {}) };
    // 実測スキャンは material 2。面の無い点群は mode 0（POINTS）で indices を持たない
    json.meshes.push({ name: mesh.name, extras, primitives: mesh.groups.map((g) => ({ attributes,
      ...(g.indices.length ? { indices: accessor(Uint32Array.from(g.indices), 'SCALAR', 1, 5125, 34963) } : {}),
      material: g.material === 'cavity' ? 1 : g.material === 'scan' ? 2 : 0, mode: g.mode === 0 ? 0 : 4 })) });
    json.scenes[0].nodes.push(json.nodes.length); json.nodes.push({ name: mesh.name, mesh: meshId });
  }
  json.images.push({ bufferView: bufferView(await textureBlob.arrayBuffer()), mimeType: textureBlob.type });
  json.buffers.push({ byteLength });
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = Math.ceil(encoded.length / 4) * 4;
  const header = new ArrayBuffer(20), headerView = new DataView(header);
  headerView.setUint32(0, 0x46546c67, true); headerView.setUint32(4, 2, true);
  headerView.setUint32(8, 12 + 8 + jsonLength + 8 + byteLength, true);
  headerView.setUint32(12, jsonLength, true); headerView.setUint32(16, 0x4e4f534a, true);
  const jsonPadding = new Uint8Array(jsonLength - encoded.length).fill(0x20);
  const binHeader = new ArrayBuffer(8), binView = new DataView(binHeader);
  binView.setUint32(0, byteLength, true); binView.setUint32(4, 0x004e4942, true);
  return new Blob([header, encoded, jsonPadding, binHeader, ...chunks], { type: 'model/gltf-binary' });
}

/** 色なしのASCII PLY。推定mm、各メッシュを順に結合し三角形番号を補正する。 */
export function createPly(model) {
  let count = 0, faceCount = 0;
  for (const mesh of model.meshes) { validateMesh(mesh); count += mesh.positions.length / 3; faceCount += mesh.groups.reduce((sum, g) => sum + g.indices.length / 3, 0); }
  const lines = ['ply', 'format ascii 1.0', 'comment Ozaki Face Lab estimated open facial surface; not a clinical 3D scan',
    'comment units estimated_mm; origin baseline MediaPipe 168; x patient-left; y superior; z anterior',
    `comment stage ${model.stage}`, `comment photo_context ${model.meshes.some((m) => m.displayOnly) ? 'included_display_only' : 'excluded'}`,
    `comment lip_closure ${model.stage === 'after' && model.lipClosure?.enabled ? 'enabled_visual_constraint' : 'not_applied'}`,
    `comment px_per_estimated_mm ${numberText(model.scale?.pxPerMm) || 'not_provided'}`,
    `comment scale_basis ${model.scale?.measuredIPD ? 'entered_IPD_' + numberText(model.scale.measuredIPD) + '_mm_depth_still_estimated' : 'assumed_iris_centers_63mm_or_outer_canthi_89mm'}`,
    ...(model.measuredScan ? [`comment measured_scan included_${model.measuredScan.exportedAs}_mm_vertices_${model.measuredScan.exportedVertices}_of_${model.measuredScan.vertexCount}${model.measuredScan.fit ? '_fit_rms_mm_' + numberText(model.measuredScan.fit.rmsMm) : ''}`] : []),
    `element vertex ${count}`, 'property float x', 'property float y', 'property float z',
    `element face ${faceCount}`, 'property list uchar uint vertex_indices', 'end_header'];
  for (const mesh of model.meshes) for (let i = 0; i < mesh.positions.length; i += 3) lines.push(Array.from(mesh.positions.slice(i, i + 3), numberText).join(' '));
  let offset = 0;
  for (const mesh of model.meshes) {
    for (const group of mesh.groups) for (let i = 0; i < group.indices.length; i += 3) lines.push(`3 ${Array.from(group.indices.slice(i, i + 3), (n) => n + offset).join(' ')}`);
    offset += mesh.positions.length / 3;
  }
  return new Blob([lines.join('\n') + '\n'], { type: 'application/ply' });
}

/** 表計算で数式として実行され得る文字列を無害化し、引用符・改行を保つ。 */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return numberText(value);
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvBlob(rows) { return new Blob(['\ufeff', rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }); }

/** 検出点の術前・補正後。F座標はY下で、GLB/PLYのY上と異なるため列名で明記する。 */
export function landmarksCsv({ face, anatomy, field, lipClosure = field?.lipClosure, stage = 'both' }) {
  lipClosure = closureOptions(lipClosure);
  if (!face || !anatomy || !finite(anatomy.mm) || anatomy.mm <= 0) throw new Error('保存する検出点がありません。');
  const rows = [['形式', 'ozaki-face-landmarks/1'], ['注意', MODEL_NOTICE],
    ['F座標', '元写真の鼻根168が原点。X患者左・Y下・Z前。単位は推定mm。'],
    ['画像座標', '元写真の左上原点、X右・Y下、px。MediaPipeのZは前が負。2D表示は写真ワープ用。モデルS座標は深度補正後でZ前が正。'],
    ['縮尺px/mm', anatomy.mm], ['閉口表示補助', lipClosure?.enabled ? 'あり（医学的予測ではない表示拘束）' : 'なし'],
    ['状態', '番号', '元写真X_px', '元写真Y_px', 'MediaPipe_Z_px', '2D表示X_px', '2D表示Y_px', 'モデルS_X_px', 'モデルS_Y下_px', 'モデルS_Z前_px', '顔座標F_X_mm', '顔座標F_Y下_mm', '顔座標F_Z前_mm', 'UV_X', 'UV_Y']];
  const stages = stage === 'both' ? ['before', 'after'] : [stage];
  if (!stages.every((s) => ['before', 'after'].includes(s))) throw new Error('保存する状態が不正です。');
  for (const s of stages) for (let i = 0; i < anatomy.S.length; i++) {
    const t = s === 'after' ? 1 : 0;
    const p = anatomy.S[i].map((n, k) => n + (field?.d3?.[i * 3 + k] || 0) * t);
    const f = anatomy.toF(p).map((n) => n / anatomy.mm);
    const original = face.points[i];
    rows.push([s === 'before' ? '術前（元写真の推定）' : 'シミュレーション後', i, original.x, original.y, original.z,
      original.x + (field?.d2?.[i * 2] || 0) * t, original.y + (field?.d2?.[i * 2 + 1] || 0) * t,
      ...p, ...f, face.norm?.[i]?.x, face.norm?.[i]?.y]);
  }
  return csvBlob(rows);
}

/** 取得できない値は空欄を維持し、0や平均値で埋めない。参照集団・出典・警告も保存する。 */
export function analysisCsv(analysis, { label = '', fieldMode = 'display', scale = null, lipClosure = null, createdAt = new Date().toISOString(), date = null } = {}) {
  lipClosure = closureOptions(lipClosure);
  const rows = [['形式', analysis.schemaVersion], ['症例名', label], ['保存日時', date || createdAt], ['注意', MODEL_NOTICE],
    ['解析対象', fieldMode === 'model' ? '閉口表示補助前の変形モデル' : fieldMode === 'scan' ? '位置合わせ済みの実測スキャン上の点（術後は顔モデルの変位を写したもの）' : '閉口表示補助を含む画面の変形モデル'],
    ['閉口表示補助', lipClosure === null ? '記録なし' : lipClosure?.enabled ? 'あり（医学的予測ではない表示拘束）' : 'なし'],
    ['縮尺px/mm', typeof scale === 'number' ? scale : scale?.pxPerMm],
    ['入力された瞳孔間距離mm', scale?.measuredIPD],
    ['縮尺の根拠', scale?.measuredIPD ? '入力された瞳孔間距離。奥行きは写真からの推定。' : '虹彩中心間63mm、取得できない場合は外眼角間89mmを仮定。実測ではありません。'],
    ['参照集団', analysis.referenceSet?.label || '未選択'], ...analysis.warnings.map((w) => ['注意', w]),
    ['項目ID', '項目', '分析法', '面', '単位', '術前推定', 'シミュレーション後', '差', '取得状態', '理由・制約', '定義', '基準点', '参照平均', '参照SD', '参照範囲下', '参照範囲上', '参照集団', '参照種類', '参照注記', '参照URL', '出典ID', '術前の平均からの差SD', '術後の平均からの差SD', '変化量SD']];
  for (const r of analysis.rows) rows.push([r.id, r.label, r.methodIds.join('; '), r.plane, r.unit, r.before, r.after, r.delta,
    r.status, r.reason, r.definition, r.landmarks.join('; '), r.reference?.mean, r.reference?.sd,
    r.reference?.range?.[0], r.reference?.range?.[1], r.reference?.population, r.reference?.kind,
    r.reference?.note, r.reference?.sourceUrl, r.sourceIds.join('; '), standardizedScore(r.before, r.reference), standardizedScore(r.after, r.reference),
    standardizedScore(r.before, r.reference) === null || standardizedScore(r.after, r.reference) === null ? null : standardizedScore(r.after, r.reference) - standardizedScore(r.before, r.reference)]);
  rows.push([], ['出典ID', '文献', 'URL']);
  for (const source of analysis.sources) rows.push([source.id, source.title, source.url]);
  return csvBlob(rows);
}

async function encodePhoto(blob, attachment = null) {
  if (!(blob instanceof Blob) || !CASE_PHOTO_TYPES.includes(blob.type)) throw new Error('写真の形式が対応していません。PNG・JPEG・WebPを使用してください。');
  return encodeBinary(blob, attachment);
}

async function encodeBinary(blob, attachment) {
  if (attachment) return { mimeType: blob.type, byteLength: blob.size, attachment: attachment(blob) };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { mimeType: blob.type, base64: encodeBase64(bytes), byteLength: bytes.length };
}

function encodeBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}

function decodeBase64(base64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64);
  const binary = atob(base64);
  // Uint8Array.from(文字列) は各バイトを一時配列に集める。書き込み先を先に確保する。
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function decodePhoto(photo, attachment) {
  if (!photo || !CASE_PHOTO_TYPES.includes(photo.mimeType)) throw new Error('症例の写真データが不正です。');
  let blob;
  if (photo.attachment != null) {
    if (!attachment) throw new Error('ZIPの中の写真です。元のZIPをバックアップから復元してください。');
    blob = await attachment(photo.attachment, photo.byteLength, MAX_CASE_BYTES);
  } else {
    if (typeof photo.base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(photo.base64)) throw new Error('症例の写真データが不正です。');
    blob = new Blob([decodeBase64(photo.base64)], { type: photo.mimeType });
  }
  if (!blob.size || blob.size > MAX_CASE_BYTES || (photo.byteLength !== undefined && photo.byteLength !== blob.size)) throw new Error('症例の写真サイズが不正です。');
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const png = bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v);
  const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
  if (!(photo.mimeType === 'image/png' && png || photo.mimeType === 'image/jpeg' && jpeg || photo.mimeType === 'image/webp' && webp)) throw new Error('症例の写真形式と内容が一致しません。');
  return blob.slice(0, blob.size, photo.mimeType);
}

/** 旧版（2026-10-21 以前）の再開用 JSON 検証が知らない比率キー。既定値のままなら書き出さない */
const NEW_RATIO_KEYS = ['zygoma_per_boneMove'];

/** 元写真・設定・解析結果・術前後の推定座標を1つのJSONにする。 */
function validateRatios(input) {
  const ratios = { ...DEFAULT_RATIOS };
  // 2026-12-05 より前の再開用 JSON は後退の比率を持たない。初期値（0.55）ではなく前進の比率で補い、保存したときの予測にする（A13）
  for (const [id, value] of Object.entries(withSetbackFallback(input ?? {}))) {
    if (!own(DEFAULT_RATIOS, id) || !isValidRatio(value)) throw new Error(`軟組織の反応比率が不正です。0〜${MAX_RATIO}の数で入力してください（0.60＝60%）。`);
    ratios[id] = value;
  }
  return ratios;
}

export async function createCaseBlob({ label = '', preset = 'none', params, depth = 100, ratios = DEFAULT_RATIOS,
  lipClosure = null, photoCanvas, originalPhotoBlob = null, profile = null, face = null, field = null, model = null,
  analysis = null, analysisOptions = null, clinical = null, capture = null }, { attachment = null } = {}) {
  // 初期値のままの調整値は書き出さない。読込側は初期値で補うため同じ状態に戻り、新しい版で増えた項目を
  // 知らない旧版のアプリ（設置済みの Windows 版など）でも、その項目を触っていなければ開ける。
  const changedParams = Object.fromEntries(Object.entries(params || {}).filter(([id, v]) => !(own(PARAMS, id) && v === PARAMS[id].def)));
  // 比率も同じ考え方: 2026-10-21 以降に増えた比率（旧版が知らないキー）は既定値のままなら書き出さない。
  // 読込側は DEFAULT_RATIOS で補う。既存 11 キーは従来どおり常に書き出す（将来既定値が変わっても値を保つ）。
  const savedRatios = Object.fromEntries(Object.entries(ratios || {}).filter(([k, v]) => !(NEW_RATIO_KEYS.includes(k) && v === DEFAULT_RATIOS[k])));
  validateRatios(savedRatios);
  const data = { format: CASE_FORMAT, version: CASE_VERSION, createdAt: new Date().toISOString(), notice: MODEL_NOTICE,
    label, preset, params: changedParams, depth, ratios: savedRatios, lipClosure: closureOptions(lipClosure), analysisOptions,
    clinical: clinical ? clinicalRecord(clinical) : null, capture: await encodeCapture(capture, attachment),
    photo: await encodePhoto(await canvasBlob(photoCanvas), attachment),
    originalPhoto: originalPhotoBlob && CASE_PHOTO_TYPES.includes(originalPhotoBlob.type) ? await encodePhoto(originalPhotoBlob, attachment) : null,
    originalPhotoNote: originalPhotoBlob && !CASE_PHOTO_TYPES.includes(originalPhotoBlob.type) ? '撮影元形式は非対応のため処理用PNGを保存。元ファイルは別途保存してください。' : null,
    profile: profile?.src ? { photo: await encodePhoto(await canvasBlob(profile.src), attachment), ...Object.fromEntries(['flip', 'scale', 'dy', 'dz', 'rot', 'opacity'].map((k) => [k, profile[k]])) } : null,
    snapshot: { face, field: field ? { d3: field.d3, d2: field.d2, dF: field.dF, autoRotDeg: field.autoRotDeg, lipClosure: field.lipClosure } : null, model, analysis },
    restoreNote: '処理用写真・平滑化済みの検出点・設定を保存。再読込時は保存した検出点を利用し、深度の再平滑化は行わない。治療計算は現在の版を使うため、版の違いにより結果が変わることがあります。',
  };
  const blob = new Blob([JSON.stringify(data, (_, v) => ArrayBuffer.isView(v) ? Array.from(v) : v, 2)], { type: 'application/json' });
  if (blob.size > MAX_CASE_BYTES) throw new Error('症例ファイルが100MBを超えています。元写真を別に保存して再試行してください。');
  return blob;
}

/** JSON/端末内保存から受け取る検出点を検証し、既知の数値だけをコピーする。 */
export function validateFaceSnapshot(face) {
  if (!face || !Array.isArray(face.points) || ![468, 478].includes(face.points.length) || !Array.isArray(face.norm) || face.norm.length !== face.points.length) throw new Error('保存された顔の検出点が不正です。');
  if (!Number.isInteger(face.width) || !Number.isInteger(face.height) || face.width < 16 || face.height < 16 || face.width > 8192 || face.height > 8192 || !finite(face.pxPerMm) || face.pxPerMm <= 0.01 || face.pxPerMm > 1000) throw new Error('保存された顔の縮尺が不正です。');
  const triplets = (points, bound) => points.map((p) => {
    if (!p || !['x', 'y', 'z'].every((k) => finite(p[k]) && Math.abs(p[k]) < bound)) throw new Error('保存された顔の座標が不正です。');
    return { x: p.x, y: p.y, z: p.z };
  });
  return { points: triplets(face.points, Math.max(face.width, face.height) * 10), norm: triplets(face.norm, 10), width: face.width, height: face.height, pxPerMm: face.pxPerMm };
}

function validateSnapshot(snapshot, face) {
  if (!snapshot) return null;
  if (typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('保存された推定データが不正です。');
  const field = snapshot.field;
  if (field) {
    const count = face?.points.length;
    const validArray = (value, length) => Array.isArray(value) && value.length === length && value.every((n) => finite(n) && Math.abs(n) < 100000);
    if (!count || !validArray(field.d3, count * 3) || !validArray(field.d2, count * 2) || !Array.isArray(field.dF) || field.dF.length !== count || !field.dF.every((v) => validArray(v, 3)) || !finite(field.autoRotDeg)) throw new Error('保存された変位データが不正です。');
    if (field.lipClosure) for (const key of ['strength', 'beforeGapMm', 'modelGapMm', 'displayGapMm', 'maxCorrectionMm']) {
      const value = field.lipClosure[key];
      if (value !== undefined && (!finite(value) || value < 0 || value > 10000)) throw new Error('保存された閉口補助のデータが不正です。');
    }
  }
  const models = snapshot.model?.meshes ? [snapshot.model] : [snapshot.model?.before, snapshot.model?.after].filter(Boolean);
  for (const model of models) {
    if (!Array.isArray(model.meshes) || model.meshes.length < 1 || model.meshes.length > 4 || !['before', 'after'].includes(model.stage)) throw new Error('保存された3Dモデルが不正です。');
    for (const mesh of model.meshes) {
      if (!Array.isArray(mesh.positions) || mesh.positions.length > 30000 || !Array.isArray(mesh.uv) || !Array.isArray(mesh.groups) || mesh.groups.length > 8) throw new Error('保存された3Dメッシュが不正です。');
      if (!mesh.groups.every((g) => Array.isArray(g.indices) && g.indices.length <= 100000)) throw new Error('保存された3D三角形が不正です。');
      validateMesh(mesh);
    }
  }
  return { ...snapshot, face };
}

/** 読み込むのは既知のデータ項目のみ。URL・HTML・コードは実行しない。 */
export async function parseCaseFile(file, { attachment = null } = {}) {
  if (file instanceof Blob && file.size > MAX_CASE_BYTES) throw new Error('症例ファイルは100MB以下にしてください。');
  const text = typeof file === 'string' ? file : await file.text();
  if (text.length > MAX_CASE_BYTES) throw new Error('症例ファイルは100MB以下にしてください。');
  let data;
  try { data = JSON.parse(text, (key, value) => {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('禁止されたキー');
    if (typeof value === 'number' && !finite(value)) throw new Error('不正な数値');
    if (Array.isArray(value) && value.length > 100000) throw new Error('大きすぎる配列');
    return value;
  }); } catch { throw new Error('JSONの症例ファイルを読み込めません。'); }
  if (data?.format !== CASE_FORMAT || data.version !== CASE_VERSION) throw new Error('対応しているFace Lab症例ファイルではありません。');
  if (!data.params || typeof data.params !== 'object' || Array.isArray(data.params)) throw new Error('症例の設定がありません。');
  const params = {};
  for (const [id, value] of Object.entries(data.params)) {
    if (!own(PARAMS, id) || !finite(value) || value < PARAMS[id].min || value > PARAMS[id].max || (PARAMS[id].type === 'toggle' && ![0, 1].includes(value))) throw new Error(`症例の調整値が不正です: ${id}`);
    params[id] = value;
  }
  if (!finite(data.depth) || data.depth < 50 || data.depth > 200) throw new Error('奥行き補正が不正です。');
  const ratios = validateRatios(data.ratios);
  const closure = closureOptions(data.lipClosure);
  const lipClosure = closure ? { enabled: closure.enabled === true, strength: finite(closure.strength) ? Math.min(1, Math.max(0, closure.strength)) : 1 } : null;
  const options = data.analysisOptions || {};
  const manualMeasurements = {};
  for (const [id, values] of Object.entries(options.manualMeasurements || {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,99}$/.test(id) || Object.keys(manualMeasurements).length >= 500 || !values || typeof values !== 'object') throw new Error('手入力の分析値が不正です。');
    const pair = {};
    for (const stage of ['before', 'after']) {
      const value = values[stage];
      if (value !== null && value !== undefined && (!finite(value) || Math.abs(value) > 10000)) throw new Error('手入力の分析値が不正です。');
      pair[stage] = value ?? null;
    }
    manualMeasurements[id] = pair;
  }
  const analysisOptions = { referenceSet: typeof options.referenceSet === 'string' ? options.referenceSet.slice(0, 100) : 'none',
    methodId: typeof options.methodId === 'string' ? options.methodId.slice(0, 100) : 'all',
    fieldMode: ['model', 'scan'].includes(options.fieldMode) ? options.fieldMode : 'display', manualMeasurements,
    caseLabel: typeof options.caseLabel === 'string' ? options.caseLabel.slice(0, 250) : '',
    measuredIPD: finite(options.measuredIPD) && options.measuredIPD >= 20 && options.measuredIPD <= 100 ? options.measuredIPD : null };
  let profile = null;
  if (data.profile) {
    profile = { photo: await decodePhoto(data.profile.photo, attachment), flip: data.profile.flip === true };
    const limits = { scale: [20, 400], dy: [-120, 120], dz: [-120, 120], rot: [-30, 30], opacity: [0, 100] };
    for (const [key, [min, max]] of Object.entries(limits)) {
      if (!finite(data.profile[key]) || data.profile[key] < min || data.profile[key] > max) throw new Error('側貌合わせの設定が不正です。');
      profile[key] = data.profile[key];
    }
  }
  const faceSnapshot = data.snapshot?.face ? validateFaceSnapshot(data.snapshot.face) : null;
  if (faceSnapshot && faceSnapshot.points.length <= 473 && analysisOptions.measuredIPD != null) {
    throw new Error('瞳孔の検出点がないため、記録された瞳孔間距離では再開できません。');
  }
  const snapshot = validateSnapshot(data.snapshot, faceSnapshot);
  return { label: typeof data.label === 'string' ? data.label.slice(0, 250) : '', preset: typeof data.preset === 'string' ? data.preset.slice(0, 100) : 'none',
    params, depth: data.depth, ratios, lipClosure, analysisOptions, photo: await decodePhoto(data.photo, attachment),
    originalPhotoBlob: data.originalPhoto ? await decodePhoto(data.originalPhoto, attachment) : null, profile,
    clinical: clinicalRecord(data.clinical || {}), capture: await decodeCapture(data.capture, attachment),
    faceSnapshot, snapshot, restoredFrom: { format: CASE_FORMAT, version: CASE_VERSION, createdAt: data.createdAt } };
}

async function encodeCapture(capture, attachment) {
  if (!capture) return null;
  const c = validateCapture(capture), photos = {};
  for (const [key, blob] of Object.entries(c.photos)) photos[key] = await encodePhoto(blob, attachment);
  const originalPhotos = {};
  for (const [key, blob] of Object.entries(c.originalPhotos || {})) originalPhotos[key] = await encodeBinary(blob, attachment);
  let scan = null;
  if (c.scan && attachment) {
    const { blob, name, source, unit, fit } = c.scan;
    scan = { name, source, unit, fit, byteLength: blob.size, attachment: attachment(blob) };
  } else if (c.scan) {
    const bytes = new Uint8Array(await c.scan.blob.arrayBuffer());
    // fit（ozaki-scan-fit/1）は顔モデルへの位置合わせ。旧版のアプリは知らないキーとして無視する
    scan={name:c.scan.name,source:c.scan.source,unit:c.scan.unit,base64:encodeBase64(bytes),byteLength:bytes.length,fit:c.scan.fit?plainCopy(c.scan.fit):null};
  }
  return { photos, originalPhotos, trace:c.trace, scan, depthFusion:c.depthFusion?plainCopy(c.depthFusion):null,
    camera:c.camera, sideColor:c.sideColor, sideViews:c.sideViews };
}
async function decodeCapture(input, attachment) {
  if (!input) return validateCapture();
  const photos={}; for(const key of Object.keys(CAPTURE_SLOTS)) if(input.photos?.[key]) photos[key]=await decodePhoto(input.photos[key], attachment);
  const originalPhotos = {}, limit = MAX_CAPTURE_FILE_BYTES;
  for (const key of Object.keys(photos)) {
    const raw = input.originalPhotos?.[key];
    if (!raw) continue;
    if (!Number.isSafeInteger(raw.byteLength) || raw.byteLength < 1 || raw.byteLength > limit) throw new Error('追加写真の原本サイズが不正です。');
    const mime = typeof raw.mimeType === 'string' && /^image\/[a-z0-9.+-]+$/.test(raw.mimeType) ? raw.mimeType : '';
    let blob;
    if (raw.attachment != null && attachment) blob = await attachment(raw.attachment, raw.byteLength, limit);
    else {
      if (typeof raw.base64 !== 'string' || raw.base64.length !== Math.ceil(raw.byteLength / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw.base64)) {
        throw new Error('追加写真の原本データが不正です。');
      }
      blob = new Blob([decodeBase64(raw.base64)]);
    }
    if (blob.size !== raw.byteLength) throw new Error('追加写真の原本サイズが不正です。');
    originalPhotos[key] = blob.slice(0, blob.size, mime);
  }
  let scan=null;
  if(input.scan) {
    const s=input.scan;
    let blob;
    if (s.attachment != null && attachment) blob = await attachment(s.attachment, s.byteLength, limit);
    else {
      if(typeof s.base64!=='string'||s.base64.length>56*1024*1024||!/^[A-Za-z0-9+/]*={0,2}$/.test(s.base64)) throw new Error('スキャンの保存形式が不正です。');
      blob = new Blob([decodeBase64(s.base64)], { type:'application/octet-stream' });
    }
    if (blob.size !== s.byteLength || blob.size > limit) throw new Error('スキャンのサイズが不正です。');
    parseScan(await blob.arrayBuffer(), typeof s.name === 'string' ? s.name : '');
    scan={blob,name:s.name,source:s.source,unit:s.unit,fit:s.fit??null};
  }
  return validateCapture({photos,originalPhotos,trace:input.trace,scan,depthFusion:input.depthFusion??null,
    camera:input.camera,sideColor:input.sideColor,sideViews:input.sideViews});
}
