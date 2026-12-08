import { bindCalibration } from './calibration-ui.js';
import { scaledPhotoSize, tryResizeJpeg } from './photo-resize.js';
import { createCaptureUI } from './capture-ui.js';
import { createClinicalUI } from './clinical-ui.js';
import { createBackupUI } from './backup-ui.js';
import { createStorageGuard } from './storage-guard.js';
import { clinicalRecord, validateCapture, normalizeCaseNo, normalizeChartNo, faceSnapshotForSave } from './studio-data.js';
/**
 * app.js
 * アプリ全体の制御:
 *   写真取り込み（カメラ/ファイル）→ 顔検出 → 3D顔モデル構築 → シミュレーション画面
 *   （大きな3D/写真表示 ＋ 画面下部のつまみ ＋ 顔の上のドラッグ用つまみ）→ 比較画像の保存。
 *   軟組織反応比率の設定と過去症例CSVによる較正。
 */

import {
  initFaceEngine, detectFace, refineContourDepth, supportsWasmSimd, getMeshTopology,
} from './face-engine.js';
import {
  PARAM_GROUPS, PARAMS, PRESETS, DEFAULT_RATIOS, RATIO_LABELS, LM, MAX_RATIO, isValidRatio, withSetbackFallback,
  defaultParams, presetParams, buildAnatomy, buildFields, computeField, measure, describeParams, buildAdjacency,
} from './simulation.js';
import { triangulate, filterSliverTriangles, withBorderPoints, drawWarped } from './warp.js';
import { Viewer3D, GHOST_LIPS } from './viewer3d.js';
import { buildMouth } from './mouth.js';
import { saveCase, listCases, getCase, deleteCase, refreshCaseSizes, formatCaseDate } from './cases.js';
import { applyLipClosure } from './lip-closure.js';
import { createAnalysisUI, DEFAULT_ANALYSIS_OPTIONS } from './analysis-ui.js';
import { validateFaceSnapshot, buildExportModel, createPly, createGlb, canvasBlob, createCaseBlob, parseCaseFile, PATIENT_IMAGE_NOTICE } from './exports.js';
import { fuseDepth, depthFusionRecord } from './multiview.js';
import { buildTransfer, modelFrameFromF } from './scan-fit.js';
import { createGuideUI } from './guide.js';
import { createExplanationUI } from './explanation.js';
import { runAutoCapture, planCaptureUse, captureSummary, videoCaptureSource, frontPhotoIssue, GROUP_LABELS, FRAMES_PER_GROUP, REQUIRED_GROUPS } from './auto-capture.js';

const STORAGE_KEY = 'ozaki-sim-ratios-v2';
const UI_KEY = 'ozaki-sim-ui-v1';
const MAX_IMAGE_SIZE = 2048; // 処理用画像の最大辺(px)

// Artifact（claude.ai 上の配信）などで、ビルド時に注入される実行環境設定。
const RUNTIME = window.__SIM_RUNTIME || null;
const IS_EMBEDDED = !!RUNTIME;

// 標準メッシュが取得できない場合の口唇ランドマーク
const LIPS_FALLBACK = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 185, 40, 39, 37, 0, 267, 269, 270,
  409, 78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 191, 80, 81, 82, 13, 312, 311, 310, 415];

// ---------------------------------------------------------------------------
// アプリ状態
// ---------------------------------------------------------------------------
const state = {
  face: null,          // detectFace の結果
  photoCanvas: null,   // 取り込んだ写真（処理解像度）
  originalPhoto: null, // 元ファイル／カメラ画像。端末内の保存用
  caseLabel: '',
  clinical: clinicalRecord(),
  capture: validateCapture(),
  lipClosure: true,    // 口唇の閉鎖を保つ表示補助（生体反応モデルとは分離）
  analysisOptions: structuredClone(DEFAULT_ANALYSIS_OPTIONS),
  topo: null,          // { tess, render, lips }
  anatomy: null,
  warp: null,          // { pointsExt, triangles } 2D 表示用
  params: defaultParams(),
  preset: 'none',
  ratios: loadRatios(),
  field: null,
  rawField: null,
  metrics: null,
  morphT: 1,
  group: 'mand',
  mode: '3d',          // '3d' | '2d'
  focus: 'face',       // 'face' | 'mouth'
  ui: loadUi(),
  depth: 100,          // 奥行き補正（%）
  adjacency: null,
  mouth: null,
  profile: { src: null, canvas: null, flip: false, scale: 100, dy: 0, dz: 0, rot: 0, opacity: 55 },
  align: null,         // 3点位置合わせの途中経過
  wipe: false,         // 写真表示の左右比較
  wipeX: 0.5,
  hist: { stack: [], idx: -1, timer: null },
};

// 側貌合わせタブのつまみ
const PROFILE_TAB = { id: 'profile', label: '側貌合わせ' };
const PROFILE_PARAMS = [
  { id: 'depth', label: '奥行き補正', unit: '%', min: 50, max: 200, step: 1, def: 100, ends: ['浅く', '深く'] },
  { id: 'opacity', label: '写真の濃さ', unit: '%', min: 0, max: 100, step: 1, def: 55, ends: ['薄く', '濃く'], photo: true },
  { id: 'scale', label: '写真の大きさ', unit: '%', min: 20, max: 400, step: 1, def: 100, ends: ['小さく', '大きく'], photo: true },
  { id: 'dz', label: '写真の前後', unit: 'mm', min: -120, max: 120, step: 0.5, def: 0, ends: ['後方', '前方'], photo: true },
  { id: 'dy', label: '写真の上下', unit: 'mm', min: -120, max: 120, step: 0.5, def: 0, ends: ['下', '上'], photo: true },
  { id: 'rot', label: '写真の回転', unit: '°', min: -30, max: 30, step: 0.5, def: 0, ends: ['反時計', '時計回り'], photo: true },
];

let viewer = null;
let analysisUI = null;
let guideUI = null;
let explanationUI = null;
let captureUI = null;
let clinicalUI = null;
let backupUI = null;
let storageGuard = null;
let cameraStream = null;
let cameraFacing = 'user';
let activeCameraFacing = null;
let cameraGeneration = 0;
const knobs = {};
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------------------
async function main() {
  storageGuard = createStorageGuard({ embedded: IS_EMBEDDED, refreshCases: refreshCaseList });
  backupUI = createBackupUI({ listCases, getCase, saveFile, refreshCases: refreshCaseList, updateCaseSizes: refreshCaseSizes, onBackup: async (info) => {
    await storageGuard.recordBackup(info);
    await refreshCaseList();
  } });
  $('startup-backup-open').hidden = false;
  $('startup-backup-open').onclick = backupUI.openRecovery;
  bindPhotoInputs();
  bindWorkspace();
  bindSettings();
  bindCompare();
  bindCases();
  bindProfile();
  buildPresetSelect();
  buildDockTabs();
  renderDock();

  viewer = new Viewer3D($('viewer3d'), { interactiveResolution: true });
  // 2本指の平行移動・ピンチは、顔の上のつまみに触れた指も含めて数える（2026-10-27 院長の要望）。
  // 2本目の指が触れたら、1本目で始まったつまみのドラッグは取り消して元の値に戻す
  viewer.setGestureRoot($('stage'), (t) => !!t.closest('#viewer3d, .handle'));
  viewer.onMultiTouch = cancelHandleDrags;
  viewer.onFrame = () => { if (state.mode === '3d') updateHandles(); };
  viewer.onUserRotate = () => setActive('[data-view]', null);
  viewer.onScanOverlayChange = (overlay) => {
    const b = $('btn-scan-overlay');
    b.hidden = !overlay;
    const on = !!overlay && viewer.scanOverlayVisible;
    b.setAttribute('aria-pressed', String(on));
    b.classList.toggle('is-on', on);
  };
  analysisUI = createAnalysisUI({
    getState: () => state, getViewer: () => viewer, saveFile, changeOptions: changeAnalysisOptions,
    importCase: importCaseFile,
    renderPhoto: renderWarped,
  });
  explanationUI = createExplanationUI({ getState: () => state, getViewer: () => viewer, saveFile, renderPhoto: renderWarped });
  keepSheetInView($('explanation-dialog'));
  guideUI = createGuideUI({ getState: () => state, saveFile, actions: {
    photo: () => { closeWorkspace(); $('file-input').click(); },
    capture: () => captureUI.open(),
    edit: openWorkspace, explanation: () => explanationUI.open(), analysis: () => analysisUI.open(),
    save: openSaveDialog, export: () => analysisUI.openExport(),
  } });
  $('btn-guide-home').addEventListener('click', () => guideUI.open());

  captureUI = createCaptureUI({ getState: () => state, rebuild: rebuildModel, saveFile, getViewer: () => viewer, applyFusion: setDepthFusion, loadProfile: async (photo, isCurrent = () => true) => {
    if (!await loadProfilePhoto(photo, null, isCurrent) || !isCurrent()) return false;
    selectGroup('profile'); showView('profile-r'); return true;
  } });
  clinicalUI = createClinicalUI({ getState: () => state, getReport: options => analysisUI.getReport(options), openAnalysis: () => analysisUI.open(), saveCase: openSaveDialog, saveFile, refreshCases: refreshCaseList });
  // 一括バックアップ（ZIP・写真込み）と保管庫向けの写真書き出し。saveCase は渡さない（復元時は保存日時を保つため backup.js 側で保存する）
  // 端末の中の症例を守る（保存を消さないよう頼む・最後のバックアップの知らせ・iPhone/iPad の Safari のページのままの注意）
  $('nav-capture').onclick = () => captureUI.open();
  $('btn-extra-photos-home').onclick = () => captureUI.open();
  $('nav-analysis').onclick = () => analysisUI.open();
  $('nav-clinical').onclick = () => clinicalUI.open();
  $('nav-save').onclick = openSaveDialog;
  $('nav-cases').onclick = () => { closeWorkspace(); refreshCaseList().then(() => $('cases-card').scrollIntoView({ block: 'start' })); };
  $('btn-handles').onclick = () => { state.ui.hideHandles = !state.ui.hideHandles; saveUi(); syncHandleVisibility(); };
  syncHandleVisibility();
  setupEnvironment();

  try {
    await initFaceEngine(await buildEngineOptions());
    $('loading-overlay').classList.add('is-hidden');
    window.__SIM_BOOT?.ready();
  } catch (err) {
    console.error(err);
    const detail = err && err.message ? `（${String(err.message).slice(0, 160)}）` : '';
    $('loading-text').textContent = IS_EMBEDDED
      ? `顔認識エンジンを起動できませんでした${detail}。この画面を撮影して開発者へお知らせください。`
      : `顔認識エンジンの読み込みに失敗しました${detail}。ネットワーク接続を確認して再読み込みしてください。`;
    $('loading-overlay').classList.add('is-error');
    window.__SIM_BOOT?.fail($('loading-text').textContent);
  }
}

/** 実行環境に応じた UI の出し分け */
function setupEnvironment() {
  const canUseCamera = !IS_EMBEDDED && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
    && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1');
  if (!canUseCamera) useFilePickerOnly();
  // 動画から自動で選ぶ：この端末のこの版で「安全のための制限で動画を読めない」と分かっていれば出さない。
  // （前もって確かめると、制限のある画面では開くたびにエラーの記録が残るため、実際に選んだ動画で確かめる。startVideoCapture）
  setVideoButton(!isVideoBlocked() && typeof HTMLVideoElement !== 'undefined' && typeof URL.createObjectURL === 'function');
}

const VIDEO_BLOCKED_KEY = 'ozaki-sim-video-blocked';
const RELEASE = document.querySelector('meta[name="ozaki-release"]')?.content || '';
function isVideoBlocked() {
  try { return localStorage.getItem(VIDEO_BLOCKED_KEY) === RELEASE; } catch { return false; }
}
function setVideoButton(show) { $('btn-video').hidden = !show; $('video-hint').hidden = !show; }
function useFilePickerOnly() {
  $('btn-camera').hidden = true;
  $('btn-file').textContent = '撮影 / 写真を選択';
  $('btn-file').classList.add('btn-primary');
}

async function buildEngineOptions() {
  if (!IS_EMBEDDED) return {};
  if (!supportsWasmSimd()) {
    throw new Error('この端末のブラウザは WebAssembly SIMD に対応していません（iOS 16.4 以降が必要です）');
  }
  // 顔認識エンジン（WASM と顔モデル）はページに同梱（tools/build-artifact.mjs）。2026-10-27 までの /_blob/ のスクリプトは、
  // 院長の iPhone で読み込めず起動できなかったため、ほかのファイルを読みに行かない形にした
  if (typeof DecompressionStream !== 'function') {
    throw new Error('この端末のブラウザは同梱データの展開に対応していません（iOS 16.4 以降が必要です）');
  }
  $('loading-text').textContent = '顔認識エンジンを準備しています…（初回のみ・数秒）';
  const [wasm, model] = await Promise.all([unpackEmbedded('sim-wasm-gz'), unpackEmbedded('sim-model-gz')]);
  self.__SIM_WASM_BINARY = wasm.buffer;   // 同梱ローダーの ModuleFactory が受け取る
  return { preloadedLoader: true, modelAssetBuffer: model };
}

