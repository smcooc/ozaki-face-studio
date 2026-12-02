/**
 * storage-guard.js — 端末の中の症例を守る（2026-11-15、担当 Claude、版 2026-11-15.1）。
 *
 * 症例は端末のブラウザの中（IndexedDB）にだけある（自動同期・外部送信はしない方針）。ブラウザは、空き容量が少ないときや、
 * iPhone・iPad の Safari のページのまましばらく開かないときに、その保存を消すことがある。そこで次の 3 つを行う。
 *  ① 症例が 1 件以上あれば、ブラウザに「この保存を消さないで」と頼む（navigator.storage.persist。許可するかはブラウザが決める）。
 *  ② 最後の暗号化した全症例バックアップの日時・件数・暗号化の有無・収録した症例のキーを端末に覚え、
 *     今の台帳にあって収録されていない症例を知らせる。前の日までに保存した症例が入っていなければ強めに知らせる（院長の決まり：撮影した日ごとに取る）。
 *     自動でバックアップを取ったり、どこかへ送ったりはしない。
 *  ③ iPhone・iPad の Safari などのページのまま（ホーム画面のアプリでない）なら、ホーム画面に追加するよう知らせる。
 *     ホーム画面のアプリとページは保存場所が別なので、移し方（バックアップ → 復元）も書く。Artifact（チャットの中）では出さない。
 * 判定の部品（backupReminder・needsHomeScreen など）は DOM を使わない関数にして、単体検査で確かめる。
 *
 * 使い方（app.js）:
 *   const guard = createStorageGuard({ embedded: IS_EMBEDDED, refreshCases: refreshCaseList });
 *   guard.refresh(全症例の一覧)   … 台帳を描き直すたびに（絞り込み前の一覧を渡す）
 *   guard.recordBackup({ count, encrypted, keys })   … 全症例のすべての保存を確認したとき
 */
import { duplicateKey, legacyCaseUid } from './backup.js';

export const LAST_BACKUP_KEY = 'ozaki-sim-last-backup';
/**
 * バックアップに入っていない症例のうち、いちばん古い保存がこの日数以上前なら強めに知らせる。
 * 2026-11-29 の院長の決まり（本番開始）：「撮影した日ごとに、TeraStation と Dropbox の両方へ」。そこで 1（前の日までに保存した症例が
 * まだ入っていなければ強め）にした。以前は 14（最後のバックアップから 2 週間）。
 */
export const REMIND_DAYS = 1;
const PLAIN_EXPORT_KEY = 'ozaki-sim-last-plain-export';
const DAY = 86400000;
const finite = Number.isFinite;

function storageOf(storage) {
  if (storage !== undefined) return storage;
  try { return globalThis.localStorage ?? null; } catch { return null; }   // サンドボックスの画面では参照だけで例外になることがある
}

/** 日次の記録を読む。旧版の平文記録は判定時に除き、暗号化記録の日時異常は画面に知らせる。 */
export function readLastBackup(storage) {
  const s = storageOf(storage);
  if (!s) return null;
  try {
    const v = JSON.parse(s.getItem(LAST_BACKUP_KEY) || 'null');
    if (!v) return null;
    if (!finite(v.at) || v.at <= 0) return v.encrypted === true ? { encrypted: true, at: null } : null;
    return backupRecord(v);
  } catch { return null; }
}

function backupRecord({ at, count, encrypted, keys }) {
  const value = { at: Math.round(at), count: finite(count) && count > 0 ? Math.round(count) : 0, encrypted: encrypted === true };
  // 旧版の重複照合用の legacy|ラベル|日時 は保存しない。収録した症例IDのキーだけを一度ずつ持つ。
  if (Array.isArray(keys)) value.keys = [...new Set(keys.filter(k => typeof k === 'string' && /^(uid|save)\|/.test(k)))];
  return value;
}

