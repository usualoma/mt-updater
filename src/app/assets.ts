import { m } from './messages.js'

/**
 * 画面に埋め込むスタイルとスクリプト。配布物を 1 ファイルにまとめるので、文字列として持つ。
 */

export const styles = `
:root {
  color-scheme: light dark;
  --bg: #f6f7f9; --panel: #ffffff; --text: #1c2330; --muted: #5b6472; --line: #d9dde4;
  --accent: #1f6feb; --accent-text: #ffffff; --danger: #b42318; --danger-bg: #fdecea;
  --warn: #8a5a00; --warn-bg: #fff6de; --ok: #17794a; --ok-bg: #e7f6ee; --code-bg: #eef1f5;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14181f; --panel: #1c222c; --text: #e6e9ee; --muted: #9aa4b2; --line: #323a47;
    --accent: #5b9dff; --accent-text: #0b1220; --danger: #ff8d85; --danger-bg: #3a1c1a;
    --warn: #f0c265; --warn-bg: #3a2f14; --ok: #6fd3a1; --ok-bg: #173326; --code-bg: #252c38;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--text); line-height: 1.7;
  font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", "Meiryo", sans-serif;
  font-size: 15px;
  /* 長いパスのように切れ目の無い文字列も、幅に収まるように折り返す。 */
  overflow-wrap: break-word;
}
header.top {
  display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center;
  padding: 12px 24px; background: var(--panel); border-bottom: 1px solid var(--line);
}
header.top h1 { font-size: 16px; margin: 0; margin-right: auto; }
header.top .where { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
header.top form { margin: 0; }
main { max-width: 800px; margin: 0 auto; padding: 16px 24px 64px; }
/* どの画面でも最初に目に入る位置に出す、控えめなお知らせ */
p.notice {
  margin: 0 0 16px; padding: 6px 12px; font-size: 13px; color: var(--muted);
  background: var(--code-bg); border-radius: 6px;
}
p.notice::before { content: "ⓘ "; }
ol.steps {
  display: flex; flex-wrap: wrap; gap: 4px 20px; list-style: none; padding: 0; margin: 0 0 20px;
  color: var(--muted); font-size: 13px; counter-reset: step;
}
ol.steps li { counter-increment: step; }
ol.steps li::before { content: counter(step) ". "; }
ol.steps li.current { color: var(--text); font-weight: 700; }
ol.steps li.done { color: var(--ok); }
section.panel {
  background: var(--panel); border: 1px solid var(--line); border-radius: 10px;
  padding: 20px 24px; margin-bottom: 20px;
}
h2 { font-size: 20px; margin: 0 0 8px; }
h3 { font-size: 15px; margin: 20px 0 8px; }
section.panel > :first-child { margin-top: 0; }
section.panel > :last-child { margin-bottom: 0; }
p { margin: 8px 0; }
p.lead, .help, .note { color: var(--muted); }
.help { font-size: 13px; margin: 4px 0 0; }
.field { margin: 16px 0; }
.field > label, .field > .label { display: block; font-weight: 600; margin-bottom: 4px; }
input[type=text], input[type=password], input[type=number], input[type=file] {
  width: 100%; padding: 8px 10px; font: inherit; color: inherit;
  background: var(--bg); border: 1px solid var(--line); border-radius: 6px;
}
input[type=number] { width: 8em; }
input:focus-visible, button:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.choices { display: flex; flex-wrap: wrap; gap: 4px 20px; }
.choices label, label.check { font-weight: 400; display: flex; gap: 6px; align-items: baseline; }
button {
  font: inherit; padding: 8px 16px; border-radius: 6px; border: 1px solid var(--line);
  background: var(--panel); color: var(--text); cursor: pointer;
}
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
button.danger { border-color: var(--danger); color: var(--danger); }
button.link { border: 0; background: none; padding: 0; color: var(--accent); text-decoration: underline; }
button.small { padding: 3px 10px; font-size: 13px; }
button:disabled { opacity: .6; cursor: default; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-top: 20px; }
.actions form { margin: 0; }
.alert { border-radius: 8px; padding: 12px 16px; margin: 0 0 20px; overflow-wrap: anywhere; }
.alert.error { background: var(--danger-bg); color: var(--danger); }
.alert.warn { background: var(--warn-bg); color: var(--warn); }
.alert.ok { background: var(--ok-bg); color: var(--ok); }
.alert p:first-child { margin-top: 0; } .alert p:last-child { margin-bottom: 0; }
code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
.fingerprint { display: block; padding: 10px 12px; font-size: 14px; margin: 4px 0; }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: 6px 20px; margin: 12px 0; }
dl.facts dt { color: var(--muted); }
dl.facts dd { margin: 0; overflow-wrap: anywhere; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; font-size: 13px; }
td.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; width: 9em; padding-right: 0; }
td form { margin: 0; }
/* 長いファイル名の一覧を中に持つ表。一覧の幅に合わせて表が広がらないようにする。 */
table.counts { table-layout: fixed; }
details { margin: 8px 0; }
summary { cursor: pointer; color: var(--accent); }
ul.files {
  list-style: none; margin: 8px 0; padding: 8px 12px; max-height: 260px; overflow: auto;
  background: var(--code-bg); border-radius: 6px;
}
ul.files li { white-space: nowrap; }
ul.dirs { list-style: none; padding: 0; margin: 12px 0; border: 1px solid var(--line); border-radius: 6px; max-height: 360px; overflow: auto; }
ul.dirs li { border-bottom: 1px solid var(--line); }
ul.dirs li:last-child { border-bottom: 0; }
ul.dirs form { margin: 0; }
ul.dirs button { width: 100%; text-align: left; border: 0; border-radius: 0; background: none; padding: 7px 12px; }
ul.dirs button:hover { background: var(--code-bg); }
.inline-form { display: inline; }
.inline { display: flex; gap: 8px; }
.inline input { flex: 1; }
ul.plain { padding-left: 1.3em; margin: 8px 0; }
ol.next { padding-left: 1.5em; }
ul.phases { list-style: none; padding: 0; margin: 16px 0; }
ul.phases li { padding: 10px 0; border-bottom: 1px solid var(--line); }
ul.phases li:last-child { border-bottom: 0; }
ul.phases .row { display: flex; justify-content: space-between; gap: 12px; }
ul.phases .state { color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
ul.phases li.done .state { color: var(--ok); }
ul.phases li.pending { color: var(--muted); }
progress { width: 100%; height: 8px; accent-color: var(--accent); }
ul.warnings { margin: 8px 0; padding-left: 1.3em; font-size: 13px; max-height: 240px; overflow: auto; }
.busy-note { display: none; color: var(--muted); }
form.is-busy .busy-note { display: block; }
/* 幅の狭い画面 */
@media (max-width: 560px) {
  header.top { padding: 10px 16px; }
  main { padding: 12px 12px 48px; }
  section.panel { padding: 16px; }
  dl.facts { grid-template-columns: 1fr; gap: 0; }
  dl.facts dt { font-size: 13px; margin-top: 8px; }
  td.num { width: 6.5em; }
}
/* 接続方法と認証の選び方に合わせて、要る項目だけを見せる。 */
form:has(#protocol-ftps:checked) .only-sftp,
form:has(#protocol-sftp:checked) .only-ftps,
form:has(#protocol-sftp:checked):has(#auth-key:checked) .needs-password,
form:has(#protocol-sftp:checked):has(#auth-agent:checked) .needs-password,
form:not(:has(#auth-key:checked)) .needs-key,
form:has(#protocol-ftps:checked) .needs-key { display: none; }
`