/** ページに同梱した gzip＋base64 の文字（<script type="text/plain">）を展開してバイト列にする */
async function unpackEmbedded(id) {
  const el = $(id);
  if (!el) throw new Error(`同梱データ（${id}）がありません`);
  const bin = atob(el.textContent.trim());
  el.remove();
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------------------------------------------------------------------------
// 写真取り込み
// ---------------------------------------------------------------------------
// ファイル選択・JSON解析・症例取得の開始時点から同じ要求番号を引き継ぐ。
// 症例IDは同じ症例の再読込でも変わらないため、有効期間の判定には使わない。
let photoLoadGeneration = 0;
let savingCase = false;
let profileLoadGeneration = 0;
let pendingPhotoLoad = null;
let photoLoadControls = null;
function isPhotoLoadCurrent(request) { return request === photoLoadGeneration; }
function finishPhotoLoad(request) {
  if (request !== null && photoLoadControls === request) {
    $('btn-open-ws').hidden = !state.face;
    $('btn-extra-photos-home').hidden = !state.face;
    photoLoadControls = null;
  }
  if (pendingPhotoLoad === request) pendingPhotoLoad = null;
}
function beginPhotoLoad() {
  if (savingCase) return null;
  finishPhotoLoad(pendingPhotoLoad);
  profileLoadGeneration++;
  captureUI?.invalidateLoads();
  stopCamera();
  pendingPhotoLoad = ++photoLoadGeneration;
  return pendingPhotoLoad;
}
function cancelPhotoLoads() {
  const pending = pendingPhotoLoad;
  finishPhotoLoad(pending);
  photoLoadGeneration++;
  profileLoadGeneration++;
  captureUI?.invalidateLoads();
  stopCamera();
  if (pending !== null) setStatus('', '写真の読み込みを中止しました。');
}
async function loadPhotoFile(file, restore, request) {
  if (!restore) setStatus('busy', '写真を読み込み、処理用の大きさに整えています…');
  // 検出点付きの旧症例は原本から再開する場合も当時と同じ画素を使う。
  const img = await loadImageFile(file, !restore?.faceSnapshot);
  return handleNewPhoto(img, restore, restore ? null : file, request);
}
async function importCaseFile(file) {
  const request = beginPhotoLoad();
  if (request === null) return false;
  setStatus('busy', '症例ファイルを確認しています…');
  try {
    const record = await parseCaseFile(file);
    if (!isPhotoLoadCurrent(request)) return false;
    return await loadPhotoFile(record.photo, record, request);
  } catch (err) {
    if (!isPhotoLoadCurrent(request)) return false;
    console.error(err);
    setStatus('err', `症例ファイルを読み込めませんでした。${String(err.message || '').slice(0, 140)}`);
    return false;
  } finally { finishPhotoLoad(request); }
}

function bindPhotoInputs() {
  $('btn-file').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    const request = beginPhotoLoad();
    if (request === null) return;
    try {
      await loadPhotoFile(file, null, request);
    } catch (err) {
      if (!isPhotoLoadCurrent(request)) return;
      console.error(err);
      setStatus('err', '写真を読み込めませんでした。別の写真でお試しください。');
    } finally { finishPhotoLoad(request); }
  });
  $('btn-open-ws').addEventListener('click', openWorkspace);
  $('btn-video').addEventListener('click', () => $('video-input').click());
  $('video-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) startVideoCapture(file);
  });

  $('btn-camera').addEventListener('click', startCamera);
  $('btn-auto-capture').addEventListener('click', () => startAutoCapture());
  $('btn-cancel-cam').addEventListener('click', stopCamera);
  $('btn-switch-cam').addEventListener('click', () => {
    cameraFacing = cameraFacing === 'user' ? 'environment' : 'user';
    startCamera();
  });
  $('btn-shutter').addEventListener('click', () => {
    const video = $('camera-video');
    if (!video.videoWidth) return;
    const cnv = document.createElement('canvas');
    cnv.width = video.videoWidth;
    cnv.height = video.videoHeight;
    const ctx = cnv.getContext('2d');
    ctx.drawImage(video, 0, 0);
    const camera = { facing: activeCameraFacing, mirrored: false, takenAt: new Date().toISOString() };
    const request = beginPhotoLoad();
    if (request === null) return;
    handleNewPhoto(cnv, null, null, request, camera).catch(err => {
      if (!isPhotoLoadCurrent(request)) return;
      console.error(err);
      setStatus('err', '写真を読み込めませんでした。別の写真でお試しください。');
    });
  });
}

async function startCamera() {
  if (savingCase) return;
  cancelPhotoLoads();
  const request = cameraGeneration;
  const facing = cameraFacing;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    if (request !== cameraGeneration) { stream.getTracks().forEach(t => t.stop()); return; }
    cameraStream = stream;
    const reported = stream.getVideoTracks?.()[0]?.getSettings?.().facingMode;
    activeCameraFacing = ['user', 'environment'].includes(reported) ? reported : facing;
    const video = $('camera-video');
    video.srcObject = stream;
    video.style.transform = activeCameraFacing === 'user' ? 'scaleX(-1)' : '';
    $('camera-area').hidden = false;
  } catch (err) {
    if (request !== cameraGeneration) return;
    console.error(err);
    setStatus('err', 'カメラを起動できませんでした。「撮影 / 写真を選択」からカメラ撮影をご利用ください。');
    useFilePickerOnly();
  }
}

function stopCamera() {
  cameraGeneration++;   // 自動撮影の途中なら、これで止まる（runAutoCapture の isCurrent）
  if (cameraStream) { cameraStream.getTracks().forEach((t) => t.stop()); cameraStream = null; }
  $('camera-video').srcObject = null;
  $('camera-area').hidden = true;
  $('auto-capture-panel').hidden = true;
  for (const id of ['btn-shutter', 'btn-auto-capture', 'btn-switch-cam']) $(id).disabled = false;
}

/**
 * 自動撮影（正面＋左右の横顔）。2026-10-27、Face Lab v9 から移植（auto-capture.js）。
 * カメラの映像から写真を自動で選び、正面の写真で 3D を作ってから（シャッターと同じ経路）、
 * 横顔の写真の検出点で奥行きを統合する（各方向の 3 枚目は確認用で、鼻の形が悪くなっていないかを確かめる）。
 */
async function startAutoCapture() {
  const video = $('camera-video');
  if (!cameraStream || !video.videoWidth) { setStatus('err', 'カメラの映像が出てから「自動撮影」を押してください。'); return; }
  const request = cameraGeneration;
  const camera = { facing: activeCameraFacing, mirrored: false, takenAt: new Date().toISOString() };
  const isCurrent = () => request === cameraGeneration;
  for (const id of ['btn-shutter', 'btn-auto-capture', 'btn-switch-cam']) $(id).disabled = true;
  $('auto-capture-panel').hidden = false;
  let lastTime = -1;
  const grab = () => {
    // 同じ映像のフレームを二度数えない
    if (video.readyState < 2 || !video.videoWidth || video.currentTime === lastTime) return null;
    lastTime = video.currentTime;
    const k = Math.min(1, MAX_IMAGE_SIZE / Math.max(video.videoWidth, video.videoHeight));
    const cnv = document.createElement('canvas');
    cnv.width = Math.round(video.videoWidth * k);
    cnv.height = Math.round(video.videoHeight * k);
    const ctx = cnv.getContext('2d');
    ctx.drawImage(video, 0, 0, cnv.width, cnv.height);
    return cnv;
  };
  let result = null;
  try {
    result = await runAutoCapture({ grab, detect: detectFace, isCurrent, onUpdate: renderAutoCapture });
  } catch (err) {
    if (!isCurrent()) return;
    console.error(err);
    stopCamera();
    setStatus('err', `自動撮影を続けられませんでした（${String(err.message || err).slice(0, 120)}）。シャッターで1枚ずつ撮ってください。`);
    return;
  }
  if (!result || !isCurrent()) return;
  stopCamera();
  await finishAutoCapture(result, camera);
}

/**
 * 動画から自動で選ぶ（2026-10-27）。Artifact ではカメラの映像を使えないため、iPhone のカメラで撮った動画
 * （正面で止まる → ゆっくり左右へ横を向く）を読み、自動撮影と同じ判定で正面・左右の横顔を選ぶ（auto-capture.js の videoCaptureSource）。
 * 動画は端末内で読むだけで、どこへも送らない。選んだあとはカメラの自動撮影と同じ（finishAutoCapture）。
 */
async function startVideoCapture(file) {
  const request = beginPhotoLoad();
  if (request === null) return;
  const isCurrent = () => isPhotoLoadCurrent(request);
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.className = 'video-source';
  video.muted = true; video.playsInline = true; video.preload = 'auto';
  video.setAttribute('playsinline', ''); video.setAttribute('muted', '');
  let blocked = false;
  const onViolation = (e) => { if (String(e.blockedURI || '').startsWith('blob')) blocked = true; };
  document.addEventListener('securitypolicyviolation', onViolation);
  document.body.appendChild(video);
  let result = null;
  try {
    setStatus('busy', '動画を読み込んでいます…');
    video.src = url;
    await videoEvent(video, 'loadedmetadata', 20000);
    // iPhone の Safari は、一度再生しないとフレームを描けないことがある（音なしなので操作なしで再生できる）
    try { await Promise.race([video.play(), new Promise((r) => setTimeout(r, 3000))]); } catch { /* 再生できなくてもシークで読めることが多い */ }
    video.pause();
    if (!Number.isFinite(video.duration)) await seekVideo(video, 1e7).catch(() => {});   // 長さが書かれていない動画（ブラウザで録った WebM など）
    const duration = Number.isFinite(video.duration) ? video.duration : video.currentTime;
    if (!(duration > 0.5) || !video.videoWidth) throw new Error('動画の長さか大きさを読めません');
    const source = videoCaptureSource({
      duration,
      seek: (t) => seekVideo(video, t),
      draw: () => {
        const k = Math.min(1, MAX_IMAGE_SIZE / Math.max(video.videoWidth, video.videoHeight));
        const cnv = document.createElement('canvas');
        cnv.width = Math.round(video.videoWidth * k);
        cnv.height = Math.round(video.videoHeight * k);
        cnv.getContext('2d').drawImage(video, 0, 0, cnv.width, cnv.height);   // 動画はファイルのまま（写真の選択と同じく鏡像にしない）
        return cnv;
      },
    });
    await source.start();
    if (!isCurrent()) return;
    const counts = (c) => REQUIRED_GROUPS.map((g) => `${GROUP_LABELS[g]} ${c[g]}/${FRAMES_PER_GROUP}`).join('・');
    result = await runAutoCapture({
      grab: () => source.grab(), detect: detectFace, now: source.now, wait: (ms) => source.wait(ms), isCurrent,
      onUpdate: (u) => setStatus('busy', `動画から写真を選んでいます… ${Math.min(source.position, source.end).toFixed(0)} / ${source.end.toFixed(0)} 秒（${counts(u.counts)}）`),
    });
    if (result?.reason === 'time') result.reason = 'video';   // 動画の終わりか、長い動画の 40 秒目まで調べた
  } catch (err) {
    if (!isCurrent()) return;
    console.error(err);
    if (!blocked) await new Promise((r) => setTimeout(r, 300));   // 制限の通知は読み込みのエラーより後に届くことがある
    if (!isCurrent()) return;
    if (blocked) {
      // この端末のこの版では、次から出さない（版が変われば、もう一度試せるよう出す）
      setVideoButton(false);
      try { localStorage.setItem(VIDEO_BLOCKED_KEY, RELEASE); } catch { /* 覚えられなくても今回は隠す */ }
      setStatus('err', 'この画面では、安全のための制限で動画を読み込めません。正面の写真を撮ってから、画面上部の「写真を追加」で左右の横顔を1枚ずつ入れてください。');
    } else {
      setStatus('err', `動画を読み込めませんでした（${String(err.message || err).slice(0, 80)}）。この端末で再生できる動画か、短い動画（40 秒まで）でお試しください。`);
    }
    return;
  } finally {
    document.removeEventListener('securitypolicyviolation', onViolation);
    video.removeAttribute('src'); video.remove(); URL.revokeObjectURL(url);
    finishPhotoLoad(request);
  }
  if (!result || !isCurrent()) return;
  await finishAutoCapture(result);
}

/** video の 1 回のイベントを待つ（エラー・時間切れは例外） */
function videoEvent(video, type, ms) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); video.removeEventListener(type, ok); video.removeEventListener('error', ng); };
    const ok = () => { cleanup(); resolve(); };
    const ng = () => { cleanup(); reject(new Error(`動画を読めません（${video.error?.code ?? '不明'}）`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('動画の読み込みが時間内に終わりません')); }, ms);
    video.addEventListener(type, ok); video.addEventListener('error', ng);
  });
}
function seekVideo(video, t) {
  const wait = videoEvent(video, 'seeked', 10000);
  video.currentTime = t;
  return wait;
}

function renderAutoCapture({ counts, guide, remainingMs }) {
  $('auto-capture-guide').textContent = guide;
  $('auto-capture-chips').replaceChildren(...Object.entries(GROUP_LABELS).map(([group, label]) => {
    const chip = document.createElement('span');
    const done = counts[group] >= FRAMES_PER_GROUP, optional = !REQUIRED_GROUPS.includes(group);
    chip.className = `${done ? 'is-done' : ''} ${optional ? 'is-optional' : ''}`.trim();
    chip.textContent = `${done ? '✓ ' : ''}${label} ${counts[group]}/${FRAMES_PER_GROUP}`;
    return chip;
  }));
  $('auto-capture-progress').value = REQUIRED_GROUPS.reduce((s, g) => s + Math.min(FRAMES_PER_GROUP, counts[g]), 0);
  $('auto-capture-time').textContent = `残り最大 ${Math.ceil(remainingMs / 1000)} 秒（そろうと自動で終わります）`;
}

async function finishAutoCapture(result, camera = null) {
  const plan = planCaptureUse(result), summary = captureSummary(result);
  const release = () => [...result.fronts, ...Object.values(result.groups).flat()].forEach((f) => { if (f.canvas) { f.canvas.width = 0; f.canvas.height = 0; f.canvas = null; } });
  if (result.fronts.length < FRAMES_PER_GROUP || !plan.front) {
    release();
    setStatus('err', `正面の写真がそろいませんでした。${summary}明るい場所で正面を向き、少し止まってからもう一度お試しください。`);
    return;
  }
  const request = beginPhotoLoad();
  try {
    if (!await handleNewPhoto(plan.front.canvas, null, null, request, camera) || !isPhotoLoadCurrent(request)) return;
    const done = await captureUI.applyAutoCapture({ slots: plan.slots, views: plan.views, checks: plan.checks, summary });
    if (done && isPhotoLoadCurrent(request)) flashNote(done.note);
  } catch (err) {
    if (!isPhotoLoadCurrent(request)) return;
    console.error(err);
    setStatus('err', '自動撮影の写真を読み込めませんでした。シャッターで1枚ずつ撮ってください。');
  } finally { release(); }
}

/** EXIF の回転を反映して画像を読み込む（iPhone 写真対応） */
async function loadImageFile(file, resize = true) {
  const resized = resize ? await tryResizeJpeg(file, MAX_IMAGE_SIZE) : null;
  if (resized) return resized;
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch {
      try { return await createImageBitmap(file); } catch { /* 下へ */ }
    }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = err => { URL.revokeObjectURL(url); reject(err); };
    img.src = url;
  });
}

