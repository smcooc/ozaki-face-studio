import { estimateViewPose } from './multiview.js';

const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
function smooth(lo,hi,value) {
  const t=Math.min(1,Math.max(0,(value-lo)/(hi-lo)));
  return t*t*(3-2*t);
}

/** 正面に重ねる横顔の割合。正中からの距離・位置ずれは正面の顔幅に対する比率。 */
export function sideWeight(frontCos, sideCos, lateral, error, visible) {
  if (!visible || !(sideCos>0)) return 0;
  // 横顔がより正対する面でだけ、正中から頬へ徐々に切り替える。残差が顔幅の 7.5% に達した点は使わない。
  const front=Math.max(0,frontCos)**3, side=sideCos**3;
  return side/(side+front) * smooth(.06,.35,sideCos-frontCos)
    * smooth(.10,.36,lateral) * (1-smooth(.018,.075,error));
}

function normals(points, triangles) {
  const out=points.map(()=>[0,0,0]);
  for(let k=0;k<triangles.length;k+=3) {
    const i=triangles[k], j=triangles[k+1], l=triangles[k+2];
    const a=points[i], b=points[j], c=points[l];
    const x=b.x-a.x, y=b.y-a.y, z=b.z-a.z, u=c.x-a.x, v=c.y-a.y, w=c.z-a.z;
    for(const n of [out[i],out[j],out[l]]) {
      n[0]+=y*w-z*v; n[1]+=z*u-x*w; n[2]+=x*v-y*u;
    }
  }
  return out.map(n=>{const length=Math.hypot(...n)||1; return n.map(k=>k/length);});
}

/** 各頂点の写真上の位置にかぶる三角形との前後を、重心座標で比較する（手前ほど深度が大きい）。 */
export function visibleVertices(points, depth, triangles, tolerance) {
  const seen=new Uint8Array(points.length).fill(1);
  for(let k=0;k<triangles.length;k+=3) {
    const i=triangles[k], j=triangles[k+1], l=triangles[k+2];
    const a=points[i], b=points[j], c=points[l];
    const minX=Math.min(a.x,b.x,c.x), maxX=Math.max(a.x,b.x,c.x);
    const minY=Math.min(a.y,b.y,c.y), maxY=Math.max(a.y,b.y,c.y);
    const bx=b.x-a.x, by=b.y-a.y, cx=c.x-a.x, cy=c.y-a.y, det=bx*cy-by*cx;
    if(Math.abs(det)<1e-6) continue;
    for(let p=0;p<points.length;p++) {
      const {x,y}=points[p];
      if(!seen[p] || x<minX || x>maxX || y<minY || y>maxY) continue;
      const u=((x-a.x)*cy-(y-a.y)*cx)/det, v=(bx*(y-a.y)-by*(x-a.x))/det;
      if(u>=0 && v>=0 && u+v<=1 && depth[p]+tolerance < depth[i]+u*(depth[j]-depth[i])+v*(depth[l]-depth[i])) seen[p]=0;
    }
  }
  return seen;
}

/** 元の検出点どうしを対応させる。治療後の点は使わない。 */
export function registerSide(slot,front,view,triangles,outline) {
  const fit=estimateViewPose(front,view.points,{registration:true});
  const sign=slot==='left'?1:-1;
  // 画像の右は患者の左。正面に近すぎる写真、検出が不安定な真横、枠と反対の向きは使わない。
  if(!fit || !(sign*fit.yawDeg>=15 && sign*fit.yawDeg<=75) || Math.abs(fit.pitchDeg)>35 || fit.rmsRatio>.04) return null;
  const n=normals(front,triangles), width=fit.faceWidth, mid=(front[10].x+front[152].x)/2;
  const depths=front.map(p=>dot([p.x,p.y,p.z],fit.direction));
  const seen=visibleVertices(view.points,depths,triangles,.006*width);
  const frontSeen=visibleVertices(front,front.map(p=>-p.z),triangles,.006*width);
  const rim=new Set(outline), overlap=[], errors=[];
  const weights=new Float32Array(front.length), uv=new Float32Array(front.length*2);
  for(let i=0;i<Math.min(front.length,view.points.length,468);i++) {
    const {x,y}=view.points[i], u=x/view.width, v=y/view.height;
    uv.set([u,1-v],2*i);
    const f=-n[i][2], s=dot(n[i],fit.direction), error=fit.errors[i];
    if(!seen[i] || u<=0 || u>=1 || v<=0 || v>=1 || s<=.1) continue;
    if(frontSeen[i] && f>.45 && s>.45 && error<.035 && !rim.has(i)) overlap.push(i);
    // 外周には正面写真の額・首の帯が接続される。境界では同じ色まで戻す。
    if(rim.has(i)) continue;
    const lateral=sign*(front[i].x-mid)/width, frontal=frontSeen[i]?f:0;
    // 置き換える側の点で写真全体の採否を判定する。遠い側や鼻・口の正中は正面写真を使う。
    if(lateral>.10 && s-frontal>.06) errors.push(error);
    weights[i]=sideWeight(frontal,s,lateral,error,true);
  }
  errors.sort((a,b)=>a-b);
  if(overlap.length<18 || errors.length<12 || errors[Math.floor(errors.length*.5)]>.035 ||
     errors[Math.floor(errors.length*.8)]>.065 || !weights.some(w=>w>.08)) return null;
  return {weights,uv,overlap};
}

