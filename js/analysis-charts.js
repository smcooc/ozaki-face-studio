// 平均・SDとの比較と、同一顔座標での軟組織代理点の重ね合わせ。通信・患者保存は行わない。
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const number = value => Number.isFinite(value) ? value.toFixed(2) : '—';
const signed = value => Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}` : '—';
const BEFORE = '#245fa5', AFTER = '#aa4219';
export const SD_NOTICE = 'SDは参考集団のばらつきです。平均からの差（値−平均）÷SDを表示します。±1SD・±2SDの帯は診断や治療の合否を示しません。';
export const PROFILE_NOTICE = '単一写真の推定3Dから得た軟組織代理点を結ぶ図です。術前鼻根を原点に重ね、前後・上下とも同じ縮尺で表示します。骨格・歯のセファロ図ではありません。平均輪郭の規格座標は未収録です。手入力した分析値は輪郭を変えません。';
/** 分析の対象が位置合わせ済みの実測スキャン上の点のとき（report.metadata.fieldMode==='scan'）の注記 */
export const SCAN_SHAPE_LABEL = '実測スキャン上の点（術後は顔モデルの変位を写した推定）';
export const SCAN_PROFILE_NOTICE = '位置合わせした実測スキャン上の軟組織代理点を結ぶ図です（術後は顔モデルの変位を写した推定）。術前鼻根を原点に重ね、前後・上下とも同じ縮尺で表示します。骨格・歯のセファロ図ではありません。平均輪郭の規格座標は未収録です。手入力した分析値は輪郭を変えません。';
const isScan = report => report?.metadata?.fieldMode === 'scan';
/** 図・表の条件に書く「分析した形状」 */
export const shapeLabel = report => report?.metadata?.fieldMode === 'model' ? '口唇補助前のモデル' : isScan(report) ? SCAN_SHAPE_LABEL : '表示中の形状';
/** プロフィログラムの注記（実測スキャン上の点なら単一写真の推定とは書かない） */
export const profileNotice = report => isScan(report) ? SCAN_PROFILE_NOTICE : PROFILE_NOTICE;

export function standardizedScore(value, reference) {
  if (![value, reference?.mean, reference?.sd].every(Number.isFinite) || reference.sd <= 0) return null;
  const z = (value - reference.mean) / reference.sd;
  return Number.isFinite(z) ? z : null;
}

export function standardizedRows(report) {
  return (report?.rows || []).map(row => {
    const before = standardizedScore(row.before, row.reference), after = standardizedScore(row.after, row.reference);
    return { ...row, standardized: { before, after, delta: before === null || after === null ? null : after - before } };
  });
}
const hasReference = row => Number.isFinite(row.reference?.mean) && Number.isFinite(row.reference?.sd) && row.reference.sd > 0;

export function standardTableHtml(report, { includeMissing = false } = {}) {
  const rows = standardizedRows(report).filter(row => includeMissing || hasReference(row));
  rows.sort((a, b) => Number(hasReference(b)) - Number(hasReference(a)));
  if (!rows.length) return `<p class="chart-empty">${report.referenceSet?.id === 'none' ? '上の「比較する参考集団・平均値」を選ぶと、標準値とSDを比較できます。' : '選んだ分析法と参考集団に対応する平均・SDは未収録です。分析法を「すべての収録項目」にすると収録済みの項目を確認できます。'}</p>`;
  const estimated = isScan(report) ? 'スキャン上の参考推定' : '写真からの参考推定';
  return `<div class="standard-table-wrap"><table class="standard-table"><caption>標準値＝選択した参考集団の原著平均。単位は各項目に併記。術前・術後欄の下段は平均からの差（SD）。</caption><thead><tr><th scope="col">分析項目・単位</th><th scope="col">標準値<br>平均</th><th scope="col">SD</th><th scope="col">術前</th><th scope="col">術後<br>シミュレーション</th><th scope="col">変化量</th></tr></thead><tbody>${rows.map(row => `<tr data-standard-metric="${esc(row.id)}"><th scope="row">${esc(row.label)}<small>${esc(row.unit)} · ${row.status === 'manual' ? '手入力・固定値' : Number.isFinite(row.before) || Number.isFinite(row.after) ? estimated : '追加計測'}</small></th><td>${number(row.reference?.mean)}</td><td>${number(row.reference?.sd)}</td><td>${number(row.before)}<small>${row.standardized.before === null ? 'SD比較なし' : `${signed(row.standardized.before)} SD`}</small></td><td>${number(row.after)}<small>${row.standardized.after === null ? 'SD比較なし' : `${signed(row.standardized.after)} SD`}</small></td><td>${signed(row.delta)}<small>${!hasReference(row) ? '標準値未収録' : ''}</small></td></tr>`).join('')}</tbody></table></div>`;
}

const legend = (x, y) => `<g font-size="13"><line x1="${x}" y1="${y - 4}" x2="${x + 25}" y2="${y - 4}" stroke="${BEFORE}" stroke-width="2"/><circle cx="${x + 12}" cy="${y - 4}" r="3.5" fill="${BEFORE}"/><text x="${x + 32}" y="${y}">術前</text><line x1="${x + 102}" y1="${y - 4}" x2="${x + 127}" y2="${y - 4}" stroke="${AFTER}" stroke-width="2" stroke-dasharray="5 3"/><rect x="${x + 111}" y="${y - 8}" width="8" height="8" fill="${AFTER}"/><text x="${x + 135}" y="${y}">術後シミュレーション</text></g>`;
const condition = report => `${report.referenceSet?.label || '参考集団未選択'} · ${shapeLabel(report)} · ${report.metadata?.scale?.measuredIPD ? `瞳孔間距離${report.metadata.scale.measuredIPD}mm` : '推定スケール'}`;
const svgStart = (width, height, title, desc) => `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(title)}" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><title>${esc(title)}</title><desc>${esc(desc)}</desc><rect width="100%" height="100%" fill="white"/><g font-family="system-ui,sans-serif" fill="#17232c">`;
const svgEnd = '</g></svg>';
function segments(points) {
  const groups = []; let current = [];
  for (const point of points) {
    if (point) current.push(point);
    else if (current.length) { groups.push(current); current = []; }
  }
  if (current.length) groups.push(current);
  return groups;
}

