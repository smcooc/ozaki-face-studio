import { faceSnapshotForSave } from './studio-data.js';
// 分析・印刷・保存の画面。患者データはメモリと端末内ファイルだけで扱う。
import { analyzeFace, ANALYSIS_METHODS, REFERENCE_SETS, ANALYSIS_SOURCES } from './analysis.js';
import { buildExportModel, createGlb, createPly, landmarksCsv, createCaseBlob, canvasBlob, analysisCsv, labelPredictionImage } from './exports.js';
import { standardizedRows, standardTableHtml, polygonSvg, profilogramSvg, chartReportHtml, SD_NOTICE, PROFILE_NOTICE, SCAN_PROFILE_NOTICE, profileNotice } from './analysis-charts.js';
import { snapLandmarks, transferDisplacement, modelFrameFromF, fFromModelFrame, fitAtScale } from './scan-fit.js';

export const DEFAULT_ANALYSIS_OPTIONS = {
  methodId: 'all', referenceSet: 'none', fieldMode: 'display', measuredIPD: null, manualMeasurements: {},
};
// 「実測スキャン上の点」: 顔モデルの各点をスキャン表面の最近傍点（SCAN_SNAP_MM 以内）へ置き換え、術後は顔モデルの変位を近傍の重みで写す
const SCAN_SNAP_MM = 3, SCAN_TRANSFER_MM = 25, SCAN_POINT_COUNT = 468;
const SCAN_MISSING_REASON = 'スキャン上に対応点なし（顔モデルの点から3mm以内にスキャン表面がありません）。';
// 実測スキャン上の点で分析したときの警告の先頭・レポートの注記（単一写真の推定とは書かない。2026-10-22 レビュー）
const SCAN_GEOMETRY_NOTICE = '位置合わせした実測3Dスキャン上の点（顔モデルの各点から3mm以内の表面点）による参考分析です。術後欄はスキャン上の点に顔モデルの変位を写した推定で、点の選び方も写真由来の顔モデルに依存します。セファロ・診断値ではありません。';
const SCAN_REPORT_NOTE = '位置合わせした実測3Dスキャン上の点による参考分析です。術後欄はスキャン上の点に顔モデル（単一写真からの推定）の変位を写したシミュレーションであり、セファロとは異なり、実際の治療結果を保証しません。';
const SCAN_KNOWN_UNITS = ['mm', 'm', 'cm'];
const SCAN_REFIT_MESSAGE = '縮尺が変わったため合わせ直してください（位置合わせの後に瞳孔間距離のmm換算が変わったため、写真上の位置に合わせて換算しています）';
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const list = value => Array.isArray(value) ? value : Object.values(value || {});
const numeric = value => Number.isFinite(value) ? value.toFixed(2) : '—';
const signed = value => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}` : '—';
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const safeUrl = value => /^https:\/\//.test(String(value)) ? value : '#';

export function createAnalysisUI({ getState, getViewer, saveFile, changeOptions, importCase, renderPhoto }) {
  const methods = list(ANALYSIS_METHODS), references = list(REFERENCE_SETS), sources = list(ANALYSIS_SOURCES);
  let lastReport = null;
  let reportPhoto = null;
  let printFace = null;
  function clearPrint() {
    printFace = null;
    const report = $('print-report');
    report.hidden = true;
    report.replaceChildren();
  }
  window.addEventListener('beforeprint', () => {
    if (!printFace || printFace !== getState().face) clearPrint();
  });
  window.addEventListener('afterprint', () => {
    const reopen = printFace && printFace === getState().face;
    clearPrint();
    if (reopen && !$('analysis-dialog').open) $('analysis-dialog').showModal();
  });
  const displayFilter = { query: '', mode: 'all' };
  let clearingManualId = null;
  let chartView = 'standard';
  const planeText = plane => plane === 'frontal' ? '正貌 正面' : plane === 'profile' ? '側貌 側面 横顔' : '立体 三次元 3D モデル';
  const searchText = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('ja-JP');

  // 検索欄はレポートの再描画対象から外し、入力途中のフォーカス・文字変換を保つ。
  function ensureSearchControls() {
    if ($('analysis-search-tools')) return;
    const box = document.createElement('div');
    box.id = 'analysis-search-tools'; box.className = 'analysis-search-tools';
    box.setAttribute('role', 'search'); box.setAttribute('aria-label', '分析項目の画面表示を絞り込む');
    box.innerHTML = `<div class="analysis-search-controls"><label class="field"><span>項目を探す</span><input id="analysis-search" type="search" placeholder="例：上唇、Eライン、正貌" autocomplete="off" aria-controls="analysis-report" aria-describedby="analysis-search-scope"></label><label class="field"><span>表示する項目</span><select id="analysis-display-filter" aria-controls="analysis-report" aria-describedby="analysis-search-value-note"><option value="all">すべて</option><option value="values">値あり</option><option value="missing">追加計測</option></select></label><button id="analysis-search-reset" type="button" class="btn">絞り込み解除</button></div><p id="analysis-search-count" class="hint analysis-search-count" role="status" aria-live="polite" aria-atomic="true"></p><p id="analysis-search-value-note" class="hint">値あり：術前・術後の両方に値があります。追加計測：どちらかが未取得です。</p><p id="analysis-search-scope" class="hint">絞り込みは画面表示だけ。保存・印刷は選択した分析法の全項目です。</p>`;
    $('analysis-report').before(box);
    $('analysis-search').addEventListener('input', () => {
      displayFilter.query = $('analysis-search').value;
      applyDisplayFilter();
    });
    $('analysis-display-filter').addEventListener('change', () => {
      displayFilter.mode = $('analysis-display-filter').value;
      applyDisplayFilter();
    });
    $('analysis-search-reset').addEventListener('click', () => {
      displayFilter.query = ''; displayFilter.mode = 'all';
      $('analysis-search').value = ''; $('analysis-display-filter').value = 'all';
      applyDisplayFilter();
      $('analysis-search').focus({ preventScroll: true });
    });
  }

  function applyDisplayFilter() {
    if (!lastReport) return;
    const terms = searchText(displayFilter.query).trim().split(/\s+/u).filter(Boolean);
    const rows = new Map(lastReport.rows.map(row => [row.id, row]));
    let visible = 0;
    for (const element of $('analysis-report').querySelectorAll('tr[data-metric]')) {
      const row = rows.get(element.dataset.metric);
      if (!row) { element.hidden = true; continue; }
      const complete = Number.isFinite(row.before) && Number.isFinite(row.after);
      const matchesValue = displayFilter.mode === 'values' ? complete : displayFilter.mode === 'missing' ? !complete : true;
      const text = searchText([row.label, row.definition, row.id, row.plane, planeText(row.plane)].join(' '));
      element.hidden = !(matchesValue && terms.every(term => text.includes(term)));
      if (!element.hidden) visible++;
    }
    $('analysis-search-count').textContent = `${visible} / ${lastReport.rows.length}行を表示（選択した分析法の中で絞り込み）`;
    $('analysis-search-empty').hidden = visible !== 0;
  }

  function rememberReportInputs() {
    const active = document.activeElement;
    const row = active?.closest?.('#analysis-report tr[data-metric]');
    let focus = null;
    if (row) {
      const target = active.matches('input[data-value]') ? `input[data-value="${active.dataset.value === 'after' ? 'after' : 'before'}"]`
        : active.matches('summary') ? 'summary' : active.matches('[data-manual-save]') ? '[data-manual-save]'
          : active.matches('[data-manual-clear]') ? '[data-manual-clear]' : null;
      if (target) focus = { id: row.dataset.metric, target };
    }
    return {
      focus,
      rows: [...$('analysis-report').querySelectorAll('tr[data-metric]')].map(element => ({
        id: element.dataset.metric, open: Boolean(element.querySelector('details')?.open),
        drafts: [...element.querySelectorAll('input[data-value]')].filter(input => input.value !== input.defaultValue).map(input => ({ name: input.dataset.value, value: input.value })),
      })),
    };
  }

  function restoreReportInputs(remembered) {
    const elements = new Map([...$('analysis-report').querySelectorAll('tr[data-metric]')].map(row => [row.dataset.metric, row]));
    for (const previous of remembered.rows) {
      const element = elements.get(previous.id);
      if (!element) continue;
      const details = element.querySelector('details');
      if (details) details.open = previous.open;
      if (previous.id !== clearingManualId) for (const draft of previous.drafts) {
        const input = [...element.querySelectorAll('input[data-value]')].find(i => i.dataset.value === draft.name);
        if (input) input.value = draft.value;
      }
    }
    applyDisplayFilter();
    if (remembered.focus) {
      const element = elements.get(remembered.focus.id);
      const target = element && !element.hidden ? element.querySelector(remembered.focus.target) : $('analysis-search');
      target?.focus({ preventScroll: true });
    }
  }

  /**
   * 位置合わせ済みの実測スキャン上の点。術前は顔モデルの各点をスキャン表面の最近傍点へ置き換え、
   * 術後は同じ点に顔モデルの変位（表示中の場 dF）を近傍の重みで写す。スキャンが主画面に重なっていなければ null。
   */
  function scanInputs(s) {
    const viewer = getViewer?.(), overlay = viewer?.scanOverlay, stored = s.capture?.scan?.fit, A = s.anatomy;
    if (!overlay?.modelMm || !stored || !A || !s.field?.dF) return null;
    const mm = A.mm, count = Math.min(A.F.length, SCAN_POINT_COUNT);
    // 位置合わせ後に瞳孔間距離の換算（A.mm）が変わったら、写真 px 上の一致を保つ換算済みの fit を使う（k = fitPxPerMm / A.mm）。
    // overlay.modelMm は capture-ui がその時の A.mm（overlay.pxPerMm）で換算したもの。作り直しが済んでいなければ px 上の位置を保って今の mm へ直す。
    // fitPxPerMm の無い旧版の fit は従来どおり換算しない。
    const { fit, k, rescaled } = fitAtScale(stored, mm);
    const behind = Number.isFinite(stored.fitPxPerMm) && Number.isFinite(overlay.pxPerMm) && overlay.pxPerMm > 0 ? overlay.pxPerMm / mm : 1;
    const scanM = Math.abs(behind - 1) > 1e-9 ? overlay.modelMm.map(v => v * behind) : overlay.modelMm;
    const modelM = modelFrameFromF(A.F.slice(0, count), mm);
    const snap = snapLandmarks(modelM, scanM, { maxDistMm: SCAN_SNAP_MM });
    const dispM = transferDisplacement(snap.positions, modelM, modelFrameFromF(s.field.dF.slice(0, count), mm), { k: 6, radiusMm: SCAN_TRANSFER_MM });
    const at = (arr, i) => fFromModelFrame([arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]], mm);
    const F = A.F.map((_, i) => (i < count && snap.matched[i] ? at(snap.positions, i) : null));
    const dF = A.F.map((_, i) => (i < count && snap.matched[i] ? at(dispM, i) : null));
    const matched = snap.matched.reduce((n, v) => n + v, 0);
    const refit = rescaled && SCAN_KNOWN_UNITS.includes(s.capture.scan.unit);
    return { A: { ...A, F }, dF, fit, stored, k, rescaled, refit, matched, unmatched: count - matched };
  }

  function getReport({ all = false } = {}) {
    const s = getState();
    if (!s.anatomy || !s.field) return null;
    const options = s.analysisOptions;
    let fieldMode = options.fieldMode, scan = null, scanFallback = null;
    if (fieldMode === 'scan') {
      scan = scanInputs(s);
      if (!scan) { fieldMode = 'display'; scanFallback = '位置合わせ済みの実測スキャンが主画面に重なっていないため、表示中の形状を分析しました。'; }
    }
    const field = fieldMode === 'model' ? s.rawField : s.field;
    const report = analyzeFace(scan ? scan.A : s.anatomy, scan ? scan.dF : field.dF, {
      ...options, methodIds: all || options.methodId === 'all' ? null : [options.methodId],
      scaleBasis: options.measuredIPD == null ? 'estimated' : 'measured-ipd',
      lipClosure: fieldMode !== 'model' && s.lipClosure,
      missingPointReason: scan ? SCAN_MISSING_REASON : undefined,
      geometryNotice: scan ? SCAN_GEOMETRY_NOTICE : undefined,
    });
    if (scan?.refit) report.warnings.splice(1, 0, `${SCAN_REFIT_MESSAGE}。`);
    report.rows = standardizedRows(report);
    report.visualization = { standardization: '(value - reference.mean) / reference.sd', sdNotice: SD_NOTICE, profileNotice: scan ? SCAN_PROFILE_NOTICE : PROFILE_NOTICE };
    report.metadata = {
      createdAt: new Date().toISOString(), label: s.caseLabel || '',
      treatment: { ...s.params }, responseRatios: { ...s.ratios }, depthPercent: s.depth,
      scale: { pxPerMm: s.anatomy.mm, measuredIPD: options.measuredIPD, estimated: options.measuredIPD == null },
      analysisOptions: structuredClone(options),
      geometry: scan ? 'measured-scan' : '単一写真から推定した開いた顔表面。実測3Dスキャンではありません。',
      after: scan ? '術後シミュレーション（スキャン表面の点に顔モデルの変位を写したもの。実際の術後ではありません）' : '術後シミュレーション（実際の術後ではありません）',
      fieldMode, requestedFieldMode: options.fieldMode, scanFallback,
      scanFit: scan ? { rmsMm: scan.fit.rmsMm, landmarkRmsMm: scan.fit.landmarkRmsMm ?? null, unitAssumed: scan.fit.unitAssumed, usedVertices: scan.fit.usedVertices ?? null,
        matchedLandmarks: scan.matched, unmatchedLandmarks: scan.unmatched, snapMaxDistMm: SCAN_SNAP_MM, transferRadiusMm: SCAN_TRANSFER_MM,
        // 位置合わせ時の px/mm と今の換算比（k≠1 なら s・t を k 倍して写真 px 上の位置を保った）。単位既知で縮尺が変わったら合わせ直しを勧める
        fitPxPerMm: scan.stored.fitPxPerMm ?? null, scaleFactor: scan.k, rescaled: scan.rescaled, refitRecommended: scan.refit, warning: scan.stored.warning ?? null } : null,
      lipClosure: fieldMode === 'model' ? { ...s.field.lipClosure, enabled: false, applied: false } : s.field.lipClosure,
      displayLipClosure: s.field.lipClosure,
      limitation: '医療機器ではなく説明補助用。計測点・頭位・スケール・奥行きの誤差を含みます。',
    };
    return report;
  }

  function referenceText(ref) {
    if (!ref) return getState().analysisOptions.referenceSet === 'none' ? '参照集団を選択' : 'この集団では未収録';
    const values = Number.isFinite(ref.mean) ? `${numeric(ref.mean)}${Number.isFinite(ref.sd) ? ` ± ${numeric(ref.sd)}` : ''}`
      : Array.isArray(ref.range) ? ref.range.map(numeric).join('〜') : '未収録';
    const kind = ['mean', 'study'].includes(ref.kind) ? '原著の平均 ± SD' : (ref.kind || '参考値');
    return `${esc(values)}<small>${esc(kind)}${ref.population ? ' · ' + esc(ref.population) : ''}</small>`;
  }

  function tableHtml(report, interactive) {
    const s = getState();
    return `<table class="analysis-table"><thead><tr><th scope="col">分析項目・定義</th><th scope="col">術前</th><th scope="col">術後<br>シミュレーション</th><th scope="col">変化量</th><th scope="col">参考値・平均 ± SD</th><th scope="col">計測条件</th></tr></thead><tbody>${report.rows.map(row => {
      const manual = s.analysisOptions.manualMeasurements?.[row.id] || {};
      const manualInputs = row.manualAllowed === false ? '<p>この行は未収録の項目群を示します。単一の数値は登録できません。</p>' : `<div class="manual-fields" data-manual-id="${esc(row.id)}"><label>術前 <input aria-label="${esc(row.label)} 術前の手入力値" type="number" step="any" data-value="before" value="${esc(manual.before ?? '')}" inputmode="decimal"></label><label>術後 <input aria-label="${esc(row.label)} 術後の手入力値" type="number" step="any" data-value="after" value="${esc(manual.after ?? '')}" inputmode="decimal"></label><button type="button" data-manual-save>登録</button><button type="button" data-manual-clear>解除</button></div><p>手入力値は画像の自動計測と区別して保存します。画像や形状は変わりません。</p>`;
      const details = interactive ? `<details class="analysis-detail"><summary>定義${row.manualAllowed === false ? '' : '・手入力'}</summary><p>${esc(row.definition)}</p><p>${esc((row.landmarks || []).join?.('・') || row.landmarks || '')}</p><p>${esc(row.reason || '')}</p>${manualInputs}</details>` : `<small>${esc(row.definition)}</small>`;
      const status = row.status === 'manual' ? '手入力' : Number.isFinite(row.before) && Number.isFinite(row.after) ? (report.metadata?.fieldMode === 'scan' ? 'スキャン上の参考推定' : '写真由来の参考推定') : '追加計測が必要';
      return `<tr data-metric="${esc(row.id)}"><td><strong>${esc(row.label)}</strong><small>${esc(row.unit)} · ${esc(row.plane === 'frontal' ? '正貌' : row.plane === 'profile' ? '側貌' : row.plane)}</small>${details}</td><td class="number">${numeric(row.before)}</td><td class="number">${numeric(row.after)}</td><td class="number">${signed(row.delta)}</td><td>${referenceText(row.reference)}</td><td>${status}<small>${esc(row.reason || '')}</small><small>${esc((row.sourceIds || []).join(', '))}</small></td></tr>`;
    }).join('')}</tbody></table>`;
  }

  function conditionText(report = lastReport) {
    const s = getState(), o = s.analysisOptions, scan = report?.metadata?.scanFit;
    const target = o.fieldMode === 'model' ? '口唇補助前のモデルを分析'
      : o.fieldMode === 'scan' ? (scan ? `位置合わせ済みの実測スキャン上の点を分析（残差 ${scan.rmsMm.toFixed(2)} mm、対応点 ${scan.matchedLandmarks}/${scan.matchedLandmarks + scan.unmatchedLandmarks}。術後はスキャン表面の点に顔モデルの変位を写した推定）${scan.refitRecommended ? `。${SCAN_REFIT_MESSAGE}` : ''}` : '位置合わせ済みのスキャンが主画面に無いため、表示中の形状を分析')
        : `表示中の形状を分析（口唇閉鎖補助${s.lipClosure ? 'あり' : 'なし'}）`;
    return `${o.measuredIPD == null ? '長さは瞳孔間距離63mm等による推定スケール' : `実測瞳孔間距離 ${o.measuredIPD}mm で換算`}。奥行き補正 ${s.depth}%。${target}。平均値は出典の測定方法・対象集団が異なり、診断の合否を示しません。${Object.keys(o.manualMeasurements || {}).length ? '手入力値は固定値です。顎の調整を変えても自動更新されません。' : ''}${s.field.lipClosure?.limited ? '極端な操作のため口唇補助の上限に達しています。閉鎖が不完全な部分があります。' : ''}`;
  }

  function sourceHtml() {
    return sources.map(source => `<p class="analysis-source-item"><strong>${esc(source.id)}</strong> <a href="${esc(safeUrl(source.url))}" target="_blank" rel="noopener noreferrer">${esc(source.title || source.citation || source.id)}</a>${source.citation ? `<br>${esc(source.citation)}` : ''}</p>`).join('');
  }

  function showChartView() {
    for (const view of ['standard', 'polygon', 'profile']) $('analysis-' + view).hidden = chartView !== view;
    document.querySelectorAll('[data-analysis-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.analysisView === chartView)));
    $('analysis-chart-save').hidden = chartView === 'standard';
    $('analysis-chart-note').textContent = chartView === 'profile' ? profileNotice(lastReport) : SD_NOTICE;
  }

  function renderCharts() {
    if (!lastReport) return;
    const references = lastReport.rows.filter(row => Number.isFinite(row.reference?.mean) && Number.isFinite(row.reference?.sd) && row.reference.sd > 0);
    const paired = references.filter(row => row.standardized.before !== null && row.standardized.after !== null);
    $('analysis-chart-summary').textContent = `${lastReport.referenceSet.label}：対応する平均・SD ${references.length}項目 / 術前後をSD比較できる項目 ${paired.length}。${lastReport.metadata?.fieldMode === 'scan' ? 'スキャン上の推定値' : '写真の推定値'}と原著の計測法・集団の違いがあります。`;
    $('analysis-standard-table').innerHTML = standardTableHtml(lastReport, { includeMissing: $('analysis-standard-missing').checked });
    $('analysis-polygon').innerHTML = polygonSvg(lastReport, { compact: $('analysis-visuals').clientWidth < 600 });
    $('analysis-profile').innerHTML = profilogramSvg(lastReport);
    showChartView();
  }

  function render() {
    ensureSearchControls();
    const currentPhoto = getState().photoCanvas;
    // 別の症例を開いた場合は前の症例の未登録入力を持ち越さない。
    const remembered = reportPhoto === currentPhoto ? rememberReportInputs() : { focus: null, rows: [] };
    reportPhoto = currentPhoto;
    lastReport = getReport();
    if (!lastReport) return;
    renderCharts();
    const available = lastReport.rows.filter(r => Number.isFinite(r.before) && Number.isFinite(r.after)).length;
    $('analysis-report').innerHTML = `<p class="analysis-count">選択した分析法の全${lastReport.rows.length}行（追加資料の案内を含む）のうち ${available}項目に術前・術後の値があります。手入力値は区別して表示します。</p><p id="analysis-search-empty" class="analysis-search-empty" hidden>条件に合う項目がありません。検索語を短くするか、絞り込みを解除してください。</p><div class="analysis-table-wrap">${tableHtml(lastReport, true)}</div>`;
    restoreReportInputs(remembered);
    $('analysis-condition').textContent = conditionText();
    const method = methods.find(m => m.id === getState().analysisOptions.methodId);
    $('analysis-method-note').textContent = method ? [method.description, method.scope].filter(Boolean).join(' ') : '主要な側貌・正貌軟組織分析を一覧表示します。各分析法の一部指標を収録しており、すべての原法を完全に再現するものではありません。定義と必要な追加資料を確認してください。';
    $('analysis-source-list').innerHTML = `<p>自動ランドマークは解剖学的な計測点の代理です。自然頭位・硬組織・接線などを要する項目は、計測不足の理由を表示します。口唇閉鎖補助は表示上の補正で、閉鎖能力の治療予測ではありません。</p>${sourceHtml()}`;
  }

  function sync() {
    const s = getState(), o = s.analysisOptions;
    $('analysis-method').value = o.methodId;
    $('analysis-reference').value = o.referenceSet;
    $('analysis-field').value = o.fieldMode;
    $('analysis-label').value = s.caseLabel || '';
    $('analysis-ipd').value = o.measuredIPD ?? '';
  }

  function open() {
    sync(); render(); $('analysis-status').textContent = ''; $('analysis-dialog').showModal(); renderCharts();
  }
  function openExport() {
    const s = getState();
    $('data-export-status').textContent = '';
    document.querySelector('[data-export-format="original"]').disabled = !s.originalPhoto;
    document.querySelector('[data-export-format="profile-photo"]').disabled = !s.profile.src;
    $('data-export-dialog').showModal();
  }
  function refresh() { if ($('analysis-dialog').open) render(); }

  async function save(blob, filename, output) {
    const result = await saveFile(filename, blob);
    output.textContent = result === 'saved' ? '保存操作を開始しました。ダウンロード／ファイルアプリを確認してください。'
      : result === 'declined' ? '保存をキャンセルしました。' : 'この環境では保存できません。通常のSafari・Chrome・Edgeで開いてください。';
  }

  function photoFigures() {
    const viewer = getViewer(), s = getState();
    try {
      if (s.analysisOptions.fieldMode === 'model') viewer.setDisplacement(s.rawField.d3);
      return `<div class="report-photos">${[['front', 0, '術前・正貌（推定3D）'], ['front', 1, 'シミュレーション後・正貌'], ['profile-r', 0, '術前・側貌（推定3D）'], ['profile-r', 1, 'シミュレーション後・側貌']].map(([view, morphT, label]) => `<figure><img alt="${esc(label)}" src="${viewer.snapshot({ view, morphT, width: 360, height: 450, ghost: false }).toDataURL('image/png')}"><figcaption>${esc(label)}</figcaption></figure>`).join('')}</div>`;
    } finally { viewer.setDisplacement(s.field.d3); }
  }

  function reportHtml() {
    const report = getReport();
    const date = new Date(report.metadata.createdAt).toLocaleString('ja-JP');
    return `<h1>軟組織分析・術前後比較</h1><p>尾崎矯正歯科クリニック · ${esc(report.metadata.label || 'ID未入力')} · ${esc(date)}</p><p>${esc(conditionText(report))}</p><p>${report.metadata.fieldMode === 'scan' ? esc(SCAN_REPORT_NOTE) : '単一写真からの参考推定です。実測3D・セファロとは異なります。術後欄はシミュレーションであり、実際の治療結果を保証しません。'}</p>${photoFigures()}${chartReportHtml(report)}<h2>全項目の定義・計測条件</h2>${tableHtml(report, false)}<h2>定義と出典</h2>${sourceHtml()}`;
  }

  const reportStyle = 'body{font:13px/1.65 system-ui,sans-serif;color:#17232c;margin:24px}h1{font-size:23px}.report-photos{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}figure{margin:0}img{width:100%;max-height:240px;object-fit:contain}table{border-collapse:collapse;width:100%;font-size:11px;margin-top:20px}th,td{border-bottom:1px solid #cad5dc;text-align:left;padding:9px;vertical-align:top}thead{background:#eaf3f5;display:table-header-group}small{display:block;color:#52616a}tr,figure{break-inside:avoid}a{color:#126576}p{overflow-wrap:anywhere}.standard-table{font-variant-numeric:tabular-nums}.report-diagrams{break-before:page}.report-diagram-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.report-chart svg{display:block;width:100%;height:auto;max-height:165mm}.report-chart{break-inside:avoid}caption{text-align:left;color:#52616a}@page{size:A4 landscape;margin:12mm}@media print{body{margin:0}a{color:inherit;text-decoration:none}}';

  document.querySelectorAll('[data-analysis-view]').forEach(button => button.addEventListener('click', () => { chartView = button.dataset.analysisView; renderCharts(); }));
  $('analysis-standard-missing').addEventListener('change', renderCharts);
  window.addEventListener('resize', () => { if ($('analysis-dialog').open) renderCharts(); });
  for (const format of ['svg', 'png']) $('analysis-chart-' + format).addEventListener('click', async () => {
    const output = $('analysis-status'), buttons = ['analysis-chart-svg', 'analysis-chart-png'].map($);
    output.textContent = '図を端末内で作成しています…'; buttons.forEach(button => { button.disabled = true; });
    try {
      const report = getReport(), svg = chartView === 'profile' ? profilogramSvg(report) : polygonSvg(report);
      let blob = new Blob([svg], { type: 'image/svg+xml' });
      if (format === 'png') {
        const url = URL.createObjectURL(blob);
        try {
          const image = new Image(); image.src = url;
          await image.decode();
          const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth * 2; canvas.height = image.naturalHeight * 2;
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height); blob = await canvasBlob(canvas);
        } finally { URL.revokeObjectURL(url); }
      }
      await save(blob, `ozaki-${chartView === 'profile' ? 'profilogram' : 'polygon'}-${stamp()}.${format}`, output);
    } catch (e) { console.error(e); output.textContent = '図を保存できませんでした。「レポート保存」または「印刷・PDF」も利用できます。'; }
    finally { buttons.forEach(button => { button.disabled = false; }); }
  });

  $('analysis-method').innerHTML = `<option value="all">すべての収録項目</option>${methods.map(m => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')}`;
  $('analysis-reference').innerHTML = references.map(r => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join('');
  // 位置合わせ済みの実測スキャンがあるときに選べる分析対象（index.html の選択肢に追加）
  if (!$('analysis-field').querySelector('option[value="scan"]')) {
    const option = document.createElement('option'); option.value = 'scan'; option.textContent = '実測スキャン上の点（位置合わせ済みのとき）';
    $('analysis-field').append(option);
  }
  for (const [id, key] of [['analysis-method', 'methodId'], ['analysis-reference', 'referenceSet'], ['analysis-field', 'fieldMode']]) {
    $(id).addEventListener('change', () => { changeOptions({ [key]: $(id).value }); render(); });
  }
  $('analysis-label').addEventListener('input', () => { getState().caseLabel = $('analysis-label').value.trim(); });
  $('apply-analysis-ipd').addEventListener('click', () => {
    const text = $('analysis-ipd').value.trim(), value = text ? Number(text) : null;
    if (value !== null && (!Number.isFinite(value) || value < 20 || value > 100)) { $('analysis-calibration-status').textContent = '実測値を20〜100mmの範囲で入力してください。'; return; }
    try { changeOptions({ measuredIPD: value }); $('analysis-calibration-status').textContent = 'スケールを反映しました。調整量のmm換算と分析を更新します。'; }
    catch (e) { $('analysis-calibration-status').textContent = e.message; }
  });
  $('analysis-report').addEventListener('click', e => {
    const button = e.target.closest('[data-manual-save],[data-manual-clear]');
    if (!button) return;
    const box = button.closest('[data-manual-id]'), id = box.dataset.manualId;
    const manualMeasurements = { ...getState().analysisOptions.manualMeasurements };
    if (button.hasAttribute('data-manual-clear')) delete manualMeasurements[id];
    else {
      const values = Object.fromEntries([...box.querySelectorAll('input')].map(input => [input.dataset.value, input.value.trim() === '' ? null : Number(input.value)]));
      const unit = lastReport.rows.find(r => r.id === id)?.unit;
      const limit = unit === '°' ? 180 : ['mm', 'ratio'].includes(unit) ? 1000 : 10000;
      if (Object.values(values).some(v => v !== null && (!Number.isFinite(v) || Math.abs(v) > limit))) { $('analysis-status').textContent = `手入力値は有限の数値で、絶対値${limit}${unit || ''}以下にしてください。`; return; }
      manualMeasurements[id] = values;
    }
    clearingManualId = button.hasAttribute('data-manual-clear') ? id : null;
    try { changeOptions({ manualMeasurements }); render(); }
    finally { clearingManualId = null; }
  });

  for (const format of ['csv', 'json', 'html']) $('analysis-' + format).addEventListener('click', async () => {
    const output = $('analysis-status'); output.textContent = 'ファイルを作成しています…';
    try {
      const report = getReport();
      const blob = format === 'csv' ? analysisCsv(report, report.metadata) : format === 'json'
        ? new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
        : new Blob([`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>軟組織分析レポート</title><style>${reportStyle}</style><body>${reportHtml()}</body></html>`], { type: 'text/html' });
      await save(blob, `ozaki-analysis-${stamp()}.${format}`, output);
    } catch (e) { console.error(e); output.textContent = '保存できませんでした。端末の空き容量とブラウザの保存機能を確認してください。'; }
  });

  $('analysis-print').addEventListener('click', () => {
    const report = $('print-report');
    try {
      clearPrint();
      if (!getState().face) return;
      report.innerHTML = reportHtml();
      printFace = getState().face;
      report.hidden = false;
      $('analysis-dialog').close();
      window.print();
    } catch (e) { clearPrint(); $('analysis-status').textContent = '印刷を開けませんでした。「レポート保存」で保存し、Safari・PCのブラウザで印刷してください。'; if (!$('analysis-dialog').open) $('analysis-dialog').showModal(); }
  });

  document.querySelectorAll('[data-export-format]').forEach(button => button.addEventListener('click', async () => {
    const s = getState(), kind = button.dataset.exportFormat, stage = $('data-export-stage').value;
    const output = $('data-export-status');
    const buttons = [...document.querySelectorAll('[data-export-format]')], disabled = buttons.map(b => b.disabled);
    buttons.forEach(b => { b.disabled = true; }); output.textContent = '端末内で保存データを作成しています…';
    try {
      let blob, extension;
      if (kind === 'glb' || kind === 'ply') {
        const model = buildExportModel({ viewer: getViewer(), pxPerMm: s.anatomy.mm, stage, includeContext: $('data-export-context').value === 'context', lipClosure: s.field.lipClosure, measuredIPD: s.analysisOptions.measuredIPD, scanFit: s.capture?.scan?.fit || null });
        blob = kind === 'glb' ? await createGlb(model, await canvasBlob(s.photoCanvas)) : createPly(model); extension = kind;
      } else if (kind === 'landmarks') {
        blob = landmarksCsv({ face: s.face, anatomy: s.anatomy, field: s.field, lipClosure: s.field.lipClosure }); extension = 'csv';
      } else if (kind === 'case') {
        const model = Object.fromEntries(['before', 'after'].map(stage => [stage, buildExportModel({ viewer: getViewer(), pxPerMm: s.anatomy.mm, stage, includeContext: true, lipClosure: s.field.lipClosure, measuredIPD: s.analysisOptions.measuredIPD, scanFit: s.capture?.scan?.fit || null })]));
        blob = await createCaseBlob({ label: s.caseLabel || '', preset: s.preset, params: s.params, depth: s.depth, ratios: s.ratios, lipClosure: s.lipClosure, photoCanvas: s.photoCanvas, originalPhotoBlob: s.originalPhoto, profile: s.profile, face: faceSnapshotForSave(s.face, s.capture?.depthFusion), field: s.field, model, analysis: getReport({ all: true }), analysisOptions: s.analysisOptions, clinical: s.clinical, capture: s.capture }); extension = 'json';
      } else if (kind === 'original') {
        blob = s.originalPhoto;
        if (!blob) throw new Error('元の写真がありません');
        extension = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/tiff': 'tif' })[blob.type] || 'image';
      } else {
        const canvas = kind === 'image' ? renderPhoto(stage === 'before' ? 0 : 1)
          : kind === 'profile-view' ? getViewer().snapshot({ view: 'profile-r', morphT: stage === 'before' ? 0 : 1, width: 900, height: 1125, ghost: false })
            : kind === 'profile-photo' ? s.profile.src : s.photoCanvas;
        if (!canvas) throw new Error('写真がありません');
        blob = await canvasBlob(['image', 'profile-view'].includes(kind) ? labelPredictionImage(canvas, stage) : canvas);
        extension = 'png';
      }
      await save(blob, `ozaki-${kind}-${['glb', 'ply', 'image', 'profile-view'].includes(kind) ? stage + '-' : ''}${stamp()}.${extension}`, output);
    } catch (e) { console.error(e); output.textContent = '保存できませんでした。保存する写真・形状と端末の空き容量を確認してください。'; }
    finally { buttons.forEach((b, i) => { b.disabled = disabled[i]; }); }
  }));

  $('btn-import-case').addEventListener('click', () => $('case-import-input').click());
  $('case-import-input').addEventListener('change', async e => {
    const file = e.target.files[0]; e.target.value = ''; if (!file) return;
    // JSONの解析前から、正面写真や保存症例と同じ要求の有効期間で管理する。
    await importCase(file);
  });

  return { open, openExport, refresh, sync, getReport, reportHtml, clearPrint };
}
