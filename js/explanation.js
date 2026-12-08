/** 患者説明用の術前・シミュレーション後表示。写真もメモも端末内で扱う。 */
import { canvasBlob, PATIENT_IMAGE_NOTICE } from './exports.js';

const IMAGE_W = 600, IMAGE_H = 750;
const DISCLAIMER = PATIENT_IMAGE_NOTICE;

function copyPhoto(source) {
  const canvas = document.createElement('canvas');
  canvas.width = IMAGE_W; canvas.height = IMAGE_H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#edf2f4'; ctx.fillRect(0, 0, IMAGE_W, IMAGE_H);
  const scale = Math.min(IMAGE_W / source.width, IMAGE_H / source.height);
  const w = source.width * scale, h = source.height * scale;
  ctx.drawImage(source, (IMAGE_W - w) / 2, (IMAGE_H - h) / 2, w, h);
  return canvas;
}

// Viewer3D.snapshotは撮影後にresizeを呼ぶため、通常の復帰に加えて目標視点も保存する。
// 同期的な処理中だけ撮影用姿勢を使い、UIの回転・拡大率・補間途中の視点を変えない。
function preservedSnapshot(viewer, morphT) {
  const size = viewer.renderer.getSize({ set(x, y) { this.x = x; this.y = y; return this; } });
  const saved = {
    root: viewer.root.rotation.clone(), pivot: viewer.pivot.position.clone(), morphT: viewer.morphT,
    targetRotX: viewer.targetRotX, targetRotY: viewer.targetRotY,
    curTarget: viewer.curTarget.clone(), curDist: viewer.curDist,
    goalTarget: viewer.goalTarget?.clone(), goalDist: viewer.goalDist,
    aspect: viewer.camera.aspect, cameraPosition: viewer.camera.position.clone(), cameraQuaternion: viewer.camera.quaternion.clone(),
    projection: viewer.camera.projectionMatrix.clone(), inverseProjection: viewer.camera.projectionMatrixInverse.clone(),
    showGhost: viewer.showGhost, ghostVisible: viewer.ghost?.visible, ghostOpacity: viewer.ghost?.material.opacity,
    overlayVisible: viewer.overlay?.mesh.visible, pixelRatio: viewer.renderer.getPixelRatio(), size,
  };
  try {
    return viewer.snapshot({ view: 'profile-r', morphT, focus: 'face', width: IMAGE_W, height: IMAGE_H, ghost: false });
  } finally {
    viewer.root.rotation.copy(saved.root); viewer.pivot.position.copy(saved.pivot);
    viewer.morphT = saved.morphT; viewer._applyMorph();
    viewer.targetRotX = saved.targetRotX; viewer.targetRotY = saved.targetRotY;
    viewer.curTarget.copy(saved.curTarget); viewer.curDist = saved.curDist;
    if (saved.goalTarget && viewer.goalTarget) viewer.goalTarget.copy(saved.goalTarget);
    viewer.goalDist = saved.goalDist;
    viewer.camera.aspect = saved.aspect; viewer.camera.position.copy(saved.cameraPosition); viewer.camera.quaternion.copy(saved.cameraQuaternion);
    viewer.camera.projectionMatrix.copy(saved.projection); viewer.camera.projectionMatrixInverse.copy(saved.inverseProjection);
    viewer.camera.updateMatrixWorld(true); viewer.root.updateMatrixWorld(true);
    viewer.showGhost = saved.showGhost;
    if (viewer.ghost) { viewer.ghost.visible = saved.ghostVisible; viewer.ghost.material.opacity = saved.ghostOpacity; }
    if (viewer.overlay) viewer.overlay.mesh.visible = saved.overlayVisible;
    viewer.renderer.setPixelRatio(saved.pixelRatio); viewer.renderer.setSize(saved.size.x, saved.size.y);
    viewer._needsRender = true;
  }
}

function changeText(value, positive, negative, axis) {
  if (!Number.isFinite(value)) return `${axis}：未取得`;
  if (Math.abs(value) < .05) return `${axis}：0.0 mm`;
  return `${value > 0 ? positive : negative} ${Math.abs(value).toFixed(1)} mm`;
}

function movements(metrics) {
  const change = metrics?.change || {};
  return [['upperLip', '上唇'], ['lowerLip', '下唇'], ['pogonion', 'オトガイ']].map(([key, label]) => {
    const point = change[key] || {};
    const values = [changeText(point.ap, '前へ', '後ろへ', '前後'), changeText(point.v, '下へ', '上へ', '上下')];
    if (Number.isFinite(point.lat) && Math.abs(point.lat) >= .05) values.push(changeText(point.lat, '患者さんの左へ', '患者さんの右へ', '左右'));
    return `${label}：${values.join(' ／ ')}`;
  });
}

