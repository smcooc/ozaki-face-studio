/** 点を通過し、区間をはみ出さない滑らかな表示用輪郭（区分的単調Hermite補間）。 */
export function neckDepthCurve(knots) {
  const n = knots.length, h = [], d = [], m = Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) { h[i] = knots[i+1][0] - knots[i][0]; d[i] = (knots[i+1][1] - knots[i][1]) / h[i]; }
  const endSlope = (a,b,x,y) => {
    let v = ((2*a+b)*x-a*y)/(a+b);
    if (v*x <= 0) return 0;
    if (x*y <= 0 && Math.abs(v) > 3*Math.abs(x)) v = 3*x;
    return v;
  };
  m[0] = n === 2 ? d[0] : endSlope(h[0], h[1], d[0], d[1]);
  // 最下点の先は外挿せず一定深度。接線も水平にして接続部の折れを避ける。
  m[n-1] = 0;
  for (let i = 1; i < n - 1; i++) if (d[i-1]*d[i] > 0) {
    const w1 = 2*h[i]+h[i-1], w2 = h[i]+2*h[i-1];
    m[i] = (w1+w2)/(w1/d[i-1]+w2/d[i]);
  }
  return y => {
    if (y <= knots[0][0]) return knots[0][1];
    for (let i=0;i<n-1;i++) if(y<=knots[i+1][0]) {
      const t=(y-knots[i][0])/h[i], t2=t*t, t3=t2*t;
      return (2*t3-3*t2+1)*knots[i][1]+(t3-2*t2+t)*h[i]*m[i]+(-2*t3+3*t2)*knots[i+1][1]+(t3-t2)*h[i]*m[i+1];
    }
    return knots[n-1][1];
  };
}

/**
 * 顔の周囲に、写真に写っている額・耳周り・喉元をつなげる表示専用メッシュ。
 * 外周の奥行きは見せるための概形であり、検出点・治療計算・計測値には使わない。
 */
export function buildPhotoContext({ S, uv, outline, width, height, forward, neckKnots = null }) {
  if (!outline?.length || outline.some((i) => !S[i] || !uv[i])) return null;
  const photo = (i) => [uv[i].x * width, uv[i].y * height];
  const top = photo(10), chin = photo(152);
  const H = Math.hypot(chin[0] - top[0], chin[1] - top[1]);
  if (H < 1) return null;
  const down = [(chin[0] - top[0]) / H, (chin[1] - top[1]) / H];
  const right = [down[1], -down[0]], center = [(top[0] + chin[0]) / 2, (top[1] + chin[1]) / 2];
  const local = outline.map((i) => {
    const p = photo(i), d = [p[0] - center[0], p[1] - center[1]];
    return { id: i, p, x: d[0] * right[0] + d[1] * right[1], y: d[0] * down[0] + d[1] * down[1] };
  });
  const W = Math.max(...local.map((p) => p.x)) - Math.min(...local.map((p) => p.x));
  // 顎直下に密な32段。二次的な配置で短い顎下カーブにも頂点を割り当てる。
  const layers = 32, vertices = [], triangles = [], ringSize = outline.length;
  // 表示専用の概形。患者固有の実測値ではなく、診断・軟組織反応計算には入れない。
  // 既存の概形の制御点は維持。写真上の点があれば側貌輪郭で置き換える。
  const knots = neckKnots || [[0,0],[.16,.24],[.4,.38],[.75,.36],[1.35,.49]];
  const nasion = photo(168);
  const shapeH = neckKnots ? Math.max(1, Math.hypot(chin[0]-nasion[0],chin[1]-nasion[1])) : H;
  const depthAt = neckDepthCurve(knots);
  for (let layer = 0; layer <= layers; layer++) {
    const t = (layer / layers) ** 1.65;
    for (const q of local) {
      const lower = Math.max(0, Math.min(1, (q.y / H - .05) / .38));
      const dx = q.x * .64, dy = q.y < 0 ? q.y * .62 : q.y * .8 + H * .98 * lower;
      const delta = [right[0] * dx + down[0] * dy, right[1] * dx + down[1] * dy];
      let available = 1;
      for (let axis = 0; axis < 2; axis++) {
        const limit = axis === 0 ? width : height;
        if (delta[axis] > 0) available = Math.min(available, (limit - q.p[axis]) / delta[axis]);
        if (delta[axis] < 0) available = Math.min(available, -q.p[axis] / delta[axis]);
      }
      const a = Math.max(0, available) * t;
      const px = q.p[0] + delta[0] * a, py = q.p[1] + delta[1] * a;
      // 耳側・首側へ少し奥に回り込む概形。解剖学的な復元や軟組織の反応率ではない。
      const vertical = (px-chin[0])*down[0] + (py-chin[1])*down[1];
      const anchorZ = S[q.id].reduce((s,v,k)=>s+v*forward[k],0), chinZ = S[152].reduce((s,v,k)=>s+v*forward[k],0);
      const radialBack = W * (.18 + .12 * Math.min(1, Math.abs(q.x)/(W/2||1))) * a;
      const sideBack = W * .16 * Math.min(1,Math.abs(q.x)/(W/2||1));
      const startY = (q.p[0]-chin[0])*down[0]+(q.p[1]-chin[1])*down[1];
      const boundary = anchorZ - chinZ + shapeH * depthAt(Math.max(0,startY/shapeH)) + sideBack;
      // 境界の深度差だけを滑らかに解消する。旧t*3の混合は顎直下の後退まで
      // 弱め、下に垂れた形にしていた。正中線では指定輪郭を最初から反映する。
      // .10は表示用の接続帯幅（顔高比）。解剖学的平均・治療反応係数ではない。
      const join = Math.min(1, Math.max(0,vertical-startY)/(shapeH*.10));
      const fade = 1 - join*join*(3-2*join);
      const neckBack = anchorZ - chinZ + shapeH * depthAt(Math.max(0,vertical/shapeH)) + sideBack - boundary*fade;
      const blend = lower;
      const back = radialBack * (1-blend) + neckBack * blend;
      vertices.push({
        position: S[q.id].map((v, axis) => v + (axis < 2 ? delta[axis] * a : 0) - forward[axis] * back),
        uv: [Math.max(0, Math.min(1, px / width)), Math.max(0, Math.min(1, py / height))],
        anchor: q.id, follow: (1 - t) ** 2,
      });
    }
  }
  for (let layer = 0; layer < layers; layer++) {
    for (let j = 0; j < ringSize; j++) {
      const next = (j + 1) % ringSize, a = layer * ringSize + j, b = layer * ringSize + next;
      const c = b + ringSize, d = a + ringSize;
      triangles.push(a, d, b, b, d, c);
    }
  }
  return { vertices, triangles, ringSize, layers };
}
