import { signedFacialConvexity } from './analysis.js';

/**
 * simulation.js
 * 矯正治療・顎矯正手術による顔面軟組織の3D変化を計算する。
 *
 * ■ 座標系
 *  シミュレーション座標（S）: 画像ピクセル単位
 *    X = 画像の右方向（＝患者の左側）、Y = 画像の下方向、Z = 前方（カメラ方向）
 *    MediaPipe の z は手前が負なので Z = −z。
 *  顔座標（F）: 写真の頭の傾き・向きを補正した座標。原点は鼻根付近。
 *    x = 患者の左方向、y = 下方向、z = 前方。すべての治療操作はこの座標で定義する。
 *
 * ■ モデル
 *  1. 骨格を剛体として動かす
 *     ・上顎（Le Fort I）: 切歯切端付近を中心に 前後・上下・左右・回転3軸
 *     ・下顎（SSRO）    : 顆頭を中心に 前後・上下・左右・回転3軸・大きさ
 *                         上顎の垂直的変化に合わせた自動回転（オートローテーション）
 *     ・オトガイ（オトガイ形成術）: 前後・上下・左右・回転・大きさ・幅
 *  2. 軟組織は「追従率の場」で骨に追従する
 *     部位ごとの追従率（軟組織反応比率）を境界条件にメッシュ上でラプラス方程式を解き、
 *     頬・口角・オトガイ唇溝などの中間部は滑らかに補間される。
 *  3. 口唇は局所操作（前後・上下・厚み・めくれ・口の幅）と前歯の移動量で変化する
 *     前後・上下の移動は赤唇と支持面（人中・下唇の直下・口角の周り）をまとめて動かし、唇の厚みは前後量に穏やかに連動する
 *     （2026-10-27、Face Lab v9 から移植。LIP_PAD・LIP_THICKNESS_COUPLING）
 *  4. 顎角部・頬骨弓・鼻（鼻尖・鼻背・鼻翼）は、部位の核を 1 とした追従率の場に
 *     mm 指定の変位を掛けて加える局所の形状変化（2026-10-21 追加）。
 *     顎角部は下顎の回転・拡大に乗せ、頬骨弓と鼻は頭蓋側として変換しない。
 */

// ---------------------------------------------------------------------------
// ランドマーク番号（MediaPipe Face Mesh）
// ---------------------------------------------------------------------------
export const LM = {
  glabella: 9, nasion: 168, noseTip: 1, noseDorsum: 5, subnasale: 2, aPoint: 164,
  labraleSup: 0, stomionU: 13, stomionL: 14, labraleInf: 17, labiomental: 18,
  pogonion: 199, gnathion: 175, menton: 152,
  cornerR: 61, cornerL: 291, eyeOuterR: 33, eyeOuterL: 263,
  preauricularR: 234, preauricularL: 454,
};

// 上下唇の内側輪郭（口裂）— 上下唇の分類に使う
const INNER_UPPER = [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308];
const INNER_LOWER = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308];
const LIP_CORNERS = [61, 291, 78, 308, 62, 292];

// ---------------------------------------------------------------------------
// 口唇の「支持面ごとの移動」（2026-10-27、担当 Claude。Face Lab v9 の lib/surface-adjustments.ts・lip-coupling.ts から移植）
//   上唇・下唇の前後・上下の移動を、赤唇だけでなく人中・下唇の直下・口角の周りの皮膚（支持面）までまとめて動かし、
//   その外側でなめらかに減らす。数値は v9（2026-09-13、院長の要望で決めた表示用の形）をそのまま使い、
//   長さは顔幅（234–454）に対する比で書く。臨床の反応係数ではない（唇の点 Ls・Li の移動量は従来の反応比率のまま）。
// ---------------------------------------------------------------------------
const LIP_PAD = {
  topPlateau: 0.35,      // 上唇の平らな部分: Ls から鼻下点 Sn へ 35% まで（人中の下 1/3 は唇と同じだけ動く）
  bottomPlateau: 0.25,   // 下唇の平らな部分: Li から 200 番（オトガイ唇溝）へ 25% まで
  minTaper: 0.025,       // 上側の減衰の最短長（顔幅比。約 3.5mm）
  side: 1.05,            // 横方向: 口角間の半幅の 1.05 倍までは減らさない
  sideTaper: 1.15,       // そこから半幅の 1.15 倍（最短 顔幅 × 0.1）かけて 0 へ
  corner: 0.55,          // 口角側: 半幅の 55% から外は上下の動きを混ぜ始め、
  cornerTaper: 0.45,     //   さらに半幅の 45%（最短 顔幅 × 0.025）で上下半々（共有の口角は上下の変位を均等に混合）
  cornerBand: 0.5,       // 混ぜるのは口裂の線から上下に「唇の高さの半分（Ls–Li の 1/2）× 0.5」までで、そこから同じ長さで混ぜない側へ戻す。
                         //   v9 は口角より外の縦一列すべてを混ぜていたため、小鼻の高さの頬まで下唇に連れて動いた（2026-10-27 の実測）
  closedGap: 0.001,      // 内側の縁の上下差がこれ（顔幅比）以下なら閉口とみなし、縁の点は所属（上唇・下唇）で分ける
};
// 唇の厚みの自動連動: 唇の前後移動量 dz（mm）に対し、赤唇の上下の厚みを最大 ±14% だけ変える（内側の縁は固定）。
// v9 は「顔幅 5% の移動で tanh(1)」としていた。顔幅 約 140mm の 5% ＝ 7mm。表示用の飽和関数で臨床の係数ではない。
export const LIP_THICKNESS_COUPLING = { max: 0.14, mm: 7 };
export const lipThicknessCoupling = (dzMm) => LIP_THICKNESS_COUPLING.max * Math.tanh(dzMm / LIP_THICKNESS_COUPLING.mm);
const smooth01 = (v) => { const t = Math.min(1, Math.max(0, v)); return t * t * (3 - 2 * t); };

// 鼻下部（上顎の前後移動で動く領域の核）
const NOSE_BASE = [2, 94, 97, 326, 98, 327, 99, 328, 141, 370, 164];
const NOSE_TIP = [1, 4, 19];
// オトガイ（オトガイ形成で動く骨片に対応する軟組織）
const CHIN_CORE = [199, 175, 152, 200, 171, 396, 148, 377, 208, 428, 32, 262, 140, 369, 176, 400];
// 下顎下縁〜下顎角
const JAW_BORDER = [149, 150, 136, 172, 58, 378, 379, 365, 397, 288];
// オトガイ形成で動かない下顎外側
const CHIN_FIXED = [150, 379, 136, 365, 172, 397, 58, 288, 43, 273, 202, 422, 57, 287];
// 顔の正中（側貌プロファイル）: 上から下
export const MIDLINE = [10, 151, 9, 8, 168, 6, 197, 195, 5, 4, 1, 19, 94, 2, 164, 0, 11, 12, 13,
  14, 15, 16, 17, 18, 200, 199, 175, 152];

