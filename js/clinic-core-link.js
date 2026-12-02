/**
 * clinic-core-link.js — Clinic Core へ症例を渡すためのローカル連携契約（ファイル渡し・外部送信なし）。
 *
 * ■ 位置づけ
 *  - Face Studio の症例（IndexedDB ozaki-sim-cases の cases store、getCase が返す完全レコード）を
 *    Clinic Core 側の受け皿に合わせた「写真なしの 1 件」へ変換する。
 *  - Clinic Core 本体への組み込みは未実装（参考実装 tools/clinic-core-import.mjs あり、ファイル渡し）。
 *    現時点では JSON / CSV をファイルとして保存し、手渡しする。自動接続・API 呼び出し・外部送信は行わない。
 *    取込側の契約は docs/codex-handoff/facial-simulator/CLINIC_CORE_IMPORT.md（bundle の delivery は常に 'file'。取込側は必須として検査する）。
 *  - 既存の台帳出力 `ozaki-clinic-core-transfer/1`（行 `ozaki-case-index/1`）は別物として残す。
 *
 * ■ Clinic Core 側（2026-10-03 控え）との対応
 *  - patients.case_no（空欄可）            ← case_no（症例番号 AB-123。治療開始前は '' のまま）
 *  - patient_ext_refs(source_system, external_id)
 *                                           ← patient_ext_refs: ooc-face-studio の caseUid と、院内番号があれば od-works の chart_no
 *  - patient_images（idempotency_key 必須）  ← images は常に空配列。写真・Blob・base64 は絶対に含めない。
 *                                              レコード自体の idempotency_key は `ooc-face-studio:<caseUid>:<savedAt>`（同じ症例の再保存は別キー）。
 *  - analysis_records{item,value,normal_value,sd_value,unit,exam_date}
 *                                           ← analysis_records: 術前後が有限の分析行だけ。value=術後案、baseline=術前、normal_value/sd_value=原著の平均/SD。
 *                                              kind:'simulation' を付け、実測セファロ値と区別する（status は推定 'estimated' か手入力 'manual'）。
 *  - case_category マスター（叢生・上顎前突・…・Angle Class）
 *                                           ← categories は Face Studio 側の分類名（上下顎前突・下顎後退・顔面非対称など）をそのまま渡す。
 *                                              Clinic Core のマスターへの対応付けは受け取り側で行う（未確定）。
 *  他アプリと同じく形式名は `ooc-<名前>/<版>`。
 */
import { CATEGORIES, CLINICS, anb, csvText, normalizeCaseNo, normalizeChartNo } from './studio-data.js';
import { PARAMS } from './simulation.js';

export const TRANSFER_SCHEMA = 'ooc-face-studio-transfer/1';
export const SOURCE_SYSTEM = 'ooc-face-studio';
/** 院内番号を発番している外部システム名（patient_ext_refs.source_system）。 */
export const CHART_SOURCE_SYSTEM = 'od-works';

const str = (v, max = 2000) => typeof v === 'string' ? v.slice(0, max) : '';
const num = v => Number.isFinite(v) ? v : null;
/** 端末のローカル日付 YYYY-MM-DD（UTC に変換すると日本では前日になることがあるため）。 */
const localDate = ms => { const d = new Date(ms); const z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };

/** 初期値と異なるパラメータだけを残す。未知の id は 0 以外を残す（将来の版で追加された項目も落とさない）。 */
function changedParams(params) {
  const out = {};
  for (const [id, v] of Object.entries(params || {})) {
    if (!Number.isFinite(v)) continue;
    const def = PARAMS[id]?.def ?? 0;
    if (Math.abs(v - def) > 1e-9) out[id] = v;
  }
  return out;
}

/** 分析行のうち術前・術後が共に有限の行だけを Clinic Core の analysis_records 形式にする。 */
function analysisRecords(analysis, examDate) {
  const rows = Array.isArray(analysis?.rows) ? analysis.rows : [];
  return rows.filter(r => r && typeof r === 'object' && Number.isFinite(r.before) && Number.isFinite(r.after)).map(r => ({
    item: str(r.id, 100), label: str(r.label, 200), value: r.after, baseline: r.before,
    delta: Number.isFinite(r.delta) ? r.delta : r.after - r.before, unit: str(r.unit, 20),
    normal_value: num(r.reference?.mean), sd_value: num(r.reference?.sd), population: str(r.reference?.population, 300),
    exam_date: examDate, kind: 'simulation', status: str(r.status, 20) || 'estimated',
  }));
}

/**
 * getCase が返す完全レコード（写真 Blob・サムネイル data URL を含む）→ Clinic Core 向けの 1 件。
 * 新しいオブジェクトに原始値だけを写し、Blob・data URL・顔の点列は一切コピーしない。
 */