/** 画面を作らずに、`/` のキャッシュだけを捨てさせる要求に付けるヘッダー */
export const REFRESH_HEADER = 'x-mt-updater-refresh'

/** 片付けが終わらなくても、この時間で先へ進む */
const ENTER_TIMEOUT_MS = 3000

/**
 * 合い言葉を受け取った直後の画面で動かすスクリプト。片付けてから `/` に移る。
 * - 登録されている Service Worker を外す（このツールは登録しない。あれば、以前のサーバーのもの）。
 * - `/` をキャッシュを使わずに読み直させて、残っている以前の応答を捨てさせる。
 */
export const enterScript = `
(function () {
  var moved = false;
  function go() { if (!moved) { moved = true; location.replace('/'); } }
  setTimeout(go, ${ENTER_TIMEOUT_MS});
  var workers = navigator.serviceWorker;
  var unregistered = !workers ? Promise.resolve() : workers.getRegistrations().then(function (registrations) {
    return Promise.all(registrations.map(function (registration) { return registration.unregister(); }));
  });
  unregistered.catch(function () {}).then(function () {
    return fetch('/', { cache: 'reload', headers: { '${REFRESH_HEADER}': '1' } });
  }).catch(function () {}).then(go);
})();
`

/** つないだ相手が名乗るのを待つ時間 */
const HELLO_TIMEOUT_MS = 10_000

