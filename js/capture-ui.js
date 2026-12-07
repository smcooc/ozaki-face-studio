import { CAPTURE_SLOTS, neckTrace, validateCapture } from './studio-data.js';
import { registerSide, makeSideLayer } from './side-texture.js';
import { fuseDepth, detectViewLandmarks, depthFusionRecord, VIEW_SLOTS } from './multiview.js';
import { parseScan, SCAN_EXTENSIONS } from './scan-ply.js';
import { Viewer3D } from './viewer3d.js';
import { neckDepthCurve } from './photo-context.js';
import { scaledPhotoSize, tryResizeJpeg } from './photo-resize.js';
import { fitScanToModel, fitAtScale, applyFitAll, buildTransfer, modelFrameFromF } from './scan-fit.js';
const $ = id => document.getElementById(id);
const STEPS = ['鼻根（鼻の付け根）','鼻先','顎下面の正中点','顎下と首の曲がり角','喉仏付近の首の前面','鎖骨の間のくぼみ'];
// 実測スキャンの位置合わせ: タップする 3 点（MediaPipe 番号）と、治療変位をスキャンへ写す範囲
const FIT_LANDMARKS = [[168,'鼻根（鼻の付け根）'],[1,'鼻尖（鼻の先）'],[199,'オトガイ（顎の最も前へ出たところ）']];
const MODEL_COUNT = 468;            // 虹彩の 10 点は面の上に無いので位置合わせ・受け渡しには使わない
const TRANSFER_RADIUS_MM = 25;      // 顔モデルの点から 8mm までは変位をそのまま、25mm で 0 へ減衰（表示用。scan-fit.js の buildTransfer）
const UNIT_LABEL = { mm:'mm', m:'m', cm:'cm', inch:'inch', unknown:'不明（3点とICPから推定）' };
const TRANSFER_OPTIONS = { k:6, radiusMm:TRANSFER_RADIUS_MM };
const TRANSFER_IDLE_MS = 250;       // 顔モデルがこれより短い間隔で変わり続ける間（奥行きつまみのドラッグ中）は重みを作り直さず、止まってから1回だけ計算する
const LOW_OVERLAP = 0.5;            // ICP で対応した顔モデルの点がこの割合未満なら、座標単位・タップ順の確認を案内する
const KNOWN_UNITS = ['mm','m','cm'];  // 尺度を固定して合わせる単位。位置合わせ後に縮尺（瞳孔間距離のmm換算）が変わったら合わせ直しを勧める
const REFIT_MESSAGE = '縮尺が変わったため合わせ直してください（位置合わせの後に瞳孔間距離のmm換算が変わりました。重ね表示は写真上の位置に合わせて換算しています）';
/**
 * @param {object} o
 * @param {()=>object} o.getState
 * @param {()=>void} o.rebuild
 * @param {(name:string, blob:Blob)=>Promise} o.saveFile
 * @param {(photo:Blob)=>Promise} o.loadProfile
 * @param {(()=>Viewer3D)|null} [o.getViewer] 主画面の Viewer3D（位置合わせ済みスキャンの重ね表示に使う。後から setViewer でも渡せる）
 */