/** 横軸は−3〜+3SD。範囲外は端の矢印で示し、元のSD値をtitle・表・保存データに残す。 */
export function polygonSvg(report, { compact = false, rows: selectedRows = null } = {}) {
  const rows = standardizedRows({ rows: selectedRows || report.rows }).filter(hasReference);
  const width = compact ? 400 : 780, left = compact ? 166 : 310, right = width - 32;
  const top = 110, rowHeight = compact ? 61 : 43, bottom = top + Math.max(rows.length, 1) * rowHeight, height = bottom + 68;
  const x = z => left + ((Math.max(-3, Math.min(3, z)) + 3) / 6) * (right - left);
  const y = i => top + rowHeight * (i + .5);
  let svg = svgStart(width, height, 'ポリゴン表：平均とSDによる術前後比較', `${condition(report)}。${SD_NOTICE}。青丸は術前、橙四角は術後シミュレーション。${rows.length}項目。範囲外の値は矢印で表示。`);
  svg += `<text x="16" y="25" font-size="17" font-weight="700">ポリゴン表（平均からの差）</text>${legend(16, 49)}<text x="16" y="72" font-size="11">${esc(compact ? report.referenceSet?.label : condition(report))}</text>`;
  if (!rows.length) return svg + `<text x="16" y="130" font-size="12">対応する標準値・SDがありません。</text><text x="16" y="154" font-size="12">参考集団・分析法を選択してください。</text>` + svgEnd;
  svg += `<rect x="${left}" y="${top}" width="${right - left}" height="${bottom - top}" fill="#f7f8fa"/><rect x="${x(-2)}" y="${top}" width="${x(2) - x(-2)}" height="${bottom - top}" fill="#edf2f5"/><rect x="${x(-1)}" y="${top}" width="${x(1) - x(-1)}" height="${bottom - top}" fill="#dde9ec"/>`;
  for (let sd = -3; sd <= 3; sd++) svg += `<line x1="${x(sd)}" y1="${top}" x2="${x(sd)}" y2="${bottom}" stroke="${sd === 0 ? '#536f7a' : '#c5d0d8'}" stroke-width="${sd === 0 ? 2 : 1}"/><text x="${x(sd)}" y="${top - 8}" text-anchor="middle" font-size="${compact ? 10 : 12}">${sd === 0 ? '平均' : `${sd > 0 ? '+' : ''}${sd}SD`}</text>`;
  for (const [stage, color, dash] of [['before', BEFORE, ''], ['after', AFTER, '5 3']]) {
    const points = rows.map((row, i) => row.standardized[stage] === null ? null : [x(row.standardized[stage]), y(i)]);
    for (const group of segments(points).filter(g => g.length > 1)) svg += `<polyline data-stage="${stage}" fill="none" stroke="${color}" stroke-width="2" stroke-dasharray="${dash}" points="${group.map(p => p.join(',')).join(' ')}"/>`;
  }
  rows.forEach((row, i) => {
    const words = compact ? Array.from(row.label.matchAll(/.{1,12}/gu), m => m[0]).slice(0, 3) : [row.label];
    const label = words.map((word, j) => `<tspan x="14" dy="${j ? 15 : 0}">${esc(word)}${compact && j === 2 && row.label.length > 36 ? '…' : ''}</tspan>`).join('');
    svg += `<g data-chart-metric="${esc(row.id)}"><title>${esc(row.label)} (${esc(row.unit)}) 平均${number(row.reference.mean)} SD${number(row.reference.sd)}。術前${signed(row.standardized.before)}SD、術後${signed(row.standardized.after)}SD${row.status === 'manual' ? '（手入力・固定値）' : '（参考推定）'}</title><line x1="${left}" y1="${y(i)}" x2="${right}" y2="${y(i)}" stroke="#d4dfe4"/><text y="${y(i) - (words.length - 1) * 7}" font-size="${compact ? 11 : 13}">${label}</text>`;
    svg += `<text x="14" y="${y(i) + (compact ? 28 : 15)}" font-size="${compact ? 9 : 10}" fill="#52616a">平均 ${number(row.reference.mean)} / SD ${number(row.reference.sd)} ${esc(row.unit)}${compact ? '' : ` · ${row.status === 'manual' ? '手入力' : '参考推定'}`}</text>`;
    for (const stage of ['before', 'after']) {
      const z = row.standardized[stage]; if (z === null) continue;
      const color = stage === 'before' ? BEFORE : AFTER, cx = x(z), cy = y(i);
      const marker = Math.abs(z) > 3 ? `<path d="M${cx} ${cy} l${z < 0 ? 8 : -8} -5 v10 Z" fill="${color}"/>`
        : stage === 'before' ? `<circle cx="${cx}" cy="${cy}" r="5.5" fill="white" stroke="${color}" stroke-width="2"/>` : `<rect x="${cx - 4}" y="${cy - 4}" width="8" height="8" fill="${color}"/>`;
      svg += `<g data-stage="${stage}" data-z="${z}"><title>${esc(row.label)} ${stage === 'before' ? '術前' : '術後'} ${signed(z)}SD</title>${marker}</g>`;
    }
    if (row.standardized.before === null || row.standardized.after === null) svg += `<text x="${right}" y="${y(i) + 19}" text-anchor="end" font-size="10" fill="#52616a">${row.standardized.before === null && row.standardized.after === null ? '術前・術後とも未取得' : row.standardized.before === null ? '術前未取得' : '術後未取得'}</text>`;
    if (compact && row.status === 'manual') svg += `<text x="${right}" y="${y(i) + 29}" text-anchor="end" font-size="9" fill="#52616a">手入力・固定値</text>`;
    svg += '</g>';
  });
  return svg + `<text x="16" y="${bottom + 24}" font-size="11">帯：平均±1SD / ±2SD。端の矢印：±3SDを超える値。</text><text x="16" y="${bottom + 43}" font-size="11">差の大小や平均への接近は、治療の良否を示しません。</text>` + svgEnd;
}