// ---------------------------------------------------------------------------
// 顎角部・頬骨弓・鼻の局所変形に使う部位の核（2026-10-21）
//   番号は MediaPipe Face Mesh。右（患者の右＝F の x < midX）と左は対称な番号の組。
//   位置は tests/fixtures の 2 枚（testface / testface2）で顔座標 F（mm、鼻根原点、下が＋）を実測して確定した。
//   参考の高さ: 外眼角 y≈4〜7、鼻背点 5 y≈26〜27、鼻尖 1 y≈41〜42、鼻下 2 y≈49〜51、
//              口裂 13/14 y≈71〜79、下唇 17 y≈83〜88、メントン 152 y≈109〜131。
// ---------------------------------------------------------------------------
// 眼裂の輪（目の周りを不動にする）: 右目・左目の輪郭 16 点ずつ
const EYE_RING_R = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
const EYE_RING_L = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
// 顎角部: 輪郭上の顎角 58（y≈72〜82、口裂の高さ）、その内側 215（y≈70〜74）、下顎下縁へ続く 172・136（y≈84〜107）。
//   候補にあった 132・177（y≈56〜63、鼻下と口裂の間＝下顎枝）は補間に任せ、137・93（y≈41〜45、鼻尖の高さ＝耳前部）は
//   上顔面の固定域（鼻下より上）と重なるため除いた。
const GONIAL_R = [58, 215, 172, 136];
const GONIAL_L = [288, 435, 397, 365];
// 頬骨弓〜頬骨体: 耳前 234・227（y≈26〜30）→ 弓 116・117（y≈21〜28）→ 頬骨体 118・50・123（y≈21〜40）→ 内側 101（y≈29〜32）。
//   いずれも「目の下〜鼻下」（y≈6〜50）の帯にあり、x は正中から 33〜72mm 外側。137/366（y≈42〜43、鼻尖の高さ）は
//   口裂より上で顎角ではないため、弓の下縁として頬骨側に含める。
const ZYGO_R = [234, 227, 116, 117, 118, 123, 50, 101, 137];
const ZYGO_L = [454, 447, 345, 346, 347, 352, 280, 330, 366];
// 鼻尖の核: 鼻尖 1・4・19（正中、y≈34〜46）とその両脇 44/274・45/275（x ±4〜8）、外側脚 220/440（y≈35〜37）・134/363（y≈29〜31）。
//   候補の 51/281・236/456 は y≈24〜28 で鼻背点 5 と同じ高さ（鼻背の核と隣接）のため除き、補間に任せる。
const NOSE_TIP_CORE = [1, 4, 19, 44, 274, 45, 275, 220, 440, 134, 363];
// 鼻背の核: 正中の 6・197・195・5（y≈7〜27）と、その両側の鼻側壁 196/419・3/248（x ±5〜6）、122/351・188/412・174/399（x ±5〜10）。
//   すべて鼻根（y=0）と鼻尖（y≈41）の間の鼻の骨・軟骨の範囲（x は鼻の正中から ±12mm 以内）。
const NOSE_DORSUM_CORE = [6, 197, 195, 5, 3, 248, 196, 419, 174, 399, 122, 351, 188, 412];
// 鼻翼の核: 鼻翼基部 64・98・129・102（x≈−16〜−20、y≈39〜50）、鼻翼溝 48・49、鼻翼縁 240・75・59・166・219、上面 218・79。
//   候補の 60・99・20・242（|x|≤9、鼻孔底〜鼻柱側）は固定 0 の鼻柱（141/97）に隣接して折れるため、
//   237（z≈21、鼻尖の核 44 に隣接するドーム外側）も除き、いずれも補間に任せる。
const ALAR_R = [48, 49, 64, 102, 129, 98, 240, 75, 59, 166, 219, 218, 79];
const ALAR_L = [278, 279, 294, 331, 358, 327, 460, 305, 289, 392, 439, 438, 309];
// 鼻翼の幅で動かない正中寄りの鼻下（鼻下点・鼻柱基部・A点・鼻孔底の内側端）
const ALAR_MEDIAL = [2, 94, 164, 141, 370, 97, 326];
// 鼻翼の幅で頬を動かさない境界（正中からの距離 mm）。鼻翼基部は両サンプル顔で正中から 19〜21mm にあり、
// その外側 1 メッシュ分（約 5〜8mm）を補間域として残す。
const ALAR_CHEEK_MM = 28;

// ---------------------------------------------------------------------------
// 軟組織反応比率（硬組織 1mm の移動に対する軟組織の移動量）
// 文献的な平均値を初期値とし、設定画面で当院の過去症例から較正できる
// ---------------------------------------------------------------------------
// 再開用 JSON が受け付けてきた範囲を設定・保存でも共通に使う。
export const MAX_RATIO = 5;
export function isValidRatio(value) {
  return Number.isFinite(value) && value >= 0 && value <= MAX_RATIO;
}
/**
 * 2026-12-05 より前に保存した比率（chin_per_genioSetback がない）を、保存したときと同じ予測になるよう補う。
 * 後退の比率がなければ、前進の比率（以前は前後とも同じ値を使っていた）を入れる。元の物は変えない。
 * @param {Record<string, number>} saved
 */
export function withSetbackFallback(saved) {
  if (!saved || typeof saved !== 'object' || Object.hasOwn(saved, 'chin_per_genioSetback')) return saved;
  return isValidRatio(saved.chin_per_genioAdvance) ? { ...saved, chin_per_genioSetback: saved.chin_per_genioAdvance } : saved;
}

export const DEFAULT_RATIOS = {
  upperLip_per_upperIncisorRetraction: 0.60,
  lowerLip_per_lowerIncisorRetraction: 0.70,
  upperLip_per_maxillaAdvance: 0.80,
  // 2026-12-01 院長の決定で 0.30 → 0.55。Rupperti ら 2021/2022（Le Fort I n=115）の鼻下点 Sn/A 0.57 による（SOFT_TISSUE_RATIOS_2026-10-21.md §2.4d）。
  // 鼻尖はこの 0.4 倍（0.22）を buildFields で使う（報告 0.24〜0.35）。データ設定・CSV 較正で変えられる。
  noseBase_per_maxillaAdvance: 0.55,
  upperLipY_per_maxillaImpaction: 0.40,
  noseBaseY_per_maxillaImpaction: 0.20,
  chin_per_mandibleSetback: 0.95,
  lowerLip_per_mandibleSetback: 0.75,
  jawline_per_mandible: 0.85,
  chin_per_genioAdvance: 0.85,
  // 2026-12-05 院長の決定（点検 A13）：オトガイ骨片を後ろへ下げるときの前後の比率は 0.55。San Miguel Moragas ら 2015（系統的レビュー）
  // の後退 0.55（SOFT_TISSUE_RATIOS_2026-10-21.md [G1]）。前進・上下・左右は chin_per_genioAdvance のまま。
  // この項目のない保存症例・再開用 JSON は、保存したときの予測を変えないよう chin_per_genioAdvance と同じ値で開く（withSetbackFallback）。
  chin_per_genioSetback: 0.55,
  lipThinning_per_retraction: 0.20,
  // 頬骨縮小術: 骨片の内側移動 1mm に対する軟組織の変化（2026-10-21 追加）。Lim ら 2022 IJOMS 51(12):1556（CBCT、韓国人女性 n=21、
  // 骨切り線上の 4 点で 53〜67%）の抄録値から 0.60。原著の表は未確認（SOFT_TISSUE_RATIOS_2026-10-21.md）。設定画面・CSV 較正で変更できる。
  // 顎角部・鼻は骨→軟組織の比率の報告が無く、つまみは軟組織の移動量そのもの（比率 1）として扱う。
  zygoma_per_boneMove: 0.60,
};

export const RATIO_LABELS = {
  upperLip_per_upperIncisorRetraction: '上唇 ／ 上顎前歯の前後移動 1mm',
  lowerLip_per_lowerIncisorRetraction: '下唇 ／ 下顎前歯の前後移動 1mm',
  upperLip_per_maxillaAdvance: '上唇 ／ 上顎骨の前後移動 1mm（Le Fort I）',
  noseBase_per_maxillaAdvance: '鼻下部 ／ 上顎骨の前後移動 1mm（Le Fort I）',
  upperLipY_per_maxillaImpaction: '上唇（上下）／ 上顎骨の上下移動 1mm',
  noseBaseY_per_maxillaImpaction: '鼻下部（上下）／ 上顎骨の上下移動 1mm',
  chin_per_mandibleSetback: '軟組織オトガイ ／ 下顎骨の移動 1mm（SSRO）',
  lowerLip_per_mandibleSetback: '下唇 ／ 下顎骨の移動 1mm（SSRO）',
  jawline_per_mandible: '下顎下縁の軟組織 ／ 下顎骨の移動 1mm',
  chin_per_genioAdvance: '軟組織オトガイ ／ オトガイ骨片の移動 1mm（前進・上下・左右）',
  chin_per_genioSetback: '軟組織オトガイ ／ オトガイ骨片の後退 1mm（前後）',
  lipThinning_per_retraction: '赤唇の見え方の減少 ／ 口唇後退 1mm（正貌表示用）',
  zygoma_per_boneMove: '頬骨部の軟組織 ／ 頬骨骨片の移動 1mm（頬骨縮小術）',
};