async function handleNewPhoto(source, restore = null, originalFile = null, request = beginPhotoLoad(), camera = null) {
  if (!isPhotoLoadCurrent(request)) { source.close?.(); return false; }
  try {
    let canvas, original;
    // 描画・変換の例外や取消でも、受け取った画像を必ず解放する。
    try {
      const sw = source.videoWidth || source.naturalWidth || source.width;
      const sh = source.videoHeight || source.naturalHeight || source.height;
      canvas = document.createElement('canvas');
      [canvas.width, canvas.height] = scaledPhotoSize(sw, sh, MAX_IMAGE_SIZE);
      canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
      original = originalFile || restore?.originalPhoto || restore?.originalPhotoBlob ||
        (typeof source.toBlob === 'function' ? await toBlob(source, 'image/png') : null);
      if (typeof source.toBlob === 'function' && !original?.size) {
        throw new Error('撮影した写真を保存用に変換できませんでした。');
      }
    } finally { source.close?.(); }
    if (!isPhotoLoadCurrent(request)) return false;
    setStatus('busy', '顔を検出して3Dモデルを作っています…');
    // 「顔を検出して…」の案内を画面に描いてから重い検出に入る。1 コマ（約 16ms）より長く待つ。
    // 0 にすると、案内が描かれる前に検出が始まることがある（2026-12-08 §36 で 0 にしたのを Claude が戻した）。
    await new Promise((r) => setTimeout(r, 30));
    if (!isPhotoLoadCurrent(request)) return false;

    const hasSavedFace = restore?.faceSnapshot != null;
    let face = null;
    try {
      // 同梱の検証済み座標がある症例は再検出・再平滑化せず同じモデルを再現する。
      const candidate = hasSavedFace ? validateFaceSnapshot(restore.faceSnapshot) : detectFace(canvas);
      if (candidate && (candidate.width !== canvas.width || candidate.height !== canvas.height)) throw new Error('保存された画像と検出点の寸法が一致しません。');
      face = candidate;
    } catch (err) {
      if (err.code === 'multiple-faces') { setStatus('err', err.message); return false; }
      console.error(err);
    }
    if (!face) {
      setStatus('err', hasSavedFace
        ? '保存された写真と検出点を読み込めませんでした。症例ファイルを確認してください。'
        : '顔を検出できませんでした。正面を向いた明るい写真でもう一度お試しください。');
      return;
    }
    if (!restore) {
      const issue = frontPhotoIssue(face.points, canvas);
      if (issue) { setStatus('err', issue); return false; }
    }
    // 写真・検出点・縮尺・追加資料は、すべてそろってから患者を切り替える。
    photoLoadControls = request;
    $('btn-open-ws').hidden = true;
    $('btn-extra-photos-home').hidden = true;
    const clinical = clinicalRecord(restore?.clinical || {});
    const capture = validateCapture(restore?.capture || (camera ? { camera } : {}));
    const analysisOptions = { ...structuredClone(DEFAULT_ANALYSIS_OPTIONS), ...restore?.analysisOptions };
    const warnings = [];
    const ratios = restore?.ratios ? { ...DEFAULT_RATIOS } : loadRatios();
    if (restore?.ratios) {
      const invalid = [];
      // 2026-12-05 より前の症例は後退の比率を持たない。保存したときと同じ予測になるよう前進の比率で補う（A13）
      for (const [id, value] of Object.entries(withSetbackFallback(restore.ratios))) {
        if (Object.hasOwn(DEFAULT_RATIOS, id) && isValidRatio(value)) ratios[id] = value;
        else invalid.push(`${RATIO_LABELS[id] || id}（${String(value).slice(0, 20)}）`);
      }
      if (invalid.length) warnings.push(`保存時の比率が範囲外です。該当項目を初期値で開きました。別の案として保存する前に設定をご確認ください。${invalid.join('、')}`);
    }
    setPhotoScale(face, analysisOptions.measuredIPD ?? null);
    const profile = { src: null, canvas: null, flip: false, scale: 100, dy: 0, dz: 0, rot: 0, opacity: 55 };
    if (restore?.profile?.photo) {
      const src = await decodeProfilePhoto(restore.profile.photo, () => isPhotoLoadCurrent(request));
      if (!isPhotoLoadCurrent(request)) return false;
      const { flip, scale, dy, dz, rot, opacity } = restore.profile;
      Object.assign(profile, { src, flip: !!flip, scale, dy, dz, rot, opacity: opacity ?? 55 });
    }
    const previous = { ...state };
    try {
      Object.assign(state, {
        photoCanvas: canvas, originalPhoto: original, caseLabel: restore?.label || '', clinical, capture, face,
        field: null, rawField: null, metrics: null, quickAnalysis: null,
        lipClosure: typeof restore?.lipClosure === 'object' && restore.lipClosure !== null
          ? restore.lipClosure.enabled !== false : restore?.lipClosure !== false,
        analysisOptions, profile, depth: restore?.depth ?? 100,
        params: { ...defaultParams(), ...restore?.params },
        preset: restore ? restore.preset || 'custom' : 'none',
        ratios,
      });
      setupFaceModel({ refined: hasSavedFace, syncScan: false, immediate: true });
      if (profile.src) renderProfileCanvas();
    } catch (err) {
      Object.assign(state, previous);
      if (previous.face && previous.anatomy) {
        rebuildModel();
        if (previous.profile.src) renderProfileCanvas();
      }
      throw err;
    }
    if (state.align) cancelAlign({ restoreOpacity: false });
    analysisUI?.clearPrint();
    clearTimeout(state.hist.timer);
    showPreview(canvas);
    explanationUI?.reset();
    captureUI.reset(capture);
    captureUI.syncSideColors?.();
    captureUI.syncScanOverlay?.().catch?.(err => console.warn('実測スキャンの表示', err));
    syncAllControls();
    state.hist = { stack: [], idx: -1, timer: null };
    histCommit();
    setStatus('ok', `顔モデルを準備しました（${state.analysisOptions.measuredIPD == null ? '推定' : '瞳孔間距離で補正した'}スケール ${face.pxPerMm.toFixed(1)} px/mm）。`);
    $('btn-open-ws').hidden = false;
    $('btn-extra-photos-home').hidden = false;
    openWorkspace();
    if (capture.camera?.facing === 'user' && capture.camera.mirrored === true) {
      warnings.push('前面カメラで撮った古い写真は左右が逆です。左右を確認してからご説明ください。');
    }
    if (warnings.length) {
      setStatus('err', warnings.join(' '));
      flashNote(warnings.join(' '));
    }
    return true;
  } finally { finishPhotoLoad(request); }
}

/** プリセット表示・つまみ・タブの印をいまの状態に合わせる */
function syncAllControls() {
  $('lip-closure').checked = state.lipClosure;
  const sel = $('preset-select');
  const custom = sel.querySelector('option[value="custom"]');
  custom.hidden = state.preset !== 'custom';
  sel.value = state.preset;
  Object.values(knobs).forEach((k) => k.sync());
  updateTabDots();
}

/** 顔メッシュ・解剖学的構造・2D ワープを準備 */
function setupFaceModel({ refined = false, syncScan = true, immediate = false } = {}) {
  const face = state.face;
  let topo = getMeshTopology(face.points);
  if (!topo) {
    const tri = filterSliverTriangles(face.points, triangulate(face.points.slice(0, 468)));
    topo = { tess: tri, render: tri, lips: LIPS_FALLBACK };
  }
  state.topo = topo;
  state.adjacency = buildAdjacency(topo.tess, face.points.length);
  if (!refined) refineContourDepth(face.points, state.adjacency);
  applyDepthFusion();
  const { pointsExt } = withBorderPoints(face.points, face.width, face.height);
  state.warp = { pointsExt, triangles: triangulate(pointsExt), warped: document.createElement('canvas') };
  state.warp.warped.width = face.width;
  state.warp.warped.height = face.height;
  state.mouth = null;
  try { state.mouth = buildMouth(face.points, topo.mouthRing, face.points.length, face.pxPerMm); } catch (err) { console.warn('口腔メッシュ作成失敗', err); }
  rebuildModel({ syncScan, immediate });
}

/**
 * 追加写真（左右・下から）から統合した奥行き（state.capture.depthFusion、ozaki-depth-fusion/1）があれば、
 * 検出点の z だけを置き換える。x・y（写真上の位置）は変えないので、テクスチャと 2D ワープはそのまま。
 * 置き換えなので再開時に二重に適用されても同じ結果になる。
 */
function applyDepthFusion() {
  const fusion = state.capture?.depthFusion;
  const P = state.face?.points;
  if (!fusion || !P || !Array.isArray(fusion.z) || fusion.z.length < 468 || fusion.z.length > P.length) return;
  for (let i = 0; i < fusion.z.length; i++) if (Number.isFinite(fusion.z[i])) P[i].z = fusion.z[i];
}

/**
 * 追加写真からの奥行き統合を適用（record）または解除（null）する。
 * 解除は融合前の z（record.frontZ）に戻す。奥行き補正（%）は統合に織り込まれるので 100 に戻し、履歴には含めない。
 */
function setDepthFusion(record) {
  const face = state.face;
  if (!face) return;
  const prev = state.capture.depthFusion;
  if (!record) {
    if (prev?.frontZ) prev.frontZ.forEach((z, i) => { if (Number.isFinite(z) && face.points[i]) face.points[i].z = z; });
    state.capture.depthFusion = null;
    state.depth = prev?.depthBefore ?? 100;   // 統合前の奥行き補正（側貌合わせの値など）に戻す
  } else {
    // 統合し直す場合も、最初の統合の前の奥行き補正を覚えておく
    state.capture.depthFusion = { ...record, depthBefore: prev?.depthBefore ?? state.depth };
    state.depth = 100;   // 奥行きの倍率は統合の z に織り込まれている
  }
  setupFaceModel({ refined: true });   // 検出点の再平滑化はしない（統合側で同じ平滑化を済ませている）
  if (state.group === 'profile') renderDock();
  updateTabDots();
}

// 写真のスケールだけを補正する。奥行きや頭位を実測に変える機能ではない。
function setPhotoScale(f = state.face, measured = state.analysisOptions.measuredIPD) {
  const hasIris = f.points.length > 473;
  const a = f.points[hasIris ? 468 : 33], b = f.points[hasIris ? 473 : 263];
  const pixels = Math.hypot(a.x - b.x, a.y - b.y);
  if (measured != null && !hasIris) throw new Error('瞳孔を検出できていないため、瞳孔間距離による補正はできません。');
  if (!(pixels > 0)) throw new Error('目の位置を確認できません。正面の写真をお選びください。');
  f.pxPerMm = pixels / (measured ?? (hasIris ? 63 : 89));
}

function changeAnalysisOptions(update) {
  const scaleChanged = Object.hasOwn(update, 'measuredIPD') && update.measuredIPD !== state.analysisOptions.measuredIPD;
  if (scaleChanged && update.measuredIPD != null && state.face.points.length <= 473) throw new Error('瞳孔の検出点が足りません。写真を撮り直してください。');
  state.analysisOptions = { ...state.analysisOptions, ...update };
  if (scaleChanged) {
    setPhotoScale();
    state.mouth = buildMouth(state.face.points, state.topo.mouthRing, state.face.points.length, state.face.pxPerMm);
    rebuildModel();
  } else scheduleQuickAnalysis();
}

function setLipClosure(enabled) {
  state.lipClosure = !!enabled;
  $('lip-closure').checked = state.lipClosure;
  recompute(); histSchedule();
}

/** 解剖学的構造と3Dモデルを作り直す（奥行き補正を変えたとき） */
function rebuildModel({ syncScan = true, immediate = false } = {}) {
  const face = state.face;
  state.anatomy = buildAnatomy({
    points: face.points, adjacency: state.adjacency, lips: state.topo.lips, pxPerMm: face.pxPerMm,
    ratios: state.ratios, depthScale: state.depth / 100,
  });
  const A = state.anatomy;
  viewer.setFace({
    S: A.S, uv: face.norm, triangles: state.topo.render, texture: state.photoCanvas,
    axes: { ex: A.ex, ey: A.ey, ez: A.ez }, mouth: state.mouth, outline: state.topo.faceOval, neckKnots: state.capture.trace?.knots,
  });
  viewer.setFocus(state.focus);
  applyProfileTransform();
  recompute({ immediate });
  // 位置合わせ済みの実測スキャンがあれば主画面に重ねる（setFace の clear() で消えるので作り直す）
  if (syncScan) {
    captureUI?.syncSideColors?.();
    captureUI?.syncScanOverlay?.().catch?.((err) => console.warn('実測スキャンの表示', err));
  }
}

let rebuildQueued = false;
function scheduleRebuild() {
  if (rebuildQueued) return;
  rebuildQueued = true;
  requestAnimationFrame(() => { rebuildQueued = false; if (state.face) rebuildModel(); });
}

function showPreview(canvas) {
  const dst = $('photo-canvas');
  // 下のプレビューでも処理済みキャンバスを使い、同じ画素をもう一枚持たない。
  canvas.id = dst.id;
  dst.replaceWith(canvas);
  $('photo-preview-wrap').hidden = false;
}

function setStatus(kind, text) {
  const el = $('detect-status');
  el.hidden = false;
  el.className = `status ${kind}`;
  el.textContent = text;
}

// ---------------------------------------------------------------------------
// シミュレーション画面
// ---------------------------------------------------------------------------
function openWorkspace() {
  if (!state.face) return;
  $('home').hidden = true;
  $('workspace').hidden = false;
  document.documentElement.classList.add('ws-open');
  // 初回の描画が古い表示域で走らないよう、パネルと顔の枠を先に決める。
  fitDock();
  viewer.resize();
  refreshStage();
}

function closeWorkspace() {
  if (savingCase) return;
  analysisUI?.clearPrint();
  cancelPhotoLoads();
  $('workspace').hidden = true;
  $('home').hidden = false;
  document.documentElement.classList.remove('ws-open');
  $('ws-menu').hidden = true;
}