function pixels(source,limit) {
  const canvas=document.createElement('canvas'), scale=Math.min(1,limit/Math.max(source.width,source.height));
  canvas.width=Math.max(1,Math.round(source.width*scale)); canvas.height=Math.max(1,Math.round(source.height*scale));
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  try {
    ctx.drawImage(source,0,0,canvas.width,canvas.height);
    return {canvas,image:ctx.getImageData(0,0,canvas.width,canvas.height)};
  } catch (err) {
    canvas.width=0;
    throw err;
  }
}

// 小さな画像の対応点近傍を平均し、毛穴などの 1 画素に左右されるのを防ぐ。
function sample(image,u,v,channel) {
  const x=Math.floor(u*image.width), y=Math.floor(v*image.height);
  let sum=0;
  for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++) {
    const row=Math.min(image.height-1,Math.max(0,y+dy)), col=Math.min(image.width-1,Math.max(0,x+dx));
    sum+=image.data[4*(row*image.width+col)+channel];
  }
  return sum/9;
}

/** 重なる領域の平均・標準偏差を合わせる 1 色分の変換表。 */
export function colorTable(front,side) {
  const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
  const spread=(a,m)=>Math.sqrt(mean(a.map(x=>(x-m)**2)));
  const f=mean(front), s=mean(side);
  const gain=Math.min(1.5,Math.max(.67,spread(front,f)/Math.max(4,spread(side,s))));
  return Uint8ClampedArray.from({length:256},(_,i)=>f+gain*(i-s));
}

/** 横顔ごとに一度だけ、縮小済みの画像に色補正をかけ、UVと頂点の不透明度をまとめる。 */
export function makeSideLayer(frontImage,canvas,front,view,registration,triangles) {
  if(Math.abs(canvas.width/canvas.height/(view.width/view.height)-1)>.01) return null;
  const {weights,uv,overlap}=registration;
  let a,b,tables;
  try {
    a=pixels(frontImage,256);
    b=pixels(canvas,256);
    tables=[0,1,2].map(channel=>colorTable(
      overlap.map(i=>sample(a.image,front[i].x/frontImage.width,front[i].y/frontImage.height,channel)),
      overlap.map(i=>sample(b.image,uv[2*i],1-uv[2*i+1],channel))));
  } finally {
    if(a) a.canvas.width=0;
    if(b) b.canvas.width=0;
  }
  const ctx=canvas.getContext('2d'), image=ctx.getImageData(0,0,canvas.width,canvas.height);
  for(let i=0;i<image.data.length;i+=4) for(let c=0;c<3;c++) image.data[i+c]=tables[c][image.data[i+c]];
  ctx.putImageData(image,0,0);
  const colors=new Float32Array(weights.length*4).fill(1), indices=[];
  weights.forEach((w,i)=>{colors[i*4+3]=w;});
  for(let k=0;k<triangles.length;k+=3) {
    const a=triangles[k], b=triangles[k+1], c=triangles[k+2];
    if(weights[a] || weights[b] || weights[c]) indices.push(a,b,c);
  }
  return {canvas,uv,colors,indices};
}
