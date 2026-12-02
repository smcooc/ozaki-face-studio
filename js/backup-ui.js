/**
 * backup-ui.js — 症例台帳（#cases-card）の末尾に「全症例をバックアップ（写真込み）」「バックアップから復元」
 * 「保管庫へ渡す写真（ZIP）」を付ける。index.html は変えず、ここで要素を作る。
 *
 * 使い方（app.js から 1 行）: createBackupUI({ listCases, getCase, saveFile, refreshCases })
 *   listCases / getCase … cases.js。保存結果は 'saved'（完了）・'started'（開始のみ）・'declined'・'unavailable'。
 *   refreshCases … 復元後に台帳を描き直す（app.js の refreshCaseList）。
 *   saveCase … 省略可。渡すなら savedAt を保って保存する関数（cases.js の saveCase は現在時刻で上書きするため既定では使わない）。
 *   partBytes … 省略可。1 個の ZIP の目安上限（既定 1.5GB）。検査では .backup-tools の data-part-bytes でも小さくできる。
 * 戻り値: { vaultHandoffButton(record), refresh(), backup(), restore(files), handoff(record) }
 *   vaultHandoffButton(record) は台帳の各行に付けるボタン（行への追加は app.js 側）。
 *   refresh() は保管庫の症例選択を台帳から作り直す。何度呼んでもよい（実行中の呼び出しはまとめ、内容が同じなら DOM を変えない）。
 *   台帳の保存・削除のあと（app.js の refreshCaseList の最後）に呼ぶ想定。
 * 台帳が大きいときは part1・part2… の複数の ZIP に分けて 1 つずつ保存する。保存できなかった part は、表示されるボタンで保存し直せる。
 * 2026-11-14: パスワードで暗号化して保存できる（backup-crypto.js、既定でオン。拡張子 .ozbk）。院長の指示「バックアップは
 * Dropbox へ暗号化して取る」のため。復元は暗号化したファイルを自動で見分け、パスワード欄の値で復号してから従来どおり戻す。
 * パスワード欄は type="text"＋文字を隠す CSS にしている（iPad の Safari で、パスワード欄に触れるとブラウザが落ちる事例が
 * 院長の端末であったため、パスワードの自動入力の仕組みを呼ばない）。パスワードは端末に保存せず、使い終わったら欄を空にする。
 * 2026-11-15: 「バックアップする症例」で 1 件だけを選んで書き出せる（例：iPhone で撮って iPad で説明する。中身は全症例の
 * バックアップと同じ形式なので、移した先の「バックアップから復元」で戻る）。全症例をすべて保存し終えたときだけ
 * onBackup({ count, encrypted, keys }) を呼ぶ（1 件だけのときは呼ばない）。
 */
import { PART_BYTES, createBackup, estimateBackup, restoreBackup, saveRestoredCase } from './backup.js';
import { encryptBackup, decryptBackup, needsDecryption, passwordProblem, ENCRYPTED_EXT, MIN_PASSWORD } from './backup-crypto.js';
import { createVaultHandoff, vaultHandoffFileName } from './vault-handoff.js';