// ---------------------------------------------------------------------------
// 操作パラメータ（つまみ）
//   ends: スライダー両端に表示する向きの説明（左端, 右端）
//   advanced: true の行は画面側が「詳細」として折りたたむ
//   handles: 顔の上のつまみ。x/y/z はその軸に割り当てるパラメータ id。
//     xSign: 画面でつまみを +x（患者の左）へ動かした量に掛けてパラメータへ足す係数（省略時 1）
//     field: つまみ位置の追従率に使う場の名前（省略時は画面側がパラメータ名から判定）
//   領域の順序は院長の要望（口元 → 上顎 → 下顎 → オトガイ → 正貌 → 顎角部 → 頬骨弓 → 鼻）。
//   既存パラメータの id・範囲・初期値・ends は 2026-10-21 の再編成前と同じ。
// ---------------------------------------------------------------------------
export const PARAM_GROUPS = [
  {
    id: 'lips', label: '口元',
    params: [
      { id: 'u1', label: '上顎前歯', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['後退', '前方'] },
      { id: 'l1', label: '下顎前歯', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['後退', '前方'] },
      { id: 'ul.ap', label: '上唇 前後', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['後方', '前方'] },
      { id: 'ul.v', label: '上唇 上下', unit: 'mm', min: -12, max: 12, step: 0.5, def: 0, ends: ['上', '下'] },
      { id: 'll.ap', label: '下唇 前後', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['後方', '前方'] },
      { id: 'll.v', label: '下唇 上下', unit: 'mm', min: -12, max: 12, step: 0.5, def: 0, ends: ['上', '下'] },
      { id: 'mouthW', label: '口の幅', unit: '%', min: 60, max: 150, step: 1, def: 100, ends: ['狭く', '広く'] },
      { id: 'ul.thick', label: '上唇 厚み', unit: '%', min: 30, max: 250, step: 1, def: 100, ends: ['薄く', '厚く'], advanced: true },
      { id: 'ul.evert', label: '上唇 めくれ', unit: '°', min: -45, max: 45, step: 1, def: 0, ends: ['内へ', '外へ'], advanced: true },
      { id: 'll.thick', label: '下唇 厚み', unit: '%', min: 30, max: 250, step: 1, def: 100, ends: ['薄く', '厚く'], advanced: true },
      { id: 'll.evert', label: '下唇 めくれ', unit: '°', min: -45, max: 45, step: 1, def: 0, ends: ['内へ', '外へ'], advanced: true },
    ],
    handles: [
      { lm: 0, y: 'ul.v', z: 'ul.ap', tip: '上唇' },
      { lm: 17, y: 'll.v', z: 'll.ap', tip: '下唇' },
    ],
  },
  {
    id: 'max', label: '上顎',
    params: [
      { id: 'max.ap', label: '前後', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['後方', '前方'] },
      { id: 'max.v', label: '上下', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['圧下↑', '下方↓'] },
      { id: 'max.pitch', label: '咬合平面', unit: '°', min: -25, max: 25, step: 0.5, def: 0, ends: ['反時計', '時計回り'] },
    ],
    handles: [{ lm: 164, y: 'max.v', z: 'max.ap', tip: '上顎' }],
  },
  {
    id: 'mand', label: '下顎',
    params: [
      { id: 'mand.ap', label: '前後', unit: 'mm', min: -25, max: 25, step: 0.5, def: 0, ends: ['後退', '前進'] },
      { id: 'mand.v', label: '上下', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['上↑', '下↓'] },
      { id: 'mand.pitch', label: '回転', unit: '°', min: -35, max: 35, step: 0.5, def: 0, ends: ['反時計', '時計回り'] },
      { id: 'mand.scale', label: '大きさ', unit: '%', min: 60, max: 150, step: 1, def: 100, ends: ['小さく', '大きく'] },
      { id: 'mand.auto', label: '上顎に合わせて自動回転', type: 'toggle', def: 1 },
    ],
    handles: [{ lm: 152, y: 'mand.v', z: 'mand.ap', tip: '下顎' }],
  },
  {
    id: 'chin', label: 'オトガイ',
    params: [
      { id: 'chin.ap', label: '前後', unit: 'mm', min: -20, max: 20, step: 0.5, def: 0, ends: ['後退', '前進'] },
      { id: 'chin.v', label: '上下', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['短縮↑', '延長↓'] },
      { id: 'chin.pitch', label: '回転', unit: '°', min: -40, max: 40, step: 0.5, def: 0, ends: ['反時計', '時計回り'] },
      { id: 'chin.scale', label: '大きさ', unit: '%', min: 40, max: 200, step: 1, def: 100, ends: ['小さく', '大きく'] },
      { id: 'chin.width', label: '幅', unit: '%', min: 50, max: 170, step: 1, def: 100, ends: ['細く', '広く'] },
    ],
    handles: [{ lm: 199, y: 'chin.v', z: 'chin.ap', tip: 'オトガイ' }],
  },
  {
    // 正貌（左右方向と傾き・水平回転）。上顎・下顎・オトガイの左右成分をまとめた
    id: 'frontal', label: '正貌',
    params: [
      { id: 'max.lat', label: '上顎 左右', unit: 'mm', min: -10, max: 10, step: 0.5, def: 0, ends: ['右へ', '左へ'] },
      { id: 'max.roll', label: '上顎 傾き', unit: '°', min: -15, max: 15, step: 0.5, def: 0, ends: ['右↓', '左↓'] },
      { id: 'max.yaw', label: '上顎 水平回転', unit: '°', min: -15, max: 15, step: 0.5, def: 0, ends: ['右へ', '左へ'] },
      { id: 'mand.lat', label: '下顎 左右', unit: 'mm', min: -15, max: 15, step: 0.5, def: 0, ends: ['右へ', '左へ'] },
      { id: 'mand.roll', label: '下顎 傾き', unit: '°', min: -15, max: 15, step: 0.5, def: 0, ends: ['右↓', '左↓'] },
      { id: 'mand.yaw', label: '下顎 水平回転', unit: '°', min: -20, max: 20, step: 0.5, def: 0, ends: ['右へ', '左へ'] },
      { id: 'chin.lat', label: 'オトガイ 左右', unit: 'mm', min: -12, max: 12, step: 0.5, def: 0, ends: ['右へ', '左へ'] },
    ],
    handles: [
      { lm: 164, x: 'max.lat', tip: '上顎' },
      { lm: 152, x: 'mand.lat', tip: '下顎' },
      { lm: 199, x: 'chin.lat', tip: 'オトガイ' },
    ],
  },
  {
    // 顎角部（下顎角の張り出し・上下・前後）。張り出しは左右別、＋で外側へ
    id: 'gonial', label: '顎角部',
    params: [
      { id: 'gonial.r', label: '右の張り出し', unit: 'mm', min: -10, max: 10, step: 0.5, def: 0, ends: ['内へ', '外へ'] },
      { id: 'gonial.l', label: '左の張り出し', unit: 'mm', min: -10, max: 10, step: 0.5, def: 0, ends: ['内へ', '外へ'] },
      { id: 'gonial.v', label: '上下', unit: 'mm', min: -10, max: 10, step: 0.5, def: 0, ends: ['上', '下'] },
      { id: 'gonial.ap', label: '前後', unit: 'mm', min: -8, max: 8, step: 0.5, def: 0, ends: ['後方', '前方'] },
    ],
    handles: [
      { lm: 58, x: 'gonial.r', xSign: -1, y: 'gonial.v', z: 'gonial.ap', field: 'gonR', tip: '右の顎角' },
      { lm: 288, x: 'gonial.l', xSign: 1, y: 'gonial.v', z: 'gonial.ap', field: 'gonL', tip: '左の顎角' },
    ],
  },
  {
    // 頬骨弓（骨片の張り出し・前後・上下）。頭蓋側なので下顎の動きには乗せない。
    // つまみは骨片の移動量で、軟組織は比率 zygoma_per_boneMove（既定 0.60）で追従する（他の骨の部位と同じ扱い）
    id: 'zygo', label: '頬骨弓',
    params: [
      { id: 'zygo.r', label: '右の骨片', unit: 'mm', min: -8, max: 8, step: 0.5, def: 0, ends: ['内へ', '外へ'] },
      { id: 'zygo.l', label: '左の骨片', unit: 'mm', min: -8, max: 8, step: 0.5, def: 0, ends: ['内へ', '外へ'] },
      { id: 'zygo.ap', label: '前後（骨片）', unit: 'mm', min: -6, max: 6, step: 0.5, def: 0, ends: ['後方', '前方'] },
      { id: 'zygo.v', label: '上下（骨片）', unit: 'mm', min: -6, max: 6, step: 0.5, def: 0, ends: ['上', '下'] },
    ],
    handles: [
      { lm: 227, x: 'zygo.r', xSign: -1, y: 'zygo.v', z: 'zygo.ap', field: 'zygR', tip: '右の頬骨' },
      { lm: 447, x: 'zygo.l', xSign: 1, y: 'zygo.v', z: 'zygo.ap', field: 'zygL', tip: '左の頬骨' },
    ],
  },
  {
    // 鼻（鼻尖の前後・上下、鼻背の高さ、鼻翼の幅）。鼻翼の幅は両側の合計で、片側は半分ずつ動く
    id: 'nose', label: '鼻',
    params: [
      { id: 'nose.tip', label: '鼻尖の前後', unit: 'mm', min: -6, max: 8, step: 0.5, def: 0, ends: ['後方', '前方'] },
      { id: 'nose.tipV', label: '鼻尖の上下', unit: 'mm', min: -6, max: 6, step: 0.5, def: 0, ends: ['上', '下'] },
      { id: 'nose.dorsum', label: '鼻背の高さ', unit: 'mm', min: -6, max: 6, step: 0.5, def: 0, ends: ['低く', '高く'] },
      { id: 'nose.alar', label: '鼻翼の幅', unit: 'mm', min: -10, max: 10, step: 0.5, def: 0, ends: ['狭く', '広く'] },
    ],
    handles: [
      { lm: 1, y: 'nose.tipV', z: 'nose.tip', field: 'noseTip', tip: '鼻尖' },
      { lm: 197, z: 'nose.dorsum', field: 'noseDorsum', tip: '鼻背' },
      { lm: 64, x: 'nose.alar', xSign: -2, field: 'alarR', tip: '右の鼻翼' },
      { lm: 294, x: 'nose.alar', xSign: 2, field: 'alarL', tip: '左の鼻翼' },
    ],
  },
];