function bindWorkspace() {
  $('btn-explanation').addEventListener('click', () => explanationUI?.open());
  $('lip-closure').addEventListener('change', e => setLipClosure(e.target.checked));
  $('btn-analysis').addEventListener('click', () => analysisUI?.open());
  $('btn-data-export').addEventListener('click', () => analysisUI?.openExport());
  $('btn-reset-all').addEventListener('click', resetAll);
  // 実測スキャンの重ね表示（位置合わせ済みのときだけチップを出す）
  $('btn-scan-overlay').addEventListener('click', () => viewer.setScanOverlayVisible?.(!viewer.scanOverlayVisible));
  $('dock-group-reset').addEventListener('click', resetGroup);
  $('ws-back').addEventListener('click', closeWorkspace);
  $('btn-undo').addEventListener('click', undo);
  document.addEventListener('keydown', (e) => {
    if ($('workspace').hidden || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return;
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
  });
  $('btn-wipe').addEventListener('click', () => {
    state.wipe = !state.wipe;
    $('btn-wipe').classList.toggle('is-on', state.wipe);
    $('btn-wipe').setAttribute('aria-pressed', String(state.wipe));
    refreshStage();
  });
  bindWipeDrag();
  $('btn-before').addEventListener('click', () => animateMorph(0));
  $('btn-after').addEventListener('click', () => animateMorph(1));

  // メニュー
  $('ws-menu-btn').addEventListener('click', (e) => { e.stopPropagation(); $('ws-menu').hidden = !$('ws-menu').hidden; });
  document.addEventListener('pointerdown', (e) => {
    if (!$('ws-menu').hidden && !$('ws-menu').contains(e.target) && e.target !== $('ws-menu-btn')) $('ws-menu').hidden = true;
  });
  $('ws-menu').addEventListener('click', (e) => {
    const act = e.target.closest('[data-menu]')?.dataset.menu;
    if (!act) return;
    $('ws-menu').hidden = true;
    if (act === 'compare') openCompare();
    else if (act === 'guide') guideUI.open();
    else if (act === 'explanation') explanationUI.open();
    else if (act === 'redo') redo();
    else if (act === 'save') openSaveDialog();
    else if (act === 'analysis') analysisUI.open();
    else if (act === 'data-export') analysisUI.openExport();
    else if (act === 'profile') { selectGroup('profile'); $('profile-input').click(); }
    else if (act === 'reset') applyPreset('none');
    else if (act === 'settings') openSettings();
    else if (act === 'photo') { closeWorkspace(); $('file-input').click(); }
  });

  // 表示方向・範囲・方式
  document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
    if (state.mode !== '3d') setMode('3d');
    viewer.setView(b.dataset.view);
    setActive('[data-view]', b);
  }));
  document.querySelectorAll('[data-focus]').forEach((b) => b.addEventListener('click', () => {
    state.focus = b.dataset.focus;
    viewer.setFocus(state.focus);
    setActive('[data-focus]', b);
    refreshStage();
  }));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('btn-ghost').addEventListener('click', () => {
    const on = !$('btn-ghost').classList.contains('is-on');
    $('btn-ghost').classList.toggle('is-on', on);
    $('btn-ghost').setAttribute('aria-pressed', String(on));
    viewer.setGhost(on);
    if (state.mode === '2d') renderStage2D();
  });
  $('preset-select').addEventListener('change', (e) => {
    if (e.target.value !== 'custom') applyPreset(e.target.value);
  });
  $('readout').addEventListener('click', () => {
    state.ui.readoutCollapsed = state.ui.readoutCollapsed === false;
    saveUi();
    renderReadout();
    scheduleQuickAnalysis();   // 開いたらすぐ主な分析を出す
  });
  $('readout').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('readout').click(); } });
  $('readout').tabIndex = 0;
  $('dock-grab').addEventListener('click', () => {
    state.ui.dockSmall = !state.ui.dockSmall;
    saveUi();
    applyDockSize();
    fitDock();
  });
  applyDockSize();
  // 画面の向き・Safari のツールバーの出入りで高さが変わったら、つまみの並べ方（1列／2列）を選び直す
  window.addEventListener('resize', () => requestAnimationFrame(fitDock));
  new ResizeObserver(() => refreshStage()).observe($('stage'));
  new ResizeObserver(() => refreshStage()).observe($('readout'));
}

function applyDockSize() {
  $('workspace').classList.toggle('dock-small', !!state.ui.dockSmall);
  $('dock-grab').setAttribute('aria-label', state.ui.dockSmall ? '操作パネルを大きくする' : '操作パネルを小さくして顔を大きく表示');
  $('dock-grab').setAttribute('aria-expanded', String(!state.ui.dockSmall));
}

function setActive(selector, el) {
  document.querySelectorAll(selector).forEach((b) => b.classList.toggle('is-active', b === el));
}

function setMode(mode) {
  state.mode = mode;
  setActive('[data-mode]', document.querySelector(`[data-mode="${mode}"]`));
  $('viewer3d').hidden = mode !== '3d';
  $('stage2d').hidden = mode !== '2d';
  $('btn-wipe').hidden = mode !== '2d';
  if (mode !== '3d' && state.align) cancelAlign();
  refreshStage();
}

function stageInsetBottom() {
  const tools = document.querySelector('.stage-tools');
  return tools ? tools.getBoundingClientRect().height : 0;
}

/**
 * 顔の上側に空ける高さ。読み取り表示の最初の 2 行（前後の変化・E ライン）の分だけ空け、開いたときの主な分析は
 * 顔の上に重ねて表示する（携帯で開くたびに顔が小さくなり、パネルが大きいと顔が見えなくなるため。2026-10-27）
 */
function readoutInset() {
  const r = $('readout');
  const second = r.children[1];
  const pad = parseFloat(getComputedStyle(r).paddingBottom) || 0;
  const h = second ? second.offsetTop + second.offsetHeight + pad : r.offsetHeight;
  return r.offsetTop + Math.min(r.offsetHeight, h) + 8;
}

function refreshStage() {
  if (!viewer) return;
  viewer.setInsets(readoutInset(), stageInsetBottom());
  if (!state.field) return;
  if (state.mode === '2d') renderStage2D();
  buildHandles();
  updateHandles();
}

// ---------------------------------------------------------------------------
// プリセット
// ---------------------------------------------------------------------------
function buildPresetSelect() {
  const sel = $('preset-select');
  sel.innerHTML = PRESETS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('') +
    '<option value="custom" hidden>カスタム調整</option>';
  sel.value = state.preset;
}

function applyPreset(id) {
  if (state.hist.timer) histCommit();   // 直前 400ms 以内の調整も履歴に残してから置き換える（↶ で戻せる）
  state.preset = id;
  state.params = presetParams(id);
  $('preset-select').value = id;
  Object.values(knobs).forEach((k) => k.sync());
  updateTabDots();
  if (state.morphT < 1) animateMorph(1);
  recompute();
  histCommit();
}

/** ワンタップで元の顔へ（全パラメータを初期値に）。履歴に積むので ↶ で取り消せる */
function resetAll() {
  const changed = Object.values(PARAMS).some((d) => d.type !== 'toggle' && Math.abs(state.params[d.id] - d.def) > 1e-6);
  applyPreset('none');
  flashNote(changed ? '元の顔に戻しました（↶ で調整を呼び戻せます）' : '調整はありません（元の顔を表示しています）');
}

/** 選択中の領域だけを初期値に戻す */
function resetGroup() {
  if (state.group === 'profile') {
    // 奥行き補正は履歴に含まれない。100% のときは作り直さない（パン・拡大を消さない）
    if (state.depth === 100) { flashNote('奥行き補正は 100%（元のまま）です'); return; }
    state.depth = 100; scheduleRebuild(); renderDock(); return;
  }
  const g = PARAM_GROUPS.find((x) => x.id === state.group);
  if (!g) return;
  if (state.hist.timer) histCommit();
  for (const d of g.params) setParam(d.id, d.def, { silent: true });
  markCustom();
  Object.values(knobs).forEach((k) => k.sync());
  updateTabDots();
  recompute();
  histCommit();
}

function markCustom() {
  if (state.preset === 'custom') return;
  state.preset = 'custom';
  const sel = $('preset-select');
  sel.querySelector('option[value="custom"]').hidden = false;
  sel.value = 'custom';
}

// ---------------------------------------------------------------------------
// 操作パネル（タブとつまみ）
// ---------------------------------------------------------------------------
function buildDockTabs() {
  const wrap = $('dock-tabs');
  wrap.innerHTML = '';
  for (const g of [...PARAM_GROUPS, PROFILE_TAB]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dock-tab';
    b.setAttribute('role', 'tab');
    b.dataset.group = g.id;
    b.innerHTML = `${g.label}<span class="dot" hidden></span>`;
    b.addEventListener('click', () => selectGroup(g.id));
    wrap.appendChild(b);
  }
}

function selectGroup(id) {
  state.group = id;
  renderDock();
  buildHandles();
  updateHandles();
}

function renderDock() {
  document.querySelectorAll('.dock-tab').forEach((t) => {
    const on = t.dataset.group === state.group;
    t.classList.toggle('is-active', on);
    t.setAttribute('aria-selected', String(on));
    if (on) t.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  const body = $('dock-body');
  body.innerHTML = '';
  for (const k of Object.keys(knobs)) delete knobs[k];
  const resetBtn = $('dock-group-reset');
  if (state.group === 'profile') {
    resetBtn.textContent = '奥行き補正を元に戻す';
    renderProfileDock(body); updateTabDots(); fitDock(); return;
  }
  const g = PARAM_GROUPS.find((x) => x.id === state.group);
  resetBtn.textContent = `${g.label}を元に戻す`;
  // 「詳細」の行（口唇の厚み・めくれなど）は折りたたみ、携帯でも主な項目がスクロールなしで収まるようにする
  const advanced = g.params.filter((d) => d.advanced);
  const showAdvanced = !!state.ui.advanced?.[g.id];
  for (const d of g.params) {
    if (d.advanced && !showAdvanced) continue;
    const k = d.type === 'toggle' ? createToggle(d) : createKnob(d);
    knobs[d.id] = k;
    body.appendChild(k.el);
  }
  if (advanced.length) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dock-advanced';
    b.id = 'dock-advanced';
    b.setAttribute('aria-expanded', String(showAdvanced));
    b.addEventListener('click', () => {
      state.ui.advanced = { ...(state.ui.advanced || {}), [g.id]: !showAdvanced };
      saveUi();
      renderDock();
    });
    body.appendChild(b);
  }
  updateTabDots();
  fitDock();
}

/**
 * 選んだ領域のつまみがパネルに収まらない画面（小さめの携帯・横向き・「詳細」を開いたときなど）では、
 * つまみを 2 列（名前と値の行＋つまみの行）に並べ替え、上下にスクロールしなくても全部見えるようにする（2026-10-27 院長の要望）。
 * それでも収まらないときは余白を詰め、長い説明文を 2 行にたたむ（タップで全文）。収まる画面では従来どおり 1 列。
 */
function fitDock() {
  const body = $('dock-body');
  if (!body) return;
  const dock = body.closest('.ws-dock');
  body.classList.remove('is-compact', 'is-tight', 'is-3col');
  dock?.classList.remove('is-tight');
  if (state.ui.dockSmall) return;
  const overflows = () => body.scrollHeight - body.clientHeight > 1;
  if (!overflows()) return;
  if (body.querySelectorAll('.knob').length >= 4) {
    body.classList.add('is-compact');
    if (!overflows()) return;
  }
  // パネルの上下（つかみ・領域の見出し・補助行・下のボタン列）も詰める
  body.classList.add('is-tight');
  dock?.classList.add('is-tight');
  // 小さい携帯で「詳細」を開いたときなど、まだ収まらなければ 3 列にする
  if (overflows() && body.classList.contains('is-compact')) body.classList.add('is-3col');
}

/** 「詳細」ボタンの文言（折りたたんだ項目に調整があるかを含む）。値が変わるたびに updateTabDots から更新 */
function syncAdvancedButton() {
  const b = $('dock-advanced');
  const g = PARAM_GROUPS.find((x) => x.id === state.group);
  if (!b || !g) return;
  const advanced = g.params.filter((d) => d.advanced);
  const showAdvanced = !!state.ui.advanced?.[g.id];
  const changed = advanced.some((d) => Math.abs(state.params[d.id] - d.def) > 1e-6);
  // 「上唇 厚み」→「厚み」のように部位名を除き、携帯の幅に収まる短い文言にする
  const names = advanced.map((d) => d.label.replace(/^\S+\s+/, '')).filter((v, i, a) => a.indexOf(v) === i).join('・');
  b.textContent = `${names}${showAdvanced ? 'を閉じる' : 'を表示'}${changed && !showAdvanced ? '（調整あり）' : ''}`;
}

function updateTabDots() {
  syncAdvancedButton();
  for (const g of PARAM_GROUPS) {
    const changed = g.params.some((d) => d.type !== 'toggle' && Math.abs(state.params[d.id] - d.def) > 1e-6);
    const dot = document.querySelector(`.dock-tab[data-group="${g.id}"] .dot`);
    if (dot) dot.hidden = !changed;
  }
  const pdot = document.querySelector('.dock-tab[data-group="profile"] .dot');
  if (pdot) pdot.hidden = !(state.profile.canvas || state.depth !== 100);
}

const fmtNum = (v, digits = 1) => {
  const s = Math.abs(v).toFixed(digits);
  if (Number(s) === 0) return (0).toFixed(digits);
  return (v > 0 ? '+' : '−') + s;
};
const fmtParam = (d, v) => (d.unit === '%' ? `${Math.round(v)}%` : `${fmtNum(v, d.step < 1 ? 1 : 0)}${d.unit}`);

function setParam(id, value, { silent = false } = {}) {
  const d = PARAMS[id];
  let v;
  if (d.type === 'toggle') v = value ? 1 : 0;
  else {
    v = Math.round(value / d.step) * d.step;
    v = Math.max(d.min, Math.min(d.max, v));
    v = parseFloat(v.toFixed(3));
    if (Object.is(v, -0)) v = 0;
  }
  if (state.params[id] === v) return;
  state.params[id] = v;
  if (silent) return;
  viewer.noteInteraction();
  knobs[id]?.sync();
  markCustom();
  updateTabDots();
  if (state.morphT < 1) animateMorph(1);
  recompute();
  histSchedule();
}

/** 横スライド式のつまみ。縦方向のなぞりはパネルのスクロールに使われる */
function createKnob(d, io = null) {
  io = io || { get: () => state.params[d.id], set: (v) => setParam(d.id, v) };
  const el = document.createElement('div');
  el.className = 'knob';
  el.innerHTML = `
    <span class="knob-label">${d.label}</span>
    <button class="knob-step" type="button" aria-label="${d.label}を減らす">−</button>
    <div class="knob-track" role="slider" tabindex="0" aria-label="${d.label}"
         aria-valuemin="${d.min}" aria-valuemax="${d.max}">
      <span class="knob-end l">${d.ends?.[0] ?? ''}</span><span class="knob-end r">${d.ends?.[1] ?? ''}</span>
      <div class="knob-rail"></div><div class="knob-zero"></div><div class="knob-fill"></div><div class="knob-thumb"></div>
    </div>
    <button class="knob-step" type="button" aria-label="${d.label}を増やす">＋</button>
    <button class="knob-value" type="button" aria-label="${d.label}を初期値に戻す"></button>`;
  const track = el.querySelector('.knob-track');
  const thumb = el.querySelector('.knob-thumb');
  const fill = el.querySelector('.knob-fill');
  const zero = el.querySelector('.knob-zero');
  const valueBtn = el.querySelector('.knob-value');
  const [minus, plus] = el.querySelectorAll('.knob-step');
  const range = d.max - d.min;
  const frac = (v) => (v - d.min) / range;
  const at = (f) => `calc(10px + (100% - 20px) * ${f})`;

  const sync = () => {
    const v = io.get();
    const f = frac(v), f0 = frac(d.def);
    thumb.style.left = at(f);
    zero.style.left = at(f0);
    fill.style.left = at(Math.min(f, f0));
    fill.style.width = `calc((100% - 20px) * ${Math.abs(f - f0)})`;
    valueBtn.textContent = fmtParam(d, v);
    valueBtn.classList.toggle('is-changed', Math.abs(v - d.def) > 1e-6);
    track.setAttribute('aria-valuenow', String(v));
    track.setAttribute('aria-valuetext', fmtParam(d, v));
  };

  // ドラッグ: 横に 6px 以上動いたら相対移動（レール幅で全範囲）。動かずに離したらその位置へ
  let drag = null;
  track.addEventListener('pointerdown', (e) => {
    const rect = track.getBoundingClientRect();
    drag = { id: e.pointerId, x0: e.clientX, v0: io.get(), rect, moved: false };
    track.setPointerCapture(e.pointerId);
  });
  track.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x0;
    if (!drag.moved && Math.abs(dx) < 6) return;
    drag.moved = true;
    track.classList.add('is-dragging');
    io.set(drag.v0 + (dx / Math.max(40, drag.rect.width - 20)) * range);
  });
  const end = (e, cancelled) => {
    if (!drag || drag.id !== e.pointerId) return;
    if (!drag.moved && !cancelled) {
      const f = (e.clientX - drag.rect.left - 10) / Math.max(40, drag.rect.width - 20);
      io.set(d.min + Math.max(0, Math.min(1, f)) * range);
    }
    track.classList.remove('is-dragging');
    drag = null;
  };
  track.addEventListener('pointerup', (e) => end(e, false));
  track.addEventListener('pointercancel', (e) => end(e, true));
  track.addEventListener('keydown', (e) => {
    const k = e.key;
    const big = d.step * 10;
    const v = io.get();
    const map = { ArrowLeft: v - d.step, ArrowDown: v - d.step, ArrowRight: v + d.step, ArrowUp: v + d.step,
      PageDown: v - big, PageUp: v + big, Home: d.min, End: d.max };
    if (k in map) { e.preventDefault(); io.set(map[k]); }
  });

  // ＋／− ボタン（押し続けると連続）
  const repeat = (btn, dir) => {
    let timer = null;
    const stop = () => { clearTimeout(timer); clearInterval(timer); timer = null; };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      io.set(io.get() + dir * d.step);
      timer = setTimeout(() => {
        timer = setInterval(() => io.set(io.get() + dir * d.step), 60);
      }, 380);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => btn.addEventListener(ev, stop));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); io.set(io.get() + dir * d.step); }
    });
  };
  repeat(minus, -1);
  repeat(plus, 1);
  valueBtn.addEventListener('click', () => io.set(d.def));
  sync();
  return { el, sync };
}

