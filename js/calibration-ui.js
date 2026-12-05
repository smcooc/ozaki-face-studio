/**
 * calibration-ui.js — 「比率を合わせる」画面（データ設定の中から開く。2026-12-05、担当 Claude）。
 * 入力は ① CSV（1 行 1 症例）と ② 台帳の同じ院内番号の術前・術後の 2 記録（写真の検出点から軟組織の変化を測り、骨・歯の移動だけ院長が入れる）。
 * 計算は calibration.js。院長が選んだ比率だけを apply() で端末の設定に入れ、undo() で一度に戻す。外へは何も送らない。
 */
import { MEASURES, MIN_CASES, csvTemplate, decodeCsv, parseCalibrationCsv, fitRatio, literatureCheck, measurePair, sameChart, millimeters } from './calibration.js';
import { DEFAULT_RATIOS, RATIO_LABELS } from './simulation.js';
import { CLINICS } from './studio-data.js';

const el = (id) => document.getElementById(id);
const round3 = (value) => Number(value.toFixed(3));
const fmt = (value) => (Number.isFinite(value) ? round3(value).toLocaleString('ja-JP', { maximumFractionDigits: 3 }) : '出せません');
const signed = (value) => (Number.isFinite(value) ? (value > 0 ? '+' : '') + fmt(value) : '出せません');
const node = (tag, text, className) => Object.assign(document.createElement(tag), { textContent: text }, className ? { className } : {});
const LIT_NOTE = {
  outside: '文献の目安の外です。測った時期（術後の期間）や測り方の違いがないか確かめてください。',
  far: '文献の目安から大きく離れています。単位（mm）・符号（前・上がプラス）・列の取り違えを確かめてください。',
};

/**
 * @param {{listCases:Function, getCase:Function, saveFile:Function, getRatios:()=>Object, apply:(values:Object)=>void, undo:()=>void, canUndo:()=>boolean}} deps
 */