export const PARAMS = Object.fromEntries(PARAM_GROUPS.flatMap((g) => g.params.map((p) => [p.id, { ...p, group: g.id }])));

export function defaultParams() {
  return Object.fromEntries(Object.values(PARAMS).map((p) => [p.id, p.def]));
}

// 治療プリセット（選ぶと全パラメータを初期化してから値を入れる）
export const PRESETS = [
  { id: 'none', label: '現状（変化なし）', values: {} },
  { id: 'nonext', label: '非抜歯', values: { u1: -1, l1: -0.5 } },
  { id: 'ext', label: '上下小臼歯抜歯', values: { u1: -5, l1: -3 } },
  // 2026-12-01 院長の決定で下顎前歯を −6 → −8 mm（矯正用アンカースクリューで大きく下げる症例。文献の下の後退は 1.9〜5.1 mm、NOSE_EXTRACTION_2026-11-30.md）
  { id: 'extMax', label: '抜歯・最大後退', values: { u1: -8, l1: -8 } },
  { id: 'extU', label: '片顎（上顎のみ）抜歯', values: { u1: -4 } },
  { id: 'lefort', label: 'Le Fort I（前進＋圧下）', values: { 'max.ap': 3, 'max.v': -3 } },
  { id: 'ssroBack', label: 'SSRO 下顎後退', values: { 'mand.ap': -6 } },
  { id: 'ssroAdv', label: 'SSRO 下顎前進', values: { 'mand.ap': 6 } },
  { id: 'bimax3', label: '両顎手術（III級）', values: { 'max.ap': 3, 'max.v': -2, 'mand.ap': -6 } },
  { id: 'bimax2', label: '両顎手術（II級・反時計回り）', values: { 'max.v': -3, 'mand.ap': 5, 'mand.pitch': -4 } },
  { id: 'openbite', label: '開咬（上顎臼歯部の圧下）', values: { 'max.pitch': 4 } },
  { id: 'asym', label: '顔面非対称の修正（例）', values: { 'mand.yaw': -4, 'mand.roll': -2, 'mand.lat': -3 } },
  { id: 'genioAdv', label: 'オトガイ前進', values: { 'chin.ap': 6 } },
  { id: 'genioShort', label: 'オトガイ短縮', values: { 'chin.v': -5 } },
];

export function presetParams(presetId) {
  const p = defaultParams();
  const preset = PRESETS.find((x) => x.id === presetId);
  if (preset) Object.assign(p, preset.values);
  return p;
}

// ---------------------------------------------------------------------------
// 小さなベクトル演算
// ---------------------------------------------------------------------------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const crossV = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const mid = (...ps) => mul(ps.reduce((s, p) => add(s, p), [0, 0, 0]), 1 / ps.length);

/** 顔座標 F の点列 ids を x の順に並べた折れ線の、x での y（範囲外は端の値） */
function curveY(F, ids, x) {
  const pts = ids.map((i) => F[i]).sort((a, b) => a[0] - b[0]);
  if (x <= pts[0][0]) return pts[0][1];
  for (let k = 1; k < pts.length; k++) {
    if (x <= pts[k][0]) {
      const t = (x - pts[k - 1][0]) / ((pts[k][0] - pts[k - 1][0]) || 1);
      return pts[k - 1][1] + t * (pts[k][1] - pts[k - 1][1]);
    }
  }
  return pts[pts.length - 1][1];
}

/**
 * 口唇の移動の場（支持面ごと）。上唇 ulMove・下唇 llMove（0〜1）。LIP_PAD の説明と v9 の surfaceDisplacements と同じ形:
 *   横方向 h × 上下方向 v × 上唇の取り分 share。share は実際の口の内側の曲線で上下を分け、口角の側で半々へ混ぜる。
 * Face Studio の決まりに合わせて 3 点を変えた（v9 との違い）:
 *   ・下唇の減衰は軟組織ポゴニオン（199）の高さで 0（v9 は Li→メントンの 78%）。オトガイは歯・口唇の操作では動かさない。
 *   ・下顎下縁（JAW_BORDER）は 0（従来の口唇の場と同じ）。
 *   ・口角側で上下を混ぜるのは口裂の線の近く（LIP_PAD.cornerBand）だけ。
 * 上側は v9 と同じく 19 番（鼻柱の下端）の高さで 0。鼻下点 Sn は上唇の動きの 1〜2 割だけ動く。
 */