function createToggle(d) {
  const el = document.createElement('div');
  el.innerHTML = `<label class="knob-toggle"><input type="checkbox" id="tg-${d.id.replace('.', '-')}"> ${d.label}
    <span class="auto-rot"></span></label>`;
  const input = el.querySelector('input');
  const note = el.querySelector('.auto-rot');
  input.addEventListener('change', () => setParam(d.id, input.checked));
  const sync = () => {
    input.checked = !!state.params[d.id];
    const a = state.field?.autoRotDeg ?? 0;
    note.textContent = state.params[d.id] && Math.abs(a) > 0.05 ? `（現在 ${fmtNum(a)}°）` : '';
  };
  sync();
  return { el, sync };
}

// ---------------------------------------------------------------------------
// 再計算と描画
// ---------------------------------------------------------------------------
let recomputeFrame = null;
function recompute({ immediate = false } = {}) {
  if (!state.anatomy) return;
  if (immediate) {
    // 写真を開くときは、保存した変化と読み取り表示を最初の描画に間に合わせる。
    if (recomputeFrame !== null) cancelAnimationFrame(recomputeFrame);
    updateSimulation();
  } else if (recomputeFrame === null) {
    recomputeFrame = requestAnimationFrame(updateSimulation);
  }
}

function updateSimulation() {
  recomputeFrame = null;
  state.rawField = computeField(state.anatomy, state.params, state.ratios);
  state.field = applyLipClosure(state.anatomy, state.rawField, { enabled: state.lipClosure });
  state.metrics = measure(state.anatomy, state.field.dF);
  viewer.setDisplacement(state.field.d3, state.morphT);
  knobs['mand.auto']?.sync();
  renderReadout();
  scheduleQuickAnalysis();
  if (state.mode === '2d') renderStage2D();
  updateHandles();
  analysisUI?.refresh();
}

/**
 * 左上の読み取り表示を開いたときに並べる主な分析（術前→術後と差）。値は「分析表」と同じ getReport（分析する形状・
 * 口唇補助・実測スキャン・手入力の扱いも同じ）から取る。2026-10-27 院長の要望「分析のデータもすぐ表示して比較したい」。
 * 写真1枚からの推定でも値が出る項目から、顔面凸度、側貌の口元とオトガイ（H 角・オトガイ唇溝角・オトガイの前後位置）、
 * 上下の比率（下顔面比）、口唇閉鎖の目安（口裂高）を選んだ。E ラインは常に見える 2 行目に出しているので重ねない。
 * 鼻唇角・Z 角は原法の追加計測が要り自動では出ないため入れない。携帯で顔を隠しすぎないよう 6 項目（2 列×3 行）にする。
 */
const QUICK_ANALYSIS = [
  ['convexity', '顔面凸度'], ['hAngle', 'H角'], ['labiomentalAngle', '唇溝角'],
  ['positionPogAP', 'Pog′前後'], ['lowerFacePercent', '下顔面比'], ['interlabialGap', '口裂高'],
];
const QUICK_INTERVAL_MS = 150;   // つまみを動かし続けている間は、この間隔で分析を計算し直す（毎フレームは重い）
let quickTimer = 0, quickAt = -Infinity;

/** 開いているときだけ、間引いて主な分析を計算し直す */
function scheduleQuickAnalysis() {
  clearTimeout(quickTimer);
  if (state.ui.readoutCollapsed !== false || !analysisUI) return;
  const run = () => {
    quickAt = performance.now();
    let report = null;
    try { report = analysisUI.getReport({ all: true }); } catch (err) { console.warn('主な分析を計算できませんでした', err); }
    state.quickAnalysis = report ? QUICK_ANALYSIS.map(([id, label]) => {
      const row = report.rows.find((r) => r.id === id);
      return { id, label, unit: row?.unit || '', before: row?.before ?? null, after: row?.after ?? null, delta: row?.delta ?? null, manual: row?.status === 'manual' };
    }) : null;
    renderReadout();
  };
  const wait = QUICK_INTERVAL_MS - (performance.now() - quickAt);
  if (wait <= 0) run(); else quickTimer = setTimeout(run, wait);
}

function quickAnalysisHtml() {
  const rows = state.quickAnalysis;
  if (!rows) return '<div class="ro-more ro-dim">主な分析を計算しています…</div>';
  const unitOf = (u) => u === 'ratio' ? '' : u === 'mm' ? ' mm' : u;
  const val = (r, v) => (Number.isFinite(v) ? (r.unit === 'mm' ? fmtNum(v) : v.toFixed(1)) : '—');
  const cells = rows.map((r) => {
    const changed = Number.isFinite(r.delta) && Math.abs(r.delta) >= 0.05;
    return `<span class="qa-cell"><span class="ro-dim">${r.label}</span> ${val(r, r.before)}→<b>${val(r, r.after)}</b>${unitOf(r.unit)}`
      + `${changed ? ` <span class="qa-d">(${fmtNum(r.delta)})</span>` : ''}${r.manual ? '<span class="ro-dim">手</span>' : ''}</span>`;
  }).join('');
  return `<div class="ro-more ro-dim qa-head">主な分析（術前→術後・参考推定。全項目は「分析表」） <span class="ro-ghost">━ 治療前</span></div><div class="ro-more qa">${cells}</div>`;
}

function renderReadout() {
  const m = state.metrics;
  const el = $('readout');
  if (!m) { el.innerHTML = ''; return; }
  const c = m.change;
  const n = (v) => fmtNum(v);
  const e0 = m.eline.before, e1 = m.eline.after;
  const collapsed = state.ui.readoutCollapsed !== false;
  el.classList.toggle('is-collapsed', collapsed);
  el.setAttribute('role', 'button');
  el.setAttribute('aria-expanded', String(!collapsed));
  el.setAttribute('aria-label', collapsed ? '主な分析（術前→術後）を表示' : '主な分析を閉じる');
  el.innerHTML = `
    <div><span class="ro-dim">前後の変化</span> 上唇 <b>${n(c.upperLip.ap)}</b> · 下唇 <b>${n(c.lowerLip.ap)}</b> · オトガイ <b>${n(c.pogonion.ap)}</b> mm</div>
    <div><span class="ro-dim">Eライン</span> 上唇 ${n(e0.upper)}→<b>${n(e1.upper)}</b> · 下唇 ${n(e0.lower)}→<b>${n(e1.lower)}</b> mm <span class="ro-toggle">${collapsed ? '分析▸' : '閉じる▴'}</span></div>
    <div class="ro-more"><span class="ro-dim">上下の変化</span> 上唇 ${n(c.upperLip.v)} · 下唇 ${n(c.lowerLip.v)} · メントン ${n(c.menton.v)} mm</div>
    ${collapsed ? '' : quickAnalysisHtml()}`;
}

// 治療前後の切り替え（なめらかに）
let morphAnim = null;
function animateMorph(target) {
  setActive('.ws-top .seg button', target === 1 ? $('btn-after') : $('btn-before'));
  cancelAnimationFrame(morphAnim);
  const from = state.morphT;
  const t0 = performance.now();
  const dur = 320;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    state.morphT = from + (target - from) * e;
    viewer.setMorph(state.morphT);
    if (state.mode === '2d') renderStage2D();
    updateHandles();
    if (k < 1) morphAnim = requestAnimationFrame(step);
  };
  morphAnim = requestAnimationFrame(step);
}

// ---------------------------------------------------------------------------
// 写真（正貌2D）表示
// ---------------------------------------------------------------------------
let stageMap = null; // 画像座標 → ステージ CSS px の変換

function faceCrop(focus, aspect) {
  const P = state.face.points;
  const ids = focus === 'mouth' ? [2, 152, 61, 291, 58, 288, 199, 164] : Array.from({ length: 468 }, (_, i) => i);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const i of ids) { x0 = Math.min(x0, P[i].x); x1 = Math.max(x1, P[i].x); y0 = Math.min(y0, P[i].y); y1 = Math.max(y1, P[i].y); }
  const padX = (x1 - x0) * (focus === 'mouth' ? 0.12 : 0.1), padY = (y1 - y0) * (focus === 'mouth' ? 0.14 : 0.06);
  x0 -= padX; x1 += padX; y0 -= padY; y1 += padY;
  let w = x1 - x0, h = y1 - y0;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  if (w / h < aspect) w = h * aspect; else h = w / aspect;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

function renderWarped(t) {
  const W = state.warp.warped;
  drawWarped(W.getContext('2d'), state.photoCanvas, state.warp.pointsExt, state.field.d2, t, state.warp.triangles, state.mouth);
  return W;
}

