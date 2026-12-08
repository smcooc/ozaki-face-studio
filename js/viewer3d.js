/**
 * viewer3d.js
 * 写真をテクスチャとして貼った3D顔メッシュのビューア（three.js）。
 *
 * ・顔の座標系（頭の傾きを補正した軸）に合わせて表示するため、写真で首が傾いていても
 *   正面・側貌がまっすぐ見える
 * ・顔（または口元）が画面いっぱいになるようカメラ距離を自動調整
 * ・軽い陰影をつけて側貌でも立体の形が読み取れるようにする
 * ・治療前の線を重ねて表示（側貌ライン＝正中のプロファイルは側面付近だけ、
 *   顔の外周と口唇の輪は正面を含む全視点で）
 * ・2本指ドラッグ（またはマウスの右/中ボタン・Shift＋ドラッグ）で全体を上下左右へ移動（パン）
 * ・画面上の「つまみ」をドラッグしたときの、画面上の移動量 → 顔の移動量の変換
 */

import * as THREE from '../vendor/three.module.min.js';
import { MIDLINE } from './simulation.js';
import { buildPhotoContext } from './photo-context.js';
import { applyTransfer } from './scan-fit.js';

/** 実測スキャンの重ね表示中に写真メッシュへ掛ける不透明度（スキャンと写真が重なって見分けにくいため） */
const PHOTO_OPACITY_WITH_SCAN = 0.35;
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/**
 * 治療前の線に使う外側口唇の輪（MediaPipe FaceMesh の番号、閉じた輪の順）。
 * 右口角 61 → 上唇の赤唇縁を左へ → 左口角 291 → 下唇の赤唇縁を右へ戻る。
 * 2D（写真）表示の比較線でも同じ輪を使えるよう公開する。
 */
export const GHOST_LIPS = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146];

const VIEWS = {
  front: 0,
  'oblique-r': 0.72,
  'profile-r': Math.PI / 2,   // 右向き（患者の右側貌）— 臨床の標準
  'oblique-l': -0.72,
  'profile-l': -Math.PI / 2,
  top: 0,
  bottom: 0,
};
const VIEW_PITCH = { top: Math.PI / 2, bottom: -Math.PI / 2 };