function lipMoveFields(A) {
  const { N, F } = A;
  const W = Math.abs(F[LM.preauricularL][0] - F[LM.preauricularR][0]) || 1;   // 顔幅（耳前 234–454）
  const mouthX = (F[LM.cornerR][0] + F[LM.cornerL][0]) / 2;
  const half = Math.max(Math.abs(F[LM.cornerL][0] - F[LM.cornerR][0]) / 2, 1e-6);
  const ls = F[LM.labraleSup][1], li = F[LM.labraleInf][1], sn = F[LM.subnasale][1];
  const topPlateau = ls - LIP_PAD.topPlateau * (ls - sn);                       // y は下が＋（上ほど小さい）
  const topEnd = Math.min(topPlateau - LIP_PAD.minTaper * W, F[19][1]);
  const bottomPlateau = li + LIP_PAD.bottomPlateau * (F[200][1] - li);
  const bottomEnd = Math.max(F[LM.pogonion][1], bottomPlateau + 0.01 * W);
  const upperRim = new Set(INNER_UPPER), lowerRim = new Set(INNER_LOWER);
  const band = Math.max(0.01 * W, (li - ls) / 2);
  const ul = new Float32Array(N), ll = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const [x0, y] = F[i];
    const x = Math.abs(x0 - mouthX);
    const h = 1 - smooth01((x - half * LIP_PAD.side) / Math.max(0.1 * W, half * LIP_PAD.sideTaper));
    const v = y < topPlateau ? 1 - smooth01((topPlateau - y) / (topPlateau - topEnd))
      : y > bottomPlateau ? 1 - smooth01((y - bottomPlateau) / (bottomEnd - bottomPlateau)) : 1;
    const pad = h * v;
    if (pad <= 1e-4) continue;
    const upperEdge = curveY(F, INNER_UPPER, x0), lowerEdge = curveY(F, INNER_LOWER, x0), gap = lowerEdge - upperEdge;
    const lipShare = upperRim.has(i) && lowerRim.has(i) ? 0.5
      : gap > LIP_PAD.closedGap * W ? smooth01((lowerEdge - y) / gap)
      : upperRim.has(i) ? 1 : lowerRim.has(i) ? 0 : (y <= (upperEdge + lowerEdge) / 2 ? 1 : 0);
    const nearMouth = 1 - smooth01((Math.abs(y - (upperEdge + lowerEdge) / 2) - LIP_PAD.cornerBand * band) / band);
    const corner = nearMouth * smooth01((x - half * LIP_PAD.corner) / Math.max(LIP_PAD.minTaper * W, half * LIP_PAD.cornerTaper));
    const share = lipShare * (1 - corner) + 0.5 * corner;
    ul[i] = pad * share; ll[i] = pad * (1 - share);
  }
  for (const i of JAW_BORDER) if (i < N) { ul[i] = 0; ll[i] = 0; }
  return { ulMove: ul, llMove: ll };
}

// ---------------------------------------------------------------------------
// 顔の解剖学的構造の構築（写真1枚につき1回）
// ---------------------------------------------------------------------------

/**
 * @param {object} o
 * @param {{x,y,z}[]} o.points  ピクセル座標ランドマーク（z は MediaPipe 規約：手前が負）
 * @param {number[][]} o.adjacency  変形計算用の隣接リスト（標準メッシュ）
 * @param {number[]} o.lips  口唇ランドマーク番号
 * @param {number} o.pxPerMm
 * @param {object} o.ratios  軟組織反応比率
 * @param {number} [o.depthScale=1] 奥行き補正（顔の前後方向の拡大率。鼻根が基準）。
 *   正面写真1枚からの奥行き推定は個人差・撮影条件で浅く／深くなりやすいため、
 *   側貌写真との位置合わせで求めた値を入れる。
 */
export function buildAnatomy({ points, adjacency, lips, pxPerMm, ratios, depthScale = 1 }) {
  const N = points.length;
  const mm = pxPerMm;
  let S = points.map((p) => [p.x, p.y, -p.z]);

  // --- 顔座標系: 目尻を結ぶ線を左右軸、鼻根→メントンを上下軸とする ---
  const ex = norm(sub(S[LM.eyeOuterL], S[LM.eyeOuterR]));
  const down = sub(S[LM.menton], S[LM.nasion]);
  const ey = norm(sub(down, mul(ex, dot(down, ex))));
  let ez = norm(crossV(ey, ex)); // 前方
  if (ez[2] < 0) ez = mul(ez, -1);
  const O = S[LM.nasion];
  const toF = (p) => { const v = sub(p, O); return [dot(v, ex), dot(v, ey), dot(v, ez)]; };
  const fromF = (f) => add(O, add(add(mul(ex, f[0]), mul(ey, f[1])), mul(ez, f[2])));
  const vecToF = (v) => [dot(v, ex), dot(v, ey), dot(v, ez)];
  const vecFromF = (f) => add(add(mul(ex, f[0]), mul(ey, f[1])), mul(ez, f[2]));
  const F = S.map(toF);
  if (depthScale !== 1) {
    for (const f of F) f[2] *= depthScale;   // 原点（鼻根）を基準に前後方向だけ拡大縮小
    S = F.map(fromF);
  }

  // --- 正中の x（顔座標） ---
  const midX = [LM.labraleSup, LM.labraleInf, LM.pogonion, LM.aPoint, LM.subnasale]
    .reduce((s, i) => s + F[i][0], 0) / 5;

  // --- 上下唇の分類（口裂の中央線より上＝上唇、下＝下唇） ---
  const polyY = (ids, x) => curveY(F, ids, x);
  const xCornerR = Math.min(F[LM.cornerR][0], F[LM.cornerL][0]);
  const xCornerL = Math.max(F[LM.cornerR][0], F[LM.cornerL][0]);
  const cornerMargin = 1.5 * mm;
  const ulCore = [], llCore = [];
  const innerUpper = new Set(INNER_UPPER), innerLower = new Set(INNER_LOWER);
  for (const i of lips) {
    if (LIP_CORNERS.includes(i) || i >= N) continue;
    const x = F[i][0];
    if (x < xCornerR + cornerMargin || x > xCornerL - cornerMargin) continue; // 口角付近は自由
    // 閉口の写真では内側の縁が上下で重なり、中央線からの距離では分けられない（2026-10-27 までは
    // 口角寄りの縁が上下どちらにも入らず、下唇の操作で上唇の縁が半分動いた）。縁の点は上唇・下唇の所属で分ける（v9 と同じ）
    if (innerUpper.has(i)) { ulCore.push(i); continue; }
    if (innerLower.has(i)) { llCore.push(i); continue; }
    const yMid = (polyY(INNER_UPPER, x) + polyY(INNER_LOWER, x)) / 2;
    if (F[i][1] < yMid - 0.3 * mm) ulCore.push(i);
    else if (F[i][1] > yMid + 0.3 * mm) llCore.push(i);
  }

  // --- 回転中心（顔座標で定義し、S 座標に戻す） ---
  const stom = mid(F[LM.stomionU], F[LM.stomionL]);
  const incisorF = [midX, stom[1], stom[2] - 12 * mm];     // 上顎切歯切端（口唇の約12mm後方）
  // 顆頭: 写真1枚からの奥行き推定は耳前部で誤差が大きいため、顔面高 H（鼻根–メントン）に対する
  // セファロ平均の比率で置く。上下は鼻根から 0.26H（FH 平面のやや下）、前後は軟組織ポゴニオンの 0.72H 後方。
  // これで Co–Pog' ≒ 0.95H（H=120mm で約115mm）となり、成人の平均的な下顎の長さに一致する。
  const H = F[LM.menton][1] - F[LM.nasion][1];
  const pog = F[LM.pogonion];
  const condyleF = [midX, F[LM.nasion][1] + 0.26 * H, pog[2] - 0.72 * H];
  // 第一大臼歯: 顆頭–ポゴニオン間の前後距離の 62% の位置（咬合平面の高さ）。
  // 上顎 1mm の圧下で軟組織オトガイが前方へ約1.2mm・上方へ約1.5mm 回転する（臨床報告の範囲）。
  const molarF = [midX, stom[1], condyleF[2] + 0.62 * (pog[2] - condyleF[2])];
  const dYZ = Math.hypot(pog[1] - condyleF[1], pog[2] - condyleF[2]);
  const chinRotF = [midX, F[LM.labiomental][1], F[LM.labiomental][2] - 11 * mm]; // B点付近
  const chinScaleF = [midX, (F[LM.pogonion][1] + F[LM.menton][1]) / 2, F[LM.pogonion][2] - 16 * mm];
  const ulPivotF = [midX, F[LM.stomionU][1], F[LM.stomionU][2] - 8 * mm];
  const llPivotF = [midX, F[LM.stomionL][1], F[LM.stomionL][2] - 8 * mm];

  const A = {
    N, mm, S, F, O, ex, ey, ez, toF, fromF, vecToF, vecFromF, midX, depthScale,
    adjacency, ulCore, llCore,
    pivotsF: { incisor: incisorF, molar: molarF, condyle: condyleF, chinRot: chinRotF, chinScale: chinScaleF, ul: ulPivotF, ll: llPivotF },
    coPogMm: dYZ / mm,
    faceHeightMm: H / mm,
    fields: null,
  };
  A.fields = buildFields(A, ratios);
  return A;
}