function renderStage2D() {
  if (!state.field) return;
  const cnv = $('stage2d');
  const rect = cnv.getBoundingClientRect();
  if (rect.width === 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  cnv.width = Math.round(rect.width * dpr);
  cnv.height = Math.round(rect.height * dpr);
  const availH = Math.max(40, rect.height - stageInsetBottom());
  const crop = faceCrop(state.focus, rect.width / availH);
  // ボタン列の下にも写真が続くよう、切り出し範囲を下へ延長する
  const s = rect.width / crop.w;
  const fullH = rect.height / s;
  const ctx = cnv.getContext('2d');
  ctx.fillStyle = '#16202a';
  ctx.fillRect(0, 0, cnv.width, cnv.height);
  ctx.drawImage(renderWarped(state.wipe ? 1 : state.morphT), crop.x, crop.y, crop.w, fullH, 0, 0, cnv.width, cnv.height);
  stageMap = { s, ox: -crop.x * s, oy: -crop.y * s };
  if (state.wipe) drawWipe(ctx, cnv, crop, fullH, dpr);
  else if (viewer?.showGhost && viewer.displaced && state.morphT > 0.02) drawGhost2D(ctx, dpr);
}

/** 写真表示でも治療前の輪郭（顔の外周と口唇）を3Dと同じ色で重ねる。元の検出点をそのまま使う */
function drawGhost2D(ctx, dpr) {
  const P = state.face.points;
  const loops = [state.topo?.faceOval, GHOST_LIPS].filter((l) => l && l.length > 2);
  ctx.save();
  ctx.strokeStyle = '#ffb020';
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = 1.5 * dpr;
  ctx.lineJoin = 'round';
  for (const loop of loops) {
    ctx.beginPath();
    loop.forEach((i, k) => {
      const x = (P[i].x * stageMap.s + stageMap.ox) * dpr, y = (P[i].y * stageMap.s + stageMap.oy) * dpr;
      if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.stroke();
  }
  ctx.restore();
}

// ---------------------------------------------------------------------------
// 顔の上のつまみ（ドラッグで移動）
// ---------------------------------------------------------------------------
let handleEls = [];

function buildHandles() {
  const layer = $('handles');
  layer.innerHTML = '';
  handleEls = [];
  if (!state.anatomy) return;
  const g = PARAM_GROUPS.find((x) => x.id === state.group);
  if (!g || (state.mode === '2d' && state.wipe)) return;
  for (const h of g.handles || []) {
    // 写真（正面）表示では前後の移動はできないため、前後だけのつまみは出さない
    if (state.mode === '2d' && !h.x && !h.y) continue;
    const el = document.createElement('div');
    el.className = 'handle';
    el.innerHTML = `<span class="handle-tip">${h.tip}</span>`;
    el.setAttribute('aria-hidden', 'true');
    layer.appendChild(el);
    bindHandleDrag(el, h);
    handleEls.push({ el, h });
  }
}

function handleScreenPos(lm) {
  if (state.mode === '3d') return viewer.vertexScreen(lm);
  if (!stageMap || !state.field) return null;
  const p = state.face.points[lm];
  const t = state.morphT;
  const x = p.x + state.field.d2[lm * 2] * t, y = p.y + state.field.d2[lm * 2 + 1] * t;
  return { x: x * stageMap.s + stageMap.ox, y: y * stageMap.s + stageMap.oy, inView: true };
}

function updateHandles() {
  for (const item of handleEls) {
    const p = handleScreenPos(item.h.lm);
    item.pos = p && p.inView ? p : null;
    if (!item.pos) { item.el.hidden = true; continue; }
    item.el.hidden = false;
    item.el.style.transform = `translate(${p.x}px, ${p.y}px)`;
  }
}

/** 押した位置に中心が最も近いつまみ。上唇/下唇・下顎/オトガイのように当たり判定（44px）が重なる組でも狙ったほうを選ぶ */
function nearestHandle(clientX, clientY, fallback) {
  const r = $('stage').getBoundingClientRect();
  const x = clientX - r.left, y = clientY - r.top;
  let best = fallback, bestD = Infinity;
  for (const item of handleEls) {
    if (!item.pos) continue;
    const d = Math.hypot(item.pos.x - x, item.pos.y - y);
    if (d < bestD) { bestD = d; best = item; }
  }
  return best;
}

/** つまみの位置での軟組織の追従率（指の動きと皮膚の動きを一致させるための補正） */
function followFactor(h, axis) {
  const A = state.anatomy, f = A.fields, R = state.ratios, i = h.lm;
  const param = h[axis];
  let v = 1;
  if (h.field && f[h.field]) v = f[h.field][i] * (h.field.startsWith('zyg') ? R.zygoma_per_boneMove : 1);   // 頬骨弓は骨片→軟組織の比率を掛ける
  else if (param === 'u1') v = f.ul[i] * R.upperLip_per_upperIncisorRetraction;
  else if (param === 'l1') v = f.ll[i] * R.lowerLip_per_lowerIncisorRetraction;
  else if (param.startsWith('ul.')) v = f.ul[i];
  else if (param.startsWith('ll.')) v = f.ll[i];
  else if (param.startsWith('max.')) v = axis === 'y' ? f.maxV[i] : f.maxA[i];
  else if (param.startsWith('mand.')) v = f.mand[i];
  else if (param === 'chin.ap' && axis === 'z' && state.params['chin.ap'] < 0 && f.chinBack) v = f.chinBack[i];   // 後ろへ下げる前後は後退の比率（A13）
  else if (param.startsWith('chin.')) v = f.chin[i];
  return Math.max(0.2, v);
}

/** 進行中の顔の上のつまみのドラッグ（指ごと）。2本指の操作が始まったら取り消すために持つ */
const activeHandleDrags = new Map();

/** 2本目の指が触れたとき（viewer.onMultiTouch）: つまみのドラッグをやめ、動かし始める前の値に戻す */
function cancelHandleDrags() {
  for (const cancel of [...activeHandleDrags.values()]) cancel();
  activeHandleDrags.clear();
}

function bindHandleDrag(el, h) {
  let drag = null;
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // 指が表示域の外へ出ても、移動が表示域（viewer の受け口）に届き続けるよう捕捉する
    el.setPointerCapture(e.pointerId);
    // 2本目の指（もう1本がすでに触れている）は顔全体の平行移動・ピンチに使う。つまみは動かさない
    if (viewer?.gestureCount() >= 2) return;
    // イベントを受けた要素ではなく、押した位置に最も近いつまみを動かす（重なった組の取り違え防止）
    const target = nearestHandle(e.clientX, e.clientY, { el, h });
    target.el.classList.add('is-dragging');
    if (state.morphT < 1) animateMorph(1);
    const start = {};
    for (const ax of ['x', 'y', 'z']) if (target.h[ax]) start[ax] = state.params[target.h[ax]];
    drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, start, h: target.h, el: target.el };
    activeHandleDrags.set(e.pointerId, () => {
      if (!drag) return;
      for (const ax of Object.keys(drag.start)) setParam(drag.h[ax], drag.start[ax]);
      drag.el.classList.remove('is-dragging');
      drag = null;
    });
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const th = drag.h;
    const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    let dS;
    if (state.mode === '3d') dS = viewer.screenDeltaToS(th.lm, dx, dy);
    else dS = [dx / stageMap.s, dy / stageMap.s, 0];
    const dF = state.anatomy.vecToF(dS).map((v) => v / state.anatomy.mm);
    const axes = { x: 0, y: 1, z: 2 };
    for (const ax of Object.keys(drag.start)) {
      // xSign などは「つまみの移動方向 → パラメータの符号・倍率」（例: 右側の張り出しは −x が外側）
      setParam(th[ax], drag.start[ax] + (dF[axes[ax]] / followFactor(th, ax)) * (th[`${ax}Sign`] ?? 1));
    }
  });
  const end = (e) => {
    activeHandleDrags.delete(e.pointerId);
    if (!drag || drag.id !== e.pointerId) return;
    drag.el.classList.remove('is-dragging');
    drag = null;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

// ---------------------------------------------------------------------------
// 比較画像
// ---------------------------------------------------------------------------
function bindCompare() {
  $('btn-export').addEventListener('click', exportComparison);
  document.querySelectorAll('dialog [data-close]').forEach((b) =>
    b.addEventListener('click', () => b.closest('dialog').close()));
}

function openCompare() {
  $('export-status').textContent = '';
  $('compare-dialog').showModal();
  try { renderComparison(); }
  catch (err) {
    $('compare-canvas').width = 0;
    $('export-status').textContent = err.message;
  }
}

function wrapText(ctx, text, maxW) {
  const lines = [];
  let cur = '';
  for (const ch of text) {
    if (ctx.measureText(cur + ch).width > maxW && cur) { lines.push(cur); cur = ch; } else cur += ch;
  }
  if (cur) lines.push(cur);
  return lines;
}

function renderComparison() {
  if (!state.field) throw new Error('顔の表示ができてから、もう一度お試しください。');
  const CW = 560, CH = 700, GAP = 16, HEAD = 64, LABEL = 34;
  const W = CW * 2 + GAP * 3;
  const cnv = $('compare-canvas');
  const ctx = cnv.getContext('2d');

  // フッター文面
  const m = state.metrics, c = m.change;
  const presetLabel = state.preset === 'custom' ? 'カスタム調整' : (PRESETS.find((p) => p.id === state.preset)?.label ?? '');
  const n = (v) => fmtNum(v);
  const date = new Date().toLocaleDateString('ja-JP');
  const texts = [
    `治療: ${presetLabel}（${date}）`,
    `調整内容: ${describeParams(state.params).join('、') || 'なし'}`,
    `口唇閉鎖の表示補助: ${state.lipClosure ? 'あり（元写真の開口は保持）' : 'なし'}。寸法は写真からの参考推定です。`,
    `予測変化量（前後）: 上唇 ${n(c.upperLip.ap)}mm、下唇 ${n(c.lowerLip.ap)}mm、軟組織オトガイ ${n(c.pogonion.ap)}mm ／ 上下: メントン ${n(c.menton.v)}mm`,
    `Eライン: 上唇 ${n(m.eline.before.upper)}→${n(m.eline.after.upper)}mm、下唇 ${n(m.eline.before.lower)}→${n(m.eline.after.lower)}mm ／ 顔面凸度 ${m.convexity.before?.toFixed(1) ?? '—'}°→${m.convexity.after?.toFixed(1) ?? '—'}°（参考値）`,
    `※${PATIENT_IMAGE_NOTICE} 尾崎矯正歯科クリニック`,
  ];
  ctx.font = '19px sans-serif';
  const wrapped = texts.flatMap((t) => wrapText(ctx, t, W - GAP * 2));
  const FOOT = wrapped.length * 28 + 24;
  cnv.width = W;
  cnv.height = HEAD + (LABEL + CH) * 2 + GAP + FOOT;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cnv.width, cnv.height);
  ctx.fillStyle = '#1c2a33';
  ctx.font = 'bold 28px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('治療前', GAP + CW / 2, 44);
  ctx.fillText('治療後（シミュレーション）', GAP * 2 + CW * 1.5, 44);

  const rowLabel = (y, text) => {
    ctx.fillStyle = '#62717b';
    ctx.font = '18px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(text, GAP, y + 24);
  };
  // 1段目: 正貌（写真）
  let y = HEAD;
  rowLabel(y, '正貌');
  y += LABEL;
  const crop = faceCrop('face', CW / CH);
  ctx.fillStyle = '#16202a';
  ctx.fillRect(GAP, y, CW, CH);
  ctx.fillRect(GAP * 2 + CW, y, CW, CH);
  ctx.drawImage(state.photoCanvas, crop.x, crop.y, crop.w, crop.h, GAP, y, CW, CH);
  const after = document.createElement('canvas');
  after.width = state.face.width; after.height = state.face.height;
  drawWarped(after.getContext('2d'), state.photoCanvas, state.warp.pointsExt, state.field.d2, 1, state.warp.triangles, state.mouth);
  ctx.drawImage(after, crop.x, crop.y, crop.w, crop.h, GAP * 2 + CW, y, CW, CH);
  // 2段目: 側貌（3D）
  y += CH + GAP;
  rowLabel(y, '側貌（3D・右向き）　オレンジ線＝治療前の輪郭');
  y += LABEL;
  ctx.drawImage(viewer.snapshot({ view: 'profile-r', morphT: 0, width: CW, height: CH }), GAP, y);
  ctx.drawImage(viewer.snapshot({ view: 'profile-r', morphT: 1, width: CW, height: CH, ghost: true }), GAP * 2 + CW, y);
  // フッター
  y += CH + 34;
  ctx.fillStyle = '#1c2a33';
  ctx.font = '19px sans-serif';
  ctx.textAlign = 'left';
  wrapped.forEach((line, i) => ctx.fillText(line, GAP, y + i * 28));
}

async function exportComparison() {
  const status = $('export-status');
  const btn = $('btn-export');
  btn.disabled = true;
  try {
    renderComparison();
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `simulation_${state.preset}_${stamp}.png`;
    const blob = await canvasBlob($('compare-canvas'));
    const result = await saveFile(filename, blob);
    status.textContent = result === 'saved' ? '保存しました' :
      result === 'declined' ? '保存をキャンセルしました' : 'この環境では保存できません';
  } catch (err) {
    $('compare-canvas').width = 0;
    status.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

/**
 * ファイルを端末に保存する。
 * claude.ai の Artifact 内では専用の保存機能（downloads）を使い、通常のブラウザでは <a download>。
 */
async function saveFile(filename, data, { distinguishStart = false } = {}) {
  const dl = window.claude && typeof window.claude.use === 'function'
    ? await window.claude.use('downloads').catch(() => null)
    : null;
  if (dl) {
    try {
      await dl.save({ filename, data });
      return 'saved';
    } catch (err) {
      if (err && err.code === 'declined') return 'declined';
      console.warn('downloads.save 失敗', err);
      return 'unavailable';
    }
  }
  if (IS_EMBEDDED) return 'unavailable';
  const blob = data instanceof Blob ? data : new Blob([data]);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.download = filename;
  a.href = url;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 大きな ZIP（バックアップ）を iPhone で保存する確認に時間がかかっても失敗しないよう、URL は 2 分保つ
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  return distinguishStart ? 'started' : 'saved';
}

// ---------------------------------------------------------------------------
// 設定（軟組織反応比率・CSV較正）
// ---------------------------------------------------------------------------
function loadRatios() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && typeof saved === 'object') {
      return Object.fromEntries(Object.entries(DEFAULT_RATIOS).map(([id, original]) => [id, isValidRatio(saved[id]) ? saved[id] : original]));
    }
  } catch { /* 破損時・保存不可時は初期値 */ }
  return { ...DEFAULT_RATIOS };
}
function loadUi() {
  try { return JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch { return {}; }
}
function saveUi() {
  try { localStorage.setItem(UI_KEY, JSON.stringify(state.ui)); } catch { /* 無視 */ }
}

function openSettings() {
  buildRatioTable();
  $('ratio-status').textContent = '';
  $('settings-dialog').showModal();
}

// 「比率を合わせる」で反映する直前の端末の値（反映した項目だけ）。反映のあとで端末の値が変わっていたら戻さない。
const CALIBRATION_UNDO_KEY = 'ozaki-sim-calibration-before-v1';

function bindSettings() {
  let appliedFace = null, activeBefore = null;
  // 開いている写真と「データ設定」の表の欄にも同じ値を出す（保存済み症例の比率 restore.ratios は変えない）。
  const showRatios = (values) => {
    Object.assign(state.ratios, values);
    for (const [key, value] of Object.entries(values)) {
      const input = $(`ratio-${key}`);
      if (input) input.value = String(value);
    }
    if (state.anatomy) { state.anatomy.fields = buildFields(state.anatomy, state.ratios); recompute(); }
  };
  const readUndo = () => {
    try {
      const entry = JSON.parse(localStorage.getItem(CALIBRATION_UNDO_KEY)), current = loadRatios();
      const keys = Object.keys(entry?.after || {});
      if (keys.length && keys.every((k) => Object.hasOwn(DEFAULT_RATIOS, k) && isValidRatio(entry.before?.[k]) && entry.after[k] === current[k])) return entry;
    } catch { /* 読めない控えは使わない */ }
    return null;
  };
  bindCalibration({
    listCases, getCase, saveFile, getRatios: loadRatios, canUndo: () => !!readUndo(),
    apply(values) {
      const keys = Object.keys(values);
      if (!keys.length || !keys.every((k) => Object.hasOwn(DEFAULT_RATIOS, k) && isValidRatio(values[k]))) throw new Error('反映できる比率がありません。');
      const device = loadRatios();
      const before = Object.fromEntries(keys.map((k) => [k, device[k]]));
      const active = Object.fromEntries(keys.map((k) => [k, state.ratios[k]]));
      // 控えと端末の値は両方そろって保存できたときだけ変える。片方だけ書けたら控えを元に戻す。
      try {
        const old = localStorage.getItem(CALIBRATION_UNDO_KEY);
        localStorage.setItem(CALIBRATION_UNDO_KEY, JSON.stringify({ before, after: values, savedAt: new Date().toISOString() }));
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...device, ...values })); }
        catch (err) {
          if (old === null) localStorage.removeItem(CALIBRATION_UNDO_KEY); else localStorage.setItem(CALIBRATION_UNDO_KEY, old);
          throw err;
        }
      } catch { throw new Error('この端末に保存できませんでした。比率は変えていません。'); }
      appliedFace = state.face; activeBefore = active;
      showRatios(values);
    },
    undo() {
      const entry = readUndo();
      if (!entry) throw new Error('戻せる反映がありません。反映のあとで比率を変えたときは、データ設定の表で直してください。');
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadRatios(), ...entry.before })); }
      catch { throw new Error('この端末に保存できませんでした。比率はそのままです。'); }
      // 開いている写真は、反映した値のままの項目だけを戻す（同じ写真なら反映前に開いていた値へ）。
      const restored = {};
      for (const k of Object.keys(entry.after)) {
        if (state.ratios[k] !== entry.after[k]) continue;
        restored[k] = appliedFace === state.face && activeBefore && isValidRatio(activeBefore[k]) ? activeBefore[k] : entry.before[k];
      }
      showRatios(restored);
      appliedFace = activeBefore = null;
      try { localStorage.removeItem(CALIBRATION_UNDO_KEY); } catch { /* 残っても、値が合わなければ使わない */ }
    },
  });
  $('btn-settings-home').addEventListener('click', openSettings);
  $('btn-ratio-save').addEventListener('click', () => {
    if (!readRatioTable()) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.ratios)); } catch { /* 無視 */ }
    $('settings-dialog').close();
    if (state.anatomy) {
      state.anatomy.fields = buildFields(state.anatomy, state.ratios);
      recompute();
    }
  });
  $('btn-ratio-reset').addEventListener('click', () => {
    buildRatioTable(DEFAULT_RATIOS);
  });
}