/** 改行を保ってUnicode文字ごとに折り返す。ユーザーのメモをHTMLとして扱わない。 */
function wrapText(ctx, text, width) {
  const lines = [];
  for (const paragraph of String(text).replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')) {
    let line = '';
    for (const character of paragraph) {
      if (line && ctx.measureText(line + character).width > width) { lines.push(line); line = ''; }
      line += character;
    }
    lines.push(line);
  }
  return lines;
}

export function createExplanationUI({ getState, getViewer, saveFile, renderPhoto }) {
  const dialog = document.createElement('dialog');
  dialog.id = 'explanation-dialog'; dialog.className = 'sheet explanation-sheet';
  dialog.setAttribute('aria-labelledby', 'explanation-title');
  dialog.innerHTML = `<div class="sheet-header"><h2 id="explanation-title">患者さんへのご説明</h2><button id="explanation-close" class="btn btn-ghost" type="button" aria-label="説明を閉じる">閉じる</button></div>
    <p id="explanation-label" class="hint"></p>
    <div class="explanation-controls"><label class="field"><span>見せる向き</span><select id="explanation-view"><option value="front">正面写真</option><option value="profile-r">右の横顔（正面写真から推定）</option></select></label></div>
    <div class="explanation-columns"><figure class="explanation-figure"><figcaption>術前</figcaption><img id="explanation-before" alt="術前の顔貌"></figure><figure class="explanation-figure"><figcaption>シミュレーション後</figcaption><img id="explanation-after" alt="シミュレーション後の顔貌"></figure></div>
    <p id="explanation-image-note" class="hint"></p>
    <section class="explanation-changes" aria-labelledby="explanation-change-title"><h3 id="explanation-change-title">表示上の変化（参考値）</h3><ul id="explanation-values"></ul></section>
    <label class="field explanation-note"><span>説明メモ（この症例を開いている間だけ保持）</span><textarea id="explanation-memo" rows="4" maxlength="1000" placeholder="患者さんへ伝えたいことを記入できます。" autocomplete="off"></textarea></label>
    <p class="hint">メモは症例やクラウドへ自動保存しません。画像として保存すると、写真と一緒に画像内へ記載します。</p>
    <label class="backup-check"><input type="checkbox" id="explanation-include-label"> 院内で入力した患者ID・メモを画像に載せる</label>
    <p id="explanation-closure" class="explanation-footer"></p><p class="explanation-footer" id="explanation-disclaimer"></p>
    <div class="btn-row"><button id="explanation-save" class="btn btn-primary" type="button">説明画像を保存</button></div><p id="explanation-status" class="hint" role="status"></p>`;
  document.body.appendChild(dialog);
  const el = (id) => dialog.querySelector(`#explanation-${id}`);
  let captured = null, generation = 0;

  function capture() {
    const s = getState();
    if (!s.face || !s.photoCanvas || !s.field) throw new Error('説明する写真を先に取り込んでください。');
    const view = el('view').value;
    let photos;
    if (view === 'front') {
      // renderPhotoの共有Canvasを次の描画で上書きする前に、別Canvasへコピーする。
      try { photos = [copyPhoto(renderPhoto(0)), copyPhoto(renderPhoto(1))]; }
      finally { renderPhoto(s.morphT); }
    } else {
      const viewer = getViewer();
      if (!viewer?.mesh) throw new Error('説明する3Dモデルがありません。');
      photos = [preservedSnapshot(viewer, 0), preservedSnapshot(viewer, 1)];
    }
    const isClosure = typeof s.lipClosure === 'boolean' ? s.lipClosure : s.field.lipClosure?.enabled;
    const closure = `口唇閉鎖の表示補助：${isClosure ? 'あり' : 'なし'}。元写真にある口の開きは保持します。${s.field.lipClosure?.limited ? '大きな調整により補助の上限に達し、閉じきらない部分があります。' : ''}`;
    const scale = s.analysisOptions?.measuredIPD == null ? '寸法は写真からの推定です。' : `寸法は実測瞳孔間距離 ${s.analysisOptions.measuredIPD} mm で換算しています。奥行きは写真からの推定です。`;
    captured = { photos, view, label: String(s.caseLabel || '').slice(0, 250), movements: movements(s.metrics), closure, scale };
    el('before').src = photos[0].toDataURL('image/png'); el('after').src = photos[1].toDataURL('image/png');
    el('before').alt = view === 'front' ? '術前の正面写真' : '術前の右側貌（写真からの推定3D）';
    el('after').alt = view === 'front' ? 'シミュレーション後の正面写真' : 'シミュレーション後の右側貌（写真からの推定3D）';
    el('label').textContent = captured.label ? `症例：${captured.label}` : '同じ写真・同じ向きで比較しています。';
    el('image-note').textContent = `${view === 'front' ? '正面写真による比較' : '右側貌は正面写真からの推定3Dであり、実際に撮影した横顔ではありません'}。${scale}`;
    el('values').replaceChildren(...captured.movements.map((text) => { const li = document.createElement('li'); li.textContent = text; return li; }));
    el('closure').textContent = closure; el('disclaimer').textContent = DISCLAIMER;
  }

  function createImage() {
    if (!captured) throw new Error('先に説明画面を開いてください。');
    const margin = 40, gap = 24, width = IMAGE_W * 2 + margin * 2 + gap;
    const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
    canvas.width = width;
    const normalFont = '24px system-ui,sans-serif', lineHeight = 38;
    const textBlocks = [];
    function block(text, font = normalFont, color = '#334b58', gapAfter = 16) {
      ctx.font = font;
      const lines = wrapText(ctx, text, width - margin * 2);
      textBlocks.push({ lines, font, color, gapAfter });
      return lines.length * lineHeight + gapAfter;
    }
    let textHeight = block(captured.view === 'front' ? '表示：正面写真' : '表示：右側貌（正面写真からの推定3D。横顔の実写ではありません）');
    textHeight += block(`表示上の変化（参考値）\n${captured.movements.join('\n')}`);
    const memo = el('memo').value.slice(0, 1000).trim();
    // 改行だけで巨大なCanvasを作らない。多段のメモでも文字自体は省略しない。
    const printableMemo = memo.split('\n').length > 100 ? memo.replace(/\s*\n\s*/g, ' ／ ') : memo;
    if (memo) textHeight += block(`説明メモ\n${printableMemo}`, normalFont, '#172c38', 24);
    textHeight += block(captured.closure);
    textHeight += block(captured.scale);
    textHeight += block(DISCLAIMER, normalFont, '#5d4b36', 0);
    ctx.font = normalFont;
    const labelLines = el('include-label').checked && captured.label
      ? wrapText(ctx, `症例：${captured.label.replace(/\s+/g, ' ')}`, width - margin * 2) : [];
    const titleBottom = 112 + labelLines.length * lineHeight;
    const imageTop = titleBottom + 72;
    canvas.height = imageTop + IMAGE_H + 32 + textHeight + margin;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#176a70'; ctx.font = 'bold 36px system-ui,sans-serif'; ctx.fillText('顔貌シミュレーション・ご説明', margin, 58);
    ctx.fillStyle = '#526674'; ctx.font = '21px system-ui,sans-serif'; ctx.fillText('尾崎矯正歯科クリニック', margin, 94);
    ctx.fillStyle = '#334b58'; ctx.font = normalFont;
    labelLines.forEach((line, i) => ctx.fillText(line, margin, 133 + i * lineHeight));
    ctx.fillStyle = '#172c38'; ctx.font = 'bold 28px system-ui,sans-serif';
    ctx.fillText('術前', margin, imageTop - 26); ctx.fillText('シミュレーション後', margin + IMAGE_W + gap, imageTop - 26);
    captured.photos.forEach((photo, i) => ctx.drawImage(photo, margin + (IMAGE_W + gap) * i, imageTop));
    let y = imageTop + IMAGE_H + 58;
    for (const text of textBlocks) {
      ctx.font = text.font; ctx.fillStyle = text.color;
      for (const line of text.lines) { ctx.fillText(line, margin, y); y += lineHeight; }
      y += text.gapAfter;
    }
    return canvas;
  }

  function open() {
    el('status').textContent = '';
    el('include-label').checked = false;
    try { capture(); } catch (error) { captured = null; el('status').textContent = error.message; }
    el('save').disabled = !captured;
    if (!dialog.open) dialog.showModal();
  }
  function reset() {
    generation++; captured = null; el('memo').value = ''; el('view').value = 'front';
    el('include-label').checked = false;
    el('before').removeAttribute('src'); el('after').removeAttribute('src');
    el('label').textContent = ''; el('values').replaceChildren(); el('status').textContent = '';
    el('closure').textContent = ''; el('image-note').textContent = ''; el('save').disabled = true;
    if (dialog.open) dialog.close();
  }
  el('close').addEventListener('click', () => dialog.close());
  el('view').addEventListener('change', () => {
    el('status').textContent = '';
    try { capture(); el('save').disabled = false; }
    catch (error) { captured = null; el('save').disabled = true; el('status').textContent = error.message; }
  });
  el('save').addEventListener('click', async () => {
    const request = generation;
    el('save').disabled = true; el('status').textContent = '端末内で説明画像を作成しています…';
    try {
      const image = createImage(), blob = await canvasBlob(image);
      if (request !== generation) return;
      const result = await saveFile(`ozaki-explanation-${captured.view}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`, blob);
      if (request !== generation) return;
      el('status').textContent = result === 'saved' ? '保存操作を開始しました。ダウンロード／ファイルアプリを確認してください。'
        : result === 'declined' ? '保存をキャンセルしました。' : 'この環境では保存できません。Safari・Chrome・Edgeで開いてください。';
    } catch { if (request === generation) el('status').textContent = '説明画像を保存できませんでした。端末の空き容量を確認して再試行してください。'; }
    finally { if (request === generation) el('save').disabled = !captured; }
  });
  return { open, reset };
}
