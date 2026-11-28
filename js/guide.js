// 操作案内と任意の実機確認。写真・症例情報は確認メモへ自動添付しない。
export function createGuideUI({ getState, actions, saveFile }) {
  const dialog = document.createElement('dialog');
  dialog.id = 'guide-dialog'; dialog.className = 'sheet guide-sheet';
  dialog.setAttribute('aria-labelledby', 'guide-title');
  dialog.innerHTML = `
    <div class="sheet-head"><h2 id="guide-title">かんたん案内</h2><button type="button" class="icon-btn" id="guide-close" aria-label="案内を閉じる">×</button></div>
    <p class="hint">おすすめは①から順に進めることです。調整内容を消さずに、いつでも戻って来られます。</p>
    <p id="guide-current" class="guide-current" role="status"></p>
    <ol class="guide-steps">
      <li><strong>① 正面の写真を1枚選ぶ</strong><p>明るい場所で正面を向き、口元は自然な状態に。生え際の上・両耳・鎖骨まで入れます。唇を無理に閉じる必要はありません。</p><button type="button" class="btn" data-guide-action="photo">写真を選ぶ</button><p>カメラを使えるときは、ホーム画面の「カメラで撮影」→「自動撮影（正面＋左右の横顔）」で、正面で止まってからゆっくり左右へ向くだけで写真を自動で選び、横顔で鼻や顔の奥行きまで補正します（最長40秒）。カメラのボタンが無い画面（iPhone の Artifact など）では「動画から自動で選ぶ」で、同じ動きを撮った動画を選ぶと、同じように写真を選びます。</p><p>正面1枚のあと、操作パネル下段の「写真を追加」から左右の横顔・下からの3方向を追加できます（任意）。「6点」は横顔写真1枚の上でタップする場所の数です。</p><button type="button" class="btn" data-guide-action="capture" data-needs-face>横顔・下からの写真を追加</button></li>
      <li><strong>② 少しずつ調整する</strong><p>上の「治療」を選び、下のつまみを少しずつ動かします。「口唇閉鎖を保つ」はONがおすすめ。行き過ぎたら「↶」で戻せます。</p><p>3Dの顔は、1本指で回転、2本指で上下左右に移動、2本指を広げて拡大します（顔の上の丸いつまみに指が乗っても、2本指なら顔全体が動きます）。PCのトラックパッドは2本指で移動・ピンチで拡大、マウスはホイールで拡大・右ボタンで移動。左上の数値をタップすると、主な分析の術前→術後をその場で見比べられます。</p><button type="button" class="btn" data-guide-action="edit" data-needs-face>調整画面へ</button></li>
      <li><strong>③ 患者さんと見比べる</strong><p>「患者説明」で、元の写真とシミュレーションを並べます。まず正面、その次に側面がおすすめ。説明メモも付けられます。</p><button type="button" class="btn" data-guide-action="explanation" data-needs-face>患者説明を開く</button></li>
      <li><strong>④ 目的に合わせて保存する</strong><p>あとでこの端末で続けるなら「端末内に保存」。別の端末へ移す・バックアップするなら「再開用JSON」か、ホームの症例台帳の下の「全症例をバックアップ」（パスワードで暗号化すると Dropbox・iCloud Drive にも置けます。パスワードを忘れると戻せません）。患者説明の画像は「患者説明」から保存できます。</p><div class="btn-row"><button type="button" class="btn" data-guide-action="save" data-needs-face>端末内に保存</button><button type="button" class="btn" data-guide-action="export" data-needs-face>再開用JSONなどを保存</button></div></li>
    </ol>
    <details class="guide-extra"><summary>分析・iPhoneの保存先について</summary><p>「分析」では術前・シミュレーション後・変化量を確認できます。写真由来の参考計算です。手入力値は顎を動かしても変わりません。</p><button type="button" class="btn" data-guide-action="analysis" data-needs-face>分析を開く</button><p>iPhone・iPadでは、保存したファイルを「ファイル」アプリの「ダウンロード」などで確認します。保存先は端末の設定によって変わります。PNG画像を開いて共有メニューから写真アプリへ保存することもできます。</p><p>症例は端末ごとの保存です。iPhone・iPadでは、ホーム画面のアプリとSafariのページも保存場所が別です。別の端末へ移すときは、症例台帳の下の「バックアップする症例」で全症例か1件を選んで暗号化したファイルを作り、移した先で同じパスワードを入れて「バックアップから復元」を使います。1件ならJSONファイルを「保存ファイルから再開」で読み込むこともできます。</p><p>症例台帳の上に「最後のバックアップ」の日付が出ます。ファイルアプリで保存を確認したバックアップに、今の台帳のどの症例が含まれているかを照合し、未保存の件数を知らせます（自動でバックアップを取ったり送ったりはしません）。</p></details>
    <section class="guide-check"><h3>院長の端末で、3つだけ確認</h3><p class="hint">おすすめの順番で1つずつ。分からないところは飛ばして構いません。回答はこの画面を開いている間だけ保持します。</p>
      <div id="guide-question" tabindex="-1"></div>
      <div class="btn-row guide-navigation"><button type="button" class="btn" id="guide-prev">前へ</button><button type="button" class="btn btn-primary" id="guide-next">次へ（未回答でも可）</button></div>
      <label class="field"><span>自由コメント（任意）</span><textarea id="guide-comment" maxlength="1000" rows="3" placeholder="例：iPhoneで、画像保存のボタンが見つかりませんでした。"></textarea></label>
      <button type="button" class="btn" id="guide-summary">回答をまとめる</button>
      <div id="guide-result" hidden><label class="field"><span>このチャットに貼り付けられる確認メモ</span><textarea id="guide-report" rows="8" readonly></textarea></label><p class="hint">写真・症例ID・分析値は自動添付しません。自動送信もありません。</p><div class="btn-row"><button type="button" class="btn btn-primary" id="guide-copy">メモをコピー</button><button type="button" class="btn" id="guide-save">メモをTXT保存</button></div></div>
      <p id="guide-status" class="hint" role="status"></p>
    </section>`;
  document.body.appendChild(dialog);
  const $ = id => dialog.querySelector('#' + id);
  // 2026-11-15: 公開版（GitHub Pages）を全端末で使い始める前の確認に入れ替えた（以前は見え方・唇・画像保存の 3 問）
  const questions = [
    { title: '1 / 3　ホーム画面に追加して、アイコンから開けましたか？', help: 'おすすめ：iPhone・iPad は Safari で開き、共有 →「ホーム画面に追加」→「追加」。PC は Chrome・Edge のメニューから「アプリとしてインストール」。そのアイコンから開きます。', labels: ['アイコンから開けた', '追加できない・開けない', 'まだ確認していない'] },
    { title: '2 / 3　カメラの自動撮影で、正面と左右の横顔を撮れましたか？', help: 'おすすめ：アイコンから開いたアプリで「カメラで撮影」→「自動撮影（正面＋左右の横顔）」。正面で止まってから、ゆっくり左右へ向きます。', labels: ['撮れて3Dができた', 'カメラが出ない・止まる・撮れない', 'まだ確認していない'] },
    { title: '3 / 3　暗号化したバックアップを、別の端末で戻せましたか？', help: 'おすすめ：症例台帳の「全症例をバックアップ」でパスワード付きのファイルを作り、別の端末で同じパスワードを入れて「バックアップから復元」。', labels: ['別の端末で症例が出た', '戻せない・パスワードで止まる', 'まだ確認していない'] },
  ];
  let step = 0;
  const answers = [null, null, null];
  function renderQuestion(focus = false) {
    const q = questions[step], area = $('guide-question');
    area.replaceChildren();
    const fieldset = document.createElement('fieldset'), legend = document.createElement('legend'), help = document.createElement('p');
    legend.textContent = q.title; help.textContent = q.help; help.className = 'hint'; fieldset.append(legend, help);
    q.labels.forEach((text, i) => {
      const label = document.createElement('label'), input = document.createElement('input');
      input.type = 'radio'; input.name = 'guide-answer'; input.value = String(i); input.checked = answers[step] === i;
      input.addEventListener('change', () => { answers[step] = i; updateSummary(); });
      label.className = 'guide-answer'; label.append(input, document.createTextNode(text)); fieldset.append(label);
    });
    area.append(fieldset); $('guide-prev').disabled = step === 0;
    $('guide-next').textContent = step === 2 ? '回答をまとめる' : '次へ（未回答でも可）';
    if (focus) area.focus();
  }
  function reportText() {
    const release = document.querySelector('meta[name="ozaki-release"]')?.content || '不明';
    return ['顔貌シミュレーション：端末での確認メモ', `画面版：${release}`, `表示サイズ：${window.innerWidth}×${window.innerHeight}`, ...questions.map((q, i) => `${q.title.replace(/^\d \/ 3　/, '')}：${answers[i] == null ? '未回答' : q.labels[answers[i]]}`), '', '自由コメント：', $('guide-comment').value.trim() || 'なし'].join('\n');
  }
  function updateSummary() { if (!$('guide-result').hidden) $('guide-report').value = reportText(); }
  function showSummary() { $('guide-result').hidden = false; updateSummary(); $('guide-report').focus(); }
  $('guide-close').addEventListener('click', () => dialog.close());
  $('guide-prev').addEventListener('click', () => { if (step > 0) { step--; renderQuestion(true); } });
  $('guide-next').addEventListener('click', () => { if (step < 2) { step++; renderQuestion(true); } else showSummary(); });
  $('guide-comment').addEventListener('input', updateSummary);
  $('guide-summary').addEventListener('click', showSummary);
  $('guide-copy').addEventListener('click', async () => {
    updateSummary();
    try { if (!navigator.clipboard?.writeText) throw new Error('コピー不可'); await navigator.clipboard.writeText($('guide-report').value); $('guide-status').textContent = 'コピーしました。このチャットに貼り付けてお知らせください。'; }
    catch { $('guide-report').focus(); $('guide-report').select(); $('guide-status').textContent = '自動コピーを使えません。上のメモを長押ししてコピーするか、TXT保存をご利用ください。'; }
  });
  $('guide-save').addEventListener('click', async () => {
    const button = $('guide-save'); button.disabled = true;
    try { const result = await saveFile('ozaki-device-check.txt', new Blob([reportText()], { type: 'text/plain;charset=utf-8' })); $('guide-status').textContent = result === 'saved' ? '確認メモの保存操作を開始しました。' : result === 'declined' ? '保存をキャンセルしました。' : '保存できませんでした。上のメモをコピーしてください。'; }
    catch { $('guide-status').textContent = '保存できませんでした。上のメモをコピーしてください。'; }
    finally { button.disabled = false; }
  });
  dialog.querySelectorAll('[data-guide-action]').forEach(button => button.addEventListener('click', () => {
    if (button.hasAttribute('data-needs-face') && !getState().field) return;
    dialog.close(); actions[button.dataset.guideAction]?.();
  }));
  renderQuestion();
  return { open() {
    const ready = !!getState().field;
    dialog.querySelectorAll('[data-needs-face]').forEach(button => { button.disabled = !ready; });
    $('guide-current').textContent = ready ? '写真の準備ができています。おすすめ：調整後に「③ 患者説明」で見比べましょう。' : 'おすすめ：まず「① 写真を選ぶ」から始めましょう。';
    if (!dialog.open) dialog.showModal();
  } };
}
