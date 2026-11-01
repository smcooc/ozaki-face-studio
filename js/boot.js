// アプリのモジュールを取得できない場合にも、起動案内と復旧操作を使えるようにする。
(() => {
  const overlay = document.getElementById('loading-overlay');
  const recovery = document.getElementById('startup-recovery');
  const status = document.getElementById('offline-status');
  const root = new URL('./', document.baseURI);
  let ready = false;
  const show = (message, failed = false) => {
    if (ready) return;
    document.getElementById('loading-text').textContent = message;
    recovery.hidden = false;
    if (failed) overlay.classList.add('is-error');
  };
  const timer = setTimeout(() => show('起動に時間がかかっています。初回は約24MBの読み込みが必要です。'), 20000);
  window.__SIM_BOOT = {
    ready() { ready = true; clearTimeout(timer); },
    fail(message) { clearTimeout(timer); show(message, true); },
  };
  window.addEventListener('error', (event) => {
    if (event.target?.tagName === 'SCRIPT' || event.message) {
      window.__SIM_BOOT.fail('アプリの読み込みに失敗しました。通信・ログイン状態を確認してください。');
    }
  }, true);
  window.addEventListener('unhandledrejection', () => {
    window.__SIM_BOOT.fail('アプリを起動できませんでした。再読み込み、または読み込みの修復をお試しください。');
  });

  document.getElementById('btn-repair-startup').addEventListener('click', async (event) => {
    event.target.disabled = true;
    show('アプリの読み込みを修復しています…');
    try {
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.filter((r) => r.scope === root.href).map((r) => r.unregister()));
      }
      if ('caches' in window) {
        const names = await caches.keys();
        await Promise.all(names.filter((name) => name.startsWith('ozaki-sim-')).map((name) => caches.delete(name)));
      }
      // IndexedDB・localStorage・Cookieには触れない。残存ワーカーも通過する専用URLへ移動。
      location.replace(new URL('?sim-recover=1', root).href);
    } catch {
      show('修復を完了できませんでした。「ブラウザで開く」からログインを確認してください。', true);
      event.target.disabled = false;
    }
  });

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register(new URL('sw.js', root), { updateViaCache: 'none' })
      .then(async () => {
        await navigator.serviceWorker.ready;
        status.textContent = 'この画面のオフライン準備ができました。ホーム画面のアイコンから初めて開くときは、通信とログインを確認してください。';
      }).catch(() => {
        status.textContent = 'オフライン準備が完了していません。通信とログインを確認し、再読み込みしてください。';
      });
  }
})();