function writeBackupRecord({ at = Date.now(), count = 0, encrypted = false, keys } = {}, storage) {
  if (!finite(at) || at <= 0) return { record: null };
  const value = backupRecord({ at, count, encrypted, keys });
  const s = storageOf(storage);
  const key = value.encrypted ? LAST_BACKUP_KEY : PLAIN_EXPORT_KEY;
  if (!s) return { record: value, fallback: { stored: null } };
  try { s.setItem(key, JSON.stringify(value)); }
  catch {
    const compact = JSON.stringify(backupRecord({ at, count, encrypted }));
    let stored = null;
    try { stored = s.getItem(key); } catch { /* 保存先を読み出せない場合 */ }
    try { s.setItem(key, compact); stored = compact; } catch { /* この画面の間は全キーを保持する */ }
    return { record: value, fallback: { stored } };
  }
  return { record: value };
}

/** 全症例の保存確認を覚える。容量不足なら日時・件数だけを残し、次に開いたときは全件を未確認とする。 */
export function recordBackup(info, storage) {
  return writeBackupRecord(info, storage).record;
}

/** 端末の暦の日付で何日前か（0＝今日）。時計が戻っていても負にしない。 */
export function daysBetween(from, to) {
  const start = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  return Math.max(0, Math.round((start(to) - start(from)) / DAY));
}
export const dateText = (ms) => { const d = new Date(ms); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`; };
const agoText = (days) => (days === 0 ? '今日' : days === 1 ? '昨日' : `${days}日前`);

/**
 * 台帳に出す、バックアップの知らせ。
 * cases は台帳の全症例。last は readLastBackup の値。旧形式には収録の内訳がない。
 * level: 'empty'（症例なし。出さない）・'never'（この端末で一度も取っていない）・'ok'（そのあとの保存なし）・
 *        'pending'（入っていない症例があり、どれも remindDays 日以内に保存）・'stale'（入っていない症例のいちばん古い保存が remindDays 日以上前。
 *        保存日時の読めない症例は古い側に数える）。days は最後のバックアップからの日数。
 */
export function backupReminder({ cases = [], last = null, now = Date.now(), remindDays = REMIND_DAYS } = {}) {
  const list = Array.isArray(cases) ? cases : [];
  if (!list.length) return { level: 'empty', unsaved: 0, days: null, text: '' };
  // 旧版は平文 ZIP の履歴も同じ場所に書いていた。暗号化を確認できる記録だけを使う。
  if (last?.encrypted !== true) last = null;
  const validTime = (ms) => finite(ms) && ms > 0 && ms <= now && finite(new Date(ms).getTime());
  const included = new Set(last?.keys);
  let unsaved = 0, oldest = Infinity, invalid = !!last && !validTime(last.at);
  for (const c of list) {
    if (!validTime(c?.savedAt)) invalid = true;
    if (included.size && included.has(duplicateKey({
      clinical: { caseUid: c?.clinical?.caseUid || legacyCaseUid(c) }, savedAt: c?.savedAt, saveUid: c?.saveUid,
    }))) continue;
    unsaved++;
    if (c?.savedAt < oldest) oldest = c.savedAt;
  }
  if (invalid) return { level: 'stale', unsaved, days: null,
    text: '保存日時を確認してください。症例またはバックアップに、未来の日時や読み取れない日時があります。端末の時計と台帳を確認してください。' };
  if (!last) {
    return { level: 'never', unsaved, days: null,
      text: `この端末では、暗号化した全症例のバックアップの保存をまだ確認していません（症例 ${list.length}件）。端末の故障・紛失や、ブラウザの保存が消えたときに備えて、暗号化したバックアップを取ってください。` };
  }
  const days = daysBetween(last.at, now), when = `${dateText(last.at)}・${agoText(days)}`;
  if (!Array.isArray(last.keys)) {
    return { level: days >= remindDays || daysBetween(oldest, now) >= remindDays ? 'stale' : 'pending', unsaved, days,
      text: `最後のバックアップ：${when}（${last.count}件・暗号化）。収録の内訳がなく、現在の ${list.length}件は未確認です。全症例のバックアップを取ってください。` };
  }
  if (!unsaved) {
    return { level: 'ok', unsaved, days,
      text: `最後のバックアップ：${when}（${last.count}件・暗号化）。現在の台帳の全症例が含まれています。` };
  }
  if (daysBetween(oldest, now) >= remindDays) {
    const since = remindDays === 1 ? '前の日までに保存した症例がまだ入っていません' : `${remindDays}日以上前に保存した症例がまだ入っていません`;
    return { level: 'stale', unsaved, days,
      text: `最後のバックアップ（${when}）に含まれていない症例が ${unsaved}件あります。${since}。今日のうちにバックアップを取ってください。` };
  }
  return { level: 'pending', unsaved, days,
    text: `最後のバックアップ（${when}）に含まれていない症例が ${unsaved}件あります。保存した日のうちに、バックアップを取ってください。` };
}

/** iPhone・iPad（iPadOS 13 以降の Safari は Mac と名乗るので、タッチ点の数で見分ける）。 */
export function isAppleMobile({ userAgent = '', maxTouchPoints = 0 } = {}) {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true;
  return /Macintosh/i.test(userAgent) && maxTouchPoints > 1;
}
/** ホーム画面のアイコンから開いたアプリか（iOS の navigator.standalone、ほかは display-mode）。 */
export const isHomeScreenApp = ({ standalone = false, displayMode = false } = {}) => standalone === true || displayMode === true;
/** ホーム画面に追加するよう知らせるか。チャットの中（Artifact）はホーム画面に追加できないので出さない。 */
export const needsHomeScreen = (env = {}) => !env.embedded && isAppleMobile(env) && !isHomeScreenApp(env);

export function currentEnv(embedded = false) {
  const nav = globalThis.navigator || {};
  let displayMode = false;
  try { displayMode = ['standalone', 'fullscreen', 'minimal-ui'].some((m) => globalThis.matchMedia?.(`(display-mode: ${m})`)?.matches); } catch { displayMode = false; }
  return { embedded: !!embedded, userAgent: String(nav.userAgent || ''), maxTouchPoints: Number(nav.maxTouchPoints) || 0, standalone: nav.standalone === true, displayMode };
}

/** ブラウザに「この保存を消さないで」と頼む。'already' | 'granted' | 'denied' | 'unsupported' */
export async function requestPersistence(manager = globalThis.navigator?.storage) {
  if (!manager || typeof manager.persist !== 'function') return 'unsupported';
  try {
    if (typeof manager.persisted === 'function' && await manager.persisted()) return 'already';
    return (await manager.persist()) ? 'granted' : 'denied';
  } catch { return 'unsupported'; }
}
export function persistenceText(result) {
  if (result === 'already' || result === 'granted') return 'この端末のブラウザに、保存を消さないよう頼み、許可されています（空き容量が少なくなっても消されにくくなります）。';
  if (result === 'denied') return '保存を消さないようにする許可は、まだブラウザから出ていません（使い方に応じてブラウザが決めます。ホーム画面に追加すると出やすくなります）。定期的にバックアップを取ってください。';
  return 'このブラウザは「保存を消さない」設定に対応していません。定期的にバックアップを取ってください。';
}

const sizeText = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)}GB` : `${Math.max(0.1, bytes / 1048576).toFixed(1)}MB`);
/** 使っている量の目安。estimate が無い・数でないときは ''。 */
export function usageText(estimate) {
  if (!estimate || !finite(estimate.usage) || estimate.usage < 0) return '';
  const quota = finite(estimate.quota) && estimate.quota > 0 ? `（ブラウザが認める上限の目安 ${sizeText(estimate.quota)}）` : '';
  return `この端末でアプリが使っている量：約 ${sizeText(estimate.usage)}${quota}。アプリ本体の分も含みます。`;
}

