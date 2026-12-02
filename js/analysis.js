/**
 * 顔貌分析の参考計算。写真から推定した点を臨床ランドマークの代理として使う。
 * 正面写真は実測3Dスキャンやセファロではなく、診断値・治療目標を出すものではない。
 * 出典・算式・未算出理由は ANALYSIS_METHODS.md。外部通信や患者データの送信は行わない。
 */
export const ANALYSIS_SOURCES = [
  { id: 'ioi2007', title: 'Ioi et al. (2007), 日本成人の側面セファロ、表3・4', url: 'https://doi.org/10.1093/ejo/cjm059' },
  { id: 'celebi2013', title: 'Celebi et al. (2013), Legan–Burstone・トルコ成人、図1・2／表2', url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3606791/' },
  { id: 'arnett1999', title: 'Arnett et al. (1999), Soft tissue cephalometric analysis、表I', url: 'https://pubmed.ncbi.nlm.nih.gov/10474095/' },
  { id: 'xiong2015', title: 'Xiong et al. (2015), E・S・S2・H・B線の定義', url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC4416099/' },
  { id: 'farkas2005', title: 'Farkas et al. (2005), 顔面人体計測の国際比較', url: 'https://pubmed.ncbi.nlm.nih.gov/16077306/' },
  { id: 'takahashi2007', title: 'Takahashi (2007), 日本人女優のPowell側貌分析', url: 'https://doi.org/10.18905/jodu.41.2_133' },
  { id: 'bergman1999', title: 'Bergman (1999), Cephalometric soft tissue facial analysis', url: 'https://doi.org/10.1016/S0889-5406(99)70222-2' },
  { id: 'alcalde2000', title: 'Alcalde et al. (2000), 日本成人の軟組織セファロ基準', url: 'https://pubmed.ncbi.nlm.nih.gov/10893477/' },
  { id: 'shindoi2013', title: 'Shindoi et al. (2013), 日本若年成人STCA', url: 'https://doi.org/10.1016/j.joms.2012.08.015' },
  { id: 'mediapipe', title: 'Google MediaPipe: 単眼画像の相対奥行き', url: 'https://github.com/google-ai-edge/mediapipe/blob/master/docs/solutions/face_mesh.md' },
  { id: 'zadake2026', title: 'Zadake et al. (2026), Facial thirds: Tr–G–Sn–Meの臨床区分', url: 'https://doi.org/10.1177/03015742261472327' },
];

// Arnett原著表I。自然頭位で確認した原法の手入力行にだけ結び付ける。
// 鼻尖投影の男性値は本文抽出で符号に疑義があったため、推測で補わず未収録。
const STCA_REFERENCE_VALUES = {
  'arnett-female1999': { tvlG: [-8.5, 2.4], tvlOR: [-18.7, 2], tvlCB: [-20.6, 2.4], tvlSP: [-14.8, 2.1], tvlAB: [-12.9, 1.1], tvlPrn: [16, 1.4], tvlA: [-0.1, 1], tvlLs: [3.7, 1.2], tvlLi: [1.9, 1.4], tvlB: [-5.3, 1.5], tvlPog: [-2.6, 1.9], thicknessUpperLip: [12.6, 1.8], thicknessLowerLip: [13.6, 1.4], thicknessPog: [11.8, 1.5], thicknessMe: [7.4, 1.6] },
  'arnett-male1999': { tvlG: [-8, 2.5], tvlOR: [-22.4, 2.7], tvlCB: [-25.2, 4], tvlSP: [-18.4, 1.9], tvlAB: [-15, 1.7], tvlA: [-0.3, 1], tvlLs: [3.3, 1.7], tvlLi: [1, 2.2], tvlB: [-7.1, 1.6], tvlPog: [-3.5, 1.8], thicknessUpperLip: [14.8, 1.4], thicknessLowerLip: [15.1, 1.2], thicknessPog: [13.5, 2.3], thicknessMe: [8.8, 1.3] },
};

const specialties = ['矯正歯科', '口腔外科', '形成外科'];
export const ANALYSIS_METHODS = [
  { id: 'ricketts', label: 'Ricketts（Eライン）', description: '鼻尖と軟組織オトガイを基準にした口唇突出量。', specialties },
  { id: 'burstone', label: 'Burstone（Bライン）', description: '鼻下点と軟組織オトガイに対する上下口唇・オトガイ唇溝。', specialties },
  { id: 'holdaway', label: 'Holdaway（Hライン・H角）', description: '上唇とオトガイの調和線。硬組織を要する項目は未算出。', specialties },
  { id: 'steiner', label: 'Steiner（Sライン）', description: '鼻下面のS字曲線中央点の指定が必要。Eラインで代用しない。', specialties },
  { id: 'sushner', label: 'Sushner（S2ライン）', description: '軟組織鼻根とオトガイを結ぶ線に対する口唇位置。', specialties },
  { id: 'legan-burstone', label: 'Legan–Burstone', description: '凸度、顔面比率、口唇位置。HP・頸部・切歯を要する項目は未算出。', specialties },
  { id: 'arnett', label: 'Arnett（STCA）', description: '軟組織長・顔面角の参考推定。真の垂直線、硬組織、触診点は未取得。', specialties },
  { id: 'bergman', label: 'Arnett–Bergman（Facial keys）', description: '顔面角、上下唇長、口裂。安静時・笑顔・筋緊張の診察は別途必要。', specialties },
  { id: 'powell', label: 'Powell–Humphreys', description: '鼻前頭・鼻顔面・鼻オトガイ角は3点による近似。頸部角は未算出。', specialties },
  { id: 'farkas', label: 'Farkas系（顔面人体計測）', description: '眼・鼻・口唇の幅、高さ、比率。臨床点の代理計測であり完全版ではない。', specialties },
  { id: 'merrifield', label: 'Merrifield（Z角）', description: 'Frankfort平面と口唇・オトガイ接線。骨性Po・Orが必要。', specialties: ['矯正歯科', '口腔外科'] },
  { id: 'epker', label: 'Epker系', description: '自然頭位での垂直線・硬組織との関係が必要。写真単独では未算出。', specialties },
  { id: 'frontal', label: '正貌・左右差（モデル内比較）', description: '正貌の幅・口角高低差・鼻根基準のオトガイ位置を比較。', specialties },
  { id: 'model', label: 'モデル内の前後・上下・左右変化', description: '固定した顔座標で移動量を追跡。STCAの真の垂直線とは異なる。', specialties },
];

// 平均値とSDは原著の対応する表から転記。理想比率を「平均」として登録しない。
// 既定は参照なし。年齢・性別・集団・撮影法の相違は患者属性から自動判定しない。
export const REFERENCE_SETS = [
  { id: 'none', label: '参考集団を選ぶ（未選択）', population: '未選択', sourceId: null, values: {} },
  { id: 'japanese-male-ioi2007', label: '日本成人男性・Ioi 2007（25人）', population: '正常咬合・調和した顔貌の日本人男性25人、年齢25.1±2.7歳、側面セファロ', sourceId: 'ioi2007', values: { blineUpper: [6.3, 1.4], blineLower: [5.6, 1.7], labiomentalDepth: [5.7, 1.3], nasolabial: [93.4, 11.7] } },
  { id: 'japanese-female-ioi2007', label: '日本成人女性・Ioi 2007（24人）', population: '正常咬合・調和した顔貌の日本人女性24人、年齢23.6±1.3歳、側面セファロ', sourceId: 'ioi2007', values: { blineUpper: [6.5, 1.7], blineLower: [6.1, 1.8], labiomentalDepth: [4.6, 1.1], nasolabial: [99.0, 9.0] } },
  { id: 'turkish-male-celebi2013', label: 'トルコ成人男性・Celebi 2013（48人）', population: 'Class I正常咬合のトルコ成人男性48人、20〜27歳（平均22.6歳）、自然頭位・口唇安静位の側面セファロ', sourceId: 'celebi2013', values: { convexity: [13.6, 4.2], blineUpper: [3.9, 1.7], blineLower: [2.4, 1.9], nasolabial: [105.7, 9.5], clinicalInterlabialGap: [1.1, 1.4], clinicalVerticalRatio: [1.1, 0.1], clinicalLipChinRatio: [0.47, 0.1] } },
  { id: 'turkish-female-celebi2013', label: 'トルコ成人女性・Celebi 2013（48人）', population: 'Class I正常咬合のトルコ成人女性48人、20〜27歳（平均21.4歳）、自然頭位・口唇安静位の側面セファロ', sourceId: 'celebi2013', values: { convexity: [14.7, 5.1], blineUpper: [2.8, 2.1], blineLower: [2.1, 1.6], nasolabial: [108.4, 7.4], clinicalInterlabialGap: [1.1, 1.7], clinicalVerticalRatio: [1, 0.1], clinicalLipChinRatio: [0.49, 0.05] } },
  { id: 'arnett-female1999', label: 'Arnett 1999 成人女性（26人）', population: '原著でwhiteと記載されたClass I・顔面の均衡で選んだ成人女性26人。自然頭位・受動的口唇、側面セファロ。日本人集団ではない', sourceId: 'arnett1999', values: { clinicalTotalFaceHeight: [124.6, 4.7], clinicalUpperLipLength: [21, 1.9], clinicalLowerLipChinLength: [46.9, 2.3], clinicalLowerFaceHeight: [71.1, 3.5], clinicalInterlabialGap: [3.3, 1.3], nasolabial: [103.5, 6.8] } },
  { id: 'arnett-male1999', label: 'Arnett 1999 成人男性（20人）', population: '原著でwhiteと記載されたClass I・顔面の均衡で選んだ成人男性20人。自然頭位・受動的口唇、側面セファロ。日本人集団ではない', sourceId: 'arnett1999', values: { clinicalTotalFaceHeight: [137.7, 6.5], clinicalUpperLipLength: [24.4, 2.5], clinicalLowerLipChinLength: [54.3, 2.4], clinicalLowerFaceHeight: [81.1, 4.7], clinicalInterlabialGap: [2.4, 1.1], nasolabial: [106.4, 7.7] } },
];
for (const reference of REFERENCE_SETS) Object.assign(reference.values, STCA_REFERENCE_VALUES[reference.id] || {});

// 同じ番号でも臨床上の定義点とは一致を保証しない。前方最大点の探索は前後で独立。
const POINTS = {
  G: [9], N: [168], Prn: [1, 4, 19], Sn: [2], Ls: [0, 11, 12, 13], Li: [14, 15, 16, 17],
  StoU: [13], StoL: [14], Si: [18], Pog: [200, 199, 175], Me: [152],
  ChR: [61], ChL: [291], ExR: [33], ExL: [263], EnR: [133], EnL: [362],
  AlR: [98], AlL: [327], CheekR: [234], CheekL: [454], JawR: [172], JawL: [397],
  UpperVermilion: [0], LowerVermilion: [17],
};
const PROTRUSION_POINTS = new Set(['Prn', 'Ls', 'Li', 'Pog']);
const finitePoint = p => (Array.isArray(p) || ArrayBuffer.isView(p)) && p.length >= 3 && [p[0], p[1], p[2]].every(Number.isFinite);
const deg = 180 / Math.PI;
const EPS = 1e-8;
const sub = (a, b) => a.map((v, i) => v - b[i]);
const angle = (a, b, c, axes = [1, 2]) => {
  const u = axes.map(i => a[i] - b[i]), v = axes.map(i => c[i] - b[i]);
  const den = Math.hypot(...u) * Math.hypot(...v);
  return den < EPS ? null : Math.acos(Math.max(-1, Math.min(1, u.reduce((s, n, i) => s + n * v[i], 0) / den))) * deg;
};
const distance = (a, b, axes = [0, 1, 2]) => Math.hypot(...axes.map(i => a[i] - b[i]));
const ratio = (a, b) => Math.abs(b) < EPS ? null : a / b;
const signedLine = (p, a, b) => {
  let dy = b[1] - a[1], dz = b[2] - a[2];
  const length = Math.hypot(dy, dz);
  // 上下方向のない線では「前方側」の符号を一意に定義できない。
  if (length < EPS || Math.abs(dy) < EPS) return null;
  if (dy < 0) { dy = -dy; dz = -dz; }
  return (-(p[1] - a[1]) * dz + (p[2] - a[2]) * dy) / length;
};
const perpendicularDepth = (p, a, b) => {
  const d = signedLine(p, a, b);
  return d === null ? null : -d; // 溝の後方への深さを正にする。前方なら負のまま保持。
};

const computed = (id, label, methodIds, plane, unit, landmarks, definition, calc, sourceIds = []) => ({ id, label, methodIds, plane, unit, landmarks, definition, calc, sourceIds });
const unavailable = (id, label, methodIds, unit, reason, sourceIds = []) => ({ id, label, methodIds, plane: 'profile', unit, landmarks: [], definition: label, reason, sourceIds });
const lengths = (a, b) => p => p[b][1] - p[a][1];
export function signedFacialConvexity(g, sn, pog) {
  const a = angle(g, sn, pog), d = signedLine(sn, g, pog);
  return a === null || d === null ? null : (180 - a) * Math.sign(d);
}
const metrics = [
  computed('elineUpper', '上唇–Eライン', ['ricketts'], 'profile', 'mm', ['Prn', 'Pog', 'Ls'], 'Prn–Pog′直線へのLs代理点の垂直距離。前方＋、後方−。', p => signedLine(p.Ls, p.Prn, p.Pog), ['xiong2015']),
  computed('elineLower', '下唇–Eライン', ['ricketts'], 'profile', 'mm', ['Prn', 'Pog', 'Li'], 'Prn–Pog′直線へのLi代理点の垂直距離。前方＋、後方−。', p => signedLine(p.Li, p.Prn, p.Pog), ['xiong2015']),
  computed('blineUpper', '上唇–Bライン', ['burstone', 'legan-burstone', 'bergman'], 'profile', 'mm', ['Sn', 'Pog', 'Ls'], 'Sn–Pog′直線へのLs代理点の垂直距離。前方＋、後方−。', p => signedLine(p.Ls, p.Sn, p.Pog), ['ioi2007', 'celebi2013']),
  computed('blineLower', '下唇–Bライン', ['burstone', 'legan-burstone', 'bergman'], 'profile', 'mm', ['Sn', 'Pog', 'Li'], 'Sn–Pog′直線へのLi代理点の垂直距離。前方＋、後方−。', p => signedLine(p.Li, p.Sn, p.Pog), ['ioi2007', 'celebi2013']),
  computed('labiomentalDepthProxy', 'オトガイ唇溝の深さ（18点近似）', ['burstone', 'legan-burstone'], 'profile', 'mm', ['Si', 'Li', 'Pog'], 'Li–Pog′直線からSi代理点までの後方距離。輪郭全体の最大陥凹の実測ではないため、原法の平均値を対応させない。', p => perpendicularDepth(p.Si, p.Li, p.Pog), ['ioi2007']),
  computed('hAngle', 'H角', ['holdaway'], 'profile', '°', ['N', 'Pog', 'Ls'], 'Pog′からN′・Lsへ向かう2線がなす角。硬組織NB線を使用しない。', p => angle(p.N, p.Pog, p.Ls), ['xiong2015']),
  computed('hlineLower', '下唇–Hライン', ['holdaway'], 'profile', 'mm', ['Ls', 'Pog', 'Li'], 'Ls–Pog′直線へのLi代理点の垂直距離。前方＋。', p => signedLine(p.Li, p.Ls, p.Pog), ['xiong2015']),
  computed('hlineSubnasale', '鼻下点–Hライン（符号付き）', ['holdaway'], 'profile', 'mm', ['Ls', 'Pog', 'Sn'], 'Ls–Pog′直線へのSn代理点の垂直距離。前方＋、後方−。', p => signedLine(p.Sn, p.Ls, p.Pog), ['xiong2015']),
  computed('hlineSulcus', 'オトガイ唇溝–Hライン（符号付き）', ['holdaway'], 'profile', 'mm', ['Ls', 'Pog', 'Si'], 'Ls–Pog′直線へのSi代理点の垂直距離。前方＋、後方−。', p => signedLine(p.Si, p.Ls, p.Pog), ['xiong2015']),
  computed('s2Upper', '上唇–S2ライン', ['sushner'], 'profile', 'mm', ['N', 'Pog', 'Ls'], 'N′–Pog′直線へのLs代理点の垂直距離。前方＋。', p => signedLine(p.Ls, p.N, p.Pog), ['xiong2015']),
  computed('s2Lower', '下唇–S2ライン', ['sushner'], 'profile', 'mm', ['N', 'Pog', 'Li'], 'N′–Pog′直線へのLi代理点の垂直距離。前方＋。', p => signedLine(p.Li, p.N, p.Pog), ['xiong2015']),
  computed('convexity', '顔面凸度（凸＋・凹−）', ['legan-burstone'], 'profile', '°', ['G', 'Sn', 'Pog'], '180°−∠G′–Sn–Pog′。SnがG′–Pog′線の後方なら負。', p => signedFacialConvexity(p.G, p.Sn, p.Pog), ['celebi2013']),
  computed('facialAngle', '顔面角 G′–Sn–Pog′', ['arnett', 'bergman'], 'profile', '°', ['G', 'Sn', 'Pog'], 'G′–Sn–Pog′の内角（0〜180°）。凸・凹の区別は顔面凸度も参照。', p => angle(p.G, p.Sn, p.Pog), ['arnett1999']),
  computed('totalFaceHeight', '顔面高 N′–Me′（顔軸投影）', ['arnett', 'bergman', 'frontal'], 'frontal', 'mm', ['N', 'Me'], '顔座標のy方向差。自然頭位の垂直高と一致するとは限らない。', lengths('N', 'Me'), ['arnett1999']),
  computed('middleFaceHeight', '中顔面高 G′–Sn（顔軸投影）', ['legan-burstone', 'frontal'], 'frontal', 'mm', ['G', 'Sn'], '顔座標のy方向差。骨性上顎高ではない。', lengths('G', 'Sn'), ['celebi2013']),
  computed('lowerFaceHeight', '下顔面高 Sn–Me′（顔軸投影）', ['arnett', 'bergman', 'frontal'], 'frontal', 'mm', ['Sn', 'Me'], '顔座標のy方向差。自然頭位の垂直高と一致するとは限らない。', lengths('Sn', 'Me'), ['arnett1999']),
  computed('upperLipLength', '上唇長 Sn–Sto上（顔軸投影）', ['arnett', 'bergman', 'frontal'], 'frontal', 'mm', ['Sn', 'StoU'], '鼻下点から上唇口裂中央までの顔軸方向差。', lengths('Sn', 'StoU'), ['arnett1999']),
  computed('lowerLipChinLength', '下唇・オトガイ長 Sto下–Me′', ['arnett', 'bergman', 'frontal'], 'frontal', 'mm', ['StoL', 'Me'], '下唇口裂中央からメントンまでの顔軸方向差。', lengths('StoL', 'Me'), ['arnett1999']),
  computed('interlabialGap', '口裂高（中央・符号付き）', ['legan-burstone', 'arnett', 'bergman', 'frontal'], 'frontal', 'mm', ['StoU', 'StoL'], 'Sto下−Sto上の顔軸方向差。0は同じ高さ、負はモデル上の重なり。筋機能を表さない。', lengths('StoU', 'StoL'), ['celebi2013', 'arnett1999']),
  computed('verticalRatio', '中顔面／下顔面高比（顔軸）', ['legan-burstone', 'frontal'], 'frontal', 'ratio', ['G', 'Sn', 'Me'], '(Sn.y−G.y)/(Me.y−Sn.y)。HP投影の代わりに顔軸を用いた近似。', p => ratio(p.Sn[1] - p.G[1], p.Me[1] - p.Sn[1]), ['celebi2013']),
  computed('lipChinRatio', '上唇長／下唇・オトガイ長比', ['legan-burstone', 'frontal'], 'frontal', 'ratio', ['Sn', 'StoU', 'StoL', 'Me'], '(Sto上.y−Sn.y)/(Me.y−Sto下.y)。顔軸上の参考比。', p => ratio(p.StoU[1] - p.Sn[1], p.Me[1] - p.StoL[1]), ['celebi2013']),
  computed('lowerFacePercent', '下顔面高／全顔面高', ['frontal'], 'frontal', '%', ['N', 'Sn', 'Me'], '100×(Me.y−Sn.y)/(Me.y−N.y)。N′基準で、生え際基準の顔面三等分ではない。', p => { const r = ratio(p.Me[1] - p.Sn[1], p.Me[1] - p.N[1]); return r === null ? null : r * 100; }),
  computed('nasofrontalProxy', '鼻前頭角（3点近似）', ['powell'], 'profile', '°', ['G', 'N', 'Prn'], '∠G′–N′–Prn。額・鼻背の接線を用いる原法とは異なる近似で、原法平均値を付けない。', p => angle(p.G, p.N, p.Prn), ['takahashi2007']),
  computed('nasomentalProxy', '鼻オトガイ角（3点近似）', ['powell'], 'profile', '°', ['N', 'Prn', 'Pog'], '∠N′–Prn–Pog′。N′–Prnを鼻背接線の代理にする近似。', p => angle(p.N, p.Prn, p.Pog), ['takahashi2007']),
  computed('nasofacialProxy', '鼻顔面角（直線近似）', ['powell'], 'profile', '°', ['G', 'Pog', 'N', 'Prn'], 'G′–Pog′線とN′–Prn線の鋭角。鼻背接線の実測ではない。', p => { const a = angle(sub(p.Pog, p.G), [0, 0, 0], sub(p.Prn, p.N)); return a === null ? null : Math.min(a, 180 - a); }, ['takahashi2007']),
  computed('labiomentalAngle', 'オトガイ唇溝角（3点近似）', ['bergman'], 'profile', '°', ['Li', 'Si', 'Pog'], '∠Li–Si–Pog′。接線や軟組織厚の測定とは異なる。', p => angle(p.Li, p.Si, p.Pog), ['bergman1999']),
  computed('mouthWidth', '口幅 Ch–Ch（代理点）', ['farkas', 'frontal'], 'frontal', 'mm', ['ChR', 'ChL'], '左右口角の推定3D直線距離。', p => distance(p.ChR, p.ChL), ['farkas2005']),
  computed('noseWidth', '鼻翼幅 Al–Al（代理点）', ['farkas', 'frontal'], 'frontal', 'mm', ['AlR', 'AlL'], '鼻翼付近98・327の推定3D距離。最大鼻翼幅と一致を保証しない。', p => distance(p.AlR, p.AlL), ['farkas2005']),
  computed('innerCanthalWidth', '内眼角幅 En–En', ['farkas', 'frontal'], 'frontal', 'mm', ['EnR', 'EnL'], '左右内眼角付近の推定3D直線距離。', p => distance(p.EnR, p.EnL), ['farkas2005']),
  computed('outerCanthalWidth', '外眼角幅 Ex–Ex', ['farkas', 'frontal'], 'frontal', 'mm', ['ExR', 'ExL'], '左右外眼角付近の推定3D直線距離。', p => distance(p.ExR, p.ExL), ['farkas2005']),
  computed('rightEyeWidth', '右眼裂幅 Ex–En', ['farkas', 'frontal'], 'frontal', 'mm', ['ExR', 'EnR'], '患者右側の外眼角–内眼角の推定3D距離。', p => distance(p.ExR, p.EnR), ['farkas2005']),
  computed('leftEyeWidth', '左眼裂幅 Ex–En', ['farkas', 'frontal'], 'frontal', 'mm', ['ExL', 'EnL'], '患者左側の外眼角–内眼角の推定3D距離。', p => distance(p.ExL, p.EnL), ['farkas2005']),
  computed('nasalHeight', '鼻高 N′–Sn（代理点）', ['farkas'], 'frontal', 'mm', ['N', 'Sn'], 'N′–Snの推定3D直線距離。骨性鼻高ではない。', p => distance(p.N, p.Sn), ['farkas2005']),
  computed('nasalIndex', '鼻幅／鼻高指数（代理点）', ['farkas'], 'frontal', '%', ['AlR', 'AlL', 'N', 'Sn'], '100×Al–Al/N′–Sn。民族・個人で異なり、優劣の評価に用いない。', p => { const r = ratio(distance(p.AlR, p.AlL), distance(p.N, p.Sn)); return r === null ? null : r * 100; }, ['farkas2005']),
  computed('upperVermilionHeight', '上赤唇高（中央）', ['farkas', 'frontal'], 'frontal', 'mm', ['UpperVermilion', 'StoU'], 'Sto上.y−赤唇上縁0.y。口唇軟組織厚ではない。', lengths('UpperVermilion', 'StoU'), ['farkas2005']),
  computed('lowerVermilionHeight', '下赤唇高（中央）', ['farkas', 'frontal'], 'frontal', 'mm', ['StoL', 'LowerVermilion'], '赤唇下縁17.y−Sto下.y。口唇軟組織厚ではない。', lengths('StoL', 'LowerVermilion'), ['farkas2005']),
  computed('cheekSpan', '頬部234–454の幅（表示上）', ['frontal'], 'frontal', 'mm', ['CheekR', 'CheekL'], '推定3D直線距離。触診による頬骨弓幅zy–zyではない。', p => distance(p.CheekR, p.CheekL)),
  computed('jawSpan', '下顎角付近172–397の幅', ['frontal'], 'frontal', 'mm', ['JawR', 'JawL'], '推定3D直線距離。骨性下顎角間幅ではない。', p => distance(p.JawR, p.JawL)),
  computed('mouthCant', '口角の傾斜（左下がり＋）', ['frontal'], 'frontal', '°', ['ChR', 'ChL'], '顔座標xy面でatan2(左口角y−右口角y, 左口角x−右口角x)。', p => distance(p.ChR, p.ChL, [0, 1]) < EPS ? null : Math.atan2(p.ChL[1] - p.ChR[1], p.ChL[0] - p.ChR[0]) * deg),
  computed('mouthHeightDifference', '口角の高低差（左が下＋）', ['frontal'], 'frontal', 'mm', ['ChR', 'ChL'], '左口角y−右口角y。撮影時の姿勢・表情の影響を受ける。', lengths('ChR', 'ChL')),
  computed('mentonDeviation', 'メントンの鼻根基準左右位置', ['frontal'], 'frontal', 'mm', ['N', 'Me'], 'Me.x−N.x。患者左＋。骨性正中偏位の診断ではない。', p => p.Me[0] - p.N[0]),
  computed('pogonionDeviation', 'オトガイの鼻根基準左右位置', ['frontal'], 'frontal', 'mm', ['N', 'Pog'], 'Pog′.x−N.x。患者左＋。顔軸は術前で固定。', p => p.Pog[0] - p.N[0]),
  unavailable('slineUpper', '上唇–Sライン', ['steiner'], 'mm', '鼻下面のS字曲線中央点を確認できません。規格側貌写真とランドマーク指定が必要です。', ['xiong2015']),
  unavailable('slineLower', '下唇–Sライン', ['steiner'], 'mm', 'S点は鼻尖と鼻下点の単純な中点ではありません。鼻下面の輪郭とS点指定が必要です。', ['xiong2015']),
  unavailable('nasolabial', '鼻唇角（接線による原法）', ['legan-burstone', 'arnett', 'bergman', 'powell'], '°', '鼻柱下面・上唇の接線を正面写真から確定できません。規格側貌で接線を確認する必要があります。', ['ioi2007', 'arnett1999']),
  unavailable('labiomentalDepth', 'オトガイ唇溝の最大深さ（原法）', ['burstone', 'legan-burstone'], 'mm', 'Li–Pog′線から側貌輪郭全体の最大陥凹を測る原法です。18点だけの代理深さでは確定できません。規格側貌で計測してください。', ['ioi2007']),
  unavailable('clinicalTotalFaceHeight', '顔面高 N′–Me′（STCA原法）', ['arnett'], 'mm', '自然頭位・真の垂直方向で計測する原法です。モデルの顔軸投影値にはこの平均値を使いません。', ['arnett1999']),
  unavailable('clinicalUpperLipLength', '上唇長 Sn–Sto上（STCA原法）', ['arnett'], 'mm', '自然頭位・口唇安静位での垂直長が必要です。顔軸上の自動推定とは分けて記録します。', ['arnett1999']),
  unavailable('clinicalLowerLipChinLength', '下唇・オトガイ長（STCA原法）', ['arnett'], 'mm', '自然頭位でSto下からMe′までの垂直長を計測してください。', ['arnett1999']),
  unavailable('clinicalLowerFaceHeight', '下顔面高 Sn–Me′（STCA原法）', ['arnett'], 'mm', '自然頭位の垂直長を計測してください。モデル顔軸と真の垂直方向は同一ではありません。', ['arnett1999']),
  unavailable('clinicalInterlabialGap', '安静時口裂高（原法）', ['arnett', 'legan-burstone', 'bergman'], 'mm', '安静状態・自然頭位と原法の基準方向を確認して計測してください。閉口表示補正後の距離は機能的な口裂高ではありません。', ['arnett1999', 'celebi2013']),
  unavailable('clinicalVerticalRatio', '中顔面／下顔面高比（HP原法）', ['legan-burstone'], 'ratio', 'G′–Sn／Sn–Me′を原法HPに対する垂直方向で計測してください。骨性S・Nが未取得です。', ['celebi2013']),
  unavailable('clinicalLipChinRatio', '上唇長／下唇・オトガイ長比（原法）', ['legan-burstone'], 'ratio', 'Sn–Sto上／Sto下–Me′を原法の投影方向で計測してください。顔軸上の比率とは分けます。', ['celebi2013']),
  unavailable('maxillaryPrognathism', '上顎突出度 G垂線–Sn', ['legan-burstone'], 'mm', 'S–N＋7°の水平基準HPを作る骨性S・Nがありません。モデルの顔軸で代用しません。', ['celebi2013']),
  unavailable('mandibularPrognathism', '下顎突出度 G垂線–Pog′', ['legan-burstone'], 'mm', 'HPを構成するセファロの骨性基準点がありません。', ['celebi2013']),
  unavailable('lowerFaceThroatAngle', '下顔面–頸部角', ['legan-burstone'], '°', '規格側貌でのGn′と頸部C点の確認が必要です。写真周辺の表示メッシュは計測に使用しません。', ['celebi2013']),
  unavailable('lowerHeightDepthRatio', '下顔面高／頸部深さ比', ['legan-burstone'], 'ratio', 'Gn′・頸部C点と基準平面が未取得です。', ['celebi2013']),
  unavailable('mentocervical', 'オトガイ頸部角', ['powell'], '°', '首の輪郭と接線が必要です。表示用に補間した喉元の形から臨床値は計算しません。', ['takahashi2007']),
  unavailable('zAngle', 'Merrifield Z角', ['merrifield'], '°', 'Frankfort平面を作る骨性Po・Orがありません。側面セファロ等で確認が必要です。', ['ioi2007']),
  unavailable('stcaHarmony', 'STCA 顔面調和（頭位を要する項目群）', ['arnett'], 'mm', '自然頭位・眼窩縁・頬骨部・頸部の触診点や必要な硬組織点が不足しています。', ['arnett1999']),
  unavailable('incisorExposure', '安静時上顎前歯露出量', ['legan-burstone', 'arnett', 'bergman'], 'mm', '安静位の確認と前歯切縁の検出が必要です。歯を自動生成して測定しません。', ['arnett1999']),
  unavailable('epkerVertical', 'Epker 垂直基準線・口唇・オトガイ関係', ['epker'], 'mm', '自然頭位・対象点・原法の基準線が未取得です。セファロ／規格側貌を用いた指定が必要です。', ['alcalde2000']),
  unavailable('trueFacialIndex', '形態顔面指数（n–gn／zy–zy）', ['farkas'], '%', '100×形態顔面高(n–gn)／頬骨弓幅(zy–zy)。触診または実測3Dでのzy・gn等が未確認です。234・454をzyと同一視しません。', ['farkas2005']),
];

// TVLは自然頭位の垂直線。各点の前後投影は独立したIDで記録する。
for (const [point, label, detail] of [
  ['G', '眉間 G′', '軟組織眉間点'], ['OR', '眼窩下縁 OR′', '触診で確認する骨性眼窩下縁の皮膚上マーカー'],
  ['CB', '頬骨部 CB′', '頬部突出と外眼角下の垂線で確認する皮膚上マーカー'], ['SP', '瞳孔下 SP′', '瞳孔下で眼窩下縁と鼻翼基部の中間に置くマーカー'],
  ['AB', '鼻翼基部 AB′', '鼻翼基部の最深陥凹に置くマーカー'], ['Prn', '鼻尖', '鼻尖の最前方点'],
  ['Sn', '鼻下点 Sn', '鼻下点。TVLをSnから前方へ置いた場合はその距離を反映'], ['A', '軟組織A′', '鼻下と上唇の間の軟組織陥凹点'],
  ['Ls', '上唇前面 ULA', '上唇の最前方点'], ['Li', '下唇前面 LLA', '下唇の最前方点'],
  ['B', '軟組織B′', '下唇とオトガイ間の軟組織陥凹点'], ['Pog', '軟組織Pog′', '軟組織オトガイの最前方点'],
]) {
  const row = unavailable(`tvl${point}`, `${label}–TVL（STCA原法）`, ['arnett'], 'mm', '自然頭位と臨床所見で定めたTVLが未校正です。規格側貌／セファロで原法の点を確認し手計測してください。', ['arnett1999']);
  row.definition = `自然頭位でTVLから${detail}までの水平距離。前方＋、後方−。同一の基準線設定で前後を比較。`;
  metrics.push(row);
}
for (const [id, label, definition] of [
  ['thicknessUpperLip', '上唇軟組織厚（STCA原法）', '上唇内側面から上唇前面ULAまでの厚さ。赤唇の上下高とは異なる。'],
  ['thicknessLowerLip', '下唇軟組織厚（STCA原法）', '下唇内側面から下唇外側面までの厚さ。赤唇の上下高とは異なる。'],
  ['thicknessPog', 'Pog–Pog′軟組織厚（STCA原法）', '骨性Pogから軟組織Pog′までの厚さ。'],
  ['thicknessMe', 'Me–Me′軟組織厚（STCA原法）', '骨性Meから軟組織Me′までの厚さ。'],
]) {
  const row = unavailable(id, label, ['arnett'], 'mm', '内側面・骨面が写真に写りません。セファロ等で原著図2の内外両面と測定方向を確認する必要があります。', ['arnett1999']);
  row.definition = definition;
  row.manualRange = [0, 1000];
  metrics.push(row);
}
for (const [id, label, numerator] of [
  ['upperFaceThird', '上顔面区分の割合 Tr–G′', 'Tr–G′'],
  ['middleFaceThird', '中顔面区分の割合 G′–Sn', 'G′–Sn'],
  ['lowerFaceThird', '下顔面区分の割合 Sn–Me′', 'Sn–Me′'],
]) {
  const row = unavailable(id, label, ['farkas', 'bergman', 'frontal'], '%', '生え際Trが未取得です。規格正貌でTr・G′・Sn・Me′の同一垂直方向の高さを計測してください。', ['zadake2026']);
  row.definition = `100×垂直高(${numerator})/垂直高(Tr–Me′)。三つの区分の合計が100%になる定義。均等33.3%を集団平均として扱わない。`;
  row.plane = 'frontal';
  row.manualRange = [0, 100];
  metrics.push(row);
}

// 複数の計測をまとめたカタログ行に一つの数値を入れると対象が曖昧になるため、
// 個別項目に分けるまで手入力を受け付けない。
const groupOnly = new Set(['stcaHarmony', 'epkerVertical']);
for (const metric of metrics) metric.manualAllowed = !groupOnly.has(metric.id);

// 各点の座標は術前の顔軸を保つ。独自のモデル内変化量をSTCAと混同しない。
for (const [name, label] of [['Ls', '上唇'], ['Li', '下唇'], ['Pog', 'オトガイ'], ['Me', 'メントン'], ['Sn', '鼻下点']]) {
  for (const [axis, axisLabel, index] of [['AP', '前後', 2], ['V', '上下', 1], ['LR', '左右', 0]]) {
    metrics.push(computed(`position${name}${axis}`, `${label}の${axisLabel}位置（鼻根原点）`, ['model'], '3d', 'mm', [name], `術前の顔軸${axis}座標。前／下／患者左が＋。実際の骨移動量ではない。`, p => p[name][index]));
  }
}

function namedPoints(A, dF) {
  const points = {}, indices = {};
  for (const [name, ids] of Object.entries(POINTS)) {
    const candidates = ids.map(i => {
      const q = A?.F?.[i];
      if (!finitePoint(q)) return null;
      if (dF == null) return { i, p: Array.from(q) };
      const d = dF[i];
      return finitePoint(d) ? { i, p: [q[0] + d[0], q[1] + d[1], q[2] + d[2]] } : null;
    });
    // 候補欠測で別の点を選んでしまうと、欠測を移動と取り違えるため全候補を要求。
    if (candidates.some(x => !x)) { points[name] = null; indices[name] = null; continue; }
    const chosen = PROTRUSION_POINTS.has(name) ? candidates.reduce((a, b) => b.p[2] > a.p[2] ? b : a) : candidates[0];
    points[name] = chosen.p;
    indices[name] = chosen.i;
  }
  return { points, indices };
}

/**
 * @param {object} A buildAnatomyの結果（F: px、mm: px/mm）
 * @param {number[][]|null} dF 表示する全変位。nullは変位なし、欠けた配列要素は未取得。
 * @param {{methodIds?:string[]|null,referenceSet?:string,scaleBasis?:string,lipClosure?:boolean,manualMeasurements?:object,missingPointReason?:string}} options
 *   missingPointReason: 必要な点が無い（A.F[i] が null など）ときの未算出理由。実測スキャン上の点を使うときに「スキャン上に対応点なし」を渡す
 *   geometryNotice: warnings の先頭（形状の由来の注意）を差し替える文。実測スキャン上の点で分析するときに渡す（既定は単眼写真の推定の注意）
 * @returns {{schemaVersion:string,rows:object[],warnings:string[],methods:object[],sources:object[]}}
 */
export function analyzeFace(A, dF = null, options = {}) {
  const selected = options.methodIds == null ? null : new Set(options.methodIds);
  const referenceSet = REFERENCE_SETS.find(x => x.id === options.referenceSet) || REFERENCE_SETS[0];
  const before = namedPoints(A, null), after = namedPoints(A, dF);
  const validScale = Number.isFinite(A?.mm) && A.mm > EPS;
  const missingPoint = metric => metric.landmarks.some(id => !before.points[id] || !after.points[id]);
  const evaluate = (metric, points) => {
    if (!metric.calc || metric.landmarks.some(id => !points[id])) return null;
    if (metric.unit === 'mm' && !validScale) return null;
    const raw = metric.calc(points);
    if (!Number.isFinite(raw)) return null;
    const value = metric.unit === 'mm' ? raw / A.mm : raw;
    return Number.isFinite(value) ? value : null;
  };
  const rows = metrics.filter(m => !selected || m.methodIds.some(id => selected.has(id))).map(metric => {
    const b = evaluate(metric, before.points), a = evaluate(metric, after.points);
    const norm = referenceSet.values[metric.id];
    const refSource = ANALYSIS_SOURCES.find(s => s.id === referenceSet.sourceId);
    const { calc, ...publicMetric } = metric;
    const row = {
      ...publicMetric, before: b, after: a, delta: b !== null && a !== null ? a - b : null,
      status: b === null || a === null ? 'unavailable' : 'estimated',
      reason: metric.reason || (b === null || a === null ? (!validScale && metric.unit === 'mm' ? 'mm換算が未設定または不正です。' : options.missingPointReason && metric.calc && missingPoint(metric) ? options.missingPointReason : '必要な点または変位が未取得、または線・角度・比の分母が退化しています。') : '写真から推定した代理点の参考値です。臨床実測値ではありません。'),
      reference: norm ? { mean: norm[0], sd: norm[1], range: null, population: referenceSet.population, kind: 'study', sourceId: referenceSet.sourceId, sourceUrl: refSource?.url || null, note: '原著の平均±標準偏差。正常範囲・理想値・治療目標を意味しません。撮影法・点・頭位が異なるため直接の診断比較はできません。' } : null,
    };
    const manual = options.manualMeasurements?.[metric.id];
    const limit = { 'mm': 1000, '°': 180, '%': 10000, ratio: 1000 }[metric.unit];
    // 単位・記録ミスの極端な値だけを拒否し、正常／異常判定は行わない。
    const allowed = v => v == null || (Number.isFinite(v) && Math.abs(v) <= limit && (!metric.manualRange || (v >= metric.manualRange[0] && v <= metric.manualRange[1])));
    if (metric.manualAllowed !== false && manual && typeof manual === 'object' && ('before' in manual || 'after' in manual) && allowed(manual.before) && allowed(manual.after)) {
      row.automatic = { before: b, after: a, delta: row.delta, status: row.status, reason: row.reason };
      row.before = manual.before ?? null;
      row.after = manual.after ?? null;
      row.delta = row.before !== null && row.after !== null ? row.after - row.before : null;
      row.status = 'manual';
      row.reason = '手入力（写真からの自動計測ではありません）。計測法・撮影法・術後実測／予測の区別は入力者が確認してください。';
    }
    return row;
  });
  const warnings = [
    typeof options.geometryNotice === 'string' && options.geometryNotice.trim() ? options.geometryNotice.trim().slice(0, 300)
      : '単眼写真から推定した3Dと代理ランドマークの参考分析です。実測3Dスキャン・セファロ・診断値ではありません。',
    '術後欄はシミュレーションの表示形状です。実際の術後結果や口唇閉鎖機能を予測・保証しません。',
    options.scaleBasis === 'measured-ipd' ? 'mmは入力した実測瞳孔間距離に基づく換算です。撮影遠近・点の検出・奥行き誤差は残ります。' : 'mmは原則として瞳孔間距離63mmの仮定による概算です。実測瞳孔間距離で縮尺を補正できます。',
    'F軸は目尻・鼻根・メントンから作るモデルの軸です。自然頭位のTVL・FH・HPではありません。',
    '参考平均は原著の特定集団の記述値です。日本人全体・小児・別の年齢や性別に一律に適用できません。平均との差で良否を判定しません。',
    '主要な方法群の選択式カタログです。各専門領域のすべての分析法・項目を網羅するものではありません。',
  ];
  if (options.lipClosure) warnings.splice(2, 0, '口唇を閉じて見せる表示補正を含みます。補正による口唇位置・口裂高の変化を含む値です。');
  if (rows.some(r => r.status === 'manual')) warnings.push('手入力値を含みます。自動推定と区別し、元資料と単位を確認してください。シミュレーションを動かしても手入力値は自動で更新されません。');
  if (!validScale) warnings.push('有効なmm換算がないため長さは未算出です。');
  if (rows.some(r => r.id === 'interlabialGap' && (r.before < 0 || r.after < 0))) warnings.push('口裂高が負の状態があります。モデルの上下唇が重なっており、生体の開口量ではありません。');
  const toMm = points => Object.fromEntries(Object.entries(points).map(([key, p]) => {
    const q = p && validScale ? p.map(v => v / A.mm) : null;
    return [key, finitePoint(q) ? q : null];
  }));
  const sourceIds = new Set(rows.flatMap(r => r.sourceIds).concat(referenceSet.sourceId ? [referenceSet.sourceId, 'mediapipe'] : ['mediapipe']));
  return {
    schemaVersion: 'ozaki-face-analysis/1', rows,
    methods: ANALYSIS_METHODS.filter(m => !selected || selected.has(m.id)), warnings,
    referenceSet: { id: referenceSet.id, label: referenceSet.label, population: referenceSet.population, sourceId: referenceSet.sourceId },
    landmarks: { before: toMm(before.points), after: toMm(after.points), indicesBefore: before.indices, indicesAfter: after.indices, unit: 'estimated-mm', axes: 'x:患者左、y:下、z:前。術前鼻根を原点とする固定顔座標' },
    sources: ANALYSIS_SOURCES.filter(s => sourceIds.has(s.id)),
  };
}