function stamp() {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  const id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => n.toString(16).padStart(2, '0')).join('');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}-${id}`;
}
const TRANSFER_HINT = '別の端末へ移すときは、保存した ZIP を AirDrop・USB メモリ・院内で許可された経路で運び、移した先で「バックアップから復元」を使ってください。クラウド同期や外部送信は行いません。暗号化していない ZIP は Dropbox・OneDrive・デスクトップに置かないでください。';
const ENCRYPTED_HINT = `暗号化したファイル（${ENCRYPTED_EXT}）は Dropbox・iCloud Drive・AirDrop などで運べます。移した先で同じパスワードを入れてから「バックアップから復元」を使ってください。アプリが自動でクラウドへ送ることはありません。`;
const MASKED = 'type="text" class="masked-input" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"';
const USER_ERRORS = new Set(['no-password', 'wrong-password', 'corrupted']);
const PLAIN_WARNING = '暗号化しない ZIP は「このiPhone内」「このiPad内」など端末内に保存してください。iCloud Drive・Dropbox・OneDrive など同期される場所には置かないでください。';
const MISSING_SCOPE = 'missing';
const ALL_LABEL = '全症例をバックアップ（写真込み）', ONE_LABEL = '選んだ症例を書き出す（写真込み）';
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)}MB`;
const sizeText = (bytes) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)}GB` : mb(bytes);

export function createBackupUI({ listCases, getCase, saveCase = saveRestoredCase, saveFile, refreshCases = async () => {}, partBytes = PART_BYTES, onBackup = null }) {
  const card = document.getElementById('cases-card');
  if (!card || typeof listCases !== 'function' || typeof getCase !== 'function' || typeof saveFile !== 'function') throw new Error('バックアップ機能を初期化できません。');
  const box = document.createElement('div');
  box.className = 'backup-tools';
  box.innerHTML = `<h3>バックアップ・保管庫</h3>
    <div class="backup-crypto">
      <label class="backup-check"><input type="checkbox" id="backup-encrypt" checked> パスワードで暗号化する（おすすめ。Dropbox・iCloud Drive などに置けます）</label>
      <div class="studio-fields">
        <label class="field"><span>パスワード（${MIN_PASSWORD}文字以上）</span><input id="backup-pass" ${MASKED}></label>
        <label class="field"><span>確認のため、もう一度（作るときだけ）</span><input id="backup-pass2" ${MASKED}></label>
      </div>
      <p class="hint">パスワードは端末に保存せず、どこにも送りません。<strong>忘れると、暗号化したバックアップは誰にも戻せません（開発者にも）。</strong>紙など別の場所に控えてください。復元するときも、ここに同じパスワードを入れてから「バックアップから復元」を選びます。</p>
    </div>
    <div class="studio-fields"><label class="field"><span>バックアップする症例</span><select id="backup-scope"><option value="">全症例</option></select></label></div>
    <p id="backup-plain-warning" class="hint" hidden>${PLAIN_WARNING}</p>
    <div class="btn-row"><button type="button" id="backup-create" class="btn btn-sm">${ALL_LABEL}</button><button type="button" id="backup-restore" class="btn btn-sm">バックアップから復元</button><input type="file" id="backup-input" accept=".zip,${ENCRYPTED_EXT},application/zip,application/x-zip-compressed,application/octet-stream" multiple hidden></div>
    <p id="backup-status" class="hint" role="status" aria-live="polite"></p>
    <div id="backup-parts" class="btn-row" hidden></div>
    <div id="backup-confirm" hidden><p class="hint">ファイルアプリで保存できたことを確かめたら押してください。分割した場合は、保存できたファイルごとに確認してください。</p><div class="btn-row"></div></div>
    <p class="hint">「バックアップする症例」で 1 件を選ぶと、その症例だけを書き出せます（例：iPhone で撮って iPad で説明する。移した先の「バックアップから復元」で戻ります）。「最後のバックアップ」の記録は、全症例を保存したときだけ更新します。</p>
    <p class="hint">バックアップには台帳の全症例（写真・追加写真・スキャン・分類・分析値）を入れます。台帳が大きいときは 1.5GB ごとに part1・part2… の複数の ZIP に分けます。復元は同じ症例（症例ID＋保存日時）を飛ばすので、何度読み込んでも重複しません。分けた ZIP は 1 つずつでも、まとめて選んでも、どの順でも復元できます。${TRANSFER_HINT}</p>
    <div class="studio-fields"><label class="field"><span>保管庫へ渡す症例</span><select id="vault-case"><option value="">症例を選択</option></select></label></div>
    <div class="btn-row"><button type="button" id="vault-handoff" class="btn btn-sm">保管庫へ渡す写真（ZIP）</button></div>
    <p id="vault-status" class="hint" role="status" aria-live="polite"></p>
    <p class="hint">保管庫（患者資料保管庫）向けの ZIP は、症例番号または症例IDのフォルダに写真（撮影元ファイル。無ければ処理用PNG）と manifest.json（症例番号・院内番号・医院・撮影日・ファイルの SHA-256）を入れます。氏名は含めません。保管庫の「取り込み待ちフォルダ」に展開して置くと、職員が患者へ割り当てます。自動送信はしません。</p>`;
  card.append(box);
  const $ = (id) => box.querySelector(`#${id}`);
  const status = (id, message) => { $(id).textContent = message; };
  const guard = (btnId, statusId, fn) => async (...args) => {
    const btn = $(btnId);
    if (btn.disabled) return null;
    btn.disabled = true;
    try { return await fn(...args); }
    catch (e) {
      if (!USER_ERRORS.has(e?.code)) console.error(e);   // パスワードの入れ忘れ・違い・壊れたファイルは画面の案内だけ（不具合の記録にしない）
      status(statusId, `失敗しました。${String(e?.message || e).slice(0, 160)}`); return null;
    }
    finally {
      btn.disabled = false;
      if (btnId === 'backup-create') {
        $('backup-scope').disabled = false; $('backup-encrypt').disabled = false;
        syncScopeLabel();
      }
    }
  };
  /** 1 個の ZIP の目安上限。data-part-bytes（検査用）が正の数ならそれを使う。 */
  const currentPartBytes = () => { const v = Number(box.dataset.partBytes); return Number.isFinite(v) && v > 0 ? v : partBytes; };

  // 保存確認には名前と収録キーだけを持つ。大きな Blob は分割の再保存ボタンだけが持つ。
  let currentBatch = null;
  function showConfirmations() {
    const box = $('backup-confirm'), row = box.querySelector('.btn-row'), batch = currentBatch;
    row.replaceChildren();
    if (batch?.record) batch.states.forEach((state, i) => {
      if (state !== 'started') return;
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'btn btn-sm btn-primary'; btn.dataset.confirmPart = String(i + 1);
      const file = document.createElement('span');
      file.className = 'hint'; file.textContent = batch.names[i];
      btn.textContent = batch.names.length === 1 ? '保存を確認した' : `part${i + 1} の保存を確認した`;
      btn.addEventListener('click', () => updateSavedPart(batch, i, 'saved'));
      const item = document.createElement('div');
      item.append(file, document.createElement('br'), btn); row.append(item);
    });
    box.hidden = !row.childElementCount;
  }
  async function updateSavedPart(batch, i, result) {
    if (batch !== currentBatch || !batch.record || !['started', 'saved'].includes(result)) return;
    if (batch.states[i] !== 'saved') batch.states[i] = result;
    showConfirmations();
    if (batch.states.every((state) => state === 'saved')) {
      const record = batch.record;
      batch.record = null;   // 二重クリックや同じ part の再保存で日時を進めない
      await onBackup?.(record);
    }
  }
  function showPartButtons(parts, batch) {
    const row = $('backup-parts');
    row.replaceChildren();
    row.hidden = parts.length < 2;
    if (row.hidden) return;
    const note = document.createElement('span');
    note.className = 'hint';
    note.textContent = batch.encrypted ? '保存し直す：' : `${PLAIN_WARNING} 保存し直す：`;
    row.append(note);
    parts.forEach((p, i) => {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'btn btn-sm btn-ghost'; btn.dataset.backupPart = String(i + 1);
      btn.textContent = `part${i + 1}（${mb(p.blob.size)}）`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const result = await saveFile(p.name, p.blob, { distinguishStart: true });
          if (batch !== currentBatch) return;
          status('backup-status', ['saved', 'started'].includes(result) ? `part${i + 1}/${parts.length} の保存を開始しました。` : result === 'declined' ? `part${i + 1} の保存をキャンセルしました。` : 'この環境ではバックアップを保存できません。');
          await updateSavedPart(batch, i, result);
        } catch (e) { console.error(e); status('backup-status', `失敗しました。${String(e?.message || e).slice(0, 160)}`); }
        finally { btn.disabled = false; }
      });
      row.append(btn);
    });
  }

  const passField = $('backup-pass'), confirmField = $('backup-pass2');
  const clearPasswords = () => { passField.value = ''; confirmField.value = ''; };
  $('backup-encrypt').addEventListener('change', () => { $('backup-plain-warning').hidden = $('backup-encrypt').checked; });

  /** 台帳の全症例を完全レコードで読み直して ZIP にし、保存する。大きいときは part に分けて 1 つずつ保存する。 */
  const backup = guard('backup-create', 'backup-status', async () => {
    const scope = $('backup-scope'), one = scope.value;
    if (one === MISSING_SCOPE) return null;
    scope.disabled = true; $('backup-encrypt').disabled = true;
    // 暗号化するときは、症例を読み始める前にパスワードを確かめる
    const encrypt = $('backup-encrypt').checked, password = passField.value;
    if (encrypt) {
      const problem = passwordProblem(password);
      if (problem) { status('backup-status', `${problem}（暗号化しないで ZIP のまま保存するときは「パスワードで暗号化する」のチェックを外します。）`); passField.focus(); return null; }
      if (password.normalize('NFC') !== confirmField.value.normalize('NFC')) { status('backup-status', '確認のパスワードが一致しません。同じパスワードを 2 回入れてください。'); confirmField.focus(); return null; }
      clearPasswords();
    } else if (password || confirmField.value) {
      status('backup-status', '暗号化しない ZIP になります。暗号化するならチェックを入れ、しないならパスワード欄を空にしてください。');
      return null;
    }
    currentBatch = null;
    showPartButtons([], null); showConfirmations();
    status('backup-status', '症例を読み込んでいます…');
    // 1 件だけを選んでいれば、その症例だけ（ファイル名にも症例名・症例番号は入れない）
    const records = [];
    let missing = 0;
    if (one) {
      const rec = await getCase(Number(one));
      if (!rec) { markMissingScope(); await refreshVaultCases(); return null; }
      records.push(rec);
    } else {
      const summaries = await listCases();
      if (!summaries.length) { status('backup-status', 'バックアップする症例がありません。'); return null; }
      for (const s of summaries) { const rec = await getCase(s.id); if (rec) records.push(rec); else missing++; }
      if (!records.length) { status('backup-status', 'バックアップする症例が見つかりません。台帳を確認してください。'); return null; }
    }
    // 変換を始める前に、写真の大きさから合計を見積もって知らせる
    const limit = currentPartBytes(), estimate = estimateBackup(records, { partBytes: limit });
    const plan = `${one ? '選んだ症例 ' : ''}${records.length}件・合計 約${sizeText(estimate.bytes)}（見積もり）${estimate.parts > 1 ? `。約${estimate.parts}個の ZIP（part1〜）に分けて保存します` : ''}`;
    status('backup-status', `${plan}。ZIP を作成しています…`);
    const made = await createBackup({ records, partBytes: limit, onProgress: (p) => { if (p.phase === 'case') status('backup-status', `${plan}。ZIP を作成中 ${p.done}/${p.total} 件…`); } });
    records.length = 0;
    const name = stamp(), n = made.parts.length, base = one ? 'ozaki-face-studio-case' : 'ozaki-face-studio-backup';
    const zipName = (i) => (n === 1 ? `${base}-${name}.zip` : `${base}-${name}-part${i + 1}.zip`);
    let parts;
    if (encrypt) {
      // part ごとに暗号化し、元の ZIP はすぐ手放す（iPhone のメモリ対策）。ファイル名は ZIP の名前の拡張子だけ .ozbk にする
      parts = [];
      for (const [i, zip] of made.parts.entries()) {
        const label = n > 1 ? `（part${i + 1}/${n}）` : '';
        status('backup-status', `${plan}。暗号化しています${label}…`);
        const blob = await encryptBackup(zip, password, { name: zipName(i), onProgress: (p) => { if (p.total > 1) status('backup-status', `${plan}。暗号化しています${label} ${Math.round((p.done / p.total) * 100)}%…`); } });
        made.parts[i] = null;
        parts.push({ blob, name: zipName(i).replace(/\.zip$/, ENCRYPTED_EXT) });
      }
    } else {
      parts = made.parts.map((blob, i) => ({ blob, name: zipName(i) }));
    }
    const batch = { names: parts.map((p) => p.name), states: Array(n).fill('pending'), encrypted: encrypt,
      record: one || missing || made.failed.length ? null : { count: made.count, encrypted: encrypt, keys: made.keys } };
    currentBatch = batch;
    let saved = 0, last;
    for (const [i, p] of parts.entries()) {
      if (n > 1) status('backup-status', `${encrypt ? '暗号化したバックアップ' : 'ZIP'}を保存しています（part${i + 1}/${n}）…`);
      last = await saveFile(p.name, p.blob, { distinguishStart: true });
      if (!['started', 'saved'].includes(last)) break;
      await updateSavedPart(batch, i, last);
      saved++;
    }
    const bytes = parts.reduce((s, p) => s + p.blob.size, 0);
    showPartButtons(parts, batch);
    const failed = (missing ? ` 読み込み中に消えた${missing}件は含められませんでした。` : '')
      + (made.failed.length ? ` ${made.failed.length}件は含められませんでした（${made.failed.map((f) => f.reason).join(' / ').slice(0, 200)}）。` : '');
    const originals = made.originals ? ` 撮影元（HEIC など再開用 JSON に入らない形式）${made.originals}件は originals/ に別ファイルで入れました。` : '';
    const split = n > 1 ? `・${n}個に分割（part1〜part${n}）` : '';
    const count = `${one ? '選んだ症例 ' : ''}${made.count}件`;
    const what = encrypt ? `暗号化したバックアップ（${ENCRYPTED_EXT}、${count}・写真込み・${mb(bytes)}${split}）` : `バックアップ ZIP（${count}・写真込み・${mb(bytes)}${split}）`;
    if (saved === n) {
      status('backup-status', `${what}の保存を開始しました。${originals}${failed}${n > 1 ? '保存されなかった part は下のボタンで保存し直せます。' : ''}${encrypt ? ENCRYPTED_HINT : TRANSFER_HINT}`);
    }
    else if (last === 'declined') status('backup-status', n > 1 ? `part${saved + 1}/${n} の保存をキャンセルしました${saved ? `（part${saved}まで保存を開始済み）` : ''}。下のボタンで残りを保存できます。` : 'バックアップの保存をキャンセルしました。');
    else status('backup-status', 'この環境ではバックアップを保存できません。');
    return made;
  });

  /** 分けたバックアップの復元済み part（作成日時ごと）。この画面を開いている間だけ覚える。 */
  const restoredParts = new Map();
  /** ZIP を読み、既存の台帳と突き合わせて復元する。files は File 1 つか FileList／配列（part を名前順に 1 つずつ復元）。 */
  const restore = guard('backup-restore', 'backup-status', async (files) => {
    const password = passField.value;
    clearPasswords();
    const list = (files instanceof Blob ? [files] : [...(files || [])]).filter((f) => f instanceof Blob)
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ja', { numeric: true }));
    if (!list.length) return null;
    const sum = { restored: 0, skipped: 0, failed: [], total: 0, originals: 0, results: [] };
    for (const [i, file] of list.entries()) {
      const prefix = list.length > 1 ? `ZIP ${i + 1}/${list.length}：` : '';
      status('backup-status', `${prefix}バックアップを確認しています…`);
      let result;
      try {
        // 暗号化したバックアップ（.ozbk）は、パスワード欄の値で復号して ZIP に戻してから、従来どおり復元する
        let zip = file;
        if (await needsDecryption(file)) {
          if (!password) {
            const e = new Error('暗号化したバックアップです。上の「パスワード」に作ったときのパスワードを入れてから、もう一度選んでください。'); e.code = 'no-password'; throw e;
          }
          status('backup-status', `${prefix}暗号化を解いています…`);
          zip = (await decryptBackup(file, password, { onProgress: (p) => { if (p.total > 1) status('backup-status', `${prefix}暗号化を解いています ${Math.round((p.done / p.total) * 100)}%…`); } })).blob;
        }
        const existing = await listCases();   // 前の part で入れた症例も重複判定に含める
        result = await restoreBackup(zip, { existing, saveCase, onProgress: (p) => status('backup-status', `${prefix}復元中 ${p.done}/${p.total} 件…`) });
      } catch (e) {
        if (list.length === 1) throw e;
        sum.failed.push({ name: file.name || `ZIP ${i + 1}`, reason: String(e?.message || e).slice(0, 200) });
        continue;
      }
      sum.results.push(result);
      for (const k of ['restored', 'skipped', 'total', 'originals']) sum[k] += result[k];
      sum.failed.push(...result.failed);
      if (result.parts > 1) {
        const key = result.backupCreatedAt || '?';
        const seen = restoredParts.get(key) || { parts: result.parts, done: new Set() };
        seen.parts = Math.max(seen.parts, result.parts); seen.done.add(result.part);
        restoredParts.set(key, seen);
      }
    }
    await refreshCases();
    await refreshVaultCases();
    const partsNote =[...new Set(sum.results.filter((r) => r.parts > 1).map((r) => r.backupCreatedAt || '?'))].map((key) => {
      const seen = restoredParts.get(key), missing = [];
      for (let k = 1; k <= seen.parts; k++) if (!seen.done.has(k)) missing.push(`part${k}`);
      return missing.length ? ` このバックアップは ${seen.parts}個の ZIP に分かれています（復元済み: ${[...seen.done].sort((a, b) => a - b).map((k) => `part${k}`).join('・')}／残り: ${missing.join('・')}）。残りの ZIP も復元してください。`
        : ` 分けた ZIP（全 ${seen.parts}個）をすべて復元しました。`;
    }).join('');
    const failed = sum.failed.length ? ` 失敗 ${sum.failed.length}件（${sum.failed.map((f) => `${f.name}: ${f.reason}`).join(' / ').slice(0, 300)}）。` : '';
    const originals = sum.originals ? ` 撮影元（HEIC など）${sum.originals}件を戻しました。` : '';
    status('backup-status', `復元 ${sum.restored}件・重複のため省略 ${sum.skipped}件・失敗 ${sum.failed.length}件（ZIP 内 ${sum.total}件）。${originals}${failed}${partsNote}`);
    return list.length === 1 ? sum.results[0] : sum;
  });
  $('backup-create').addEventListener('click', () => backup());
  $('backup-restore').addEventListener('click', () => $('backup-input').click());
  $('backup-input').addEventListener('change', async (e) => { const files = [...(e.target.files || [])]; e.target.value = ''; await restore(files); });

  /** 1 症例の写真を保管庫向け ZIP にして保存する。record は summary（id だけ使う）でも完全レコードでもよい。 */
  async function handoff(record, statusId = 'vault-status') {
    const full = record?.photo instanceof Blob ? record : await getCase(record?.id);
    if (!full) { refreshVaultCases(); throw new Error('症例を読み込めませんでした。'); }
    const blob = await createVaultHandoff(full);
    const result = await saveFile(vaultHandoffFileName(full), blob);
    status(statusId, result === 'saved' ? '保管庫向けの写真 ZIP の保存を開始しました。保管庫の取り込み待ちフォルダに展開して置いてください（自動送信はしません）。'
      : result === 'declined' ? '保存をキャンセルしました。' : 'この環境では保存できません。');
    return blob;
  }
  const handoffSelected = guard('vault-handoff', 'vault-status', async () => {
    const value = $('vault-case').value;
    if (!value) { status('vault-status', '保管庫へ渡す症例を選んでください。'); return null; }
    return handoff({ id: Number(value) });
  });
  $('vault-handoff').addEventListener('click', () => handoffSelected());

  /**
   * 保管庫の選択肢を台帳から作り直す（表示中の選択は保つ。消えた症例を選んでいたら未選択に戻す）。
   * 読むのは台帳の索引（listCases。写真は読まない）だけ。実行中に呼ばれたら、終わったあとにもう一度だけ読み直す。
   * 選択肢が前回と同じなら DOM を変えない（iPhone で選択中のピッカーを閉じさせない）。
   */
  let refreshing = null, again = false, signature = null;
  function renderVaultCases(cases) {
    const options = cases.map((c) => {
      const date = Number.isFinite(c.savedAt) ? new Date(c.savedAt).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }) : '';
      return [String(c.id), [c.clinical?.caseNo, c.label, date].filter(Boolean).join(' ／ ')];
    });
    const next = JSON.stringify(options);
    if (next === signature) return;
    signature = next;
    fillSelect($('vault-case'), '症例を選択', options);
    const scope = $('backup-scope'), previous = scope.value;
    fillSelect(scope, `全症例（${options.length}件）`, options);
    if (previous && !scope.value) markMissingScope();
    syncScopeLabel();
  }
  function fillSelect(select, first, options) {
    const current = select.value;
    select.replaceChildren(new Option(first, ''), ...options.map(([value, label]) => new Option(label, value)));
    select.value = options.some(([value]) => value === current) ? current : '';
  }
  /** 1 件だけを選んでいるときは、ボタンの名前を「選んだ症例を書き出す」にする。 */
  function markMissingScope() {
    const scope = $('backup-scope');
    if (scope.value !== MISSING_SCOPE) {
      const missing = new Option('選んだ症例が消えました。選び直してください', MISSING_SCOPE);
      missing.disabled = true;
      scope.add(missing); scope.value = MISSING_SCOPE;
    }
    status('backup-status', '選んだ症例が見つかりません。症例を選び直してください。');
    syncScopeLabel();
  }
  function syncScopeLabel() {
    const scope = $('backup-scope'), btn = $('backup-create');
    btn.textContent = scope.value ? ONE_LABEL : ALL_LABEL;
    btn.disabled = scope.disabled || scope.value === MISSING_SCOPE;
  }
  $('backup-scope').addEventListener('change', () => {
    const missing = $('backup-scope').querySelector(`option[value="${MISSING_SCOPE}"]`);
    if (missing && !missing.selected) { missing.remove(); status('backup-status', ''); }
    syncScopeLabel();
  });
  $('backup-scope').addEventListener('focus', () => refreshVaultCases());
  function refreshVaultCases() {
    if (refreshing) { again = true; return refreshing; }
    const run = (async () => {
      await null;   // refreshing へ代入し終えてから読む（listCases が同期で失敗しても refreshing を確実に戻すため）
      try {
        do {
          again = false;
          let cases = null;
          try { cases = await listCases(); } catch { cases = null; }
          if (Array.isArray(cases)) renderVaultCases(cases);
        } while (again);
      } finally { if (refreshing === run) refreshing = null; }   // 最後の描画と同じ処理の中で戻す（呼び出しを取りこぼさない）
    })();
    refreshing = run;
    return run;
  }
  $('vault-case').addEventListener('focus', () => refreshVaultCases());
  refreshVaultCases();

  /** 台帳の各行に付けるボタン。クリックでその症例の写真 ZIP を保存する。 */
  function vaultHandoffButton(record) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn btn-sm btn-ghost vault-handoff'; btn.dataset.vaultHandoff = String(record?.id ?? '');
    btn.textContent = '保管庫へ';
    btn.title = '保管庫へ渡す写真（ZIP）';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await handoff(record, 'vault-status'); }
      catch (e) { console.error(e); status('vault-status', `失敗しました。${String(e?.message || e).slice(0, 160)}`); }
      finally { btn.disabled = false; }
    });
    return btn;
  }
  const recovery = document.createElement('dialog');
  recovery.className = 'sheet';
  recovery.id = 'startup-backup-dialog';
  recovery.innerHTML = '<div class="sheet-head"><h2>保存症例をバックアップ</h2><form method="dialog"><button class="icon-btn" aria-label="閉じる">×</button></form></div>';
  document.body.append(recovery);
  recovery.addEventListener('close', () => card.append(box));
  function openRecovery() {
    recovery.append(box);
    recovery.showModal();
    refreshCases();
    refreshVaultCases();
  }
  return { vaultHandoffButton, refresh: refreshVaultCases, backup, restore, handoff, openRecovery };
}