export function createStorageGuard({ embedded = false, refreshCases, storage, manager = globalThis.navigator?.storage, env = currentEnv(embedded), now = () => Date.now() } = {}) {
  const card = document.getElementById('cases-card');
  if (!card) throw new Error('症例台帳が見つかりません。');
  const box = document.createElement('div');
  box.className = 'storage-guard'; box.id = 'storage-guard';
  box.innerHTML = `<p id="backup-reminder" class="storage-line" role="status" aria-live="polite" hidden></p>
    <div class="btn-row"><button type="button" id="btn-go-backup" class="btn btn-sm" hidden>バックアップへ</button></div>
    <p id="storage-persist" class="hint" hidden></p>
    <p id="storage-usage" class="hint" hidden></p>`;
  const anchor = card.querySelector(':scope > p.hint');
  if (anchor) anchor.after(box); else card.prepend(box);
  const $ = (id) => box.querySelector(`#${id}`);
  $('btn-go-backup').addEventListener('click', () => {
    document.querySelector('.backup-tools')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    if (document.getElementById('backup-encrypt')?.checked) document.getElementById('backup-pass')?.focus({ preventScroll: true });
  });

  let notice = null;
  if (needsHomeScreen(env)) {
    notice = document.createElement('section');
    notice.className = 'card home-screen-notice'; notice.id = 'home-screen-notice';
    notice.innerHTML = `<h2>ホーム画面に追加して使ってください</h2>
      <p>いまは Safari などのページで開いています。このまま使うと、しばらく開かない間に、保存した症例が消えることがあります。</p>
      <p><strong>共有ボタン →「ホーム画面に追加」→「追加」</strong>のあと、ホーム画面のアイコンから開いてください。</p>
      <p class="hint">ホーム画面のアプリと、このページは保存場所が別です。このページで保存した症例は、症例台帳の「全症例をバックアップ」で保存し、アイコンから開いたアプリの「バックアップから復元」で移せます。</p>
      <div class="btn-row"><button type="button" class="btn btn-sm btn-ghost" id="btn-home-screen-later">今は閉じる</button></div>`;
    (document.querySelector('.home-main') || document.body).prepend(notice);
    notice.querySelector('#btn-home-screen-later').addEventListener('click', () => { notice.hidden = true; });
  }

  let memory = null, lastCases = [], persisting = null;
  function lastBackup() {
    // 容量不足でもこの画面で確認した内訳は使える。台帳を読み終えた時点で、別タブによる更新・削除を優先する。
    if (memory) {
      let stored = null;
      try { stored = storageOf(storage)?.getItem(LAST_BACKUP_KEY) ?? null; } catch { /* 保存先を読み出せない場合 */ }
      if (stored === memory.stored) return memory.record;
      memory = null;
    }
    return readLastBackup(storage);
  }
  /** 症例が 1 件以上になったら、この画面を開いている間に 1 回だけ頼む。 */
  function ensurePersistence() {
    persisting ||= requestPersistence(manager).then((result) => {
      $('storage-persist').textContent = persistenceText(result); $('storage-persist').hidden = false;
      $('storage-persist').dataset.result = result;
      return result;
    });
    return persisting;
  }
  async function showUsage() {
    let text = '';
    try { if (typeof manager?.estimate === 'function') text = usageText(await manager.estimate()); } catch { text = ''; }
    $('storage-usage').textContent = text; $('storage-usage').hidden = !text;
  }
  function showReminder() {
    const r = backupReminder({ cases: lastCases, last: lastBackup(), now: now() });
    const line = $('backup-reminder');
    line.textContent = r.text; line.dataset.level = r.level; line.hidden = r.level === 'empty';
    $('btn-go-backup').hidden = !['never', 'pending', 'stale'].includes(r.level);
    return r;
  }
  let midnightTimer;
  function scheduleMidnight() {
    clearTimeout(midnightTimer);
    const current = now(), next = new Date(current);
    next.setHours(24, 0, 0, 0);
    midnightTimer = setTimeout(() => { showReminder(); scheduleMidnight(); }, Math.max(1, next.getTime() - current));
  }
  function onReturn() {
    if (document.hidden) return;
    scheduleMidnight();
    $('backup-reminder').hidden = true;
    refreshCases();   // 台帳の索引を読み直した後、refresh が最新の一覧と保存記録で表示する
  }
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('focus', onReturn);
  scheduleMidnight();
  async function refresh(cases = lastCases) {
    lastCases = Array.isArray(cases) ? cases : [];
    const r = showReminder();
    if (lastCases.length) await ensurePersistence();
    await showUsage();
    return r;
  }
  function recordBackupDone(info = {}) {
    const { record, fallback } = writeBackupRecord({ ...info, at: info.at ?? now() }, storage);
    if (record?.encrypted) memory = fallback ? { record, stored: fallback.stored } : null;
    return refresh();
  }
  return { refresh, recordBackup: recordBackupDone, ensurePersistence, homeScreenNotice: notice };
}