function buildRatioTable(ratios = state.ratios) {
  const rows = Object.keys(DEFAULT_RATIOS).map((key) => `
    <tr>
      <td><label for="ratio-${key}">${RATIO_LABELS[key] ?? key}</label></td>
      <td><input type="number" min="0" max="${MAX_RATIO}" step="any" inputmode="decimal" id="ratio-${key}" data-ratio="${key}" value="${ratios[key]}"></td>
    </tr>`).join('');
  $('ratio-table').innerHTML = `<table class="ratio-grid"><tbody>${rows}</tbody></table>`;
}

function readRatioTable() {
  const draft = {};
  for (const input of document.querySelectorAll('[data-ratio]')) {
    const value = input.valueAsNumber;
    if (!isValidRatio(value)) {
      $('ratio-status').textContent = `${RATIO_LABELS[input.dataset.ratio]}は0〜${MAX_RATIO}の数で入力してください（0.60＝60%）。`;
      input.focus();
      return false;
    }
    draft[input.dataset.ratio] = value;
  }
  state.ratios = draft;
  return true;
}

// ---------------------------------------------------------------------------
// 元に戻す／やり直す
// ---------------------------------------------------------------------------
function snapshot() { return JSON.stringify({ p: state.params, preset: state.preset, lipClosure: state.lipClosure }); }

function histCommit() {
  const h = state.hist;
  clearTimeout(h.timer); h.timer = null;
  const snap = snapshot();
  if (h.stack[h.idx] === snap) return;
  h.stack = h.stack.slice(0, h.idx + 1);
  h.stack.push(snap);
  if (h.stack.length > 150) h.stack.shift();
  h.idx = h.stack.length - 1;
  updateUndoButtons();
}
function histSchedule() {
  clearTimeout(state.hist.timer);
  state.hist.timer = setTimeout(histCommit, 400);
}
function restoreSnapshot(snap) {
  const { p, preset, lipClosure } = JSON.parse(snap);
  state.params = { ...defaultParams(), ...p };
  state.preset = preset;
  state.lipClosure = lipClosure !== false;
  syncAllControls();
  recompute();
  updateUndoButtons();
}
function undo() {
  const h = state.hist;
  if (h.timer) histCommit();
  if (h.idx <= 0) return;
  h.idx -= 1;
  restoreSnapshot(h.stack[h.idx]);
}
function redo() {
  const h = state.hist;
  if (h.idx >= h.stack.length - 1) return;
  h.idx += 1;
  restoreSnapshot(h.stack[h.idx]);
}
function updateUndoButtons() {
  const h = state.hist;
  $('btn-undo').disabled = h.idx <= 0 && !h.timer;
  const r = document.querySelector('[data-menu="redo"]');
  if (r) r.disabled = h.idx >= h.stack.length - 1;
}

// ---------------------------------------------------------------------------
// 写真表示の左右比較（仕切り線の左＝治療前、右＝治療後）
// ---------------------------------------------------------------------------
function drawWipe(ctx, cnv, crop, fullH, dpr) {
  const x = Math.round(cnv.width * state.wipeX);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, x, cnv.height);
  ctx.clip();
  ctx.fillStyle = '#16202a';
  ctx.fillRect(0, 0, x, cnv.height);
  ctx.drawImage(state.photoCanvas, crop.x, crop.y, crop.w, fullH, 0, 0, cnv.width, cnv.height);
  ctx.restore();
  // 仕切り線とつまみ
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x - dpr, 0, 2 * dpr, cnv.height);
  const cy = cnv.height * 0.5, r = 16 * dpr;
  ctx.beginPath(); ctx.arc(x, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#0e7490'; ctx.fill();
  ctx.lineWidth = 2 * dpr; ctx.strokeStyle = '#fff'; ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.moveTo(x - 4 * dpr, cy - 6 * dpr); ctx.lineTo(x - 10 * dpr, cy); ctx.lineTo(x - 4 * dpr, cy + 6 * dpr); ctx.fill();
  ctx.beginPath(); ctx.moveTo(x + 4 * dpr, cy - 6 * dpr); ctx.lineTo(x + 10 * dpr, cy); ctx.lineTo(x + 4 * dpr, cy + 6 * dpr); ctx.fill();
  // 見出し
  const label = (text, lx, align) => {
    ctx.font = `bold ${13 * dpr}px sans-serif`;
    const w = ctx.measureText(text).width + 16 * dpr;
    const bx = align === 'left' ? lx : lx - w;
    ctx.fillStyle = 'rgba(10,18,24,0.7)';
    ctx.fillRect(bx, 8 * dpr, w, 24 * dpr);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 8 * dpr, 20 * dpr);
  };
  const top = 64 * dpr; // 読み取り表示の下
  ctx.save(); ctx.translate(0, top - 8 * dpr);
  label('治療前', 8 * dpr, 'left');
  label('治療後', cnv.width - 8 * dpr, 'right');
  ctx.restore();
}

function bindWipeDrag() {
  const cnv = $('stage2d');
  let dragging = false;
  const move = (e) => {
    const r = cnv.getBoundingClientRect();
    state.wipeX = Math.max(0.02, Math.min(0.98, (e.clientX - r.left) / r.width));
    renderStage2D();
  };
  cnv.addEventListener('pointerdown', (e) => {
    if (!state.wipe) return;
    dragging = true;
    cnv.setPointerCapture(e.pointerId);
    move(e);
  });
  cnv.addEventListener('pointermove', (e) => { if (dragging) move(e); });
  const end = () => { dragging = false; };
  cnv.addEventListener('pointerup', end);
  cnv.addEventListener('pointercancel', end);
}

// ---------------------------------------------------------------------------
// 側貌写真の重ね合わせと奥行き補正
// ---------------------------------------------------------------------------
function bindProfile() {
  $('profile-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !state.face) return;
    let request;
    try {
      const loading = loadProfilePhoto(file);
      request = profileLoadGeneration;
      if (!await loading || request !== profileLoadGeneration) return;
      selectGroup('profile');
      setMode('3d');
      showView('profile-r');
      flashNote('横顔の写真を重ねました。「3点で自動合わせ」で位置と奥行きを合わせます。');
    } catch (err) {
      if (request !== profileLoadGeneration) return;
      console.error(err);
      flashNote('写真を読み込めませんでした。');
    }
  });
  $('align-cancel').addEventListener('click', cancelAlign);
  $('align-layer').addEventListener('click', onAlignTap);
}

function showView(name) {
  viewer.setView(name);
  setActive('[data-view]', document.querySelector(`[data-view="${name}"]`));
}

/** 側貌写真を読み込む（Blob/File）。restore があれば位置などを復元 */
async function decodeProfilePhoto(blob, current) {
  let img;
  try {
    img = await loadImageFile(blob);
    if (!current()) return null;
    const sw = img.width || img.naturalWidth, sh = img.height || img.naturalHeight;
    const src = document.createElement('canvas');
    [src.width, src.height] = scaledPhotoSize(sw, sh, MAX_IMAGE_SIZE);
    src.getContext('2d').drawImage(img, 0, 0, src.width, src.height);
    return src;
  } catch (err) {
    if (!current()) return null;
    throw err;
  } finally { img?.close?.(); }
}

/** 側貌写真を読み込む（Blob/File）。restore があれば位置などを復元 */
async function loadProfilePhoto(blob, restore = null, isActive = () => true) {
  const request = ++profileLoadGeneration, photoRequest = photoLoadGeneration, face = state.face;
  const current = () => request === profileLoadGeneration && isPhotoLoadCurrent(photoRequest) && state.face === face && isActive();
  if (!face || !current()) return false;
  const src = await decodeProfilePhoto(blob, current);
  if (!src || !current()) return false;
  const P = state.profile;
  P.src = src;
  P.flip = !!restore?.flip;
  if (restore) {
    Object.assign(P, { scale: restore.scale, dy: restore.dy, dz: restore.dz, rot: restore.rot, opacity: restore.opacity ?? 55 });
  } else {
    // 最初は写真の中心を顔の中心に置く
    const n = viewer.baseLocal(168), mm = state.face.pxPerMm;
    Object.assign(P, { scale: 100, dy: +(-n.y / mm).toFixed(1), dz: +(-n.z / mm).toFixed(1), rot: 0, opacity: 55 });
  }
  renderProfileCanvas();
  updateTabDots();
  return true;
}