/**
 * 軟組織の「追従率の場」を作る（比率を変えたら作り直す）。
 * 固定値（境界条件）を与えた頂点以外は、隣接頂点の平均になるまで反復（ガウス・ザイデル法）。
 */
export function buildFields(A, R) {
  const { N, F, adjacency, ulCore, llCore, mm } = A;
  const ySub = F[LM.subnasale][1];
  const yNoseLimit = F[LM.noseDorsum][1];
  const upperZone = (i) => F[i][1] < ySub - 0.5 * mm;
  const noseZone = (i) => F[i][1] < yNoseLimit;

  const solve = (fixed) => {
    const w = new Float32Array(N);
    const isFixed = new Uint8Array(N);
    for (const [i, v] of fixed) { if (i < N) { w[i] = v; isFixed[i] = 1; } }
    for (let it = 0; it < 450; it++) {
      for (let i = 0; i < N; i++) {
        if (isFixed[i]) continue;
        const nb = adjacency[i];
        if (!nb || nb.length === 0) continue;
        let s = 0;
        for (const j of nb) s += w[j];
        w[i] = s / nb.length;
      }
    }
    return w;
  };
  const zone = (pred, v) => { const m = []; for (let i = 0; i < N; i++) if (pred(i)) m.push([i, v]); return m; };
  const set = (ids, v) => ids.map((i) => [i, v]);

  // 下顎：下唇・オトガイ・下顎下縁が骨に追従、上顔面と上唇は不動
  const mand = solve(new Map([
    ...zone(upperZone, 0), ...set(ulCore, 0),
    ...set(JAW_BORDER, R.jawline_per_mandible),
    ...set(llCore, R.lowerLip_per_mandibleSetback),
    ...set(CHIN_CORE, R.chin_per_mandibleSetback),
  ]));
  // オトガイ骨片：オトガイのみ。下唇・下顎外側は不動（オトガイ唇溝は中間値になる）
  const chinField = (ratio) => solve(new Map([
    ...zone(upperZone, 0), ...set(ulCore, 0), ...set(llCore, 0), ...set(CHIN_FIXED, 0),
    ...set(CHIN_CORE, ratio),
  ]));
  const chin = chinField(R.chin_per_genioAdvance);
  // 後ろへ下げる前後の成分だけに使う場（2026-12-05 院長の決定、A13）。同じ比率なら同じ場を使う（以前と同じ結果）
  const setback = R.chin_per_genioSetback ?? R.chin_per_genioAdvance;
  const chinBack = setback === R.chin_per_genioAdvance ? chin : chinField(setback);
  // 上顎（前後・左右成分）と（上下成分）
  const maxBase = (ul, base, tip) => new Map([
    ...zone(noseZone, 0), ...set(llCore, 0), ...set(CHIN_CORE, 0), ...set(JAW_BORDER, 0),
    ...set(NOSE_TIP, tip), ...set(NOSE_BASE, base), ...set(ulCore, ul),
  ]);
  const maxA = solve(maxBase(R.upperLip_per_maxillaAdvance, R.noseBase_per_maxillaAdvance, R.noseBase_per_maxillaAdvance * 0.4));
  const maxV = solve(maxBase(R.upperLipY_per_maxillaImpaction, R.noseBaseY_per_maxillaImpaction, R.noseBaseY_per_maxillaImpaction * 0.4));
  // 口唇の局所操作（前歯の移動・直接操作）
  const ul = solve(new Map([
    ...zone(upperZone, 0), ...set(NOSE_BASE.filter((i) => i !== 164), 0), ...set(llCore, 0),
    ...set(CHIN_CORE, 0), ...set(JAW_BORDER, 0), ...set(ulCore, 1),
  ]));
  const ll = solve(new Map([
    ...zone(upperZone, 0), ...set(ulCore, 0), ...set(CHIN_CORE, 0), ...set(JAW_BORDER, 0),
    ...set(llCore, 1),
  ]));

  // --- 顎角部・頬骨弓・鼻の局所変形（2026-10-21 追加。上の既存の場は変更しない） ---
  // 部位の核を 1、動かさない部位を 0 に固定し、その間を補間する。反対側は正中の 3mm 手前から 0。
  const { midX } = A;
  const yEyes = F[LM.eyeOuterR][1] + 2 * mm;               // 外眼角の 2mm 下より上を「目より上」とする
  const aboveEyes = (i) => F[i][1] < yEyes;
  const aboveNasion = (i) => F[i][1] < F[LM.nasion][1];
  const leftSide = (i) => F[i][0] > midX - 3 * mm;          // 患者の左半分（右側の操作で不動）
  const rightSide = (i) => F[i][0] < midX + 3 * mm;         // 患者の右半分（左側の操作で不動）
  const EYES = [...EYE_RING_R, ...EYE_RING_L];
  const ZYGO = [...ZYGO_R, ...ZYGO_L];
  const ALAR = [...ALAR_R, ...ALAR_L];
  // 顎角部: 上顔面（鼻下より上）・上下唇・オトガイ・反対側は不動
  const gonial = (core, otherSide) => solve(new Map([
    ...zone(upperZone, 0), ...set(ulCore, 0), ...set(llCore, 0), ...set(CHIN_CORE, 0),
    ...zone(otherSide, 0), ...set(core, 1),
  ]));
  const gonR = gonial(GONIAL_R, leftSide);
  const gonL = gonial(GONIAL_L, rightSide);
  // 頬骨弓: 目と目より上・鼻（鼻下部・鼻尖・鼻背）・上下唇・オトガイ・下顎下縁・反対側は不動
  const zygo = (core, otherSide) => solve(new Map([
    ...zone(aboveEyes, 0), ...set(EYES, 0), ...set(NOSE_BASE, 0), ...set(NOSE_TIP, 0), ...set(NOSE_DORSUM_CORE, 0),
    ...set(ulCore, 0), ...set(llCore, 0), ...set(CHIN_CORE, 0), ...set(JAW_BORDER, 0),
    ...zone(otherSide, 0), ...set(core, 1),
  ]));
  const zygR = zygo(ZYGO_R, leftSide);
  const zygL = zygo(ZYGO_L, rightSide);
  // 鼻尖: 鼻根と目・頬骨・上唇は不動。鼻下部（鼻柱・鼻翼基部・A点）は 0.3 で部分追従。
  //   下唇・オトガイ・下顎下縁も 0 に固定し、口角の外側を回って下顔面へ漏れないようにする
  const noseTip = solve(new Map([
    ...zone(aboveNasion, 0), ...zone(aboveEyes, 0), ...set(EYES, 0), ...set(ZYGO, 0), ...set(ulCore, 0),
    ...set(llCore, 0), ...set(CHIN_CORE, 0), ...set(JAW_BORDER, 0),
    ...set([LM.nasion], 0), ...set(NOSE_BASE, 0.3), ...set(NOSE_TIP_CORE, 1),
  ]));
  // 鼻背: 鼻根・目・頬骨・上唇・鼻下部・鼻翼・下顔面は不動。鼻尖は 0.4 で部分追従
  const noseDorsum = solve(new Map([
    ...zone(aboveNasion, 0), ...zone(aboveEyes, 0), ...set(EYES, 0), ...set([LM.nasion], 0), ...set(ZYGO, 0),
    ...set(ulCore, 0), ...set(llCore, 0), ...set(CHIN_CORE, 0), ...set(JAW_BORDER, 0),
    ...set(NOSE_BASE, 0), ...set(ALAR, 0), ...set(NOSE_TIP_CORE, 0.4), ...set(NOSE_DORSUM_CORE, 1),
  ]));
  // 鼻翼: 鼻根・鼻尖・鼻背・正中寄りの鼻下（鼻柱）・上唇・正中から ALAR_CHEEK_MM 以上外側の頬・反対側は不動
  const alar = (core, otherSide, farSide) => solve(new Map([
    ...zone(aboveNasion, 0), ...set([LM.nasion], 0), ...set(NOSE_TIP_CORE, 0), ...set(NOSE_DORSUM_CORE, 0),
    ...set(ALAR_MEDIAL, 0), ...set(ulCore, 0), ...zone(farSide, 0), ...zone(otherSide, 0), ...set(core, 1),
  ]));
  const alarR = alar(ALAR_R, leftSide, (i) => F[i][0] < midX - ALAR_CHEEK_MM * mm);
  const alarL = alar(ALAR_L, rightSide, (i) => F[i][0] > midX + ALAR_CHEEK_MM * mm);

  // 口唇の移動（前後・上下・前歯からの追従）は支持面ごとの場、形の変化（厚み・めくれ・口の幅）は上の ul・ll を使う
  return { mand, chin, chinBack, maxA, maxV, ul, ll, ...lipMoveFields(A), gonR, gonL, zygR, zygL, noseTip, noseDorsum, alarR, alarL };
}

