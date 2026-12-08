/**
 * sw.js — PWA 用サービスワーカー
 * アプリ本体・ライブラリ・顔認識モデルをインストール時にまとめてキャッシュし、
 * 2回目以降はオフラインでも起動できるようにする。
 * ファイルを更新したら CACHE_VERSION を上げること（古いキャッシュは自動削除）。
 */
const CACHE_VERSION = 'ozaki-sim-v33';

const PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/app.js',
  './js/calibration.js',
  './js/calibration-ui.js',
  './js/studio-data.js',
  './js/scan-ply.js',
  './js/capture-ui.js',
  './js/clinical-ui.js',
  './js/clinic-core-link.js',
  './js/zip.js',
  './js/backup.js',
  './js/backup-ui.js',
  './js/backup-crypto.js',
  './js/storage-guard.js',
  './js/vault-handoff.js',
  './js/scan-fit.js',
  './js/multiview.js',
  './js/side-texture.js',
  './js/auto-capture.js',
  './js/lip-closure.js',
  './js/analysis.js',
  './js/analysis-ui.js',
  './js/analysis-charts.js',
  './js/exports.js',
  './js/guide.js',
  './js/explanation.js',
  './js/boot.js',
  './js/face-engine.js',
  './js/simulation.js',
  './js/warp.js',
  './js/viewer3d.js',
  './js/photo-context.js',
  './js/photo-resize.js',
  './js/mouth.js',
  './js/cases.js',
  './vendor/three.module.min.js',
  './vendor/delaunator.esm.js',
  './vendor/mediapipe/vision_bundle.mjs',
  './vendor/mediapipe/wasm/vision_wasm_internal.js',
  './vendor/mediapipe/wasm/vision_wasm_internal.wasm',
  './vendor/mediapipe/wasm/vision_wasm_nosimd_internal.js',
  './vendor/mediapipe/wasm/vision_wasm_nosimd_internal.wasm',
  './vendor/models/face_landmarker.task',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

const APP_PATHS = new Set(PRECACHE.map((p) => new URL(p, self.location.href).pathname));
const HTML_PATHS = new Set(['./', './index.html'].map((p) => new URL(p, self.location.href).pathname));

// 認証画面をアプリとして保存しない。HTMLの正規URLへの転送だけを受け入れる。
async function cacheResponse(response, path) {
  if (!response.ok || response.type === 'opaque') throw new Error('アプリを取得できません');
  const end = new URL(response.url);
  if (end.origin !== self.location.origin || (response.redirected && !(HTML_PATHS.has(path) && HTML_PATHS.has(end.pathname)))) throw new Error('アプリ以外へ転送されました');
  const type = response.headers.get('content-type') || '';
  let body = response.body;
  if (HTML_PATHS.has(path)) {
    body = await response.text();
    if (!type.includes('text/html') || !body.includes('<meta name="ozaki-app" content="facial-simulator">')) throw new Error('起動ページを確認できません');
  } else if (type.includes('text/html') || (/\.(m?js)$/.test(path) && !/(java|ecma)script/.test(type))) {
    throw new Error('アプリのファイル形式が違います');
  }
  // 転送後のResponseを直接キャッシュすると、アイコンからのnavigateで拒否される。
  const headers = new Headers(response.headers);
  headers.delete('content-encoding'); headers.delete('content-length');
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

const INSTALL_CACHE = `${CACHE_VERSION}-install`;
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // 検証済みファイルを更新専用キャッシュへ保存し、全件がそろった場合だけ有効化。
    // 大きなWASMの本文も逐次消費し、未読ストリームで接続枠が埋まることを防ぐ。
    const cache = await caches.open(INSTALL_CACHE);
    const results = await Promise.allSettled(PRECACHE.map(async (p) => {
      const url = new URL(p, self.location.href);
      const res = await fetch(url, { credentials: 'same-origin', cache: 'reload' });
      await cache.put(url.href, await cacheResponse(res, url.pathname));
    }));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) { await caches.delete(INSTALL_CACHE); throw failed.reason; }
    // 利用中の画面を引き取らない。前の版のタブが閉じた後に有効になる。
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const staged = await caches.open(INSTALL_CACHE), cache = await caches.open(CACHE_VERSION);
    for (const request of await staged.keys()) await cache.put(request, await staged.match(request));
    // 新しい一式が使える状態になってから前のキャッシュを片付ける。
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('ozaki-sim-') && k !== CACHE_VERSION).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

// アプリ同梱ファイルだけをキャッシュする。公開先の認証ページや他のシステムは対象外。
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !APP_PATHS.has(url.pathname)) return;
  if (url.searchParams.has('sim-recover')) return;

  event.respondWith(
    caches.open(CACHE_VERSION).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      return fetch(req).then(async (res) => {
        try { await cache.put(req, await cacheResponse(res.clone(), url.pathname)); } catch { /* 認証・エラー画面は保存しない */ }
        return res;
      }).catch(() => {
        // オフラインでナビゲーションした場合はアプリ本体を返す
        if (req.mode === 'navigate') return cache.match('./index.html');
        return Response.error();
      });
    })
  );
});