/**
 * ブラウザーで動かすスクリプト。
 * - フォームを送ったら、ボタンを押せなくして「処理中」を出す。
 * - サーバーとつないだままにして、接続が切れたら、画面を使えなくする（ツールが終了した後に、
 *   同じポートで待ち受けた別のプログラムへ、入力を送ってしまわないように）。つなぎ直しはしない。
 * - 実行中の処理があれば、進み具合を受け取って表示を差し替える。終わったら画面を読み直す。
 */
export const clientScript = `
(function () {
  var retired = false;
  var leaving = false;
  // つないだ相手を確かめ終わっているか。読み込んだ直後は、この画面を返したプロセスが相手。
  var verified = true;
  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (retired || !verified) { event.preventDefault(); return; }
    if (!(form instanceof HTMLFormElement) || form.classList.contains('is-busy')) return;
    form.classList.add('is-busy');
    // 送信が始まってから無効にする（先に無効にすると、押したボタンの値が送られない）。
    setTimeout(function () {
      form.querySelectorAll('button').forEach(function (button) {
        button.disabled = true;
        if (button.dataset.busy && button === event.submitter) button.textContent = button.dataset.busy;
      });
    }, 0);
  });

  var instance = document.documentElement.dataset.instance;
  var progress = document.getElementById('job-progress');
  var running = progress && progress.dataset.running === 'true';
  var source;
  var helloTimer;

  function retire() {
    clearTimeout(helloTimer);
    if (source) source.close();
    if (retired || leaving) return;
    retired = true;
    document.querySelectorAll('input[type="password"]').forEach(function (input) { input.value = ''; });
    document.querySelectorAll('button, input, select, textarea').forEach(function (control) { control.disabled = true; });
    var notice = document.createElement('div');
    notice.className = 'alert error';
    notice.setAttribute('role', 'alert');
    notice.id = 'disconnected';
    notice.textContent = ${JSON.stringify(m.app.disconnected)};
    var main = document.querySelector('main');
    main.insertBefore(notice, main.firstChild);
    scrollTo(0, 0);
  }

  function watch() {
    var greeted = false;
    source = new EventSource('/events');
    // つないだ相手が、この画面を返したプロセスであることを確かめる。
    helloTimer = setTimeout(function () { if (!greeted) retire(); }, ${HELLO_TIMEOUT_MS});
    source.addEventListener('hello', function (event) {
      if (JSON.parse(event.data).instance === instance) greeted = verified = true;
      else retire();
    });
    source.addEventListener('progress', function (event) {
      if (greeted && running) progress.innerHTML = JSON.parse(event.data).html;
    });
    source.addEventListener('finished', function () {
      if (!greeted || !running) return;
      leaving = true;
      source.close();
      location.reload();
    });
    // 切れたら、つなぎ直さない（つなぎ直した先が、同じプロセスとは限らない）。
    source.onerror = retire;
  }

  // ほかのページへ移るときに切れるのは、ツールの終了ではない。
  window.addEventListener('pagehide', function () {
    leaving = true;
    clearTimeout(helloTimer);
    if (source) source.close();
  });
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    // ブラウザーの「戻る」で表示し直したときに、押せないままにしない。つなぎ直して、相手を確かめる
    // （表示し直すまでの間に、ツールが終了しているかもしれない）。確かめ終わるまでは、送らない。
    leaving = false;
    if (retired) return;
    verified = false;
    document.querySelectorAll('form.is-busy').forEach(function (form) { form.classList.remove('is-busy'); });
    document.querySelectorAll('button:disabled').forEach(function (button) { button.disabled = false; });
    watch();
  });

  watch();
})();
`