// ---------------------------------------------------------------------------
// 剛体（＋拡大縮小）変換
// ---------------------------------------------------------------------------

/** 顔座標での回転行列（pitch→yaw→roll の順に適用: M = Rz·Ry·Rx） */
function rotF(pitch, yaw, roll) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  // Rx: 時計回り（＋）でオトガイが後下方へ  y' = y cos + z sin, z' = −y sin + z cos
  const Rx = [[1, 0, 0], [0, cp, sp], [0, -sp, cp]];
  // Ry: ＋で前方の点が患者の左（+x）へ
  const Ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]];
  // Rz: ＋で患者の左側（+x）が下がる
  const Rz = [[cr, -sr, 0], [sr, cr, 0], [0, 0, 1]];
  return mat3mul(Rz, mat3mul(Ry, Rx));
}
function mat3mul(A, B) {
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    C[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
  }
  return C;
}
const mat3vec = (M, v) => [
  M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
  M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
  M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
];

/**
 * 顔座標で定義した変換 q' = P + R·(Sp + D·(q − Sp) − P) + t を、S 座標の点に適用する関数群を作る。
 *   P: 回転中心、Sp: 拡大縮小の中心、D: 各軸の拡大率、R: 回転、t: 平行移動（mm）
 */
function makeXform(A, { pivot, scalePivot = null, pitch = 0, yaw = 0, roll = 0, scale = [1, 1, 1], t = [0, 0, 0] }) {
  const R = rotF(pitch, yaw, roll);
  const Sp = scalePivot || pivot;
  const tp = mul(t, A.mm);
  const applyF = (q) => {
    const s = [Sp[0] + scale[0] * (q[0] - Sp[0]), Sp[1] + scale[1] * (q[1] - Sp[1]), Sp[2] + scale[2] * (q[2] - Sp[2])];
    return add(add(pivot, mat3vec(R, sub(s, pivot))), tp);
  };
  const L = mat3mul(R, [[scale[0], 0, 0], [0, scale[1], 0], [0, 0, scale[2]]]);
  return {
    applyF,
    /** 顔座標の点 → 変位（顔座標） */
    deltaF: (q) => sub(applyF(q), q),
    /** 顔座標のベクトルに線形部分（回転・拡大）を掛ける */
    linearF: (v) => mat3vec(L, v),
    /** 顔座標のベクトルを回転だけさせる（mm 指定の量を拡大率で変えたくないとき） */
    rotateF: (v) => mat3vec(R, v),
  };
}

// ---------------------------------------------------------------------------
// 変位場の計算（つまみを動かすたびに実行。数ミリ秒）
// ---------------------------------------------------------------------------

/**
 * @returns {{
 *   d3: Float32Array,  // [dX,dY,dZ]*N  S 座標のピクセル単位（Y 下向き・Z 前方）
 *   d2: Float32Array,  // [dX,dY]*N     正貌2D表示用（赤唇の見え方の近似を含む）
 *   autoRotDeg: number // 自動回転の角度
 * }}
 */
