import { CATEGORIES, CLINICS, clinicalRecord, anb, caseMatches, registryRows, registryCsv, normalizeCaseNo, normalizeChartNo } from './studio-data.js';
import { transferBundle } from './clinic-core-link.js';
import { listCases, getCase } from './cases.js';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const value=n=>Number.isFinite(n)?n.toFixed(2):'未取得';
export function createClinicalUI({getState,getReport,openAnalysis,saveCase,saveFile,refreshCases}) {
  const dialog=document.createElement('dialog');dialog.id='clinical-dialog';dialog.className='sheet studio-sheet';
  dialog.innerHTML=`<div class="sheet-head"><h2>症例サマリー・分類</h2><button class="icon-btn" data-dismiss aria-label="閉じる">×</button></div>
    <div id="clinical-summary" class="studio-summary"></div><div class="btn-row"><button id="clinical-analysis" class="btn">分析一覧・平均とSD・比較図</button><button id="clinical-report" class="btn">院内記録用サマリーを保存・印刷</button></div>
    <p class="hint">写真からの軟組織推定だけで骨格分類は確定できません。分類はセファロ・咬合・診察などを確認した医師が登録します。未確認の候補も検索できます。</p>
    <div class="studio-fields"><label class="field"><span>患者ID（自由記入・任意）</span><input id="clinical-patientId" maxlength="80" autocomplete="off"></label><label class="field"><span>症例番号（例 AB-123）</span><input id="clinical-caseNo" maxlength="12" autocomplete="off" autocapitalize="characters" placeholder="AB-123"></label><label class="field"><span>院内番号（最大10桁）</span><input id="clinical-chartNo" maxlength="20" inputmode="numeric" autocomplete="off" placeholder="0012345678"></label><label class="field"><span>医院</span><select id="clinical-clinic"><option value="">未設定</option>${Object.entries(CLINICS).map(([id,label])=>`<option value="${id}">${label}</option>`).join('')}</select></label><label class="field"><span>骨格の分類（医師入力）</span><select id="clinical-skeletalClass"><option value="unknown">未分類</option><option value="I">Class I</option><option value="II">Class II</option><option value="III">Class III</option></select></label></div>
    <fieldset class="clinical-tags"><legend>症例カテゴリー（複数選択）</legend>${CATEGORIES.map(c=>`<label><input type="checkbox" value="${c}"> ${c}</label>`).join('')}</fieldset>
    <details class="studio-section"><summary>セファロの実測値を記録（任意）</summary><p class="hint">画像から自動算出しません。SNA − SNB = ANBだけを計算します。これらの値だけで分類を確定するものではありません。</p><div class="studio-fields">${[['sna','SNA（°）'],['snb','SNB（°）'],['wits','Wits（mm）']].map(([id,label])=>`<label class="field"><span>${label}</span><input id="clinical-${id}" type="number" step="0.1" min="-180" max="180" inputmode="decimal"></label>`).join('')}</div><p id="clinical-anb" class="hint"></p></details>
    <div class="studio-fields"><label class="field"><span>確認状態</span><select id="clinical-status"><option value="draft">未確認・候補</option><option value="confirmed">医師確認済み</option></select></label><label class="field"><span>確認した医師</span><input id="clinical-reviewer" maxlength="80"></label></div>
    <label class="field"><span>分類の根拠（確認済みの場合は必須）</span><textarea id="clinical-evidence" maxlength="500" rows="2" placeholder="例：セファロ撮影日、分析法、診察・咬合所見"></textarea></label>
    <label class="field"><span>自由コメント・今後の検討</span><textarea id="clinical-notes" maxlength="2000" rows="3"></textarea></label>
    <p id="clinical-message" class="status" role="status"></p><div class="btn-row"><button id="clinical-apply" class="btn">記録を反映</button><button id="clinical-save" class="btn btn-primary">反映して症例保存へ</button></div><p class="hint">同じ症例を開いて保存した経過・治療案は共通の症例IDで結びます。撮影し直すと別の症例IDになります。症例番号・院内番号・患者IDでまとめて検索でき、Clinic Core との連結キーになります（治療開始前は症例番号が無くても構いません）。</p>`;
  document.body.append(dialog);dialog.querySelector('[data-dismiss]').onclick=()=>dialog.close();
  function summaryHtml() {
    const report=getReport({all:true}), rows=report.rows, available=rows.filter(r=>Number.isFinite(r.before)&&Number.isFinite(r.after));
    const comparable=available.filter(r=>Number.isFinite(r.reference?.mean)&&r.reference?.sd>0);
    const changed=available.filter(r=>Math.abs(r.delta||0)>.01).sort((a,b)=>Math.abs(b.delta)-Math.abs(a.delta)).slice(0,6);
    const outside=comparable.filter(r=>Math.abs((r.before-r.reference.mean)/r.reference.sd)>2);
    const r=getState().clinical;
    return `<p><strong>${esc(r.patientId||getState().caseLabel||'患者ID未登録')}</strong> ／ ${r.status==='confirmed'?'医師確認済み':'未確認・候補'}</p><p>症例番号 ${esc(r.caseNo||'未登録')} ／ 院内番号 ${esc(r.chartNo||'未登録')} ／ ${esc(CLINICS[r.clinic]||'医院未設定')}</p><p>${esc(r.categories.join('・')||'カテゴリー未分類')} ／ ${r.skeletalClass==='unknown'?'骨格分類未登録':'Class '+esc(r.skeletalClass)}</p>
      <p>術前後の値がある項目 ${available.length}/${rows.length}。平均・SDと比較できる項目 ${comparable.length}。${comparable.length?`術前が参考平均から±2 SDを超える項目 ${outside.length}（診断ではありません）。`:'参考集団未選択、または同一定義の平均・SDがありません。'}</p>
      <p class="hint">写真の値は参考推定、手入力値は入力値です。術後欄はシミュレーションまたは手入力で、実際の治療後を示しません。</p>
      <table class="summary-table"><caption>変化のある項目の抜粋（単位別の診断評価ではありません）</caption><thead><tr><th>項目</th><th>術前</th><th>術後案</th><th>差</th></tr></thead><tbody>${changed.map(row=>`<tr><th>${esc(row.label)} (${esc(row.unit)})</th><td>${value(row.before)}</td><td>${value(row.after)}</td><td>${value(row.delta)}</td></tr>`).join('')||'<tr><td colspan="4">変化のある項目はまだありません。</td></tr>'}</tbody></table>`;
  }
  const fields=['patientId','caseNo','chartNo','clinic','skeletalClass','status','reviewer','evidence','notes','sna','snb','wits'];
  // 症例番号・院内番号は正規化して保持する。形式外でも反映・保存は止めず（値は ''）、理由を warnings で返す。
  function readForm(){const raw={...getState().clinical};for(const k of fields)raw[k]=['sna','snb','wits'].includes(k)?($(`clinical-${k}`).value===''?null:Number($(`clinical-${k}`).value)):$(`clinical-${k}`).value;
    raw.categories=[...dialog.querySelectorAll('.clinical-tags input:checked')].map(e=>e.value);
    if(['sna','snb','wits'].some(k=>raw[k]!==null&&(!Number.isFinite(raw[k])||Math.abs(raw[k])>180)))throw new Error('セファロ値は−180〜180の数値で入力してください。');
    if(raw.status==='confirmed'&&(!raw.reviewer.trim()||!raw.evidence.trim()))throw new Error('「医師確認済み」には確認医師と根拠を記入してください。未確認の候補としても保存できます。');
    const ids={caseNo:normalizeCaseNo(raw.caseNo),chartNo:normalizeChartNo(raw.chartNo)},warnings=[];
    for(const [k,n] of Object.entries(ids)){raw[k]=n.value;if(n.ok)$(`clinical-${k}`).value=n.value;else warnings.push(n.reason);}
    raw.reviewedAt=raw.status==='confirmed'?new Date().toISOString():'';return {record:clinicalRecord(raw),warnings};
  }
  function apply(){const {record,warnings}=readForm();getState().clinical=record;$('clinical-summary').innerHTML=summaryHtml();$('clinical-message').textContent=warnings.length?`${warnings.join(' ')}その項目は空欄のまま反映しました。訂正して再度「記録を反映」できます。`:'現在の症例に反映しました。端末に残すには症例保存してください。';return true;}
  const guard=fn=>async()=>{try{await fn();}catch(e){$('clinical-message').textContent=e.message;}};
  $('clinical-apply').onclick=guard(apply);$('clinical-save').onclick=guard(()=>{apply();dialog.close();saveCase();});
  $('clinical-analysis').onclick=()=>{dialog.close();openAnalysis();};
  for(const key of ['sna','snb']) $(`clinical-${key}`).oninput=()=>{const a=$('clinical-sna').value,b=$('clinical-snb').value;$('clinical-anb').textContent=`ANB：${a!==''&&b!==''?value(Number(a)-Number(b))+'°':'未取得'}`;};
  $('clinical-report').onclick=guard(async()=>{
    apply(); const c=getState().clinical;
    const html=`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>OZAKI Face Studio 症例サマリー</title><style>body{font:15px sans-serif;max-width:900px;margin:30px auto;padding:15px;color:#213839}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ccc;padding:8px;text-align:left}p{white-space:pre-wrap}.hint{font-size:12px;color:#526060}</style><h1>OZAKI Face Studio / 症例サマリー</h1><p>${esc(new Date().toLocaleString('ja-JP'))}</p>${summaryHtml()}<p>医師：${esc(c.reviewer)}<br>根拠：${esc(c.evidence)}<br>コメント：${esc(c.notes)}</p><p>SNA ${value(c.sna)}° ／ SNB ${value(c.snb)}° ／ ANB ${value(anb(c))}° ／ Wits ${value(c.wits)} mm</p><p>症例ID：${esc(c.caseUid)}</p><p class="hint">参考シミュレーション。医療機器ではありません。治療結果の保証や写真からの骨格診断は行いません。ブラウザの共有・印刷から印刷／PDF保存できます。</p></html>`;
    const result=await saveFile(`ozaki-summary-${Date.now()}.html`,new Blob([html],{type:'text/html'}));$('clinical-message').textContent=result==='saved'?'サマリーHTMLの保存を開始しました。保存したファイルを開き、ブラウザの印刷／PDF保存を利用できます。':'保存操作を完了できませんでした。';
  });
  const filter=document.createElement('div');filter.className='registry-tools';filter.innerHTML=`<div class="studio-fields"><label class="field"><span>症例を検索</span><input id="case-search" type="search" placeholder="症例番号・院内番号・患者ID・症例名・コメント"></label><label class="field"><span>カテゴリー</span><select id="case-category"><option value="">すべて</option>${CATEGORIES.map(c=>`<option>${c}</option>`).join('')}</select></label><label class="field"><span>確認状態</span><select id="case-status"><option value="">すべて</option><option value="draft">未確認・候補</option><option value="confirmed">医師確認済み</option></select></label></div><div class="btn-row"><button class="btn btn-sm" id="registry-csv">台帳CSV</button><button class="btn btn-sm" id="registry-json">連携用JSON</button><button class="btn btn-sm" id="registry-core">Clinic Core 連携用（JSON・写真なし）</button></div><p class="hint">出力は絞り込み中の台帳です（写真なし）。患者ID・症例番号・院内番号・分類・根拠を含みます。Clinic Core 連携用は症例ごとの治療案・分析値も含み、ファイルで手渡しします（自動送信はしません）。写真を含むバックアップは症例ごとの再開用JSONをご利用ください。</p><p id="case-count" class="hint" role="status"></p>`;
  $('case-list').before(filter);
  for(const id of ['case-search','case-category','case-status']) $(id).addEventListener(id==='case-search'?'input':'change',refreshCases);
  const filterCases=records=>records.filter(r=>caseMatches(r,$('case-search').value,$('case-category').value,$('case-status').value));
  for(const format of ['csv','json']) $(`registry-${format}`).onclick=async()=>{try{const records=filterCases(await listCases());const content=format==='csv'?registryCsv(records):JSON.stringify({schema:'ozaki-clinic-core-transfer/1',createdAt:new Date().toISOString(),scope:'case-index-without-images',records:registryRows(records)},null,2);const result=await saveFile(`ozaki-case-index-${Date.now()}.${format}`,new Blob([content],{type:format==='csv'?'text/csv':'application/json'}));$('case-count').textContent=result==='saved'?'台帳の保存を開始しました。':'台帳を保存できませんでした。';}catch(e){$('case-count').textContent=e.message;}};
  // Clinic Core 連携用: 絞り込み中の症例を完全レコードで読み直し（分析値・治療案のため）、写真を除いた ooc-face-studio-transfer/1 を保存する。
  $('registry-core').onclick=async()=>{try{const btn=$('registry-core');btn.disabled=true;$('case-count').textContent='症例を読み込んでいます…';
    const full=[];for(const r of filterCases(await listCases())){const rec=await getCase(r.id);if(rec)full.push(rec);}
    const bundle=transferBundle(full);const result=await saveFile(`ooc-face-studio-transfer-${Date.now()}.json`,new Blob([JSON.stringify(bundle,null,2)],{type:'application/json'}));
    $('case-count').textContent=result==='saved'?`Clinic Core 連携用JSON（${bundle.records.length}件・写真なし）の保存を開始しました。`:'Clinic Core 連携用JSONを保存できませんでした。';}catch(e){$('case-count').textContent=e.message;}finally{$('registry-core').disabled=false;}};
  return {open(){const c=getState().clinical;for(const key of fields)$(`clinical-${key}`).value=c[key]??'';dialog.querySelectorAll('.clinical-tags input').forEach(e=>e.checked=c.categories.includes(e.value));$('clinical-anb').textContent=`ANB：${value(anb(c))}°`;$('clinical-message').textContent='';$('clinical-summary').innerHTML=summaryHtml();dialog.showModal();},filterCases};
}