export function bindCalibration({ listCases, getCase, saveFile, getRatios, apply, undo, canUndo }) {
  const dialog = el('cal-dialog'), before = el('cal-before'), after = el('cal-after'), keySelect = el('cal-pair-key');
  let csv = [], pairs = [], records = [], measured = null, fits = [];
  let readId = 0, pairId = 0, listId = 0;
  const status = (id, message) => { el(id).textContent = message; };

  function render() {
    const all = [...csv, ...pairs], current = getRatios();
    fits = MEASURES.map((m) => ({ m, fit: fitRatio(all.filter((s) => s.key === m.key)) })).filter((x) => x.fit);
    status('cal-summary', fits.length
      ? `${MIN_CASES} 件以上そろった項目だけ選べます。「95% の幅」は、比率の見積もりのばらつきの目安です。`
      : 'CSV を読み込むか、台帳の記録を加えると、ここに結果が出ます。');
    el('cal-results').replaceChildren(...fits.map(({ m, fit }) => card(m, fit, current)));
    syncButtons();
  }

  // 並べる値は 1 つずつ折り返さないようにまとめる（iPhone の幅で「文献の目安」と数が離れないように）
  function compare(items) {
    const p = node('p', '', 'cal-compare');
    p.append(...items.map((text) => node('span', text)));
    return p;
  }

  function card(m, fit, current) {
    const box = node('article', '', 'cal-card');
    box.dataset.key = m.key;
    const value = round3(fit.slope);
    box.append(node('h4', RATIO_LABELS[m.key]),
      node('p', `合わせた比率 ${fmt(value)}（${fit.n} 件）`, 'cal-estimate'),
      node('p', `95% の幅　${fit.interval ? fit.interval.map(fmt).join(' ～ ') : '出せません（2 件以上で出ます）'}`),
      compare([`いまの比率 ${fmt(current[m.key])}`, `初期値 ${fmt(DEFAULT_RATIOS[m.key])}`, `文献の目安 ${m.range}`]));
    const lit = literatureCheck(m, fit.slope);
    if (LIT_NOTE[lit]) box.append(node('p', LIT_NOTE[lit], 'cal-warn'));
    if (fit.outliers.length) {
      box.append(node('p', `残差が大きい症例（計算からは除いていません）：${fit.outliers.map((o) => `${o.label} ${signed(o.residual)} mm`).join('、')}`, 'cal-warn'));
    }
    const more = node('details', '');
    more.append(node('summary', 'くわしく見る'),
      node('p', `当てはまり（決定係数、原点を通る直線）${fmt(fit.r2)}`),
      node('p', fit.free ? `参考：切片ありの直線では 比率 ${fmt(fit.free.slope)}・切片 ${signed(fit.free.intercept)} mm` : '参考：切片ありの直線は、移動量がすべて同じなどで出せません。'));
    box.append(more);
    if (fit.eligible) {
      const label = node('label', '', 'cal-choose'), check = document.createElement('input');
      check.type = 'checkbox'; check.value = m.key; check.dataset.value = String(value);
      check.addEventListener('change', syncButtons);
      label.append(check, ` この比率（${fmt(value)}）を反映する`);
      box.append(label);
    } else {
      box.append(node('p', fit.reason === 'few'
        ? `${fit.n} 件です（あと ${MIN_CASES - fit.n} 件）。${MIN_CASES} 件未満のうちは、まだ合わせない方がよいです。`
        : '比率が 0～5 の外になりました。符号（前・上がプラス）と単位（mm）を確かめてください。', 'cal-hold'));
    }
    return box;
  }

  function syncButtons() {
    el('btn-apply-csv').disabled = !dialog.querySelector('#cal-results input:checked');
    el('cal-undo').disabled = !canUndo();
  }

  for (const m of MEASURES) {
    el('cal-columns').append(node('li', `${m.local ? `${m.hard}（または ${m.local}）` : m.hard} → ${m.soft}：${RATIO_LABELS[m.key]}`));
    if (m.point != null) keySelect.add(new Option(RATIO_LABELS[m.key], m.key));
  }

  // ---------------------------------------------------------------- CSV
  el('btn-csv-template').addEventListener('click', async () => {
    try {
      const r = await saveFile('比率を合わせる-ひな形.csv', new Blob([csvTemplate()], { type: 'text/csv;charset=utf-8' }));
      if (r === 'unavailable') throw new Error();
      if (r !== 'declined') status('cal-import-status', 'ひな形を保存しました。1 行に 1 症例ずつ記入して、「CSV を読み込む」で選んでください。');
    } catch { status('cal-import-status', 'この環境ではひな形を保存できませんでした。'); }
  });
  el('btn-csv-import').addEventListener('click', () => el('csv-input').click());
  el('csv-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const token = ++readId;
    csv = []; render();
    el('cal-notes').hidden = true; status('cal-save-status', ''); status('cal-import-status', '読み込んでいます…');
    try {
      const parsed = parseCalibrationCsv(decodeCsv(await file.arrayBuffer()));
      if (token !== readId) return;
      csv = parsed.samples; render();
      status('cal-import-status', `CSV から ${csv.length} 組を読み込みました。${parsed.notes.length ? `使えなかった行などが ${parsed.notes.length} 件あります（下で見られます）。` : ''}`
        + (parsed.old ? '以前の形の CSV です。向きの決まりがないので、大きさ（絶対値）で計算します。' : ''));
      el('cal-notes').hidden = !parsed.notes.length;
      el('cal-notes').querySelector('ul').replaceChildren(...parsed.notes.map((msg) => node('li', msg)));
    } catch (err) {
      if (token === readId) status('cal-import-status', `読み込めませんでした。${err.message}`);
    }
  });

  // ---------------------------------------------------------------- 台帳の術前・術後
  // 狭い画面で切れても見分けられるよう、保存日と症例名を先に出す
  const describe = (r) => `${new Date(r.savedAt).toLocaleDateString('ja-JP')} ${r.label || `記録 ${r.id}`}`
    + `（院内番号 ${r.clinical?.chartNo}・${CLINICS[r.clinical?.clinic] || '医院の登録なし'}）`;
  function fillOptions(select, items) {
    select.replaceChildren(new Option('記録を選ぶ', ''), ...items.map((r) => new Option(describe(r), String(r.id))));
  }
  function clearMeasure() {
    pairId++; measured = null;
    el('cal-pair-form').hidden = true; el('cal-hard').value = '';
    el('cal-measure').disabled = !before.value || !after.value;
    status('cal-pair-status', ''); status('cal-observed', '');
  }
  before.addEventListener('change', () => {
    const first = records.find((r) => String(r.id) === before.value);
    fillOptions(after, first ? records.filter((r) => sameChart(first, r)) : []);
    clearMeasure();
  });
  after.addEventListener('change', clearMeasure);
  el('cal-registry').addEventListener('toggle', async () => {
    if (!dialog.open || !el('cal-registry').open) return;
    const token = ++listId;
    status('cal-pair-status', '台帳を読んでいます…');
    try {
      const rows = await listCases();
      if (token !== listId || !dialog.open) return;
      const group = (r) => `${r.clinical?.clinic || ''}/${r.clinical?.chartNo}`;
      const counts = new Map();
      for (const r of rows) if (r.clinical?.chartNo) counts.set(group(r), (counts.get(group(r)) || 0) + 1);
      records = rows.filter((r) => r.clinical?.chartNo && counts.get(group(r)) > 1);
      fillOptions(before, records); fillOptions(after, []); clearMeasure();
      if (!records.length) status('cal-pair-status', '同じ医院・同じ院内番号の記録が 2 つ以上あると選べます（保存の画面で院内番号を入れた記録）。');
    } catch {
      if (token === listId) status('cal-pair-status', 'この端末の台帳を開けませんでした。');
    }
  });
  function showObserved() {
    const m = MEASURES.find((x) => x.key === keySelect.value);
    if (!m || !measured) return;
    status('cal-observed', `写真から測った ${m.soft.replace(/mm$/, '')}：${signed(measured.values[m.soft])} mm（前・上がプラス）`);
    status('cal-hard-label', `${(m.local || m.hard).replace(/mm$/, '')}（術後 − 術前、mm。前・上がプラス）`);
    el('cal-hard').value = '';
  }
  keySelect.addEventListener('change', showObserved);
  el('cal-measure').addEventListener('click', async () => {
    clearMeasure();
    const token = pairId;
    status('cal-pair-status', '測っています…');
    try {
      const [a, b] = await Promise.all([getCase(Number(before.value)), getCase(Number(after.value))]);
      if (token !== pairId) return;
      if (!a || !b) throw new Error('記録が見つかりません。台帳を開き直してください。');
      measured = measurePair(a, b);
      el('cal-pair-form').hidden = false;
      showObserved();
      status('cal-pair-status', `測れました（2 枚の向きの差 ${fmt(Math.max(Math.abs(measured.pose.yawDeg), Math.abs(measured.pose.pitchDeg)))}°）。`
        + '正面写真 1 枚ずつからの見積もりで、とくに前後の値は実際より小さく出ることがあります。セファロや 3D 写真で測った値があれば、CSV で入れる方が確かです。');
    } catch (err) {
      if (token === pairId) status('cal-pair-status', err.message);
    }
  });
  el('cal-add').addEventListener('click', () => {
    if (!measured) return;
    try {
      const m = MEASURES.find((x) => x.key === keySelect.value);
      const x = millimeters(el('cal-hard').value);
      if (x == null || x === 0) throw new Error('骨・歯が実際に動いた量を mm で入れてください（0 は使えません）。');
      const id = `${before.value}-${after.value}`;
      if (pairs.some((p) => p.id === id && p.key === m.key)) throw new Error('この組は、この比率にもう加えてあります。');
      const chart = records.find((r) => String(r.id) === before.value)?.clinical?.chartNo || '';
      pairs.push({ id, key: m.key, x, y: measured.values[m.soft], label: `台帳 ${chart}（記録 ${before.value} → ${after.value}）` });
      el('cal-hard').value = '';
      render();
      status('cal-pair-status', `この組を「${RATIO_LABELS[m.key]}」の計算に加えました。`);
    } catch (err) { status('cal-pair-status', err.message); }
  });

  // ---------------------------------------------------------------- 反映と戻す
  el('btn-apply-csv').addEventListener('click', () => {
    const values = {};
    for (const check of dialog.querySelectorAll('#cal-results input:checked')) {
      const found = fits.find(({ m }) => m.key === check.value);
      if (found?.fit.eligible) values[check.value] = Number(check.dataset.value);
    }
    const count = Object.keys(values).length;
    if (!count) return;
    try {
      apply(values);
      render();
      status('cal-save-status', `${count} 項目をこの端末のデータ設定に反映しました。保存してある症例は、保存したときの比率のままです。`);
    } catch (err) { status('cal-save-status', err.message); }
  });
  el('cal-undo').addEventListener('click', () => {
    try {
      undo();
      render();
      status('cal-save-status', '直前に反映した項目を、反映する前の値に戻しました。');
    } catch (err) { status('cal-save-status', err.message); syncButtons(); }
  });

  // 閉じたら読み込んだ値・測った値は捨てる（端末に残すのは反映した比率と、その直前の値だけ）。
  dialog.addEventListener('close', () => {
    readId++; listId++; clearMeasure();
    records = []; pairs = []; csv = []; fits = [];
    el('cal-registry').open = false; fillOptions(before, []); fillOptions(after, []);
    el('cal-notes').hidden = true; el('cal-notes').querySelector('ul').replaceChildren(); el('cal-results').replaceChildren();
    for (const id of ['cal-import-status', 'cal-save-status', 'cal-pair-status']) status(id, '');
  });
  el('open-calibration').addEventListener('click', () => { dialog.showModal(); render(); });
}