function renderProfileCanvas() {
  const P = state.profile;
  if (!P.src) return;
  const c = document.createElement('canvas');
  c.width = P.src.width; c.height = P.src.height;
  const ctx = c.getContext('2d');
  if (P.flip) { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
  ctx.drawImage(P.src, 0, 0);
  P.canvas = c;
  viewer.setProfileImage(c);
  applyProfileTransform();
}

function clearProfilePhoto({ silent = false } = {}) {
  profileLoadGeneration++;
  const P = state.profile;
  P.src = null; P.canvas = null;
  viewer?.setProfileImage(null);
  if (state.align) cancelAlign();
  if (!silent) { updateTabDots(); if (state.group === 'profile') renderDock(); }
}

function applyProfileTransform() {
  const P = state.profile;
  if (!P.canvas || !state.face) return;
  const mm = state.face.pxPerMm;
  viewer.setProfileTransform({
    s: P.scale / 100, dy: P.dy * mm, dz: P.dz * mm, rot: (P.rot * Math.PI) / 180, opacity: P.opacity / 100,
  });
}

function profileIo(d) {
  return {
    get: () => (d.id === 'depth' ? state.depth : state.profile[d.id]),
    set: (value) => {
      let v = Math.round(value / d.step) * d.step;
      v = parseFloat(Math.max(d.min, Math.min(d.max, v)).toFixed(3));
      if (d.id === 'depth') {
        if (state.depth === v) return;
        state.depth = v;
        scheduleRebuild();
      } else {
        if (state.profile[d.id] === v) return;
        state.profile[d.id] = v;
        applyProfileTransform();
      }
      knobs[d.id]?.sync();
      updateTabDots();
    },
  };
}

function renderProfileDock(body) {
  const has = !!state.profile.canvas;
  const actions = document.createElement('div');
  actions.className = 'profile-actions';
  actions.innerHTML = `
    <button type="button" class="btn btn-sm" data-pa="load">${has ? '側貌写真を替える' : '側貌写真を読み込む'}</button>
    <button type="button" class="btn btn-sm btn-primary" data-pa="align" ${has ? '' : 'disabled'}>3点で自動合わせ</button>
    <button type="button" class="btn btn-sm" data-pa="flip" ${has ? '' : 'disabled'}>左右反転</button>
    <button type="button" class="btn btn-sm btn-ghost" data-pa="remove" ${has ? '' : 'disabled'}>写真を外す</button>`;
  actions.addEventListener('click', (e) => {
    const a = e.target.closest('[data-pa]')?.dataset.pa;
    if (a === 'load') $('profile-input').click();
    else if (a === 'align') startAlign();
    else if (a === 'flip') { state.profile.flip = !state.profile.flip; renderProfileCanvas(); }
    else if (a === 'remove') clearProfilePhoto();
  });
  body.appendChild(actions);
  const hint = document.createElement('p');
  hint.className = 'hint profile-hint';
  hint.textContent = has
    ? '「3点で自動合わせ」で写真の鼻根・鼻先・オトガイをタップすると、写真の位置と3Dモデルの奥行きを自動で合わせます。仕上げは下のつまみで。'
    : '同じ患者さんの横顔（右向き・歯を咬んだ状態）の写真を重ねると、3Dモデルの前後の奥行きを実際の横顔に合わせられます。写真がなくても奥行き補正だけ手動で調整できます。';
  // 背の低い画面で 2 行にたたんだとき（fitDock の is-tight）は、タップで全文を表示する
  hint.addEventListener('click', () => hint.classList.toggle('is-open'));
  body.appendChild(hint);
  for (const d of PROFILE_PARAMS) {
    if (d.photo && !has) continue;
    const k = createKnob(d, profileIo(d));
    knobs[d.id] = k;
    body.appendChild(k.el);
  }
}

// --- 3点での自動位置合わせ -------------------------------------------------
const ALIGN_STEPS = ['写真の「鼻根」（目の間で最もくぼんだ点）をタップ', '写真の「鼻先」（最も前の点）をタップ', '写真の「オトガイ」（あごの最も前の点）をタップ'];

function startAlign() {
  if (!state.profile.canvas) return;
  setMode('3d');
  showView('profile-r');
  state.align = { pts: [], marks: [], prevOpacity: state.profile.opacity };
  if (state.profile.opacity < 75) { state.profile.opacity = 75; applyProfileTransform(); }
  $('align-layer').hidden = false;
  $('align-bar').hidden = false;
  updateAlignBar();
}

function updateAlignBar(msg) {
  const n = state.align ? state.align.pts.length : 0;
  $('align-text').textContent = msg || `${n + 1}/3　${ALIGN_STEPS[n] ?? ''}`;
}

function onAlignTap(e) {
  if (!state.align) return;
  const r = $('align-layer').getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  const pix = viewer.pickProfilePixel(x, y);
  if (!pix) { updateAlignBar('写真の上をタップしてください'); setTimeout(() => state.align && updateAlignBar(), 1400); return; }
  state.align.pts.push(pix);
  const m = document.createElement('div');
  m.className = 'align-mark';
  m.style.transform = `translate(${x}px, ${y}px)`;
  m.textContent = String(state.align.pts.length);
  $('align-layer').appendChild(m);
  if (state.align.pts.length === 3) finishAlign();
  else updateAlignBar();
}

function cancelAlign({ restoreOpacity = true } = {}) {
  if (!state.align) return;
  if (restoreOpacity) {
    state.profile.opacity = state.align.prevOpacity;
    applyProfileTransform();
  }
  state.align = null;
  $('align-layer').hidden = true;
  $('align-layer').querySelectorAll('.align-mark').forEach((m) => m.remove());
  $('align-bar').hidden = true;
  if (state.group === 'profile') renderDock();
}

/**
 * 写真上の3点（鼻根・鼻先・オトガイ）と3Dモデル上の対応点が最もよく重なる
 * 「写真の拡大・回転・移動」と「モデルの奥行き補正 k」を求める。
 * k を 0.5〜2.0 で走査し、各 k について相似変換を最小二乗で解く（複素数表示のプロクラステス法）。
 */
function finishAlign() {
  const A = state.anatomy, P = state.profile, mm = state.face.pxPerMm;
  const w = P.canvas.width, h = P.canvas.height;
  const photo = state.align.pts.map((p) => [p.px - w / 2, -(p.py - h / 2)]); // (前方, 上)
  const retry = () => {
    cancelAlign();
    flashNote('位置を合わせられませんでした。鼻根・鼻先・オトガイを別々にタップしてください。');
  };
  if (photo.length !== 3 || photo.some((p, i) => photo.slice(0, i).some(q => Math.hypot(p[0] - q[0], p[1] - q[1]) < 2))) {
    retry();
    return;
  }
  const k0 = A.depthScale;
  const F0 = (i) => [A.F[i][0], A.F[i][1], A.F[i][2] / k0];
  const pick = (ids) => ids.reduce((b, i) => (F0(i)[2] > F0(b)[2] ? i : b), ids[0]);
  const ids = [LM.nasion, pick([1, 4, 19]), pick([200, 199, 175])];
  const fit = (k) => {
    const m = ids.map((i) => [F0(i)[2] * k, -F0(i)[1]]); // 鼻根基準の (前方, 上)
    const mean = (arr) => [arr.reduce((s, v) => s + v[0], 0) / arr.length, arr.reduce((s, v) => s + v[1], 0) / arr.length];
    const pc = mean(photo), mc = mean(m);
    let nr = 0, ni = 0, den = 0, mv = 0;
    for (let j = 0; j < 3; j++) {
      const pa = photo[j][0] - pc[0], pb = photo[j][1] - pc[1];
      const ma = m[j][0] - mc[0], mb = m[j][1] - mc[1];
      nr += pa * ma + pb * mb;           // Re(conj(p)·m)
      ni += pa * mb - pb * ma;           // Im(conj(p)·m)
      den += pa * pa + pb * pb;
      mv += ma * ma + mb * mb;
    }
    const cr = nr / den, ci = ni / den;  // c = cr + i·ci
    const t = [mc[0] - (cr * pc[0] - ci * pc[1]), mc[1] - (cr * pc[1] + ci * pc[0])];
    let err = 0;
    for (let j = 0; j < 3; j++) {
      const za = t[0] + cr * photo[j][0] - ci * photo[j][1];
      const zb = t[1] + cr * photo[j][1] + ci * photo[j][0];
      err += (za - m[j][0]) ** 2 + (zb - m[j][1]) ** 2;
    }
    return { k, cr, ci, t, rel: err / Math.max(mv, 1e-9), rms: Math.sqrt(err / 3) };
  };
  let best = null;
  for (let k = 0.5; k <= 2.0001; k += 0.005) {
    const f = fit(k);
    if (!best || f.rel < best.rel) best = f;
  }
  const s = Math.hypot(best.cr, best.ci);
  const rot = Math.atan2(best.ci, best.cr);
  const result = { depth: Math.round(best.k * 100), scale: +(s * 100).toFixed(1),
    dz: +(best.t[0] / mm).toFixed(1), dy: +(best.t[1] / mm).toFixed(1), rot: +(rot * 180 / Math.PI).toFixed(1) };
  if (!Number.isFinite(best.rms) || PROFILE_PARAMS.some(({ id, min, max }) => Object.hasOwn(result, id) &&
      (!Number.isFinite(result[id]) || result[id] < min || result[id] > max))) {
    retry();
    return;
  }
  cancelAlign();
  const { depth, ...profile } = result;
  state.depth = depth;
  Object.assign(P, profile);
  rebuildModel();
  renderDock();
  updateTabDots();
  const edge = best.k <= 0.505 || best.k >= 1.995;
  flashNote(edge
    ? '位置合わせの結果が範囲の端になりました。タップした点（鼻根・鼻先・オトガイ）を確認してやり直してください。'
    : `位置合わせ完了：奥行き補正 ${state.depth}%（3点のずれ ${ (best.rms / mm).toFixed(1) }mm）`);
}

let noteTimer = null;
function flashNote(text) {
  const el = $('stage-note');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

// ---------------------------------------------------------------------------
// 症例の保存・呼び出し（この端末のブラウザ内のみ）
// ---------------------------------------------------------------------------
function bindCases() {
  $('btn-save-case').addEventListener('click', doSaveCase);
  keepSheetInView($('save-dialog'));
  $('cases-retry').addEventListener('click', refreshCaseList);
  $('save-dialog').addEventListener('cancel', e => { if (savingCase) e.preventDefault(); });
  refreshCaseList();
}

/** キーボードで見える範囲が狭くなったら、入力中の欄をダイアログごとその範囲に収める。 */
function keepSheetInView(dialog) {
  const viewport = window.visualViewport;
  if (!viewport) return;
  function reposition() {
    if (!dialog.open) return;
    const keyboard = viewport.scale === 1 && viewport.height < window.innerHeight - 1;
    dialog.style.setProperty('--sheet-visible-top', keyboard ? `${viewport.offsetTop}px` : '');
    dialog.style.setProperty('--sheet-visible-height', keyboard ? `${viewport.height}px` : '');
    const field = document.activeElement;
    if (keyboard && dialog.contains(field) && field.matches('input, textarea')) {
      const bounds = dialog.getBoundingClientRect();
      const box = field.getBoundingClientRect();
      if (box.top < bounds.top || box.bottom > bounds.bottom) field.scrollIntoView({ block: 'nearest' });
    }
  }
  viewport.addEventListener('resize', reposition);
  viewport.addEventListener('scroll', reposition);
  dialog.addEventListener('focusin', reposition);
  dialog.addEventListener('close', () => {
    dialog.style.removeProperty('--sheet-visible-top');
    dialog.style.removeProperty('--sheet-visible-height');
  });
}

function openSaveDialog() {
  $('case-label').value = state.caseLabel;
  $('case-no').value = state.clinical?.caseNo || '';
  $('chart-no').value = state.clinical?.chartNo || '';
  $('save-status').textContent = '';
  $('save-dialog').showModal();
  // 開いたときに一度だけ入力欄へ移す（後から動かさない。2026-12-01 点検 12）。症例番号が入っていれば症例名から
  $(state.clinical?.caseNo ? 'case-label' : 'case-no').focus();
}

const toBlob = (canvas, type = 'image/jpeg', q = 0.9) => new Promise((r) => canvas.toBlob(r, type, q));
// 読み込んだ写真のキャンバスは調整しても上書きしない。同じ写真を別案として保存するときに、同一の画像を使う。
// キャンバスが不要になれば変換結果も解放できるようにし、失敗した変換は次の保存時にやり直す。
const savedPhotoBlobs = new WeakMap();
async function encodeSavedPhoto(canvas, type) {
  const cached = savedPhotoBlobs.get(canvas);
  if (cached) return cached;
  const blob = await toBlob(canvas, type);
  if (blob?.size) savedPhotoBlobs.set(canvas, blob);
  return blob;
}

async function doSaveCase() {
  if (savingCase || pendingPhotoLoad !== null || !state.face) return;
  if (Object.values(state.ratios).some(value => !isValidRatio(value))) {
    $('save-status').textContent = `軟組織反応比率の設定を開き、0〜${MAX_RATIO}の範囲に直してから保存してください（0.60＝60%）。`;
    return;
  }
  // 症例番号・院内番号は院内共通の患者キー（Clinic Core 等と同じ形式）。形式が違えば保存せず理由を示す
  const caseNo = normalizeCaseNo($('case-no').value);
  const chartNo = normalizeChartNo($('chart-no').value);
  if (!caseNo.ok || !chartNo.ok) {
    $('save-status').textContent = [!caseNo.ok && `症例番号: ${caseNo.reason}`, !chartNo.ok && `院内番号: ${chartNo.reason}`].filter(Boolean).join(' ／ ');
    return;
  }
  // 直前の入力の案内（形式違い）を消してから保存する。iPad では保存に数秒かかり、古い案内が出たままだと保存できていないように見えた（2026-11-29）
  $('save-status').textContent = '保存しています…';
  const label = $('case-label').value.trim() || `症例 ${new Date().toLocaleString('ja-JP')}`;
  const clinical = clinicalRecord({ ...state.clinical, caseNo: caseNo.value, chartNo: chartNo.value });
  $('case-no').value = caseNo.value;
  $('chart-no').value = chartNo.value;
  const btn = $('btn-save-case');
  const dialog = $('save-dialog'), close = dialog.querySelector('[data-close]');
  savingCase = btn.disabled = close.disabled = true;
  const { face, photoCanvas } = state;
  try {
    const crop = faceCrop('face', 4 / 5);
    const th = document.createElement('canvas');
    th.width = 96; th.height = 120;
    th.getContext('2d').drawImage(state.photoCanvas, crop.x, crop.y, crop.w, crop.h, 0, 0, 96, 120);
    const { src, canvas, ...profile } = state.profile;
    const snapshot = {
      label,
      clinical,
      capture: structuredClone(state.capture),
      preset: state.preset,
      params: { ...state.params },
      depth: state.depth,
      originalPhoto: state.originalPhoto,
      faceSnapshot: faceSnapshotForSave(state.face, state.capture.depthFusion),   // 奥行き統合は capture.depthFusion から再適用する
      ratios: { ...state.ratios },
      lipClosure: state.lipClosure,
      analysisOptions: structuredClone(state.analysisOptions),
      analysis: structuredClone(analysisUI.getReport({ all: true })),
      thumb: th.toDataURL('image/jpeg', 0.8),
    };
    state.caseLabel = label;
    state.clinical = clinical;
    const photo = await encodeSavedPhoto(photoCanvas, 'image/png');
    const side = src ? await encodeSavedPhoto(src, 'image/jpeg') : null;
    if (!photo?.size || (src && !side?.size)) throw new Error('写真を保存用に変換できませんでした。');
    await saveCase({ ...snapshot, photo, profile: src ? { ...profile, photo: side } : null });
    if (state.face === face) {
      dialog.close();
      flashNote(`「${label}」を保存しました（この端末内）`);
    }
    refreshCaseList();
  } catch (err) {
    console.error(err);
    if (state.face === face) $('save-status').textContent = err.message === '写真を保存用に変換できませんでした。'
      ? err.message : '保存できませんでした。端末の空き容量とブラウザの設定をご確認ください。';
  } finally {
    savingCase = btn.disabled = close.disabled = false;
  }
}

async function refreshCaseList() {
  const list = $('case-list');
  $('cases-card').hidden = false;
  let cases;
  try {
    cases = await listCases();
    $('cases-retry').hidden = true;
    $('cases-read-error').textContent = '';
  } catch (err) {
    list.replaceChildren();
    if ($('case-count')) $('case-count').textContent = '';
    $('cases-retry').hidden = false;
    $('cases-read-error').textContent = `症例台帳を読めませんでした。${String(err?.message || '').slice(0, 120)}`;
    return;
  }
  const total = cases.length;
  const allCases = cases;
  storageGuard?.refresh(cases).catch((e) => console.error(e));   // 絞り込む前の全症例で、最後のバックアップのあとの保存を数える
  if (clinicalUI) cases = clinicalUI.filterCases(cases);
  if ($('case-count')) $('case-count').textContent = `${cases.length}件を表示（保存済み ${total}件）`;
  const rows = document.createDocumentFragment();
  for (const c of cases) {
    const row = document.createElement('div');
    row.className = 'case-row';
    const date = formatCaseDate(c.savedAt);
    const preset = PRESETS.find((p) => p.id === c.preset)?.label ?? 'カスタム調整';
    row.innerHTML = `<img alt="" src="${c.thumb}">
      <div class="case-meta"><b></b><span>${date}・${preset}</span></div>
      <button type="button" class="btn btn-sm btn-primary" data-open>開く</button>
      <button type="button" class="btn btn-sm btn-ghost" data-del>削除</button>`;
    row.querySelector('b').textContent = c.label;
    const tags = document.createElement('span'); tags.textContent = [c.clinical?.caseNo, c.clinical?.chartNo && `院内 ${c.clinical.chartNo}`, c.clinical?.patientId, ...(c.clinical?.categories || []), c.clinical?.skeletalClass && c.clinical.skeletalClass !== 'unknown' ? `Class ${c.clinical.skeletalClass}` : '', c.clinical?.status === 'confirmed' ? '医師確認済み' : '未確認・候補'].filter(Boolean).join(' ／ '); row.querySelector('.case-meta').append(tags);
    const unfit = backupUI?.caseNote?.(c);   // バックアップに入らない症例の印（索引だけを見る。写真は読まない。2026-12-08 B11）
    if (unfit) row.querySelector('.case-meta').append(unfit);
    if (backupUI) row.querySelector('.case-meta').append(backupUI.vaultHandoffButton(c));   // 保管庫へ渡す写真（ZIP）
    row.querySelector('[data-open]').addEventListener('click', () => openCase(c.id));
    const del = row.querySelector('[data-del]');
    let armed = false;
    del.addEventListener('click', async () => {
      if (!armed) {
        armed = true; del.textContent = '本当に削除'; del.classList.add('is-danger');
        setTimeout(() => { armed = false; del.textContent = '削除'; del.classList.remove('is-danger'); }, 3000);
        return;
      }
      await deleteCase(c.id);
      refreshCaseList();
    });
    rows.appendChild(row);
  }
  list.replaceChildren(rows);
  backupUI?.refresh?.(allCases);   // 台帳と保管庫の選択肢で、読み込んだ索引を使う
}

async function openCase(id) {
  const request = beginPhotoLoad();
  if (request === null) return false;
  try {
    const rec = await getCase(id);
    if (!isPhotoLoadCurrent(request) || !rec) return false;
    setStatus('busy', `「${rec.label}」を開いています…`);
    const front = rec.photo?.size ? rec.photo : rec.faceSnapshot && rec.originalPhoto?.size ? rec.originalPhoto : rec.photo;
    return await loadPhotoFile(front, rec, request);
  } catch (err) {
    if (!isPhotoLoadCurrent(request)) return false;
    console.error(err);
    setStatus('err', '保存した症例を開けませんでした。');
    return false;
  } finally { finishPhotoLoad(request); }
}

// デバッグ・自動テスト用（アプリの動作には影響しない）
// lib: 自動テストが Artifact 版（1 ファイルに束ねた配信で個別モジュールを import できない）でも同じ関数を使うための参照
window.__sim = { lib: { buildExportModel, createPly, createGlb, canvasBlob, createCaseBlob, parseCaseFile, fuseDepth, depthFusionRecord, buildTransfer, modelFrameFromF, tryResizeJpeg }, state, setParam, applyPreset, resetAll, setDepthFusion, setMode, setLipClosure, changeAnalysisOptions, undo, redo, finishAlign, loadProfilePhoto, rebuildModel, selectGroup, get captureUI() { return captureUI; }, get clinicalUI() { return clinicalUI; }, get viewer() { return viewer; }, get analysisUI() { return analysisUI; }, get explanationUI() { return explanationUI; }, get guideUI() { return guideUI; }, LM };

main().catch((err) => {
  console.error(err);
  const message = 'アプリを起動できませんでした。ページを再読み込みしてください。';
  $('loading-text').textContent = message;
  $('loading-overlay').classList.add('is-error');
  window.__SIM_BOOT?.fail(message);
});

function syncHandleVisibility() {
  $('handles').classList.toggle('handles-hidden', !!state.ui.hideHandles);
  $('btn-handles').setAttribute('aria-pressed', String(!state.ui.hideHandles));
  $('btn-handles').textContent = state.ui.hideHandles ? 'つまみを表示' : 'つまみを隠す';
}