export const PROFILE_POINTS = ['G', 'N', 'Prn', 'Sn', 'Ls', 'StoU', 'StoL', 'Li', 'Si', 'Pog', 'Me'];
const validPoint = p => Array.isArray(p) && p.length >= 3 && p.every(Number.isFinite);
export function profileGeometry(report, { width = 550, height = 590 } = {}) {
  const stages = Object.fromEntries(['before', 'after'].map(stage => [stage, PROFILE_POINTS.map(id => {
    const p = report.landmarks?.[stage]?.[id]; return validPoint(p) ? { id, forward: p[2], down: p[1] } : null;
  })]));
  const points = Object.values(stages).flat().filter(Boolean);
  if (!points.length) return null;
  const minX = Math.min(0, ...points.map(p => p.forward)), maxX = Math.max(0, ...points.map(p => p.forward));
  const minY = Math.min(0, ...points.map(p => p.down)), maxY = Math.max(0, ...points.map(p => p.down));
  const spanX = maxX - minX, spanY = maxY - minY;
  if (![spanX, spanY].every(Number.isFinite)) return null;
  const left = 78, top = 125, plotWidth = width - left - 88, plotHeight = height - top - 92;
  const scale = Math.min(plotWidth / Math.max(spanX + 20, 30), plotHeight / Math.max(spanY + 20, 30));
  if (!Number.isFinite(scale) || scale < 1e-6) return null;
  const offsetX = left + (plotWidth - spanX * scale) / 2 - minX * scale;
  const offsetY = top + (plotHeight - spanY * scale) / 2 - minY * scale;
  const project = p => ({ ...p, x: offsetX + p.forward * scale, y: offsetY + p.down * scale });
  return { width, height, scale, origin: { x: offsetX, y: offsetY }, stages: Object.fromEntries(Object.entries(stages).map(([stage, list]) => [stage, list.map(p => p ? project(p) : null)])) };
}