export function transferRecord(full = {}) {
  const c = full.clinical || {};
  const savedAt = Number.isFinite(full.savedAt) ? full.savedAt : null;
  // 旧版（ozaki-clinical-record 以前）の保存には caseUid が無いので、端末内の連番で代用する。
  const caseUid = str(c.caseUid, 100) || `local-${full.id ?? 'unknown'}`;
  const chartNo = normalizeChartNo(c.chartNo).value;
  const captured = Date.parse(full.capture?.camera?.takenAt);
  const examDate = Number.isFinite(captured) ? localDate(captured) : '';
  return {
    source_system: SOURCE_SYSTEM, external_id: caseUid,
    // 8〜120 字に収める（caseUid は最大 100 字まで許しているため先頭 80 字で切る。通常の UUID は 36 字）
    idempotency_key: full.saveUid ? `${SOURCE_SYSTEM}:${full.saveUid}` : `${SOURCE_SYSTEM}:${caseUid.slice(0, 80)}:${savedAt ?? full.id ?? 0}`,
    occurred_at: savedAt === null ? '' : new Date(savedAt).toISOString(),
    case_no: normalizeCaseNo(c.caseNo).value, chart_no: chartNo, clinic: Object.hasOwn(CLINICS, c.clinic) ? c.clinic : '',
    patient_id: str(c.patientId, 80), label: str(full.label, 200),
    patient_ext_refs: [{ source_system: SOURCE_SYSTEM, external_id: caseUid }, ...(chartNo ? [{ source_system: CHART_SOURCE_SYSTEM, external_id: chartNo }] : [])],
    categories: Array.isArray(c.categories) ? c.categories.filter(x => CATEGORIES.includes(x)) : [],
    skeletal_class: ['I', 'II', 'III'].includes(c.skeletalClass) ? c.skeletalClass : 'unknown',
    status: c.status === 'confirmed' ? 'confirmed' : 'draft', reviewer: str(c.reviewer, 80), evidence: str(c.evidence, 500), notes: str(c.notes, 2000),
    reviewed_at: str(c.reviewedAt, 40), sna: num(c.sna), snb: num(c.snb), anb: anb(c), wits: num(c.wits),
    simulation: {
      preset: str(full.preset, 40) || 'none', params: changedParams(full.params),
      response_ratios: Object.fromEntries(Object.entries(full.ratios || {}).filter(([, v]) => Number.isFinite(v))),
      depth_percent: num(full.depth), lip_closure: !!full.lipClosure,
    },
    analysis_records: analysisRecords(full.analysis, examDate),
    images: [],
  };
}

const isBinary = v => (typeof Blob !== 'undefined' && v instanceof Blob) || v instanceof ArrayBuffer || ArrayBuffer.isView(v);
/** 連携出力に写真が紛れ込んでいないことを保証する。base64 / data:image の文字列、Blob・バイナリを見つけたら例外。 */
export function assertNoImages(bundle) {
  const seen = new Set();
  const walk = v => {
    if (v === null || typeof v !== 'object' || seen.has(v)) return;
    if (isBinary(v)) throw new Error('連携出力に写真・バイナリが含まれています。出力を中止しました。');
    seen.add(v);
    for (const child of Array.isArray(v) ? v : Object.values(v)) walk(child);
  };
  walk(bundle);
  const json = JSON.stringify(bundle) ?? '';
  if (/base64|data:image/i.test(json)) throw new Error('連携出力に画像データ（base64）が含まれています。出力を中止しました。');
  return true;
}

/**
 * 複数の完全レコード → 連携用バンドル。clinic を省略した場合、全件が同じ医院なら
 * その医院、混在または未設定なら ''（各レコードの clinic を参照する）。
 */
export function transferBundle(records, { clinic = '' } = {}) {
  const list = (Array.isArray(records) ? records : []).map(transferRecord);
  const clinics = new Set(list.map(r => r.clinic).filter(Boolean));
  const bundle = {
    schema: TRANSFER_SCHEMA, created_at: new Date().toISOString(), source_system: SOURCE_SYSTEM, scope: 'cases-without-images',
    clinic: Object.hasOwn(CLINICS, clinic) ? clinic : (clinics.size === 1 ? [...clinics][0] : ''),
    // 2026-10-21 院長決定: 写真の原本は Clinic Core ではなく患者資料保管庫（ooc-vault、kind=photo_face）に置き、
    // 受け渡しは JSON ファイルの手渡し（自動取込は Clinic Core 側の実装後）。受け取り側はこの宣言を見て写真を要求しない。
    images_custody: { system: 'patient-vault', kind: 'photo_face', note: '写真の原本は患者資料保管庫に保管。この連携 JSON には写真を含めない。' },
    delivery: 'file',
    records: list,
  };
  assertNoImages(bundle);
  return bundle;
}

const CSV_METRICS = ['elineUpper', 'elineLower', 'convexity'];
const isTransferred = r => r && r.source_system === SOURCE_SYSTEM && typeof r.idempotency_key === 'string';
/** 1 症例 1 行の CSV。完全レコードでも transferRecord 済みの行でも受け付ける。引用規則は台帳 CSV と同じ。 */
export function transferCsv(records) {
  const rows = (Array.isArray(records) ? records : []).map(r => isTransferred(r) ? r : transferRecord(r)).map(r => {
    const row = { caseUid: r.external_id, case_no: r.case_no, chart_no: r.chart_no, clinic: r.clinic, patient_id: r.patient_id, label: r.label,
      saved_at: r.occurred_at, categories: r.categories, skeletal_class: r.skeletal_class, status: r.status };
    for (const id of CSV_METRICS) {
      const a = r.analysis_records.find(x => x.item === id);
      row[`${id}_before`] = a ? a.baseline : null; row[`${id}_after`] = a ? a.value : null; row[`${id}_delta`] = a ? a.delta : null;
    }
    return row;
  });
  const keys = ['caseUid', 'case_no', 'chart_no', 'clinic', 'patient_id', 'label', 'saved_at', 'categories', 'skeletal_class', 'status',
    ...CSV_METRICS.flatMap(id => [`${id}_before`, `${id}_after`, `${id}_delta`])];
  return csvText(keys, rows);
}
