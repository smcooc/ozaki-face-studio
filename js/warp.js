/**
 * warp.js
 * ランドマークの三角形分割（Delaunay）と、三角形ごとのアフィン変換による
 * 2D画像ワーピング。正貌写真に変位場を適用して Before/After を描画する。
 */

import Delaunator from '../vendor/delaunator.esm.js';

/**
 * 点群を Delaunay 三角形分割する。
 * @param {{x:number,y:number}[]} points
 * @returns {Uint32Array} 三角形の頂点インデックス列
 */
export function triangulate(points) {
  const flat = new Float64Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    flat[i * 2] = points[i].x;
    flat[i * 2 + 1] = points[i].y;
  }
  return new Delaunator(flat).triangles;
}

/**
 * 極端に細い（ほぼ線分状の）三角形を除去する。
 * Delaunay分割は凸包を埋めるため、顔輪郭のわずかな凹み部分に面積ゼロに近い
 * 三角形が生じる。正面では見えないが、3D表示で回転すると深度差により
 * トゲ状のアーチファクトになるため、品質指標でフィルタする。
 * @param {{x:number,y:number}[]} points
 * @param {Uint32Array} triangles
 * @param {number} minQuality 正三角形=1 とした品質の下限
 * @returns {Uint32Array}
 */
export function filterSliverTriangles(points, triangles, minQuality = 0.05) {
  const kept = [];
  for (let i = 0; i < triangles.length; i += 3) {
    const a = points[triangles[i]];
    const b = points[triangles[i + 1]];
    const c = points[triangles[i + 2]];
    const l1 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    const l2 = (c.x - b.x) ** 2 + (c.y - b.y) ** 2;
    const l3 = (a.x - c.x) ** 2 + (a.y - c.y) ** 2;
    const area2 = Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y));
    // q = 4√3・A / (l1+l2+l3)（正三角形で1、退化三角形で0）
    const q = (2 * Math.sqrt(3) * (area2 / 2)) / (l1 + l2 + l3);
    if (q >= minQuality) {
      kept.push(triangles[i], triangles[i + 1], triangles[i + 2]);
    }
  }
  return new Uint32Array(kept);
}

/**
 * 画像の外周に固定境界点を追加した点リストを作る（画像全体のワープ用）。
 * 追加された境界点は常に変位ゼロとして扱う。
 * @returns {{pointsExt: {x,y}[], borderStart: number}}
 */
export function withBorderPoints(points, width, height) {
  const pointsExt = points.map((p) => ({ x: p.x, y: p.y }));
  const borderStart = pointsExt.length;
  const STEPS = 8;
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS;
    pointsExt.push({ x: t * width, y: 0 });
    pointsExt.push({ x: t * width, y: height - 1 });
  }
  for (let i = 1; i < STEPS; i++) {
    const t = i / STEPS;
    pointsExt.push({ x: 0, y: t * height });
    pointsExt.push({ x: width - 1, y: t * height });
  }
  return { pointsExt, borderStart };
}

/**
 * 変位場を適用した画像を dstCtx に描画する。
 * 元画像を下敷きに、変位のある三角形のみテクスチャマッピングし直す。
 *
 * @param {CanvasRenderingContext2D} dstCtx
 * @param {HTMLCanvasElement|HTMLImageElement} srcImage
 * @param {{x,y}[]} srcPts   変形前の点（境界点込み）
 * @param {Float32Array} disp [dx,dy]*N（境界点分は 0 とみなす）
 * @param {number} t          適用度 0..1
 * @param {Uint32Array} triangles
 * @param {object|null} mouth buildMouthの結果。口内写真を上下に分けて動かす。
 */
export function drawWarped(dstCtx, srcImage, srcPts, disp, t, triangles, mouth = null) {
  const N = srcPts.length;
  const dst = new Float32Array(N * 2);
  const EPS = 0.05;
  let anyMoved = false;
  for (let i = 0; i < N; i++) {
    const dx = i * 2 < disp.length ? disp[i * 2] * t : 0;
    const dy = i * 2 + 1 < disp.length ? disp[i * 2 + 1] * t : 0;
    dst[i * 2] = srcPts[i].x + dx;
    dst[i * 2 + 1] = srcPts[i].y + dy;
    if (Math.abs(dx) > EPS || Math.abs(dy) > EPS) anyMoved = true;
  }

  dstCtx.clearRect(0, 0, dstCtx.canvas.width, dstCtx.canvas.height);
  dstCtx.drawImage(srcImage, 0, 0);
  if (!anyMoved) return;

  for (let ti = 0; ti < triangles.length; ti += 3) {
    const a = triangles[ti], b = triangles[ti + 1], c = triangles[ti + 2];
    const moved =
      moveMag(srcPts, dst, a) > EPS ||
      moveMag(srcPts, dst, b) > EPS ||
      moveMag(srcPts, dst, c) > EPS;
    if (!moved) continue;
    drawTriangle(
      dstCtx, srcImage,
      srcPts[a].x, srcPts[a].y, srcPts[b].x, srcPts[b].y, srcPts[c].x, srcPts[c].y,
      dst[a * 2], dst[a * 2 + 1], dst[b * 2], dst[b * 2 + 1], dst[c * 2], dst[c * 2 + 1]
    );
  }
  if (mouth) drawMouth2D(dstCtx, srcImage, srcPts, dst, mouth);
}

/**
 * 3Dと同じ上下分割の写真を口裂の内側に描く。
 * 新しく見える隙間には既存3Dと同じ暗色を使う。歯や舌を推定・生成する処理ではない。
 */