export function computeField(A, P, R) {
  const { N, F, fields, pivotsF: pv } = A;
  const deg = Math.PI / 180;
  const d3 = new Float32Array(N * 3);

  // 上顎
  const Xmax = makeXform(A, {
    pivot: pv.incisor,
    pitch: P['max.pitch'] * deg, yaw: P['max.yaw'] * deg, roll: P['max.roll'] * deg,
    t: [P['max.lat'], P['max.v'], P['max.ap']],
  });
  // 下顎の自動回転: 上顎の大臼歯部の上下移動に合わせ、顆頭を中心に咬合が保たれる角度だけ回転
  let auto = 0;
  if (P['mand.auto']) {
    const m0 = pv.molar;
    const dm = Xmax.deltaF(m0);
    const L = m0[2] - pv.condyle[2];
    if (Math.abs(L) > 1) auto = Math.atan2(dm[1], L);
  }
  const ks = P['mand.scale'] / 100;
  const Xmand = makeXform(A, {
    pivot: pv.condyle,
    pitch: P['mand.pitch'] * deg + auto, yaw: P['mand.yaw'] * deg, roll: P['mand.roll'] * deg,
    scale: [ks, ks, ks],
    t: [P['mand.lat'], P['mand.v'], P['mand.ap']],
  });
  const kc = P['chin.scale'] / 100;
  const Xchin = makeXform(A, {
    pivot: pv.chinRot, scalePivot: pv.chinScale,
    pitch: P['chin.pitch'] * deg,
    scale: [kc * P['chin.width'] / 100, kc, kc],
    t: [P['chin.lat'], P['chin.v'], P['chin.ap']],
  });
  const mw = P.mouthW / 100;
  const tu = P['ul.thick'] / 100, tl = P['ll.thick'] / 100;
  // 口唇の前後移動（mm）。前歯からの追従を含む。上顎・下顎の骨の動きによる分は含めない（v9 と同じく口元の操作だけで連動）
  const dzU = P['ul.ap'] + R.upperLip_per_upperIncisorRetraction * P.u1;
  const dzL = P['ll.ap'] + R.lowerLip_per_lowerIncisorRetraction * P.l1;
  // 厚みの自動連動は上下方向だけ（唇の点の前後移動量＝臨床の反応比率を変えないため。v9 は前へ厚みの 35% も足していた）
  const cU = lipThicknessCoupling(dzU), cL = lipThicknessCoupling(dzL);
  // 形の変化（厚み・めくれ・口の幅）は唇の核の場 ul/ll、移動は支持面の場 ulMove/llMove（2026-10-27 に分けた。
  // 以前は 1 つの変換で両方を ul/ll に掛けていた。移動の量は唇の点 Ls・Li では従来と同じ）
  const Xul = makeXform(A, { pivot: pv.ul, pitch: P['ul.evert'] * deg, scale: [mw, tu * (1 + cU), tu] });
  const Xll = makeXform(A, { pivot: pv.ll, pitch: -P['ll.evert'] * deg, scale: [mw, tl * (1 + cL), tl] });
  const tUl = Xmax.linearF(mul([0, P['ul.v'], dzU], A.mm));
  const tLl = Xmand.linearF(mul([0, P['ll.v'], dzL], A.mm));

  // 顎角部・頬骨弓・鼻の局所変形（mm 指定 → px）。場の値 w にこの変位を掛けて加える。
  // 顎角部は下顎の回転（自動回転を含む）に向きだけ合わせる（rotateF。下顎の「大きさ」で mm 指定が
  // 拡大縮小されないようにする）。頬骨弓と鼻は頭蓋側として変換しない。
  // 鼻は上顎の剛体変換にも乗せない（上顎の前後・上下による鼻の変化は従来どおり maxA/maxV の場で表す）。
  const mmv = (v) => mul(v, A.mm);
  const localShapes = [
    [fields.gonR, Xmand.rotateF(mmv([-P['gonial.r'], P['gonial.v'], P['gonial.ap']]))],
    [fields.gonL, Xmand.rotateF(mmv([P['gonial.l'], P['gonial.v'], P['gonial.ap']]))],
    // 頬骨弓のつまみは骨片の移動量（mm）。軟組織は比率 zygoma_per_boneMove（既定 0.60）で追従する
    [fields.zygR, mmv(mul([-P['zygo.r'], P['zygo.v'], P['zygo.ap']], R.zygoma_per_boneMove))],
    [fields.zygL, mmv(mul([P['zygo.l'], P['zygo.v'], P['zygo.ap']], R.zygoma_per_boneMove))],
    [fields.noseTip, mmv([0, P['nose.tipV'], P['nose.tip']])],
    [fields.noseDorsum, mmv([0, 0, P['nose.dorsum']])],
    [fields.alarR, mmv([-P['nose.alar'] / 2, 0, 0])],    // 幅は両側の合計なので片側は半分
    [fields.alarL, mmv([P['nose.alar'] / 2, 0, 0])],
  ].filter(([w, d]) => w && (d[0] !== 0 || d[1] !== 0 || d[2] !== 0));   // 初期値（0）の部位は計算しない

  const dF = new Array(N);
  for (let i = 0; i < N; i++) {
    const q = F[i];
    let dx = 0, dy = 0, dz = 0;
    // 上顎（前後・左右と上下で追従率が異なる）
    const wA = fields.maxA[i], wV = fields.maxV[i];
    if (wA > 1e-4 || wV > 1e-4) {
      const m = Xmax.deltaF(q);
      dx += wA * m[0]; dy += wV * m[1]; dz += wA * m[2];
    }
    // 下顎
    const wM = fields.mand[i];
    if (wM > 1e-4) {
      const m = Xmand.deltaF(q);
      dx += wM * m[0]; dy += wM * m[1]; dz += wM * m[2];
    }
    // オトガイ骨片（下顎とともに動いた後の相対移動）
    // 前後の成分は、骨片がその点で後ろへ動くとき（m[2] < 0）だけ後退の場（chinBack）を使う（2026-12-05、A13）
    const wC = fields.chin[i], wB = (fields.chinBack ?? fields.chin)[i];
    if (wC > 1e-4 || wB > 1e-4) {
      const m = Xmand.linearF(Xchin.deltaF(q));
      dx += wC * m[0]; dy += wC * m[1]; dz += (m[2] < 0 ? wB : wC) * m[2];
    }
    // 上唇（上顎とともに）: 形の変化は唇の核の場、移動は支持面の場
    const wU = fields.ul[i], mU = fields.ulMove[i];
    if (wU > 1e-4) {
      const m = Xmax.linearF(Xul.deltaF(q));
      dx += wU * m[0]; dy += wU * m[1]; dz += wU * m[2];
    }
    if (mU > 1e-4) { dx += mU * tUl[0]; dy += mU * tUl[1]; dz += mU * tUl[2]; }
    // 下唇（下顎とともに）
    const wL = fields.ll[i], mL = fields.llMove[i];
    if (wL > 1e-4) {
      const m = Xmand.linearF(Xll.deltaF(q));
      dx += wL * m[0]; dy += wL * m[1]; dz += wL * m[2];
    }
    if (mL > 1e-4) { dx += mL * tLl[0]; dy += mL * tLl[1]; dz += mL * tLl[2]; }
    // 顎角部・頬骨弓・鼻（既存の変位に独立して加える形状変化）
    for (const [w, d] of localShapes) {
      const k = w[i];
      if (k > 1e-4) { dx += k * d[0]; dy += k * d[1]; dz += k * d[2]; }
    }
    dF[i] = [dx, dy, dz];
    const s = A.vecFromF(dF[i]);
    d3[i * 3] = s[0]; d3[i * 3 + 1] = s[1]; d3[i * 3 + 2] = s[2];
  }

  // 正貌2D用：前後の変化は正面写真では見えないため、口唇の後退を赤唇の見え方の減少で近似する
  const d2 = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) { d2[i * 2] = d3[i * 3]; d2[i * 2 + 1] = d3[i * 3 + 1]; }
  const thin = R.lipThinning_per_retraction;
  const mouthY = (F[LM.stomionU][1] + F[LM.stomionL][1]) / 2;
  const addThin = (core, lmRef, coupling) => {
    const dzMm = dF[lmRef][2] / A.mm;
    let frac = Math.max(-0.35, Math.min(0.35, (-dzMm * thin) / 8));
    // 3D の厚みの自動連動（coupling、薄く＝負）がすでに同じ向きに効いている分は二重に掛けない
    if (frac * coupling < 0) frac = Math.sign(frac) * Math.max(0, Math.abs(frac) - Math.abs(coupling));
    if (Math.abs(frac) < 1e-4) return;
    for (const i of core) {
      const s = A.vecFromF([0, (F[i][1] - mouthY) * -frac, 0]);
      d2[i * 2] += s[0]; d2[i * 2 + 1] += s[1];
    }
  };
  addThin(A.ulCore, LM.labraleSup, cU);
  addThin(A.llCore, LM.labraleInf, cL);

  return { d3, d2, dF, autoRotDeg: auto / deg };
}

// ---------------------------------------------------------------------------
// 臨床的な計測（治療前後の比較表示用）
// ---------------------------------------------------------------------------

/**
 * @param {object} A anatomy
 * @param {Array<number[]>} dF computeField の顔座標変位
 * @returns 変化量（mm）と E ライン・顔面凸度の前後比較
 */
export function measure(A, dF) {
  const mm = A.mm;
  const before = (i) => A.F[i];
  const after = (i) => add(A.F[i], dF[i]);
  const pick = (ids, get) => ids.reduce((best, i) => (get(i)[2] > get(best)[2] ? i : best), ids[0]);

  // E ライン（鼻尖–軟組織ポゴニオン）からの距離。＋は前方（突出）、−は後方
  const eline = (get) => {
    const pn = get(pick([1, 4, 19], get));
    const pg = get(pick([200, 199, 175], get));
    const uy = pg[1] - pn[1], uz = pg[2] - pn[2];
    const l = Math.hypot(uy, uz) || 1;
    const ny = -uz / l, nz = uy / l; // 前方向きの法線
    const dist = (p) => ((p[1] - pn[1]) * ny + (p[2] - pn[2]) * nz) / mm;
    return {
      upper: dist(get(pick([0, 11, 12, 13], get))),
      lower: dist(get(pick([14, 15, 16, 17], get))),
    };
  };
  // 顔面凸度 G–Sn–Pog'（180° − 角度。＋が凸顔）
  const convexity = get => signedFacialConvexity(get(LM.glabella), get(LM.subnasale), get(pick([200, 199, 175], get)));
  const chg = (i) => ({ ap: dF[i][2] / mm, v: dF[i][1] / mm, lat: dF[i][0] / mm });
  return {
    change: {
      upperLip: chg(LM.labraleSup), lowerLip: chg(LM.labraleInf),
      pogonion: chg(LM.pogonion), menton: chg(LM.menton), subnasale: chg(LM.subnasale),
    },
    eline: { before: eline(before), after: eline(after) },
    convexity: { before: convexity(before), after: convexity(after) },
  };
}

/** 初期値から変わっているパラメータの一覧（比較画像の注記用） */
export function describeParams(P) {
  const rows = [];
  for (const g of PARAM_GROUPS) {
    for (const d of g.params) {
      if (d.type === 'toggle') continue;
      const v = P[d.id];
      if (Math.abs(v - d.def) < 1e-6) continue;
      const shown = d.unit === '%' ? `${v}%` : `${v > 0 ? '+' : ''}${v}${d.unit}`;
      rows.push(`${g.label}・${d.label} ${shown}`);
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 隣接リスト
// ---------------------------------------------------------------------------
export function buildAdjacency(triangles, vertexCount) {
  const adj = Array.from({ length: vertexCount }, () => new Set());
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i], b = triangles[i + 1], c = triangles[i + 2];
    adj[a].add(b).add(c);
    adj[b].add(a).add(c);
    adj[c].add(a).add(b);
  }
  return adj.map((s) => Array.from(s));
}