export function createCaptureUI({ getState, rebuild, saveFile, loadProfile, getViewer = null, applyFusion = null }) {
  const dialog=document.createElement('dialog'); dialog.id='capture-dialog';dialog.className='sheet studio-sheet';
  dialog.innerHTML=`<div class="sheet-head"><h2>写真を追加・3Dラボ</h2><button class="icon-btn" data-dismiss aria-label="閉じる">×</button></div>
    <p class="eyebrow">PHOTO + DEPTH / 端末内で処理</p><p id="capture-photo-count"><strong>正面1枚で始められます。追加は3方向（任意）です。</strong><br>正面1枚＋左の横顔1枚＋右の横顔1枚＋下から1枚＝計4方向。下の各枠から、1枚ずつ撮影・選択してください。</p>
    <p class="hint">おすすめ：左右の横顔を追加し、最後に下から鼻孔を撮ります。生え際・耳・鎖骨まで入れてください。「6点」は横顔写真上で指定する場所の数で、写真6枚という意味ではありません。</p>
    <details class="capture-tips"><summary>きれいに撮るコツ・再現できる範囲</summary><p class="hint">無表情・口唇安静・自然な頭位、同じ明るさで撮影。カメラを顔に近づけすぎず、補正・美肌フィルターを切ってください。鼻孔は下からの写真を原画像で確認できます。追加写真だけで隠れた面を自動復元する機能ではありません。</p></details>
    <div id="capture-coverage" class="studio-summary" role="status"></div><p id="capture-status" class="status" role="status"></p><div id="capture-grid" class="capture-grid"></div>
    <section class="studio-section"><label><input id="side-color" type="checkbox"> 横顔の色を使う</label><p id="side-color-status" class="hint" role="status"></p></section>
    <section class="studio-section"><h3>追加写真から奥行きを統合（形状のみ）</h3><p class="hint">斜め 30〜70° の左右の写真・下からの写真で顔を検出し、正面写真の検出点の<strong>奥行き（前後）だけ</strong>を更新します。写真のテクスチャと正面の位置は変わりません。真横の写真は検出できないため、その場合は下の「側貌合わせ」をお使いください。別人・左右の取り違え・鏡像・同じ向きの写真は使わないよう判定しますが、判定は完全ではありません。統合後は3Dの側面表示で確認し、違和感があれば「統合を解除」してください。</p>
    <div class="btn-row"><button id="fusion-apply" class="btn btn-primary" disabled>追加写真から奥行きを統合</button><button id="fusion-clear" class="btn" disabled>統合を解除</button></div><p id="fusion-status" class="status" role="status"></p></section>
    <section class="studio-section"><h3>横顔1枚で、顎下から首のラインを合わせる</h3><p class="hint">まず鼻根から鎖骨まで6か所をタップ。続いて「顎先も指定（おすすめ）」で、顎先（軟組織ポゴニオン）を1か所追加すると、顎下面へ続くカーブも補正できます。写真は横顔1枚のままです。6枚の撮影は不要です。</p><p class="hint">金色の線を写真の輪郭と見比べてください。点をタップして選び、続けて正しい位置をタップすると修正できます。写真に写っていない首の厚み・耳の裏・鼻孔内面の実測には深度スキャンが必要です。</p>
    <div class="btn-row"><label class="field"><span>使う横顔</span><select id="trace-side"><option value="right">右側面</option><option value="left">左側面</option></select></label><button id="trace-start" class="btn">6点を指定</button><button id="trace-undo" class="btn">1点戻す</button><button id="trace-reset" class="btn">補正を解除</button></div>
    <p id="trace-status" class="status" role="status"></p><canvas id="trace-canvas" class="trace-canvas" hidden></canvas><div class="btn-row"><button id="trace-pg" class="btn" hidden>顎先も指定（おすすめ）</button><button id="trace-apply" class="btn btn-primary" hidden>輪郭を3Dに反映する</button></div></section>
    <section class="studio-section"><h3>iPhone・iPadの深度スキャン／院内スキャナ</h3><p class="hint">TrueDepth／LiDAR対応の3Dスキャンアプリや院内スキャナで、両耳・鼻孔・顎下・首・鎖骨まで撮影したファイルを読み込みます。<strong>SafariからはTrueDepthの深度センサーを直接使えません。</strong>スキャンアプリでPLY／OBJ／STLを書き出し、端末（ファイルApp）に保存してから、ここで読み込んでください。スキャン側もクラウド送信せず端末保存できる設定を選んでください。</p>
    <p class="hint">PLY（ASCII／バイナリ、頂点カラー・点群対応）・OBJ（ASCII）・STL（ASCII／バイナリ）、40MB・25万頂点まで。「原形状を確認」の画面で鼻根・鼻尖・オトガイの3点をタップすると、写真から作った顔モデルへ位置合わせし、顎の調整（治療変形）と軟組織分析をスキャン上でも使えます。精度・欠損は撮影機器と撮り方に依存します。</p>
    <div class="btn-row"><label class="btn">スキャンを読み込む（PLY/OBJ/STL）<input id="scan-input" type="file" accept="${SCAN_EXTENSIONS.join(',')}" hidden></label><button id="scan-show" class="btn" disabled>原形状を確認・顔モデルに合わせる</button><button id="scan-save" class="btn" disabled>元のファイルを保存</button><button id="scan-remove" class="btn" disabled>取り外す</button></div>
    <div class="studio-fields"><label class="field"><span>撮影機器・アプリ（任意）</span><input id="scan-source" maxlength="100" placeholder="例：iPhone TrueDepth／スキャナ名"></label><label class="field"><span>スキャンの座標単位</span><select id="scan-unit"><option value="unknown">不明（3点から推定する）</option><option value="mm">mm</option><option value="m">m</option></select></label></div><p id="scan-info" class="hint" role="status"></p></section>
    <p class="hint">追加写真・輪郭・スキャン（位置合わせを含む）は「症例保存」または「再開用JSON」に一緒に保存されます。</p>`;
  document.body.append(dialog);dialog.querySelector('[data-dismiss]').onclick=closeCapture;
  const scanDialog=document.createElement('dialog');scanDialog.id='scan-dialog';scanDialog.className='sheet studio-sheet';
  // 位置合わせの操作と案内は立体の上に置き、タップ中にスクロールしなくても次の点が分かるようにする
  scanDialog.innerHTML=`<div class="sheet-head"><h2>読み込んだスキャン原形状</h2><button class="icon-btn" aria-label="閉じる">×</button></div><p class="hint">ドラッグで回転、2本指／ホイールで拡大。この画面の形状は元ファイルのままで、治療変形は適用していません。</p>
    <div class="btn-row"><button id="scan-fit-start" class="btn btn-primary">3点をタップして合わせる</button><button id="scan-fit-undo" class="btn" hidden>1点戻す</button><button id="scan-fit-cancel" class="btn" hidden>やめる</button><button id="scan-fit-clear" class="btn" disabled>位置合わせを解除</button><button id="scan-turn" class="btn">上下を反転</button><button id="scan-home" class="btn">向きを戻す</button></div>
    <p id="scan-fit-status" class="status" role="status"></p><div id="scan-viewer" class="scan-viewer"></div>
    <p class="hint">顔モデルに合わせる：スキャン上で<strong>鼻根 → 鼻尖 → オトガイ（軟組織ポゴニオン）</strong>の順に3点をタップすると、写真から作った顔モデルへ相似変換（尺度・回転・平行移動）で合わせ、続けて表面全体でICPの微調整をします。合わせた後は主画面の「実測スキャンを表示」で写真の顔に重ねて確認でき、顎の調整（治療変形）がスキャンにも追従します。分析画面では「実測スキャン上の点」を選べます。残差は顔モデルの点とスキャン表面の距離（mm）で、写真由来の顔モデル自体の推定誤差を含みます。</p>`;
  document.body.append(scanDialog); let scanViewer=null, scanCache=null, scanBlob=null, viewerGetter=getViewer;
  let fitTaps=[], picking=false, downAt=null, overlayToken=0;
  scanDialog.querySelector('.icon-btn').onclick=()=>scanDialog.close();
  scanDialog.addEventListener('close',()=>{scanViewer?.clear();picking=false;fitTaps=[];});
  let traceImage=null, points=[], pogonion=null, pickingPg=false, selected=null, traceSlot='right', generation=0;
  const thumbnails = new WeakMap();
  const THUMB_SIZE = 256;
  let thumbnailWork = Promise.resolve(), thumbnailGeneration = 0;
  const data=()=>getState().capture;
  // 同じ症例IDの再読込も別の有効期間として扱う。写真枠同士の並行読込は妨げない。
  let lifetime=0;
  const loads=new Map();
  function currentLoad(key) {
    const token=loads.get(key), epoch=lifetime, capture=data(), caseUid=getState().clinical.caseUid, opened=dialog.open;
    return ()=>epoch===lifetime && token===loads.get(key) && capture===data() && caseUid===getState().clinical.caseUid && (!opened || dialog.open);
  }
  function beginLoad(key) { loads.set(key,(loads.get(key)||0)+1);return currentLoad(key); }
  function invalidateLoads() { lifetime++;thumbnailGeneration++;resetTrace(); }
  function closeCapture() { invalidateLoads();dialog.close(); }
  dialog.addEventListener('cancel',invalidateLoads);
  // close通知が再表示より遅く届いても、新しく始めた操作は取り消さない。
  dialog.addEventListener('close',()=>{if(!dialog.open)invalidateLoads();});
  const fail=e=>{ $('capture-status').textContent=e.message || String(e); };
  const mainViewer=()=>{ try { return viewerGetter?.() || null; } catch { return null; } };
  async function photoCanvas(blob, limit=2048) {
    if(blob.size>40*1024*1024) throw new Error('写真は40MB以下にしてください。');
    const resized = !blob.type || blob.type === 'image/jpeg' ? await tryResizeJpeg(blob, limit) : null;
    if (resized) {
      try { return drawPhoto(resized, resized.width, resized.height, limit); }
      finally { resized.close(); }
    }
    const url=URL.createObjectURL(blob); const img=new Image();
    try {
      if (limit === THUMB_SIZE) {
        // WebKit の decode() は原寸展開を指示する。サムネイルは読み込みだけを待つ。
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
      } else { img.src = url; await img.decode(); }
      return drawPhoto(img, img.naturalWidth, img.naturalHeight, limit);
    } finally { URL.revokeObjectURL(url); }
  }
  function drawPhoto(source, width, height, limit) {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = scaledPhotoSize(width, height, limit);
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  }
  function rememberThumbnail(key, source) {
    let canvas;
    try {
      canvas = drawPhoto(source, source.width, source.height, THUMB_SIZE);
      const url = canvas.toDataURL('image/jpeg', 0.82);
      if (!url.startsWith('data:image/')) return '';
      thumbnails.set(key, url);
      return url;
    } catch { return ''; }
    finally { if (canvas) canvas.width = 0; }
  }
  function showThumbnail(preview, label, blob, source, request) {
    const key = source || blob;
    function show(url) {
      if (!url) { preview.textContent = '小さな画像を表示できませんでした。'; return; }
      const img = new Image();
      img.alt = label;
      img.src = url;
      preview.replaceChildren(img);
    }
    const url = thumbnails.get(key);
    if (url) { show(url); return; }
    if (source) { show(rememberThumbnail(key, source)); return; }
    if (!dialog.open) return;
    preview.textContent = '小さな画像を作っています…';
    // 旧症例は一覧を開いた時だけ、1 枚ずつ作る。閉じたり症例を替えたりした場合は残りを読まない。
    const current = () => dialog.open && thumbnailGeneration === request;
    thumbnailWork = thumbnailWork.then(async () => {
      if (!current()) return;
      let canvas;
      try {
        const cached = thumbnails.get(key);
        if (cached) { show(cached); return; }
        canvas = await photoCanvas(blob, THUMB_SIZE);
        if (current()) show(rememberThumbnail(key, canvas));
      } catch {
        if (current()) preview.textContent = '小さな画像を表示できませんでした。';
      } finally { if (canvas) canvas.width = 0; }
    });
  }
  const png=canvas=>new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('写真を変換できません。')),'image/png'));
  async function addPhoto(slot,blob) {
    const isCurrent=beginLoad(`photo:${slot}`);
    if(traceSlot===slot)resetTrace();
    $('capture-status').textContent='写真を読み込み、表示用の画像を作っています…';
    let canvas;
    try {
      canvas=await photoCanvas(blob);
      if(!isCurrent())return false;
      const prepared=await png(canvas);
      if(!isCurrent())return false;
      const displayPhoto=['image/png','image/jpeg','image/webp'].includes(blob.type) ? blob : prepared;
      rememberThumbnail(displayPhoto, canvas);
      data().photos[slot]=displayPhoto;
      if(data().photos[slot]!==blob) (data().originalPhotos??={})[slot]=blob;
      else if(data().originalPhotos) delete data().originalPhotos[slot];
      delete data().sideViews[slot];
      if(data().trace?.slot===slot) { data().trace=null;rebuild(); }
      syncSideColors();
      render();$('capture-status').textContent='写真を取り込みました。端末への症例保存は「症例保存」から行います。';
      if(data().depthFusion) $('fusion-status').textContent='追加写真が変わりました。奥行きの統合は前の写真のままです。必要なら「追加写真から奥行きを統合」をやり直してください。';
      return true;
    } catch(err) { if(!isCurrent())return false;throw err; }
    finally { if (canvas) canvas.width = 0; }
  }
  // --- 追加写真からの奥行き統合（multiview.js）。検出は写真ごとに1回だけ行い、同じ Blob は使い回す ---
  const viewCache=new WeakMap();
  const sideSlots=['left','right'], layers=new Map();
  function getView(blob) {
    if (!viewCache.has(blob)) viewCache.set(blob,detectViewLandmarks(blob));
    return viewCache.get(blob);
  }
  function updateColorStatus() {
    const capture=data(), slots=sideSlots.filter(slot=>capture.photos[slot]);
    const toggle=$('side-color');
    const mirrored=capture.camera?.mirrored===true;
    toggle.disabled=!slots.length || mirrored;
    toggle.checked=!toggle.disabled && capture.sideColor;
    const used=slots.filter(slot=>layers.get(slot)?.layer);
    let message='左右の斜め写真を追加すると、写っている側の頬や下顎の色を使えます。';
    if (slots.length && mirrored) message='鏡像で撮影した記録があるため、正面写真の色を表示しています。';
    else if (slots.length && !capture.sideColor) message='正面写真の色を表示しています。';
    else if (slots.some(slot=>layers.get(slot)?.pending)) message='横顔の写真を合わせています…';
    else if (used.length) message=used.map(slot=>CAPTURE_SLOTS[slot]).join('・')+'の色を使用中です。';
    else if (slots.length) message='横顔を合わせられなかったため、正面写真の色を表示しています。';
    $('side-color-status').textContent=message;
  }
  async function prepareColor(slot, entry, capture, face) {
    const {blob}=entry, current=()=>layers.get(slot)===entry && data()===capture && getState().face===face && capture.photos[slot]===blob;
    let canvas;
    try {
      const view=capture.sideViews[slot] ?? (await getView(blob)).view;
      if (!current() || !view) return;
      capture.sideViews[slot]={width:view.width,height:view.height,points:view.points};
      const state=getState(), triangles=state.topo.render;
      const front=face.points.map((p,i)=>({...p,z:capture.depthFusion?.frontZ?.[i]??p.z}));
      const registration=registerSide(slot,front,view,triangles,state.topo.faceOval);
      if (!registration) return;
      canvas=await photoCanvas(blob,1024);
      if (!current()) return;
      entry.layer=makeSideLayer(state.photoCanvas,canvas,front,view,registration,triangles);
      if (entry.layer) canvas=null; // 色補正したキャンバスは差し替えや症例切替まで保つ。
      mainViewer()?.setSideLayer(slot,entry.layer,capture.sideColor);
    } catch {
      if (current()) {
        mainViewer()?.setSideLayer?.(slot,null,false);
        if (entry.layer) entry.layer.canvas.width=0;
        entry.layer=null;
      }
    } finally {
      if (canvas) canvas.width=0;
      entry.pending=false;
      if (current()) updateColorStatus();
    }
  }
  function dropLayer(slot) {
    mainViewer()?.setSideLayer?.(slot,null,false);
    const entry=layers.get(slot);
    if (entry?.layer) entry.layer.canvas.width=0;
    layers.delete(slot);
  }
  function syncSideColors() {
    const capture=data(), face=getState().face, viewer=mainViewer();
    for (const slot of sideSlots) {
      const blob=capture.photos[slot];
      let entry=layers.get(slot);
      if (entry && (entry.blob!==blob || entry.face!==face || capture.camera?.mirrored===true)) { dropLayer(slot); entry=null; }
      if (entry) viewer?.setSideLayer?.(slot,entry.layer,capture.sideColor);
      else if (blob && face && capture.sideColor && capture.camera?.mirrored!==true && viewer?.setSideLayer) {
        entry={blob,face,layer:null,pending:true};
        layers.set(slot,entry);
        void prepareColor(slot,entry,capture,face);
      }
    }
    updateColorStatus();
  }
  $('side-color').onchange=e=>{data().sideColor=e.target.checked;syncSideColors();};
  const slotLabel=slot=>CAPTURE_SLOTS[slot]||slot;
  const fusionSummary=fusion=>{ if(!fusion) return ''; const used=(fusion.views||[]).filter(v=>v.used); const k=fusion.stats?.depthScale; return `奥行きを統合済み${fusion.source==='auto-capture'?'（自動撮影）':''}：使用 ${used.length} 枚（${used.map(v=>`${slotLabel(v.slot)} ${Math.round(v.yawDeg??0)}°/${Math.round(v.pitchDeg??0)}°`).join('・')||'なし'}）${Number.isFinite(k)?`・奥行き倍率 ${k.toFixed(2)}`:''}${fusion.check?.status==='confirmed'?'・確認用の写真で鼻の形を確認済み':''}。`; };
  async function runFusion() {
    const photos=VIEW_SLOTS.map(slot=>[slot,data().photos[slot]]);
    if(!photos.some(([,blob])=>blob)) throw new Error('左右の横顔か、下からの写真を先に追加してください。');
    $('fusion-status').textContent='追加写真の顔を検出しています…';
    // 症例IDは同じ症例の読み直しでも変わらないため、追加写真の入れ物（capture）が同じかも確かめる（PR #9 の考え方に合わせる）
    const current=getState().clinical.caseUid, capture=data(), views=[], notes=[];
    for(const [slot,blob] of photos) {
      if(!blob) continue;
      const r=await getView(blob);
      if(current!==getState().clinical.caseUid||capture!==data()) return null;   // 途中で別の写真・症例（同じ症例の読み直しを含む）に切り替わった
      if(r.view) views.push({slot,...r.view}); else notes.push(`${slotLabel(slot)}：${r.reason}`);
    }
    // 検出を待つ間に追加写真が差し替え・削除されたら、古い検出結果で統合しない
    if(photos.some(([slot,blob])=>data().photos[slot]!==blob)) { $('fusion-status').textContent='検出中に追加写真が変わりました。もう一度「追加写真から奥行きを統合」を押してください。'; return null; }
    const face=getState().face, existing=data().depthFusion;
    const front=face.points.map((p,i)=>({x:p.x,y:p.y,z:existing?.frontZ?.[i]??p.z}));   // 既に統合済みなら融合前の z から
    const res=views.length?fuseDepth({front,views,pxPerMm:face.pxPerMm,adjacency:getState().adjacency}):null;
    for(const v of res?.views||[]) notes.push(`${slotLabel(v.slot)}：${v.used?`使用（向き ${Math.round(v.yawDeg)}°／${Math.round(v.pitchDeg)}°、残差 ${Number.isFinite(v.rmsMm)?v.rmsMm.toFixed(1):'-'} mm）`:`不使用（${v.reason}）`}`);
    const used=res?res.views.filter(v=>v.used):[];
    if(!used.length) { $('fusion-status').textContent=`使える追加写真がありませんでした。${notes.join(' ')}`; return null; }
    const record=depthFusionRecord(res);
    applyFusion?.(record);
    const status=`奥行きを更新しました：使用 ${used.length} 枚、奥行き倍率 ${res.stats.depthScale.toFixed(2)}、検出点の変化 RMS ${Number.isFinite(res.stats.changedRmsMm)?res.stats.changedRmsMm.toFixed(1):'-'} mm。${notes.join(' ')} 3Dの側面表示で確認してください。`;
    render(); $('fusion-status').textContent=status;
    return record;
  }
  /**
   * 自動撮影（auto-capture.js）の結果を取り込む（2026-10-27）。左右の枠に横顔の写真を入れ、
   * 撮影中に検出した点で奥行きを統合する。各方向の 3 枚目（checks）は統合に使わず、鼻の形の確認だけに使う。
   * @param {{slots:Record<string,{canvas,points}>, views:{slot,frame}[], checks:{slot,frame}[], summary?:string}} o
   * @returns {Promise<{applied:boolean, note:string}|null>} 途中で別の写真・症例に切り替わったら null
   */
  async function applyAutoCapture({ slots={}, views=[], checks=[], summary='' }) {
    const isCurrent=beginLoad('auto'), capture=data();
    const jpeg=canvas=>new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('写真を変換できません。')),'image/jpeg',0.92));
    const blobs={};
    for(const [slot,frame] of Object.entries(slots)) blobs[slot]={blob:await jpeg(frame.canvas),frame};
    if(!isCurrent()||capture!==data()) return null;
    for(const [slot,{blob,frame}] of Object.entries(blobs)) {
      rememberThumbnail(blob, frame.canvas);
      data().photos[slot]=blob;
      if(data().originalPhotos) delete data().originalPhotos[slot];
      // 後で「追加写真から奥行きを統合」を押したときに検出をやり直さない
      const view={points:frame.points,width:frame.width,height:frame.height};
      viewCache.set(blob,{view,reason:''});
      if (sideSlots.includes(slot)) data().sideViews[slot]=view;
    }
    const asView=({slot,frame})=>({slot,points:frame.points,width:frame.width,height:frame.height});
    let applied=false, note, status;
    if(views.length) {
      const face=getState().face;
      const front=face.points.map(p=>({x:p.x,y:p.y,z:p.z}));
      // 同じ撮影の写真なので、横顔の z′ による判定の代わりに確認用の写真と左右の鼻の一致で確かめる（multiview.fuseDepth の sameSession）
      const res=fuseDepth({front,views:views.map(asView),checks:checks.map(asView),sameSession:true,pxPerMm:face.pxPerMm,adjacency:getState().adjacency});
      const used=res.views.filter(v=>v.used);
      if(used.length) {
        res.source='auto-capture';
        applyFusion?.(depthFusionRecord(res));
        applied=true;
        const nose=res.check?.status==='confirmed'&&Number.isFinite(res.check.noseBeforeMm)&&Number.isFinite(res.check.noseAfterMm)?`（確認用の写真での鼻のずれ ${res.check.noseBeforeMm.toFixed(1)} → ${res.check.noseAfterMm.toFixed(1)} mm）`:'';
        status=`横顔 ${used.length} 枚で奥行きを補正しました（奥行き倍率 ${res.stats.depthScale.toFixed(2)}）。${res.check?.reason||''}${nose}`;
        note=res.check?.status==='confirmed'?'自動撮影：横顔で鼻や顔の奥行きを補正しました（確認用の写真で確認済み）':'自動撮影：横顔で奥行きを補正しました';
      } else {
        const reasons=[...new Set(res.views.map(v=>v.reason).filter(Boolean))].slice(0,2).join(' ');
        status=`横顔の写真は奥行きの補正に使いませんでした。正面の写真だけの形です。${reasons}`;
        note='自動撮影：横顔は補正に使わず、正面の写真だけで作りました（理由は「写真を追加」に表示）';
      }
    } else {
      status='横顔の写真が撮れなかったため、正面の写真だけで作りました。';
      note='自動撮影：正面の写真だけで作りました（横顔が撮れませんでした）';
    }
    syncSideColors();
    render();
    $('fusion-status').textContent=`自動撮影：${summary}${status}`;
    return { applied, note };
  }
  $('fusion-apply').onclick=async()=>{ $('fusion-apply').disabled=true; try{ await runFusion(); }catch(err){ $('fusion-status').textContent=`統合できませんでした：${err.message}`; } finally{ $('fusion-apply').disabled=!VIEW_SLOTS.some(k=>data().photos[k]); } };
  $('fusion-clear').onclick=()=>{ applyFusion?.(null); render(); $('fusion-status').textContent='奥行きの統合を解除し、正面写真だけの推定に戻しました。'; };
  function resetTrace() { generation++;traceImage=null;points=[];pogonion=null;pickingPg=false;selected=null;$('trace-canvas').hidden=true;$('trace-apply').hidden=true;$('trace-pg').hidden=true;$('trace-status').textContent=''; }
  const fitSummary=fit=>fit?`位置合わせ済み（残差 ${fit.rmsMm.toFixed(2)} mm・尺度 ${fit.s.toFixed(4)}・単位 ${UNIT_LABEL[fit.unitAssumed]||fit.unitAssumed}）`:'位置合わせ未実施';
  function render() {
    updateColorStatus();
    const thumbnailRequest = ++thumbnailGeneration;
    resetTrace();
    const grid=$('capture-grid');grid.replaceChildren();
    for(const [slot,label] of Object.entries(CAPTURE_SLOTS)) {
      const item=document.createElement('section');item.className='capture-card';item.dataset.captureSlot=slot;
      const front=slot==='front';
      item.innerHTML=`<h3>${front?'① 正面（取り込み済み）':slot==='left'?'② 左の横顔':slot==='right'?'③ 右の横顔':'④ 下から・鼻孔'}</h3><div class="capture-preview"></div>${front?'<p class="hint">最初に取り込んだ正面写真です。</p>':`<label class="btn btn-sm btn-primary">カメラで撮る<input type="file" accept="image/*" capture="environment" data-photo-camera aria-label="${label}を撮影" hidden></label><label class="btn btn-sm">写真を選ぶ<input type="file" accept="image/*" data-photo-library aria-label="${label}の写真を選択" hidden></label>`}<button class="btn btn-sm" data-original>拡大・保存</button>${front?'':'<button class="btn btn-sm" data-remove>削除</button>'}${['left','right'].includes(slot)?'<button class="btn btn-sm" data-profile>側貌合わせにも使う</button>':''}`;
      const photo=data().photos[slot] || (front?getState().originalPhoto:null);
      const frontCanvas=front ? getState().photoCanvas : null;
      if(photo || frontCanvas) showThumbnail(item.querySelector('.capture-preview'), label, photo, frontCanvas, thumbnailRequest);
      else item.querySelector('.capture-preview').textContent='未撮影';
      item.querySelectorAll('input').forEach(input=>{input.onchange=async e=>{const f=e.target.files[0];e.target.value='';if(!f)return;const pending=addPhoto(slot,f), isCurrent=currentLoad(`photo:${slot}`);try{await pending;}catch(err){if(isCurrent())fail(err);} };});
      const remove=item.querySelector('[data-remove]');
      if(remove) {
        remove.disabled=!photo;
        remove.onclick=()=>{
          beginLoad(`photo:${slot}`);
          delete data().photos[slot];
          if(data().originalPhotos) delete data().originalPhotos[slot];
          delete data().sideViews[slot];
          if(data().trace?.slot===slot){data().trace=null;rebuild();}
          syncSideColors();
          render();
          if(data().depthFusion) $('fusion-status').textContent='追加写真を削除しました。奥行きの統合は削除前の写真のままです。必要なら統合をやり直すか解除してください。';
        };
      }
      item.querySelector('[data-original]').disabled=!photo;
      item.querySelector('[data-original]').onclick=()=>showPhoto(photo,label,data().originalPhotos?.[slot]||photo,frontCanvas);
      if(item.querySelector('[data-profile]')) { item.querySelector('[data-profile]').disabled=!photo;item.querySelector('[data-profile]').onclick=async()=>{
        const current=beginLoad('profile'), slotCurrent=currentLoad(`photo:${slot}`);
        const isCurrent=()=>current() && slotCurrent() && data().photos[slot]===photo;
        try{const applied=await loadProfile(photo,isCurrent);if(applied && isCurrent())closeCapture();}catch(err){if(isCurrent())fail(err);}
      }; }
      grid.append(item);
    }
    $('fusion-apply').disabled=!VIEW_SLOTS.some(k=>data().photos[k]);$('fusion-clear').disabled=!data().depthFusion;
    if(!$('fusion-status').textContent) $('fusion-status').textContent=fusionSummary(data().depthFusion);
    const f=getState().face, top=f.norm[10].y, chin=f.norm[152].y, spare=(1-chin)/Math.max(.01,chin-top);
    const missing=['left','right','basal'].filter(k=>!data().photos[k]).map(k=>CAPTURE_SLOTS[k]);
    $('capture-coverage').textContent=`取り込み済み：${4-missing.length} / 4方向（追加は任意）。正面：${f.width} × ${f.height}px。${spare<.65?'顎の下の余白が少ないため、鎖骨まで写るよう撮り直すのがおすすめです。':'顎下の余白があります。耳・鎖骨が写っているか原写真も確認してください。'} 追加写真：${missing.length?missing.join('・')+'が未撮影':'3方向がそろいました'}。${data().trace?'側貌輪郭で補正済み。':'首の奥行きは概形です。'}`;
    $('scan-source').value=data().scan?.source||'';$('scan-unit').value=data().scan?.unit||'unknown';
    for(const id of ['scan-show','scan-save','scan-remove']) $(id).disabled=!data().scan;
    $('scan-info').textContent=data().scan?`${data().scan.name} ／ ${(data().scan.blob.size/1048576).toFixed(1)} MB ／ 元ファイルのまま保存 ／ ${fitSummary(data().scan.fit)}${scaleState().refit?`。${REFIT_MESSAGE}。`:''}`:'スキャンは未登録です。';
  }
  const photoDialog=document.createElement('dialog');photoDialog.className='sheet studio-sheet';photoDialog.innerHTML='<div class="sheet-head"><h2></h2><button class="icon-btn" aria-label="閉じる">×</button></div><label class="field"><span>拡大（鼻孔や輪郭の確認）</span><input id="capture-photo-zoom" type="range" min="100" max="400" step="10" value="100"></label><p id="capture-photo-status" class="status" role="status"></p><div class="capture-zoom"><img class="capture-original" alt="撮影した写真"></div><button class="btn">この写真を保存</button><p class="hint">拡大つまみと画面のスクロールで、鼻孔・顎下・耳の輪郭を確認できます。</p>';
  document.body.append(photoDialog);let previewUrl='';photoDialog.querySelector('.icon-btn').onclick=()=>photoDialog.close();
  photoDialog.onclose=()=>{if(!photoDialog.open)clearPhotoPreview();};
  function clearPhotoPreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    photoDialog.querySelector('img').removeAttribute('src');
  }
  $('capture-photo-zoom').oninput=e=>{photoDialog.querySelector('img').style.width=e.target.value+'%';};
  async function showPhoto(blob,label,original,source){
    clearPhotoPreview();
    $('capture-photo-zoom').value='100';
    photoDialog.querySelector('img').style.width='100%';
    photoDialog.querySelector('h2').textContent=label;
    const ext=({ 'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/heic':'heic','image/heif':'heif','image/avif':'avif' })[original.type]
      || /\.([a-z0-9]{1,8})$/i.exec(original.name||'')?.[1] || 'image';
    photoDialog.querySelector('.btn').textContent='元の写真を保存';
    photoDialog.querySelector('.btn').onclick=()=>saveFile(`ozaki-photo-${Date.now()}.${ext}`,original).catch(fail);
    const status = $('capture-photo-status');
    status.textContent='拡大表示用の写真を準備しています…';
    photoDialog.showModal();
    const request = beginLoad('photo-preview');
    const current = () => photoDialog.open && request();
    let temporary;
    try {
      if (!source) temporary = await photoCanvas(blob);
      if (!current()) return;
      const preview = await png(source || temporary);
      if (!current()) return;
      previewUrl = URL.createObjectURL(preview);
      photoDialog.querySelector('img').src = previewUrl;
      status.textContent='';
    } catch {
      if (current()) status.textContent='写真を表示できませんでした。元のファイルは保存できます。';
    } finally { if (temporary) temporary.width = 0; }
  }
  function drawTrace(){const c=$('trace-canvas');c.width=traceImage.width;c.height=traceImage.height;const ctx=c.getContext('2d');ctx.drawImage(traceImage,0,0);ctx.lineWidth=Math.max(2,c.width/300);ctx.strokeStyle='#e2bd6d';ctx.fillStyle='#e2bd6d';ctx.font=`bold ${Math.max(18,c.width/35)}px sans-serif`;
    let validation='';
    if(points.length===6) try {
      const aspect=c.width/c.height, knots=neckTrace(points,aspect,pogonion), curve=neckDepthCurve(knots);
      const h=points[2][1]-points[0][1], direction=Math.sign(points[1][0]-points[0][0]);
      ctx.beginPath();
      for(let i=0;i<=160;i++){const y=knots[0][0]+(knots.at(-1)[0]-knots[0][0])*i/160;const px=(points[2][0]-curve(y)*h/direction/aspect)*c.width, py=(points[2][1]+y*h)*c.height;if(i)ctx.lineTo(px,py);else ctx.moveTo(px,py);}
      ctx.stroke();
    } catch(e) { validation=e.message; }
    [...points,...(pogonion?[pogonion]:[])].forEach((p,i)=>{ctx.strokeStyle=selected===i?'#fff':'#e2bd6d';ctx.beginPath();ctx.arc(p[0]*c.width,p[1]*c.height,c.width/(selected===i?75:140),0,Math.PI*2);ctx.stroke();ctx.fillText(i===6?'Pg':String(i+1),p[0]*c.width+c.width/100,p[1]*c.height);});
    $('trace-status').textContent=selected!==null?'選んだ点の正しい位置をタップしてください。':pickingPg?'顎先（顎の最も前へ出たところ）をタップしてください。':points.length<6?`${points.length+1}/6：${STEPS[points.length]}をタップ`:validation||`${pogonion?'6点＋顎先':'6点'}の線を確認して「輪郭を3Dに反映する」を押してください。`;
    $('trace-apply').hidden=points.length!==6;$('trace-apply').disabled=pickingPg||selected!==null||!!validation;
    $('trace-pg').hidden=points.length!==6;$('trace-pg').textContent=pickingPg?'顎先の指定をキャンセル':pogonion?'顎先を指定し直す':'顎先も指定（おすすめ）';
  }
  $('trace-side').onchange=resetTrace;
  $('trace-start').onclick=async()=>{
    resetTrace();const token=generation, current=currentLoad('trace');traceSlot=$('trace-side').value;
    const slot=traceSlot, blob=data().photos[slot], slotCurrent=currentLoad(`photo:${slot}`);
    const isCurrent=()=>current() && slotCurrent() && token===generation && data().photos[slot]===blob;
    if(!blob){$('trace-status').textContent='先にこの方向の横顔写真を追加してください。';return;}
    try{const img=await photoCanvas(blob);if(!isCurrent())return;traceImage=img;const saved=data().trace?.slot===slot?data().trace:null;points=saved?structuredClone(saved.points):[];pogonion=saved?.pogonion?structuredClone(saved.pogonion):null;$('trace-canvas').hidden=false;drawTrace();}catch(e){if(isCurrent())fail(e);}
  };
  $('trace-canvas').onclick=e=>{if(!traceImage)return;const r=e.target.getBoundingClientRect(),p=[Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))];
    if(pickingPg){pogonion=p;pickingPg=false;}else if(selected!==null){if(selected===6)pogonion=p;else points[selected]=p;selected=null;}
    else if(points.length<6)points.push(p);
    else {let best=23;[...points,...(pogonion?[pogonion]:[])].forEach((q,i)=>{const distance=Math.hypot((p[0]-q[0])*r.width,(p[1]-q[1])*r.height);if(distance<best){best=distance;selected=i;}});}
    drawTrace();};
  $('trace-pg').onclick=()=>{selected=null;pickingPg=!pickingPg;drawTrace();};
  $('trace-undo').onclick=()=>{if(traceImage){if(selected!==null)selected=null;else if(pickingPg)pickingPg=false;else if(pogonion)pogonion=null;else points.pop();drawTrace();}};
  $('trace-reset').onclick=()=>{data().trace=null;resetTrace();rebuild();$('trace-status').textContent='表示用の概形に戻しました。';};
  $('trace-apply').onclick=()=>{try{const aspect=traceImage.width/traceImage.height; const knots=neckTrace(points,aspect,pogonion); data().trace={slot:traceSlot,points:structuredClone(points),pogonion:structuredClone(pogonion),aspect,knots};rebuild();$('trace-status').textContent='側貌輪郭を反映しました。3Dの側面・下からの表示で確認してください。顎先自体は正面写真からの推定で、首の厚みは実測ではありません。';}catch(e){$('trace-status').textContent=e.message;}};

  // ---- 実測スキャン: 読み込み・原形状・位置合わせ・主画面への重ね表示 ----
  /** 登録済みスキャンの解析結果（頂点・面）をキャッシュする。Blob が変わったときだけ読み直す */
  async function ensureScanCache(){
    const scan=data().scan; if(!scan) throw new Error('スキャンは未登録です。');
    if(scan.blob!==scanBlob){ const parsed=parseScan(await scan.blob.arrayBuffer(),scan.name); if(scan!==data().scan) throw new Error('スキャンが差し替えられました。'); scanCache=parsed; scanBlob=scan.blob; }
    return scanCache;
  }
  async function importScan(file){
    const isCurrent=beginLoad('scan');
    try{
      if(file.size>40*1024*1024)throw new Error('スキャンは40MB以下にしてください。');
      const bytes=await file.arrayBuffer();if(!isCurrent())return false;
      const parsed=parseScan(bytes,file.name);
      dropOverlayCache();scanCache=parsed;scanBlob=file;data().scan={blob:file,name:file.name||`scan.${parsed.format}`,unit:'unknown',source:''};
      render();$('scan-info').textContent=`${parsed.format.toUpperCase()}: ${parsed.vertexCount.toLocaleString()}頂点・${parsed.triangleCount.toLocaleString()}面を読み込みました。「原形状を確認・顔モデルに合わせる」で3点をタップすると写真の顔モデルへ位置合わせできます。`;
      syncScanOverlay().catch(()=>{});
      return true;
    }catch(err){if(!isCurrent())return false;throw err;}
  }
  // 重ね表示の前計算（スキャン頂点のモデル枠座標と、治療変位の受け渡しの重み）。入力が同じなら作り直さない。
  // 2026-10-22 レビュー: rebuildModel のたびに25万頂点の重みを同期で作り直し、奥行きつまみのドラッグ中に止まっていた。
  let overlayCache=null, transferTimer=0, lastModelChangeAt=-Infinity;
  /** NaN 同士も同じとみなす配列の比較（顔モデルの 468 点だけなので毎回比べても軽い） */
  const sameArray=(a,b)=>{ if(!a||!b||a.length!==b.length) return false; for(let i=0;i<a.length;i++){ const x=a[i], y=b[i]; if(x!==y&&!(Number.isNaN(x)&&Number.isNaN(y))) return false; } return true; };
  function dropOverlayCache(){ clearTimeout(transferTimer); transferTimer=0; overlayCache=null; overlayToken++; }
  /**
   * 現在の px/mm（A.mm）で使う fit。位置合わせ後に瞳孔間距離の換算が変わったら、写真 px 上の一致を保つよう s・t を換算する（scan-fit.js の fitAtScale）。
   * refit: スキャンの単位が既知（尺度を固定して合わせた）なのに縮尺が変わったので、合わせ直しを勧める
   */
  function scaleState(scan=data().scan, A=getState().anatomy){
    if(!scan?.fit||!A) return { fit:scan?.fit||null, k:1, rescaled:false, refit:false };
    const r=fitAtScale(scan.fit,A.mm);
    return { ...r, refit:r.rescaled&&KNOWN_UNITS.includes(scan.unit) };
  }
  const showOverlay=(viewer,c,A)=>viewer.setScanOverlay({positions:c.positions,colors:c.scan.colors,indices:c.scan.indices,transfer:c.transfer,pxPerMm:A.mm});
  /**
   * 位置合わせ済みスキャンを主画面の Viewer3D に重ねる（無ければ解除）。写真の読み直し・奥行き変更などで
   * 顔モデルを作り直したあと（app.js の rebuildModel の末尾）にも呼ぶ。戻り値: 重ねたら true
   * - スキャン頂点の位置（applyFitAll）は fit・縮尺・スキャンが同じなら前回のものを使う。
   * - 変位の受け渡しの重み（buildTransfer）は顔モデルの点が前回と同じなら再利用する。顔モデルが短い間隔で変わり続ける間は
   *   前回の重みのまま表示し、変化が止まってから TRANSFER_IDLE_MS 後に1回だけ作り直す。
   */
  async function syncScanOverlay(){
    const viewer=mainViewer(); if(!viewer) return false;
    const token=++overlayToken, scan=data().scan, A=getState().anatomy;
    clearTimeout(transferTimer); transferTimer=0;
    if(!scan?.fit||!A||!viewer.basePositions){ viewer.setScanOverlay(null); return false; }
    // 解析済みならその場で続ける（await で後回しにすると、その間に分析の再描画が overlay の無い状態を見る）
    if(scan.blob!==scanBlob||!scanCache) { try { await ensureScanCache(); } catch(e) { viewer.setScanOverlay(null); throw e; } }
    if(token!==overlayToken||scan!==data().scan||A!==getState().anatomy) return false;
    const { fit }=scaleState(scan,A);
    const fitKey=[fit.s,...fit.t,...fit.R.flat()].join(',');
    let c=overlayCache;
    if(!c||c.scan!==scanCache||c.fitKey!==fitKey) c=overlayCache={ scan:scanCache, fitKey, positions:applyFitAll(fit,scanCache.positions), model:null, transfer:null };
    const model=modelFrameFromF(A.F.slice(0,MODEL_COUNT),A.mm);
    if(!sameArray(c.model,model)) {
      if(c.transfer&&performance.now()-lastModelChangeAt<TRANSFER_IDLE_MS) {
        transferTimer=setTimeout(()=>{
          transferTimer=0;
          if(token!==overlayToken||c!==overlayCache||scan!==data().scan||A!==getState().anatomy) return;
          c.transfer=buildTransfer(c.positions,model,TRANSFER_OPTIONS); c.model=model; lastModelChangeAt=performance.now();
          showOverlay(viewer,c,A);
        },TRANSFER_IDLE_MS);
      } else { c.transfer=buildTransfer(c.positions,model,TRANSFER_OPTIONS); c.model=model; }
      lastModelChangeAt=performance.now();
    }
    showOverlay(viewer,c,A);
    return true;
  }
  /** 位置合わせ結果の確認事項（対応点の少なさ・残差・縮尺の変更） */
  function fitAdvice(fit){
    const notes=[];
    if(fit.warning) notes.push(fit.warning);
    else if(Number.isFinite(fit.usedVertices)&&fit.usedVertices<MODEL_COUNT*LOW_OVERLAP) notes.push(`スキャンに対応した顔モデルの点が半分未満です。座標単位（mm/m）・タップの順序・スキャンの範囲を確認してください`);
    if(fit.rmsMm>3) notes.push('残差が大きいため、タップ位置・座標単位・スキャンの向き（鏡像）を確認してください');
    if(scaleState().refit) notes.push(REFIT_MESSAGE);
    return notes.map(t=>t.replace(/。$/,''));
  }
  function updateFitControls(){
    const fit=data().scan?.fit;
    $('scan-fit-start').hidden=picking;$('scan-fit-undo').hidden=!picking;$('scan-fit-cancel').hidden=!picking;$('scan-fit-clear').disabled=!fit||picking;
    $('scan-fit-start').textContent=fit?'3点をタップして合わせ直す':'3点をタップして合わせる';
    if(picking) $('scan-fit-status').textContent=`${fitTaps.length+1}/3：スキャン上の ${FIT_LANDMARKS[fitTaps.length][1]} をタップしてください。`;
    else if(fit) $('scan-fit-status').textContent=`${fitSummary(fit)}。ICPで対応した顔モデルの点 ${fit.usedVertices??'—'}/${MODEL_COUNT}${fitAdvice(fit).map(t=>`。${t}`).join('')}。主画面の「実測スキャンを表示」で重ねて確認できます。`;
    else $('scan-fit-status').textContent='未実施。「3点をタップして合わせる」を押し、鼻根・鼻尖・オトガイの順にタップしてください。';
  }
  let fitGeneration = 0;
  async function runFit(points = fitTaps){
    const s=getState(), A=s.anatomy, scan=data().scan;
    if(!A) throw new Error('先に正面写真から顔モデルを作ってください。');
    if(!scan||!scanCache) throw new Error('スキャンが読み込まれていません。');
    const unit=scan.unit, request=++fitGeneration;
    const taps=points.map(p=>p.slice());
    $('scan-fit-status').textContent='位置合わせを計算しています…';
    await new Promise(r=>setTimeout(r,20));
    const modelPositions=modelFrameFromF(A.F.slice(0,MODEL_COUNT),A.mm);
    const modelLandmarks=FIT_LANDMARKS.map(([i])=>[modelPositions[i*3],modelPositions[i*3+1],modelPositions[i*3+2]]);
    // pxPerMm: 位置合わせ時の px/mm を fit に残す（後で瞳孔間距離の換算が変わっても写真 px 上の一致を保てるように）
    if(scan!==data().scan || request!==fitGeneration || unit!==scan.unit || A!==getState().anatomy) return;
    const fit=fitScanToModel({scanPositions:scanCache.positions,taps,modelLandmarks,modelPositions,unit,iterations:25,maxDistMm:8,pxPerMm:A.mm});
    scan.fit=fit;fitTaps=[];
    await syncScanOverlay();
    mainViewer()?.setScanOverlayVisible(true);
    updateFitControls();render();
  }
  $('scan-input').onchange=async e=>{const f=e.target.files[0];e.target.value='';if(!f)return;const pending=importScan(f), isCurrent=currentLoad('scan');try{await pending;}catch(err){if(isCurrent())fail(err);}};
  $('scan-show').onclick=async()=>{
    const current=beginLoad('scan-show'), scanCurrent=currentLoad('scan'), scan=data().scan;
    const isCurrent=()=>current() && scanCurrent() && data().scan===scan;
    try{if(!scan)return;await ensureScanCache();if(!isCurrent())return;picking=false;fitTaps=[];scanDialog.showModal();scanViewer ||= new Viewer3D($('scan-viewer'));scanViewer.resize();scanViewer.setScan(scanCache);scanViewer.setScanMarkers(data().scan?.fit?.taps||null);updateFitControls();}catch(e){if(isCurrent())fail(e);}
  };
  $('scan-turn').onclick=()=>{scanViewer.mesh.rotation.z+=Math.PI;scanViewer.scanMarkers?.rotation.copy(scanViewer.mesh.rotation);scanViewer._needsRender=true;};
  $('scan-home').onclick=()=>{scanViewer.setScan(scanCache);scanViewer.setScanMarkers(picking?fitTaps:(data().scan?.fit?.taps||null));};
  $('scan-save').onclick=()=>{const name=data().scan.name, ext=/\.(ply|obj|stl)$/i.exec(name)?.[1]?.toLowerCase()||'ply';saveFile(`ozaki-scan-original.${ext}`,data().scan.blob).catch(fail);};
  $('scan-remove').onclick=()=>{beginLoad('scan');dropOverlayCache();data().scan=null;scanCache=null;scanBlob=null;scanViewer?.clear();mainViewer()?.setScanOverlay(null);render();};
  $('scan-source').onchange=()=>{if(data().scan)data().scan.source=$('scan-source').value;};
  $('scan-unit').onchange=async()=>{
    const scan=data().scan, unit=$('scan-unit').value;
    if(!scan||scan.unit===unit)return;
    const taps=scan.fit?.taps;
    scan.unit=unit;
    delete scan.fit;
    const request=++fitGeneration;
    dropOverlayCache();
    mainViewer()?.setScanOverlay(null);
    scanViewer?.setScanMarkers(null);
    updateFitControls();render();
    if(taps?.length!==3)return;
    try {
      await ensureScanCache();
      if(scan===data().scan && request===fitGeneration) await runFit(taps);
    } catch(err) {
      if(scan===data().scan && scan.unit===unit) {
        render();
        $('scan-fit-status').textContent=`単位を変更しました。3点を指定し直してください。${err.message}`;
      }
    }
  };
  $('scan-fit-start').onclick=()=>{if(!scanCache||!scanViewer){$('scan-fit-status').textContent='先にスキャンを読み込んでください。';return;}picking=true;fitTaps=[];scanViewer.setScanMarkers([]);updateFitControls();$('scan-fit-status').scrollIntoView?.({block:'start'});};
  $('scan-fit-undo').onclick=()=>{fitTaps.pop();scanViewer?.setScanMarkers(fitTaps);updateFitControls();};
  $('scan-fit-cancel').onclick=()=>{picking=false;fitTaps=[];scanViewer?.setScanMarkers(data().scan?.fit?.taps||null);updateFitControls();};
  $('scan-fit-clear').onclick=()=>{if(data().scan){delete data().scan.fit;}dropOverlayCache();scanViewer?.setScanMarkers(null);mainViewer()?.setScanOverlay(null);updateFitControls();render();};
  $('scan-viewer').addEventListener('pointerdown',e=>{downAt=[e.clientX,e.clientY];});
  $('scan-viewer').addEventListener('click',e=>{
    if(!picking||!scanViewer)return;
    if(downAt&&Math.hypot(e.clientX-downAt[0],e.clientY-downAt[1])>6)return;   // 回転ドラッグはタップにしない
    const r=$('scan-viewer').getBoundingClientRect(), hit=scanViewer.pickScanPoint(e.clientX-r.left,e.clientY-r.top);
    if(!hit){$('scan-fit-status').textContent=`スキャンの面の上をタップしてください（${fitTaps.length+1}/3：${FIT_LANDMARKS[fitTaps.length][1]}）。`;return;}
    fitTaps.push(hit.point);scanViewer.setScanMarkers(fitTaps);
    if(fitTaps.length===3){picking=false;runFit().catch(err=>{fitTaps=[];updateFitControls();$('scan-fit-status').textContent=`位置合わせできませんでした：${err.message}`;});}
    else updateFitControls();
  });
  return { open(){invalidateLoads();$('capture-status').textContent='';dialog.showModal();render();}, addPhoto, importScan, invalidateLoads, syncSideColors,
    reset(input){invalidateLoads();sideSlots.forEach(dropLayer);getState().capture=validateCapture(input);dropOverlayCache();scanCache=null;scanBlob=null;scanViewer?.clear();resetTrace();fitTaps=[];picking=false;$('fusion-status').textContent='';},
    syncScanOverlay, hasScanFit:()=>!!data().scan?.fit, runFusion, applyAutoCapture,
    setViewer(viewer){viewerGetter=typeof viewer==='function'?viewer:()=>viewer;}, hasViewer:()=>!!mainViewer(),
    get scanViewer(){return scanViewer;} };
}