function drawMouth2D(ctx, image, srcPts, dst, mouth) {
  if (!mouth.aperture?.length || !mouth.ring.some((i) => moveMag(srcPts, dst, i) > 0.05)) return;
  const weighted = (weights, at) => weights.reduce((p, [i, w]) => {
    const q = at(i); return { x: p.x + q.x * w, y: p.y + q.y * w };
  }, { x: 0, y: 0 });
  const atDst = (i) => ({ x: dst[2 * i], y: dst[2 * i + 1] });
  const slices = mouth.aperture.map((s) => {
    const u = weighted(s.upper, atDst), l = weighted(s.lower, atDst);
    const su = weighted(s.upper, (i) => srcPts[i]), sl = weighted(s.lower, (i) => srcPts[i]);
    const mid = { x: (su.x + sl.x) / 2, y: (su.y + sl.y) / 2 };
    return { u, l, su, sl, mid,
      mu: { x: mid.x + u.x - su.x, y: mid.y + u.y - su.y },
      ml: { x: mid.x + l.x - sl.x, y: mid.y + l.y - sl.y },
      gap: (l.x - u.x) * mouth.normal[0] + (l.y - u.y) * mouth.normal[1] };
  });
  const mix = (a, b, f) => ({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });
  const closedAt = (a, b) => {
    const f = a.gap / (a.gap - b.gap);
    const p = mix(mix(a.u, b.u, f), mix(a.l, b.l, f), 0.5);
    return { u: p, l: p, gap: 0 };
  };

  ctx.save();
  ctx.beginPath();
  let visible = false;
  for (let i = 1; i < slices.length; i++) {
    let a = slices[i - 1], b = slices[i];
    if (a.gap <= 0 && b.gap <= 0) continue;
    if (a.gap < 0) a = closedAt(a, b);
    else if (b.gap < 0) b = closedAt(a, b);
    const poly = [a.u, b.u, b.l, a.l];
    const area = poly.reduce((s, p, k) => {
      const q = poly[(k + 1) % poly.length]; return s + p.x * q.y - q.x * p.y;
    }, 0);
    if (!Number.isFinite(area) || Math.abs(area) < 1e-6) continue;
    if (area < 0) poly.reverse();
    ctx.moveTo(poly[0].x, poly[0].y);
    for (const p of poly.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.closePath();
    visible = true;
  }
  if (!visible) { ctx.restore(); return; }
  ctx.clip();
  ctx.fillStyle = '#3b1518';
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);

  // 幅方向の短い帯で分割する。口角からの大きな三角形では、一直線上の
  // 分割点が使われず口内写真が伸びるため、上下の対応を各帯で保持する。
  const strip = (source, target) => {
    for (const ids of [[0, 1, 2], [0, 2, 3]]) {
      const [a, b, c] = ids.map((i) => source[i]), [p, q, r] = ids.map((i) => target[i]);
      drawTriangle(ctx, image, a.x, a.y, b.x, b.y, c.x, c.y, p.x, p.y, q.x, q.y, r.x, r.y);
    }
  };
  for (let i = 1; i < slices.length; i++) {
    const a = slices[i - 1], b = slices[i];
    strip([a.su, b.su, b.mid, a.mid], [a.u, b.u, b.mu, a.mu]);
    strip([a.mid, b.mid, b.sl, a.sl], [a.ml, b.ml, b.l, a.l]);
  }
  ctx.restore();
}

function moveMag(srcPts, dst, i) {
  return Math.hypot(dst[i * 2] - srcPts[i].x, dst[i * 2 + 1] - srcPts[i].y);
}

/**
 * src三角形の画像を dst三角形へアフィン変換で描画する。
 * 継ぎ目対策として dst 三角形を重心方向へ 0.5px 拡張してクリップする。
 */
function drawTriangle(ctx, img, sx0, sy0, sx1, sy1, sx2, sy2, dx0, dy0, dx1, dy1, dx2, dy2) {
  const denom = sx0 * (sy1 - sy2) + sx1 * (sy2 - sy0) + sx2 * (sy0 - sy1);
  if (Math.abs(denom) < 1e-8) return;

  // アフィン係数: [a c e; b d f] で (sx,sy) -> (dx,dy)
  const a = (dx0 * (sy1 - sy2) + dx1 * (sy2 - sy0) + dx2 * (sy0 - sy1)) / denom;
  const b = (dy0 * (sy1 - sy2) + dy1 * (sy2 - sy0) + dy2 * (sy0 - sy1)) / denom;
  const c = (dx0 * (sx2 - sx1) + dx1 * (sx0 - sx2) + dx2 * (sx1 - sx0)) / denom;
  const d = (dy0 * (sx2 - sx1) + dy1 * (sx0 - sx2) + dy2 * (sx1 - sx0)) / denom;
  const e = dx0 - a * sx0 - c * sy0;
  const f = dy0 - b * sx0 - d * sy0;

  // クリップ領域（少し拡張して継ぎ目の白線を防ぐ）
  const gx = (dx0 + dx1 + dx2) / 3;
  const gy = (dy0 + dy1 + dy2) / 3;
  const expand = (x, y) => {
    const vx = x - gx, vy = y - gy;
    const len = Math.hypot(vx, vy) || 1;
    return [x + (vx / len) * 0.5, y + (vy / len) * 0.5];
  };
  const [ex0, ey0] = expand(dx0, dy0);
  const [ex1, ey1] = expand(dx1, dy1);
  const [ex2, ey2] = expand(dx2, dy2);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex0, ey0);
  ctx.lineTo(ex1, ey1);
  ctx.lineTo(ex2, ey2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}