export class Viewer3D {
  constructor(container, { interactiveResolution = false } = {}) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    this.interactiveResolution = interactiveResolution;
    this.interactionUntil = 0;
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);
    // 写真／WASM起動直後や画面復帰の遅延GPU描画でも、透明な初期フレームを残さない。
    this.renderer.domElement.addEventListener('webglcontextrestored', () => { this._renderUntil = performance.now() + 600; this._needsRender = true; });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { this._renderUntil = performance.now() + 600; this._needsRender = true; } });

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(26, 1, 1, 100000);
    this.scene.add(new THREE.AmbientLight(0xffffff, 2.35));
    this.key = new THREE.DirectionalLight(0xffffff, 1.05);
    this.key.position.set(0.35, 0.5, 1);
    this.scene.add(this.key);

    this.root = new THREE.Group();     // 視点の回転
    this.pivot = new THREE.Group();    // 注視点の平行移動
    this.root.add(this.pivot);
    this.scene.add(this.root);

    this.mesh = null;
    this.ghostProfile = null;    // 治療前の側貌ライン（正中の折れ線。側面付近でだけ浮かぶ）
    this.ghostOutline = null;    // 治療前の顔の外周＋口唇の輪（全視点で表示）
    this.basePositions = null;   // 表示座標（顔座標系に合わせたもの）
    this.displacement = null;
    this.morphT = 1;
    this.showGhost = true;
    // 位置合わせ済みの実測スキャン（setScanOverlay）。表示の ON/OFF は clear() をまたいで保つ
    this.scanOverlay = null;
    this.scanOverlayVisible = false;
    this.onScanOverlayChange = null;   // overlay の設定・解除・表示切り替えで呼ばれる（親のトグル同期用）
    this.scanNorm = null;              // setScan の正規化（中心・倍率）。pickScanPoint で元の座標へ戻す
    this.scanMarkers = null;           // スキャン上でタップした点の印

    this.targetRotY = 0;
    this.targetRotX = 0;
    this.focus = 'face';
    this.frames = null;          // { face:{center,dist}, mouth:{center,dist} }
    this.zoom = 1;
    this.curTarget = new THREE.Vector3();
    this.curDist = 1000;
    // パン: カメラ面上の平行移動（ワールド単位）。カメラは (0,0,dist) から原点を見るので
    // 画面右＝+x・画面上＝+y。root の position に入れるため、回転・注視点とは独立に効く。
    this.pan = new THREE.Vector3();

    this.onFrame = null;         // 描画後に呼ばれる（つまみの位置更新用）
    this.onUserRotate = null;
    this.onUserPan = null;       // 利用者の操作でパンしたときに呼ばれる
    this.onMultiTouch = null;    // 2本目の指が触れた瞬間に呼ばれる（顔の上のつまみのドラッグを取り消す用）
    this._needsRender = true;
    this._bindInput();
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(container);
    this.resize();
    this._animate();
  }

  resize({ force = false } = {}) {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!force && w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this._fit(true);
    this._needsRender = true;
    this._renderUntil = performance.now() + 600;
  }

  /** 指を動かしている間だけ画面の描画を軽くする。座標や書き出し用の画像には影響しない。 */
  noteInteraction() {
    if (this.interactiveResolution) this.interactionUntil = performance.now() + 240;
  }

  /**
   * 顔メッシュを設定する。
   * @param {object} o
   * @param {number[][]} o.S        S 座標の点列（[X,Y,Z]、Y 下向き・Z 前方）
   * @param {{x,y}[]} o.uv          正規化画像座標（テクスチャ）
   * @param {Uint32Array} o.triangles 表示用三角形
   * @param {HTMLCanvasElement} o.texture
   * @param {{ex:number[],ey:number[],ez:number[]}} o.axes 顔座標軸（S 座標で表したもの）
   * @param {object} o.lm           注視点の計算に使うランドマーク番号
   */
  setFace({ S, uv, triangles, texture, axes, mouth = null, outline = null, neckKnots = null }) {
    this.clear(true);
    const N = S.length;
    const extra = mouth ? mouth.extra : [];
    const E = extra.length;
    this.N = N;
    this.extra = extra;
    this.axes = axes;
    const { ex, ey, ez } = axes;
    // 表示座標: x=患者の左, y=上, z=前（顔座標の y を反転）
    const toLocal = (p) => [p[0] * ex[0] + p[1] * ex[1] + p[2] * ex[2],
      -(p[0] * ey[0] + p[1] * ey[1] + p[2] * ey[2]),
      p[0] * ez[0] + p[1] * ez[1] + p[2] * ez[2]];
    this._toLocal = toLocal;
    const used = new Uint8Array(N);
    for (const i of triangles) used[i] = 1;

    const raw = S.map(toLocal);
    // 顔の範囲で中心をとる
    const box = new THREE.Box3();
    raw.forEach((p, i) => { if (used[i]) box.expandByPoint(new THREE.Vector3(...p)); });
    const c = box.getCenter(new THREE.Vector3());
    this.center = c;

    const positions = new Float32Array((N + E) * 3);
    const uvs = new Float32Array((N + E) * 2);
    for (let i = 0; i < N; i++) {
      positions[i * 3] = raw[i][0] - c.x;
      positions[i * 3 + 1] = raw[i][1] - c.y;
      positions[i * 3 + 2] = raw[i][2] - c.z;
      uvs[i * 2] = uv[i].x;
      uvs[i * 2 + 1] = 1 - uv[i].y;
    }
    // 口腔の追加頂点（既存頂点の重み付き平均＋奥行きの後退）
    extra.forEach((e, k) => {
      const j = N + k;
      for (const [i, w] of e.pos) {
        for (let a = 0; a < 3; a++) positions[j * 3 + a] += positions[i * 3 + a] * w;
        uvs[j * 2] += uvs[i * 2] * w;
        uvs[j * 2 + 1] += uvs[i * 2 + 1] * w;
      }
      positions[j * 3 + 2] -= e.back;
    });
    const texTris = mouth ? [...triangles, ...mouth.texTris] : [...triangles];
    const darkTris = mouth ? mouth.darkTris : [];
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array([...texTris, ...darkTris]), 1));
    geometry.addGroup(0, texTris.length, 0);
    if (darkTris.length) geometry.addGroup(texTris.length, darkTris.length, 1);
    geometry.computeVertexNormals();

    const tex = new THREE.CanvasTexture(texture);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    // 写真に既に陰影がある。照明の二重適用で鼻孔の色や輪郭を変えない。
    const material = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide });
    const cavity = new THREE.MeshLambertMaterial({ color: 0x3b1518, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(geometry, [material, cavity]);
    this.pivot.add(this.mesh);
    this.basePositions = positions;
    this.displacement = new Float32Array((N + E) * 3);

    // 顔の周囲だけを別メッシュで表示し、顔の検出点数・治療計算を変えない。
    this.photoContext = buildPhotoContext({ S, uv, outline, width: texture.width, height: texture.height, forward: axes.ez, neckKnots });
    const displayBox = box.clone();
    if (this.photoContext) {
      const pts = this.photoContext.vertices;
      const base = new Float32Array(pts.length * 3), contextUv = new Float32Array(pts.length * 2);
      pts.forEach((p, i) => {
        const l = toLocal(p.position);
        displayBox.expandByPoint(new THREE.Vector3(...l));
        base.set([l[0] - c.x, l[1] - c.y, l[2] - c.z], i * 3);
        contextUv.set([p.uv[0], 1 - p.uv[1]], i * 2);
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(base.slice(), 3));
      g.setAttribute('uv', new THREE.BufferAttribute(contextUv, 2));
      g.setIndex(this.photoContext.triangles);
      g.computeVertexNormals();
      this.contextMesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }));
      this.contextBase = base;
      this.pivot.add(this.contextMesh);
    }

    // 治療前の線（変形前の位置で描き、以後は動かさない）
    // 1) 側貌ライン: 正中の折れ線。側面付近でだけ浮かぶ（_updateGhost の角度フェード）
    const gpos = new Float32Array(MIDLINE.length * 3);
    MIDLINE.forEach((i, k) => { gpos.set(positions.subarray(i * 3, i * 3 + 3), k * 3); });
    const ggeo = new THREE.BufferGeometry();
    ggeo.setAttribute('position', new THREE.BufferAttribute(gpos, 3));
    this.ghostProfile = new THREE.Line(ggeo, new THREE.LineBasicMaterial({
      color: 0xffb020, transparent: true, opacity: 0, depthTest: false,
    }));
    this.ghostProfile.renderOrder = 10;
    this.pivot.add(this.ghostProfile);
    // 2) 輪郭: 顔の外周（faceOval の一周順）と外側口唇の輪。正面を含む全視点で、角度によらず表示する。
    //    閉じた輪ごとに (p[k], p[k+1]) の線分に展開し、LineSegments で一度に描く。
    const loops = [];
    if (Array.isArray(outline) && outline.length > 1) loops.push(outline);
    loops.push(GHOST_LIPS);
    const segs = [];
    for (const loop of loops) {
      const ring = loop.filter((i) => Number.isInteger(i) && i >= 0 && i < N);
      for (let k = 0; k < ring.length; k++) segs.push(ring[k], ring[(k + 1) % ring.length]);
    }
    const opos = new Float32Array(segs.length * 3);
    segs.forEach((i, k) => { opos.set(positions.subarray(i * 3, i * 3 + 3), k * 3); });
    const ogeo = new THREE.BufferGeometry();
    ogeo.setAttribute('position', new THREE.BufferAttribute(opos, 3));
    this.ghostOutline = new THREE.LineSegments(ogeo, new THREE.LineBasicMaterial({
      color: 0xffb020, transparent: true, opacity: 0.85, depthTest: false,
    }));
    this.ghostOutline.renderOrder = 10;
    this.ghostOutline.visible = false;
    this.pivot.add(this.ghostOutline);

    // 注視点: 顔全体 / 口元
    const P = (i) => new THREE.Vector3(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
    const faceSize = box.getSize(new THREE.Vector3());
    const sn = P(2), me = P(152), cr = P(61), cl = P(291), ls = P(0), li = P(17), pg = P(199);
    const mouthC = new THREE.Vector3(0, (sn.y + me.y) / 2, (ls.z + li.z + pg.z) / 3 - 0.08 * faceSize.x);
    mouthC.x = (cr.x + cl.x) / 2;
    this.frames = {
      face: { center: new THREE.Vector3(0, 0, 0), h: faceSize.y * 1.03, w: Math.max(faceSize.x, faceSize.z) * 1.05 },
      mouth: { center: mouthC, h: (sn.y - me.y) * 1.45, w: Math.abs(cl.x - cr.x) * 2.3 },
    };
    if (this.photoContext) {
      const size = displayBox.getSize(new THREE.Vector3());
      this.frames.face = { center: displayBox.getCenter(new THREE.Vector3()).sub(c),
        h: Math.hypot(size.y, size.z) * 1.08, w: Math.hypot(size.x, size.z) * 1.08 };
    }
    this.zoom = 1;
    this.resetPan();
    this._fit(true);
    this._needsRender = true;
  }

  /** S 座標の変位 [dX,dY,dZ]*N を設定 */
  setDisplacement(d3, morphT = this.morphT) {
    if (!this.displacement) return;
    const N = this.N;
    const D = this.displacement;
    let moved = false;
    for (let i = 0; i < N; i++) {
      const l = this._toLocal([d3[i * 3], d3[i * 3 + 1], d3[i * 3 + 2]]);
      D[i * 3] = l[0];
      D[i * 3 + 1] = l[1];
      D[i * 3 + 2] = l[2];
      if (!moved && (Math.abs(l[0]) > 0.05 || Math.abs(l[1]) > 0.05 || Math.abs(l[2]) > 0.05)) moved = true;
    }
    // 調整がないときは治療前の輪郭を顔の縁に重ねない（線が顔の縁と一致して見づらいだけになる）
    this.displaced = moved;
    this.extra.forEach((e, k) => {
      const j = N + k;
      D[j * 3] = D[j * 3 + 1] = D[j * 3 + 2] = 0;
      for (const [i, w] of e.disp) for (let a = 0; a < 3; a++) D[j * 3 + a] += D[i * 3 + a] * w;
    });
    if (this.scanOverlay) this.scanOverlay.displacementDirty = true;
    this.morphT = morphT;
    this._applyMorph();
  }

  /** 実測スキャンの各頂点の変位を、顔モデルの変位から前計算した重み（scan-fit.js の buildTransfer）で写す */
  _updateOverlayDisplacement() {
    const o = this.scanOverlay;
    if (!o?.displacementDirty) return;
    if (o.transfer && this.displacement) applyTransfer(o.transfer, this.displacement, o.disp);
    else o.disp.fill(0);
    o.displacementDirty = false;
  }

  setMorph(t) {
    this.morphT = t;
    this._applyMorph();
  }

  _applyMorph() {
    if (!this.mesh) return;
    const attr = this.mesh.geometry.getAttribute('position');
    const arr = attr.array;
    const t = this.morphT;
    for (let i = 0; i < arr.length; i++) arr[i] = this.basePositions[i] + this.displacement[i] * t;
    attr.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
    this.mesh.geometry.computeBoundingSphere();
    if (this.contextMesh) {
      const contextPos = this.contextMesh.geometry.getAttribute('position');
      this.photoContext.vertices.forEach((p, i) => {
        for (let axis = 0; axis < 3; axis++) contextPos.array[i * 3 + axis] = this.contextBase[i * 3 + axis] + this.displacement[p.anchor * 3 + axis] * p.follow * t;
      });
      contextPos.needsUpdate = true;
      this.contextMesh.geometry.computeBoundingSphere();
    }
    if (this.scanOverlayVisible) this._applyScanMorph();
    this._needsRender = true;
  }

  _applyScanMorph() {
    const o = this.scanOverlay;
    if (!o) return;
    this._updateOverlayDisplacement();
    const attr = o.mesh.geometry.getAttribute('position'), out = attr.array;
    const t = this.morphT;
    for (let i = 0; i < out.length; i++) out[i] = o.base[i] + o.disp[i] * t;
    attr.needsUpdate = true;
    if (o.lit) o.mesh.geometry.computeVertexNormals();
    o.mesh.geometry.computeBoundingSphere();
  }

  setView(name) {
    if (name in VIEWS) {
      this.targetRotY = VIEWS[name];
      this.targetRotX = VIEW_PITCH[name] ?? 0;
      this.resetPan();
      this._needsRender = true;
    }
  }

  /** 'face' | 'mouth' */
  setFocus(name) {
    this.focus = name;
    this.zoom = 1;
    this.resetPan();
    this._fit(false);
    this._needsRender = true;
  }

  /** パンを元（顔を枠の中央）に戻す。視点・注視点の切り替えや顔の読み込み時にも呼ばれる */
  resetPan() {
    this.pan.set(0, 0, 0);
    this._needsRender = true;
  }

  /** |pan.x|,|pan.y| を現在の枠の高さ×1.2 に収め、顔が画面外へ消えないようにする */
  _clampPan() {
    const h = this.frames?.[this.focus]?.h;
    if (!Number.isFinite(h) || h <= 0) return;
    const lim = 1.2 * h;
    this.pan.x = Math.max(-lim, Math.min(lim, this.pan.x));
    this.pan.y = Math.max(-lim, Math.min(lim, this.pan.y));
  }

  /** 画面上の移動量（CSS px）だけ全体をパンする */
  _panByPixels(dx, dy) {
    if (!this.frames) return;
    const perPx = (2 * this.curDist * Math.tan((this.camera.fov * Math.PI) / 360)) / (this.container.clientHeight || 1);
    this.pan.x += dx * perPx;
    this.pan.y -= dy * perPx;
    this._clampPan();
    this.onUserPan?.();
    this._needsRender = true;
  }

  /** 治療前の線（側貌ライン・輪郭）の表示／非表示。両方に効く */
  setGhost(on) {
    this.showGhost = on;
    this._needsRender = true;
  }

  /** 旧名との互換（explanation.js が側貌ラインを参照する）。新しいコードは ghostProfile を使う */
  get ghost() { return this.ghostProfile; }

  /** 画面の上下に重なる UI（読み取り表示・ボタン列）の高さ（CSS px） */
  setInsets(topPx, bottomPx) {
    this.insetTop = topPx;
    this.insetBottom = bottomPx;
    this._fit(true);
    this._needsRender = true;
  }

  _insetFrac(h) {
    const H = h || this.container.clientHeight || 1;
    const t = Math.min(0.25, (this.insetTop || 0) / H);
    const b = Math.min(0.25, (this.insetBottom || 0) / H);
    return { t, b };
  }

  /** 顔（または口元）がボタン列などを除いた領域いっぱいに入る距離と注視点 */
  _frame(focus, aspect, height) {
    const f = this.frames && this.frames[focus];
    if (!f) return { dist: 1000, center: new THREE.Vector3() };
    const tan = Math.tan((this.camera.fov * Math.PI) / 360);
    const { t, b } = this._insetFrac(height);
    const avail = 1 - t - b;
    const dist = Math.max(f.h / (2 * tan * avail), f.w / (2 * tan * aspect));
    const V = 2 * dist * tan;               // 画面の縦方向に見える高さ（ワールド単位）
    const center = f.center.clone();
    center.y -= V * (b - t) / 2;            // 下のボタン列の分だけ顔を上へ寄せる
    return { dist, center };
  }

  _frameDist(focus, aspect) { return this._frame(focus, aspect).dist; }

  _fit(immediate) {
    if (!this.frames) return;
    const fr = this._frame(this.focus, this.camera.aspect);
    this.goalTarget = fr.center;
    this.goalDist = fr.dist * this.zoom;
    if (immediate) {
      this.curTarget.copy(this.goalTarget);
      this.curDist = this.goalDist;
    }
  }

  /** 写真ごとに作った画像・重みを再利用し、位置だけを現在の顔メッシュと共有する。 */
  setSideLayer(slot, layer, enabled) {
    this.sideLayers ||= new Map();
    let overlay = this.sideLayers.get(slot);
    if (overlay && overlay.material.map.image !== layer?.canvas) {
      overlay.removeFromParent();
      overlay.geometry.deleteAttribute('position'); // 顔本体が所有するバッファ
      overlay.geometry.dispose();
      overlay.material.map.dispose();
      overlay.material.dispose();
      this.sideLayers.delete(slot);
      overlay = null;
      this._needsRender = true;
    }
    if (!layer || !this.mesh) return;
    if (!overlay) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('uv', new THREE.BufferAttribute(layer.uv, 2));
      g.setAttribute('color', new THREE.BufferAttribute(layer.colors, 4));
      g.setIndex(layer.indices);
      const map = new THREE.CanvasTexture(layer.canvas);
      map.colorSpace = THREE.SRGBColorSpace;
      map.anisotropy = 4;
      overlay = new THREE.Mesh(g, new THREE.MeshBasicMaterial({map, vertexColors:true, transparent:true,
        depthWrite:false, side:THREE.FrontSide}));
      overlay.frustumCulled = false;
      this.sideLayers.set(slot, overlay);
    }
    const pos = this.mesh.geometry.getAttribute('position');
    if (overlay.geometry.getAttribute('position') !== pos) {
      overlay.geometry.setAttribute('position', pos);
      this.mesh.add(overlay);
    }
    overlay.visible = enabled;
    this._needsRender = true;
  }

  clear(keepSideLayers = false) {
    if (!keepSideLayers) for (const slot of this.sideLayers?.keys() || []) this.setSideLayer(slot, null, false);
    const textures = new Set();
    this._disposeScanOverlay();
    this.setScanMarkers(null);
    for (const obj of [this.mesh, this.ghostProfile, this.ghostOutline, this.contextMesh]) {
      if (!obj) continue;
      this.pivot.remove(obj);
      obj.geometry.dispose();
      for (const m of [].concat(obj.material)) { if (m.map) textures.add(m.map); m.dispose(); }
    }
    for (const texture of textures) texture.dispose();
    this.mesh = null;
    this.ghostProfile = null;
    this.ghostOutline = null;
    this.contextMesh = null;
    this.contextBase = null;
    this.photoContext = null;
    this.scanNorm = null;
    this._needsRender = true;
  }

  /** 実測スキャン専用ビュー。表示の正規化のみで頂点や面の再構成・治療変形はしない。 */
  setScan(scan) {
    this.clear(); this.setProfileImage(null);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(scan.positions.slice(),3));
    g.computeBoundingBox(); const center=g.boundingBox.getCenter(new THREE.Vector3()), size=g.boundingBox.getSize(new THREE.Vector3());
    const extent=Math.max(size.x,size.y,size.z);
    if(!Number.isFinite(extent)||extent<=0) { g.dispose(); throw new Error('立体の大きさを確認できません。'); }
    g.translate(-center.x,-center.y,-center.z); g.scale(400/extent,400/extent,400/extent);
    this.scanNorm = { center: center.clone(), k: 400 / extent };
    // PLYの一般的な8bit sRGBを描画の線形色へ変換。元ファイルの値は保持する。
    if(scan.colors) g.setAttribute('color',new THREE.BufferAttribute(scan.colors.map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4),3));
    if(scan.indices.length) {
      g.setIndex(new THREE.BufferAttribute(scan.indices,1)); g.computeVertexNormals();
      this.mesh=new THREE.Mesh(g,scan.colors ? new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide}) : new THREE.MeshLambertMaterial({color:0xbab9b0,side:THREE.DoubleSide}));
    } else this.mesh=new THREE.Points(g,new THREE.PointsMaterial({size:1.4,vertexColors:!!scan.colors,color:scan.colors?0xffffff:0xbab9b0}));
    this.pivot.add(this.mesh); this.frames={face:{center:new THREE.Vector3(),h:600,w:600}}; this.focus='face';
    this.zoom=1; this.targetRotX=0;this.targetRotY=0;this.root.rotation.set(0,0,0); this.resetPan(); this._fit(true);this._needsRender=true;
  }

  // -------------------------------------------------------------------------
  // 実測スキャン: ダイアログでのタップ（pickScanPoint・setScanMarkers）と、主画面への重ね表示（setScanOverlay）
  // -------------------------------------------------------------------------

  /**
   * 画面上の点（コンテナ基準の CSS px）が setScan のスキャン表面のどこに当たるか。
   * 面（Mesh）は Raycaster の交点、点群（Points）は threshold 内の最近点。当たらなければ null。
   * @returns {{point:number[], index:number|null, distance:number}|null} point は元ファイルの座標（正規化を戻したもの）
   */
  pickScanPoint(x, y) {
    if (!this.mesh || !this.scanNorm) return null;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const ray = new THREE.Raycaster();
    ray.params.Points.threshold = 400 / 90;   // 正規化後の大きさ（400）に対する当たり幅
    ray.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), this.camera);
    this.mesh.updateMatrixWorld(true);
    const hit = ray.intersectObject(this.mesh, false)[0];
    const pos = this.mesh.geometry.getAttribute('position');
    let local, index = null, distance;
    if (hit) {
      local = this.mesh.worldToLocal(hit.point.clone());
      distance = hit.distance;
      index = Number.isInteger(hit.index) ? hit.index : null;
      if (hit.face) {   // 面に当たったときは 3 頂点のうち最も近い頂点番号を添える
        let best = Infinity;
        for (const i of [hit.face.a, hit.face.b, hit.face.c]) {
          const d = local.distanceTo(new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
          if (d < best) { best = d; index = i; }
        }
      }
    } else {
      // 視線が頂点そのものや面の縁を通ると三角形判定が数値誤差で外れることがある。
      // 視線に最も近い頂点（当たり幅内・手前優先）を採用する。点群でも同じ基準で拾える
      const localRay = ray.ray.clone().applyMatrix4(this.mesh.matrixWorld.clone().invert());
      const o = localRay.origin, d = localRay.direction.clone().normalize(), limit = (400 / 150) ** 2;
      let bestT = Infinity, p = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        p.set(pos.getX(i) - o.x, pos.getY(i) - o.y, pos.getZ(i) - o.z);
        const t = p.dot(d);
        if (t <= 0 || t >= bestT) continue;
        if (p.lengthSq() - t * t <= limit) { bestT = t; index = i; }
      }
      if (index === null) return null;
      local = new THREE.Vector3(pos.getX(index), pos.getY(index), pos.getZ(index));
      distance = bestT;
    }
    const { center, k } = this.scanNorm;
    return { point: [local.x / k + center.x, local.y / k + center.y, local.z / k + center.z], index, distance };
  }

  /** タップした点（元ファイルの座標）を金色の印で示す。null で消す */
  setScanMarkers(points) {
    if (this.scanMarkers) {
      this.pivot.remove(this.scanMarkers);
      this.scanMarkers.geometry.dispose(); this.scanMarkers.material.dispose();
      this.scanMarkers = null;
    }
    if (!points?.length || !this.scanNorm) { this._needsRender = true; return; }
    const { center, k } = this.scanNorm;
    const pos = new Float32Array(points.length * 3);
    points.forEach((p, i) => pos.set([(p[0] - center.x) * k, (p[1] - center.y) * k, (p[2] - center.z) * k], i * 3));
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    // 画面上で常に同じ大きさ（約 12px）の印。奥行きで小さくならないようにする
    this.scanMarkers = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xffb020, size: 12, sizeAttenuation: false, depthTest: false }));
    this.scanMarkers.renderOrder = 30;
    if (this.mesh) this.scanMarkers.rotation.copy(this.mesh.rotation);   // 「上下を反転」と同じ向き
    this.pivot.add(this.scanMarkers);
    this._needsRender = true;
  }

  _disposeScanOverlay() {
    const o = this.scanOverlay;
    if (!o) return;
    this.pivot.remove(o.mesh);
    o.mesh.geometry.dispose();
    o.mesh.material.dispose();
    this.scanOverlay = null;
    this._syncPhotoOpacity();
  }

  /** スキャン表示中は写真メッシュを半透明にし、重なった面でスキャンが見えるようにする */
  _syncPhotoOpacity() {
    const dim = !!(this.scanOverlay && this.scanOverlayVisible);
    for (const m of [this.mesh?.material, this.contextMesh?.material].flat()) {
      if (!m || m === this.scanOverlay?.mesh.material) continue;
      m.transparent = dim; m.opacity = dim ? PHOTO_OPACITY_WITH_SCAN : 1; m.needsUpdate = true;
    }
    this._needsRender = true;
  }

  /**
   * 位置合わせ済みの実測スキャンを主画面の顔に重ねる。setFace の後に呼ぶ（clear() で破棄される）。
   * @param {object|null} o null で解除
   * @param {Float32Array} o.positions モデル枠（鼻根原点・x 患者左・y 上・z 前・mm。exports.js の ozaki-face-surface/1 と同じ）
   * @param {Float32Array|null} [o.colors] 頂点色 0..1（sRGB）
   * @param {Uint32Array|null} [o.indices] 三角形。無ければ点群
   * @param {object|null} [o.transfer] scan-fit.js の buildTransfer の結果。setDisplacement のたびに治療変位を乗せる
   * @param {number} o.pxPerMm モデル枠 mm → 表示座標 px
   */
  setScanOverlay(o) {
    this._disposeScanOverlay();
    if (!o || !this.basePositions) { this._needsRender = true; this.onScanOverlayChange?.(null); return; }
    const { positions, colors = null, indices = null, transfer = null, pxPerMm } = o;
    if (!(positions instanceof Float32Array) || positions.length % 3 || !Number.isFinite(pxPerMm) || pxPerMm <= 0) throw new Error('スキャンの重ね表示データが不正です。');
    const count = positions.length / 3, origin = this.baseLocal(168);
    const base = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      base[i * 3] = positions[i * 3] * pxPerMm + origin.x;
      base[i * 3 + 1] = positions[i * 3 + 1] * pxPerMm + origin.y;
      base[i * 3 + 2] = positions[i * 3 + 2] * pxPerMm + origin.z;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(base.slice(), 3));
    if (colors) g.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(colors, srgbToLinear), 3));
    // polygonOffset で写真メッシュよりわずかに手前に描き、同じ面での z-fighting を避ける（頂点自体は動かさない）
    const offset = { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2, side: THREE.DoubleSide };
    let mesh, lit = false;
    if (indices && indices.length) {
      g.setIndex(new THREE.BufferAttribute(indices, 1));
      g.computeVertexNormals();
      lit = !colors;
      mesh = new THREE.Mesh(g, colors ? new THREE.MeshBasicMaterial({ vertexColors: true, ...offset }) : new THREE.MeshLambertMaterial({ color: 0x9fd5c9, ...offset }));
    } else {
      mesh = new THREE.Points(g, new THREE.PointsMaterial({ size: (this.frames?.face?.h || 600) / 280, vertexColors: !!colors, color: colors ? 0xffffff : 0x9fd5c9 }));
    }
    mesh.renderOrder = 5;
    mesh.visible = this.scanOverlayVisible;
    this.pivot.add(mesh);
    this.scanOverlay = { mesh, base, disp: new Float32Array(count * 3), displacementDirty: true, transfer, count, indices: indices && indices.length ? indices : null, modelMm: positions, pxPerMm, lit };
    this._applyMorph();
    this._syncPhotoOpacity();
    this.onScanOverlayChange?.(this.scanOverlay);
  }

  /** 実測スキャンの重ね表示の ON/OFF（overlay が無くても状態は記憶する） */
  setScanOverlayVisible(on) {
    const show = on && !this.scanOverlayVisible;
    this.scanOverlayVisible = !!on;
    if (show) this._applyScanMorph();
    if (this.scanOverlay) this.scanOverlay.mesh.visible = this.scanOverlayVisible;
    this._syncPhotoOpacity();
    this.onScanOverlayChange?.(this.scanOverlay);
  }

  scanOverlayForExport() {
    this._updateOverlayDisplacement();
    return this.scanOverlay;
  }

  // -------------------------------------------------------------------------
  // 側貌写真の重ね合わせ
  // 顔の正中面（横から見た面）に写真を貼った板を置く。3D 空間内にあるので、
  // 拡大・注視点の移動をしても 3D モデルと写真の位置関係は保たれる。
  // -------------------------------------------------------------------------

  /** 表示座標での頂点の位置（変形前） */
  baseLocal(i) {
    const P = this.basePositions;
    return new THREE.Vector3(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
  }

  /**
   * @param {HTMLCanvasElement|null} canvas 側貌写真（鼻が右を向く向き）。null で削除
   */
  setProfileImage(canvas) {
    if (this.overlay) {
      this.pivot.remove(this.overlay.group);
      this.overlay.mesh.geometry.dispose();
      this.overlay.mesh.material.map?.dispose();
      this.overlay.mesh.material.dispose();
      this.overlay = null;
    }
    if (!canvas) { this._needsRender = true; return; }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false, side: THREE.DoubleSide }),
    );
    mesh.rotation.y = -Math.PI / 2;   // 板の右方向 → 顔の前方（+z）、上方向 → 上（+y）
    mesh.renderOrder = 20;
    const group = new THREE.Group();
    group.add(mesh);
    this.pivot.add(group);
    this.overlay = { group, mesh, w: canvas.width, h: canvas.height, opacity: 0.55 };
    this._needsRender = true;
  }

  /**
   * 写真の配置: 鼻根を基準に、s = 写真1px あたりの表示単位、(dy, dz) = 表示単位の移動、rot = 回転（ラジアン）
   * 写真の点 (a, b)（中心基準・上が正）→ 顔の (z, y) = t + s·R(rot)·(a, b)
   */
  setProfileTransform({ s, dy, dz, rot, opacity }) {
    const o = this.overlay;
    if (!o) return;
    const n = this.baseLocal(168);
    // 正中面（鼻根と同じ左右位置）に置く。手前に置くと遠近法で拡大・ずれて見える
    o.group.position.set(n.x, n.y + dy, n.z + dz);
    o.group.rotation.set(-rot, 0, 0);
    o.mesh.scale.set(o.w * s, o.h * s, 1);
    o.opacity = opacity;
    this._needsRender = true;
  }

  /** 画面上の点（CSS px）が側貌写真のどの画素に当たるか（写真の左上原点）。当たらなければ null */
  pickProfilePixel(x, y) {
    const o = this.overlay;
    if (!o) return null;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((x / w) * 2 - 1, -(y / h) * 2 + 1), this.camera);
    o.mesh.updateMatrixWorld(true);
    const hit = ray.intersectObject(o.mesh, false)[0];
    if (!hit || !hit.uv) return null;
    return { px: hit.uv.x * o.w, py: (1 - hit.uv.y) * o.h };
  }

  /** 表示座標の点 → 画面上の位置（CSS px） */
  localToScreen(v) {
    const p = v.clone();
    this.pivot.localToWorld(p);
    p.project(this.camera);
    return { x: (p.x + 1) / 2 * this.container.clientWidth, y: (1 - p.y) / 2 * this.container.clientHeight };
  }

  _updateOverlay() {
    const o = this.overlay;
    if (!o) return;
    const d = Math.abs(this.root.rotation.y - Math.PI / 2);
    const k = Math.max(0, Math.min(1, 1 - (d - 0.12) / 0.3));
    o.mesh.material.opacity = o.opacity * k;
    o.mesh.visible = o.mesh.material.opacity > 0.01;
  }

  // -------------------------------------------------------------------------
  // つまみ（ハンドル）用
  // -------------------------------------------------------------------------

  /** 頂点 i の画面上の位置（コンテナ基準の CSS px）と、こちらを向いているか */
  vertexScreen(i) {
    if (!this.mesh) return null;
    const pos = this.mesh.geometry.getAttribute('position');
    const nrm = this.mesh.geometry.getAttribute('normal');
    const v = new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i));
    this.mesh.localToWorld(v);
    // 点群（setScan の Points）には法線が無いので、カメラ向きとして扱う
    const n = (nrm ? new THREE.Vector3(nrm.getX(i), nrm.getY(i), nrm.getZ(i)) : new THREE.Vector3(0, 0, 1))
      .applyQuaternion(this.root.quaternion);
    const toCam = this.camera.position.clone().sub(v).normalize();
    const facing = n.dot(toCam);
    const p = v.clone().project(this.camera);
    const w = this.container.clientWidth, h = this.container.clientHeight;
    return { x: (p.x + 1) / 2 * w, y: (1 - p.y) / 2 * h, facing: Math.abs(facing), inView: Math.abs(p.x) < 1.05 && Math.abs(p.y) < 1.05 };
  }

  /** 画面上のドラッグ量（CSS px）→ S 座標の移動量（画像 px） */
  screenDeltaToS(i, dx, dy) {
    const pos = this.mesh.geometry.getAttribute('position');
    const v = new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i));
    this.mesh.localToWorld(v);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const dist = v.clone().sub(this.camera.position).dot(fwd);
    const perPx = (2 * dist * Math.tan((this.camera.fov * Math.PI) / 360)) / this.container.clientHeight;
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
    const dw = right.multiplyScalar(dx * perPx).add(up.multiplyScalar(-dy * perPx));
    const l = dw.applyQuaternion(this.root.quaternion.clone().invert());
    const { ex, ey, ez } = this.axes;
    // 表示座標 (x, y上, z前) → S 座標
    return [
      ex[0] * l.x - ey[0] * l.y + ez[0] * l.z,
      ex[1] * l.x - ey[1] * l.y + ez[1] * l.z,
      ex[2] * l.x - ey[2] * l.y + ez[2] * l.z,
    ];
  }

  // -------------------------------------------------------------------------
  // 比較画像用のスナップショット
  // -------------------------------------------------------------------------
  snapshot({ view = 'profile-r', morphT = 1, focus = 'face', width = 600, height = 750, ghost = false }) {
    if (this.renderer.getContext().isContextLost()) throw new Error('3D表示が一時停止しています。顔が再表示されてから保存してください。');
    const save = {
      rotY: this.root.rotation.y, rotX: this.root.rotation.x, morph: this.morphT,
      target: this.curTarget.clone(), dist: this.curDist, aspect: this.camera.aspect, ghost: this.showGhost,
      pan: this.pan.clone(),
    };
    // 比較画像・レポートはパンの影響を受けない（撮影中だけ root を原点に置く）
    this.pan.set(0, 0, 0);
    this.root.rotation.set(VIEW_PITCH[view] ?? 0, VIEWS[view] ?? 0, 0);
    this.morphT = morphT; this._applyMorph();
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    const insets = [this.insetTop, this.insetBottom];
    this.insetTop = 0; this.insetBottom = 0;
    const fr = this._frame(focus, this.camera.aspect, height);
    [this.insetTop, this.insetBottom] = insets;
    this.curTarget.copy(fr.center);
    this.curDist = fr.dist;
    this._placeCamera();
    this._updateGhost(ghost);
    const ovVis = this.overlay ? this.overlay.mesh.visible : false;
    if (this.overlay) this.overlay.mesh.visible = false;
    const pr = this.renderer.getPixelRatio();
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(width, height, false);
    this.renderer.render(this.scene, this.camera);
    const out = document.createElement('canvas');
    out.width = width; out.height = height;
    const ctx = out.getContext('2d');
    const g = ctx.createRadialGradient(width / 2, height * 0.3, 10, width / 2, height / 2, height * 0.8);
    g.addColorStop(0, '#34495a'); g.addColorStop(1, '#172029');
    ctx.fillStyle = g; ctx.fillRect(0, 0, width, height);
    ctx.drawImage(this.renderer.domElement, 0, 0, width, height);
    // 元に戻す
    this.renderer.setPixelRatio(pr);
    if (this.overlay) this.overlay.mesh.visible = ovVis;
    this.root.rotation.set(save.rotX, save.rotY, 0);
    this.pan.copy(save.pan);
    this.root.position.set(this.pan.x, this.pan.y, 0);
    this.morphT = save.morph; this._applyMorph();
    this.curTarget.copy(save.target); this.curDist = save.dist;
    this.showGhost = save.ghost;
    this._updateGhost();   // 線の表示状態を次の描画を待たずに元へ戻す
    this.resize({ force: true });
    this._needsRender = true;
    return out;
  }

  /**
   * 指・マウスの操作を受け取る範囲を、表示域全体（顔の上のつまみを含む）に広げる。
   * 2026-10-27 院長の要望: 2本指で顔全体を上下左右に動かしたい。つまみ（.handle）は canvas の外の要素なので、
   * canvas だけで受けると、つまみに触れた指が数えられず「つまみが動く＋もう1本で回転」になっていた。
   * root には capture で登録するので、つまみ側の stopPropagation の影響を受けない。
   * @param {HTMLElement} root 表示域（#stage）
   * @param {(target: Element) => boolean} accept この要素から始まった指を数えるか（ボタン・読み取り表示は数えない）
   */
  setGestureRoot(root, accept) {
    this._inputAbort?.abort();
    this._bindInput(root, accept);
  }

  /** 今触れている指（ポインタ）の数。つまみ側が「2本目の指ならドラッグを始めない」判定に使う */
  gestureCount() { return this._pointers?.size ?? 0; }

  // -------------------------------------------------------------------------
  // 入力（1本指ドラッグ回転・2本指のピンチズーム＋パン・ホイール）
  // マウス: 左ドラッグ回転、右/中ボタンまたは Shift＋ドラッグでパン、ホイールで拡大縮小
  // トラックパッド: 2本指スライドでパン、ピンチ（ブラウザでは Ctrl＋ホイールとして届く）で拡大縮小
  // 回転は canvas の上で始めた 1 本指だけ。つまみの上で始めた指は、2 本指の操作にだけ数える
  // -------------------------------------------------------------------------
  _bindInput(root = null, accept = null) {
    const el = this.renderer.domElement;
    const target = root || el;
    const ac = new AbortController();
    this._inputAbort = ac;
    const on = (type, fn, extra = {}) => target.addEventListener(type, fn, { capture: !!root, signal: ac.signal, ...extra });
    const accepted = (e) => !root || e.target === el || (e.target instanceof Element && !!accept?.(e.target));
    const pointers = new Map();
    this._pointers = pointers;
    let lastPinch = 0;        // 2点間の距離（前回）。2本未満で 0
    let lastCenter = null;    // 2点の重心（前回）。2本未満で null
    let pairUsed = false;     // 一度 2 本以上になったら、全部離れるまで 1 本指の回転にしない（終わり際のぶれ防止）
    // 2本そろった時点の距離・重心を記録し、以後の移動量からピンチとパンを求める
    const syncPair = () => {
      if (pointers.size !== 2) { lastPinch = 0; lastCenter = null; return; }
      const pts = Array.from(pointers.values());
      lastPinch = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      lastCenter = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    };
    // 2本指の距離・重心の「純変化」を 1 回だけ反映する。指ごとのイベントで交互に適用すると、
    // 拡大率の上限/下限では往路だけ丸められて復路と相殺されず、パンのたびに拡大率がずれる。
    const applyPair = () => {
      this._pairDirty = false;
      if (pointers.size !== 2 || !lastCenter) return;
      const pts = Array.from(pointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const cx = (pts[0].x + pts[1].x) / 2, cy = (pts[0].y + pts[1].y) / 2;
      // ピンチ: 2点間の距離の比で拡大率を変える（従来どおり）
      if (lastPinch > 0 && dist > 0) this._setZoom(this.zoom * (lastPinch / dist));
      // パン: 2点の重心の移動量（CSS px）だけ全体を動かす
      this._panByPixels(cx - lastCenter.x, cy - lastCenter.y);
      lastPinch = dist;
      lastCenter = { x: cx, y: cy };
    };
    this._applyPair = applyPair;   // 描画フレームごとに _animate から呼ぶ
    on('pointerdown', (e) => {
      // 写真（2D）表示中など 3D が隠れているとき、ボタン・読み取り表示の上で始めた指は数えない
      if (this.container.hidden || !accepted(e)) return;
      const own = e.target === el;
      // 中・右ボタンはパン用。自動スクロールやメニューを出さない
      if (own && (e.button === 1 || e.button === 2)) e.preventDefault();
      // canvas で始めた指だけ捕捉する（つまみの指はつまみが捕捉したまま。capture 登録なので移動はここにも届く）
      // 合成イベントや既に離れた指では捕捉できないことがある（例外で操作を止めない）
      if (own) { try { el.setPointerCapture(e.pointerId); } catch { /* 無視 */ } }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, own });
      if (pointers.size >= 2) {
        if (!pairUsed) this.onMultiTouch?.();   // 2本目の指: つまみのドラッグを取り消してもらう
        pairUsed = true;
      }
      syncPair();
    });
    on('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      const prev = pointers.get(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, own: prev.own });
      if (pointers.size === 1) {
        if (pairUsed) return;   // 2本指の操作の終わり際に残った指で回転させない
        if (!prev.own) return;  // つまみの上で始めた 1 本指はつまみの操作（回転させない）
        this.noteInteraction();
        if ((e.buttons & 6) || e.shiftKey) {
          // 右/中ボタンまたは Shift＋ドラッグ: パン
          this._panByPixels(e.clientX - prev.x, e.clientY - prev.y);
          return;
        }
        this.targetRotY += (e.clientX - prev.x) * 0.009;
        this.targetRotX += (e.clientY - prev.y) * 0.006;
        this.targetRotX = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, this.targetRotX));
        this.targetRotY = Math.max(-1.75, Math.min(1.75, this.targetRotY));
        this.onUserRotate?.();
        this._needsRender = true;
      } else if (pointers.size === 2) {
        this.noteInteraction();
        this._pairDirty = true;   // 両方の指の位置がそろった描画フレームで 1 回だけ反映
        this._needsRender = true;
      }
    });
    const release = (e) => {
      if (!pointers.has(e.pointerId)) return;
      if (this._pairDirty) applyPair();   // 離す前の移動分を反映してから組を解く
      pointers.delete(e.pointerId);
      syncPair();   // 2本未満ならリセット、3本→2本なら残った2本で取り直す
      if (pointers.size === 0) pairUsed = false;
    };
    on('pointerup', release);
    on('pointercancel', release);
    on('contextmenu', (e) => { if (e.target === el) e.preventDefault(); });   // 右ドラッグのパンでメニューを出さない
    let wheelKind = null, wheelAt = -Infinity;
    on('wheel', (e) => {
      if (this.container.hidden || !accepted(e)) return;
      e.preventDefault();
      this.noteInteraction();
      const kind = Viewer3D.wheelKind(e, wheelKind, e.timeStamp - wheelAt);
      wheelKind = kind; wheelAt = e.timeStamp;
      if (kind === 'pinch') {
        // トラックパッドのピンチ（Ctrl＋ホイール）: 指の動いた量に比例して拡大縮小（広げると拡大）
        this._setZoom(this.zoom * Math.exp(Math.max(-0.4, Math.min(0.4, e.deltaY * 0.01))));
      } else if (kind === 'pan') {
        // トラックパッドの2本指スライド: ページのスクロールと同じ向きに顔全体を動かす
        const k = e.deltaMode === 1 ? 16 : 1;
        this._panByPixels(-e.deltaX * k, -e.deltaY * k);
      } else {
        this._setZoom(this.zoom * (e.deltaY > 0 ? 1.08 : 0.93));   // マウスのホイール: 従来どおり 1 段ずつ拡大縮小
      }
    }, { passive: false });
  }

  /**
   * ホイール操作の種類。ブラウザはトラックパッドの2本指スライドもマウスのホイールも wheel で送るため、値の形で見分ける。
   * - pinch: Ctrl 付き（トラックパッドのピンチ、または Ctrl＋ホイール）
   * - wheel: マウスのホイールの 1 段（行単位、または縦だけで wheelDeltaY が 1 段＝120 の倍数）
   * - pan: それ以外（細かい値・横成分のあるトラックパッドのスライド）
   * Chromium は画面の拡大率（Windows の 175% など＝devicePixelRatio）で deltaY・wheelDeltaY を割って届けることがあるため、
   * 120 の倍数は「そのまま」と「拡大率を掛け戻した値」の両方で見る（2026-10-27 この PC の検査で確認）。
   * 一連のスライドの途中で種類が揺れないよう、250ms 以内の続きは前回の種類（pan/wheel）を引き継ぐ。
   */
  static wheelKind(e, previous = null, sincePrevious = Infinity, dpr = globalThis.devicePixelRatio || 1) {
    if (e.ctrlKey) return 'pinch';
    if (previous && previous !== 'pinch' && sincePrevious < 250) return previous;
    if (e.deltaMode === 1 || e.deltaMode === 2) return 'wheel';
    const legacy = e.wheelDeltaY;
    if (e.deltaX !== 0 || !Number.isFinite(legacy) || legacy === 0 || Math.abs(e.deltaY) * Math.max(1, dpr) < 50) return 'pan';
    const whole = (ticks) => Math.round(ticks) !== 0 && Math.abs(ticks - Math.round(ticks)) < 0.03;
    return whole(legacy / 120) || whole((legacy * dpr) / 120) ? 'wheel' : 'pan';
  }

  _setZoom(z) {
    this.zoom = Math.max(0.3, Math.min(2.5, z));
    this._fit(false);
    this._needsRender = true;
  }

  _placeCamera() {
    this.pivot.position.set(-this.curTarget.x, -this.curTarget.y, -this.curTarget.z);
    this.root.position.set(this.pan.x, this.pan.y, 0);   // パン（カメラ面上の平行移動）
    this.camera.position.set(0, 0, this.curDist);
    this.camera.lookAt(0, 0, 0);
    this.camera.near = Math.max(1, this.curDist / 50);
    this.camera.far = this.curDist * 10;
    this.camera.updateProjectionMatrix();
  }

  /**
   * 治療前の線の表示を更新する。表示条件は従来どおり「表示ON かつ morphT > 0.02（治療後の表示割合がほぼ 0 でない）」。
   * 側貌ラインは側面に近づくほど浮かび（正面では消える）、輪郭は角度によらず一定の濃さ。
   * @param {boolean|null} force snapshot 用の強制指定（null で通常判定）
   */
  _updateGhost(force = null) {
    const vis = force === null ? (this.showGhost && this.morphT > 0.02) : !!force;
    if (this.ghostProfile) {
      const a = Math.abs(this.root.rotation.y);
      const op = vis ? Math.max(0, Math.min(1, (a - 0.35) / 0.6)) * 0.95 : 0;
      this.ghostProfile.material.opacity = op;
      this.ghostProfile.visible = op > 0.01;
    }
    if (this.ghostOutline) {
      this.ghostOutline.material.opacity = 0.85;
      // 輪郭は変位があるときだけ（無変形では顔の縁に重なるだけなので出さない）
      this.ghostOutline.visible = vis && !!this.displaced;
    }
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    if (this._pairDirty) this._applyPair?.();
    if (!this.mesh || !this.width || !this.height) return;
    const ry = this.root.rotation.y, rx = this.root.rotation.x;
    const nry = ry + (this.targetRotY - ry) * 0.22;
    const nrx = rx + (this.targetRotX - rx) * 0.22;
    const changing = Math.abs(nry - ry) > 1e-5 || Math.abs(nrx - rx) > 1e-5 ||
      this.curTarget.distanceTo(this.goalTarget || this.curTarget) > 0.05 ||
      Math.abs(this.curDist - (this.goalDist || this.curDist)) > 0.05;
    const now = performance.now();
    const pixelRatio = now < this.interactionUntil ? Math.min(this.pixelRatio, 1) : this.pixelRatio;
    const resolutionChanged = pixelRatio !== this.renderer.getPixelRatio();
    if (!changing && !this._needsRender && !resolutionChanged && now > (this._renderUntil || 0)) return;
    if (resolutionChanged) this.renderer.setPixelRatio(pixelRatio);
    this.root.rotation.set(nrx, nry, 0);
    if (this.goalTarget) this.curTarget.lerp(this.goalTarget, 0.22);
    if (this.goalDist) this.curDist += (this.goalDist - this.curDist) * 0.22;
    this._placeCamera();
    this._updateGhost();
    this._updateOverlay();
    this.renderer.render(this.scene, this.camera);
    this._needsRender = false;
    this.onFrame?.();
  }
}

export { VIEWS };