export function profilogramSvg(report) {
  const width = 550, height = 590, g = profileGeometry(report, { width, height });
  let svg = svgStart(width, height, 'プロフィログラム：軟組織代理点の術前後重ね合わせ', `${profileNotice(report)} ${condition(report)}`);
  svg += `<text x="16" y="25" font-size="17" font-weight="700">プロフィログラム（軟組織の目安）</text>${legend(16, 49)}<text x="16" y="74" font-size="11">${esc(report.referenceSet?.label || '参考集団未選択')}</text><text x="16" y="94" font-size="11">${esc(shapeLabel(report))} · ${esc(report.metadata?.scale?.measuredIPD ? `瞳孔間距離${report.metadata.scale.measuredIPD}mm` : '推定スケール')} · 鼻根で重ね合わせ</text>`;
  if (!g) return svg + '<text x="16" y="150" font-size="14">表示できる計測点がありません。</text>' + svgEnd;
  const { x: ox, y: oy } = g.origin;
  const gridStep = 10 * g.scale;
  // 不正に巨大な座標が来ても描画ループを増やし続けない。
  for (let i = 0, x = ox % gridStep; i < 100 && x < width - 38; i++, x += gridStep) if (x >= 40) svg += `<line x1="${x}" y1="115" x2="${x}" y2="${height - 72}" stroke="#edf1f4"/>`;
  for (let i = 0, y = 115 + ((oy - 115) % gridStep + gridStep) % gridStep; i < 100 && y < height - 72; i++, y += gridStep) svg += `<line x1="40" y1="${y}" x2="${width - 38}" y2="${y}" stroke="#edf1f4"/>`;
  svg += `<line x1="40" y1="${oy}" x2="${width - 38}" y2="${oy}" stroke="#9aaeba"/><line x1="${ox}" y1="115" x2="${ox}" y2="${height - 72}" stroke="#9aaeba"/><text x="${width - 40}" y="${oy - 6}" text-anchor="end" font-size="11">前方 →</text><text x="${ox - 7}" y="${height - 80}" text-anchor="end" font-size="11">下方 ↓</text>`;
  for (const stage of ['before', 'after']) {
    const color = stage === 'before' ? BEFORE : AFTER;
    for (const group of segments(g.stages[stage]).filter(p => p.length > 1)) svg += `<polyline data-stage="${stage}" fill="none" stroke="${color}" stroke-width="2.5" ${stage === 'after' ? 'stroke-dasharray="6 4"' : ''} points="${group.map(p => `${p.x},${p.y}`).join(' ')}"/>`;
    g.stages[stage].forEach(p => {
      if (!p) return;
      svg += `<g data-profile-point="${p.id}" data-stage="${stage}"><title>${p.id} ${stage === 'before' ? '術前' : '術後'} 前方${number(p.forward)} / 下方${number(p.down)} mm</title>${stage === 'before' ? `<circle cx="${p.x}" cy="${p.y}" r="4.5" fill="white" stroke="${color}" stroke-width="2"/>` : `<rect x="${p.x - 3.5}" y="${p.y - 3.5}" width="7" height="7" fill="${color}"/>`}</g>`;
      if (stage === 'after' && !['StoU', 'StoL'].includes(p.id)) svg += `<text x="${p.x + 10}" y="${p.y + (p.id === 'Ls' ? -7 : p.id === 'Li' ? 13 : 4)}" font-size="12">${p.id}</text>`;
    });
  }
  svg += `<line x1="45" y1="${height - 52}" x2="${45 + gridStep}" y2="${height - 52}" stroke="#536f7a" stroke-width="3"/><text x="45" y="${height - 31}" font-size="11">10mm（推定） / 格子10mm</text><text x="16" y="${height - 10}" font-size="11">平均輪郭は未収録。手入力値は形状を変えません。</text>`;
  return svg + svgEnd;
}

export function chartReportHtml(report) {
  const rows = standardizedRows(report).filter(hasReference), polygons = [];
  // 原著平均を持つ項目が多い場合も、印刷で文字が読める大きさのまま分割する。
  for (let i = 0; i < rows.length; i += 6) polygons.push(polygonSvg(report, { compact: true, rows: rows.slice(i, i + 6) }));
  if (!polygons.length) polygons.push(polygonSvg(report, { compact: true }));
  return `<section class="report-standard"><h2>標準値・SDとの比較一覧</h2><p>${esc(condition(report))}</p><p>${esc(SD_NOTICE)}</p>${standardTableHtml(report, { includeMissing: true })}</section><section class="report-diagrams"><h2>ポリゴン表・プロフィログラム</h2><div class="report-diagram-grid">${polygons.map(svg => `<figure class="report-chart">${svg}</figure>`).join('')}<figure class="report-chart">${profilogramSvg(report)}</figure></div><p>${esc(profileNotice(report))}</p></section>`;
}
