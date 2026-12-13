'use strict';
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { test, run } = require('./harness.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const CODEC = read('lib/textcodec.js');
const PAGE = read('content/pagetranslator.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Fake "translation": [lang] in front of each trimmed segment, like a real engine that keeps the markers. */
const tr = (s, to) => `[${to}]${s.trim()}`;
const defaultTranslate = (units, to) => ({ results: units.map((u) => u.map((s) => tr(s, to))) });

function setup(html, opts = {}) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://example.test/' });
  const w = dom.window;
  const env = { w, doc: w.document, calls: [], ioCb: null };
  w.IntersectionObserver = class {
    constructor(cb) { env.ioCb = cb; this.els = new Set(); env.io = this; }
    observe(el) { this.els.add(el); if (!opts.manualIO) Promise.resolve().then(() => this.fire(el, true)); }
    unobserve(el) { this.els.delete(el); }
    disconnect() { this.els.clear(); }
    fire(el, v) { if (this.els.has(el)) env.ioCb([{ target: el, isIntersecting: v }]); }
  };
  env.translate = opts.translate || defaultTranslate;
  w.browser = { runtime: { sendMessage: (msg) => {
    if (msg.type === 'translate') { env.calls.push(msg); return Promise.resolve(env.translate(msg.units, msg.to, env.calls.length, msg)); }
    return Promise.resolve(undefined);
  } } };
  if (opts.beforeLoad) opts.beforeLoad(w);
  w.eval(CODEC);
  w.eval(PAGE);
  env.page = w.HC.page;
  env.start = (t = 'en') => env.page.start(t);
  env.stop = () => env.page.stop();
  env.$ = (id) => env.doc.getElementById(id);
  // Arrays made inside the jsdom window have another realm's prototype; normalise before comparing.
  env.sent = () => JSON.parse(JSON.stringify(env.calls.flatMap((c) => c.units)));
  return env;
}

/* ---------------------------------------------------------------- block-level */
test('a sentence with a link and bold text goes out as ONE unit and each piece returns to its own node', async () => {
  const e = setup('<body><p id=p>Click <a id=a href="#">here</a> for <b>more</b> info.</p></body>');
  e.start();
  await sleep(150);
  assert.strictEqual(e.calls.length, 1);
  assert.deepStrictEqual(e.sent(), [['Click ', 'here', ' for ', 'more', ' info.']]);
  assert.strictEqual(e.$('p').innerHTML, '[en]Click <a id="a" href="#">[en]here</a> [en]for <b>[en]more</b> [en]info.');
  assert.strictEqual(e.$('a').getAttribute('href'), '#', 'element survives, only its text changed');
});

test('separate blocks are separate units, in the same request', async () => {
  const e = setup('<body><h1>見出し</h1><p>段落<b>強調</b></p><ul><li>一つ</li><li>二つ</li></ul></body>');
  e.start();
  await sleep(150);
  assert.strictEqual(e.calls.length, 1);
  assert.deepStrictEqual(e.sent(), [['見出し'], ['段落', '強調'], ['一つ'], ['二つ']]);
});

test('inline tags styled as blocks (display:block / flex items) are NOT merged into one sentence', async () => {
  const e = setup('<body><div><span style="display:block">Title</span><span style="display:block">Price</span></div></body>');
  e.start();
  await sleep(150);
  assert.deepStrictEqual(e.sent(), [['Title'], ['Price']]);
});

test('<br> and images end or pass through a line correctly', async () => {
  const e = setup('<body><p>Line one<br>Line two <img src=x alt="pic"> still going</p></body>');
  e.start();
  await sleep(150);
  assert.deepStrictEqual(e.sent().filter((u) => !(u.length === 1 && u[0] === 'pic')), [['Line one'], ['Line two ', ' still going']]);
});

test('inline <code> is read as context but left untouched; translate="no" spans likewise', async () => {
  const e = setup('<body><p id=p>Use <code>foo()</code> and <span translate=no>Hermeneus</span> now</p></body>');
  e.start();
  await sleep(150);
  assert.deepStrictEqual(e.sent(), [['Use ', 'foo()', ' and ', 'Hermeneus', ' now']]);
  assert.strictEqual(e.$('p').innerHTML, '[en]Use <code>foo()</code> [en]and <span translate="no">Hermeneus</span> [en]now');
});

test('skips <pre>, script, style, textarea text, contenteditable, notranslate blocks, and strings without letters', async () => {
  const e = setup(`<body>
    <pre id=pre>コードブロック</pre><script>var a = "スクリプト";</script><style>.a{content:"スタイル"}</style>
    <textarea id=ta>書いたテキスト</textarea><div id=ce contenteditable=true>編集中</div>
    <div class=notranslate id=nt>翻訳しない</div><span id=num>12345 - 67</span><p id=ok>翻訳する</p></body>`);
  e.start();
  await sleep(150);
  assert.deepStrictEqual(e.sent(), [['翻訳する']]);
  assert.strictEqual(e.$('pre').textContent, 'コードブロック');
  assert.strictEqual(e.$('ta').textContent, '書いたテキスト');
});

test('very long runs are cut into several units', async () => {
  const spans = Array.from({ length: 100 }, (_, i) => `<span>語${i} </span>`).join('');
  const e = setup(`<body><p>${spans}</p></body>`);
  e.start();
  await sleep(200);
  const sizes = e.sent().map((u) => u.length);
  assert.ok(sizes.length >= 3 && sizes.every((n) => n <= 40), JSON.stringify(sizes));
  assert.ok([...e.doc.querySelectorAll('span')].every((s) => s.textContent.startsWith('[en]')));
});

/* --------------------------------------------------------- tooltips and friends */
test('hover tooltips (title), alt, placeholder, aria-label and button value are translated', async () => {
  const e = setup(`<body><a id=v href="#" title="面白い動画">link</a><img id=i alt="猫の写真" src="x.png">
    <input id=p placeholder="検索する"><button id=b aria-label="閉じる">x</button>
    <input id=s type=submit value="送信"><input id=t type=text value="ユーザー入力"></body>`);
  e.start();
  await sleep(150);
  assert.strictEqual(e.$('v').getAttribute('title'), '[en]面白い動画');
  assert.strictEqual(e.$('i').getAttribute('alt'), '[en]猫の写真');
  assert.strictEqual(e.$('p').getAttribute('placeholder'), '[en]検索する');
  assert.strictEqual(e.$('b').getAttribute('aria-label'), '[en]閉じる');
  assert.strictEqual(e.$('s').getAttribute('value'), '[en]送信');
  assert.strictEqual(e.$('t').getAttribute('value'), 'ユーザー入力', 'text input value is user data');
});

test('document title is translated, follows changes, and is restored', async () => {
  const e = setup('<head><title>最初</title></head><body></body>');
  e.start();
  await sleep(150);
  assert.strictEqual(e.doc.title, '[en]最初');
  e.doc.title = '次のページ';
  await sleep(150);
  assert.strictEqual(e.doc.title, '[en]次のページ');
  e.stop();
  assert.strictEqual(e.doc.title, '次のページ');
});

/* --------------------------------------------------------------------- spacing */
test('Japanese text glued to a link gets spaces when the target language uses them', async () => {
  const map = { '日本語の': 'Japanese', 'リンク': 'link', 'です': 'is' };
  const e = setup('<body><p id=p>日本語の<a href="#">リンク</a>です</p></body>', {
    translate: (units) => ({ results: units.map((u) => u.map((s) => map[s.trim()] || s)) }),
  });
  e.start('en');
  await sleep(150);
  assert.strictEqual(e.$('p').textContent, 'Japanese link is');
  e.stop();
  const e2 = setup('<body><p id=p>日本語の<a href="#">リンク</a>です</p></body>', {
    translate: (units) => ({ results: units.map((u) => u.map((s) => map[s.trim()] || s)) }),
  });
  e2.start('ja');
  await sleep(150);
  assert.strictEqual(e2.$('p').textContent, 'Japanese' + 'link' + 'is', 'no spaces when target is ja');
});

test('existing spacing is preserved around inline elements', async () => {
  const e = setup('<body><p id=p>One <b>two</b> three</p></body>');
  e.start();
  await sleep(150);
  assert.strictEqual(e.$('p').textContent, '[en]One [en]two [en]three');
});

/* --------------------------------------------------------------- changing pages */
test('content added later is translated; so are changed attributes and replaced text', async () => {
  const e = setup('<body><div id=root></div></body>');
  e.start();
  await sleep(60);
  const d = e.doc.createElement('div');
  d.innerHTML = '<a id=late title="新着動画">新しい<b>動画</b></a>';
  e.$('root').appendChild(d);
  await sleep(150);
  assert.strictEqual(e.$('late').getAttribute('title'), '[en]新着動画');
  assert.strictEqual(e.$('late').textContent, '[en]新しい [en]動画', 'CJK pieces that touched get a space in English');
  e.$('late').setAttribute('title', '別のタイトル');
  await sleep(150);
  assert.strictEqual(e.$('late').getAttribute('title'), '[en]別のタイトル');
});

test('when one part of a translated sentence changes, the whole sentence is re-translated from the originals', async () => {
  const e = setup('<body><p id=p>Hello <b id=b>world</b></p></body>');
  e.start();
  await sleep(150);
  e.calls.length = 0;
  e.$('b').firstChild.data = 'everyone';
  await sleep(150);
  assert.deepStrictEqual(e.sent(), [['Hello ', 'everyone']], 'the untouched part is re-sent as ORIGINAL text, not as its translation');
  assert.strictEqual(e.$('p').textContent, '[en]Hello [en]everyone');
});

test('our own writes do not trigger more requests', async () => {
  const e = setup('<body><p>一<b>二</b></p><p title="三">四</p></body>');
  e.start();
  await sleep(200);
  const n = e.calls.length;
  await sleep(300);
  assert.strictEqual(e.calls.length, n);
});

test('identical blocks may repeat; the page keeps one request per batch', async () => {
  const e = setup('<body>' + '<p>同じ文</p>'.repeat(30) + '</body>');
  e.start();
  await sleep(200);
  assert.ok(e.calls.length <= 2, 'requests: ' + e.calls.length);
  assert.ok([...e.doc.querySelectorAll('p')].every((p) => p.textContent === '[en]同じ文'));
});

/* ---------------------------------------------------------------- restore / stop */
test('Show original restores text, attributes and title exactly, and stops watching', async () => {
  const e = setup('<head><title>ページ</title></head><body><p id=p>前<a id=a title="説明">リンク</a>後</p></body>');
  e.start();
  await sleep(150);
  assert.strictEqual(e.$('a').getAttribute('title'), '[en]説明');
  e.stop();
  assert.strictEqual(e.doc.title, 'ページ');
  assert.strictEqual(e.$('a').getAttribute('title'), '説明');
  assert.strictEqual(e.$('p').innerHTML, '前<a id="a" title="説明">リンク</a>後');
  const before = e.calls.length;
  const p = e.doc.createElement('p');
  p.textContent = '新しい段落';
  e.doc.body.appendChild(p);
  await sleep(150);
  assert.strictEqual(p.textContent, '新しい段落');
  assert.strictEqual(e.calls.length, before);
});

test('restore does not overwrite text the page changed after we translated it', async () => {
  const e = setup('<body><p id=a>元の文</p></body>');
  e.start();
  await sleep(150);
  e.$('a').firstChild.data = 'ページが書き換えた';
  e.stop();
  assert.strictEqual(e.$('a').textContent, 'ページが書き換えた');
});

test('replies that arrive after stop are dropped', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const e = setup('<body><p id=a>遅い翻訳</p></body>', { translate: (u, to) => gate.then(() => defaultTranslate(u, to)) });
  e.start();
  await sleep(100);
  e.stop();
  release();
  await sleep(100);
  assert.strictEqual(e.$('a').textContent, '遅い翻訳');
});

test('start, stop, start with another language retranslates everything; switching while active works too', async () => {
  const e = setup('<body><p id=a title="題">本文</p></body>');
  e.start('en');
  await sleep(150);
  e.stop();
  e.start('de');
  await sleep(150);
  assert.strictEqual(e.$('a').textContent, '[de]本文');
  assert.strictEqual(e.$('a').getAttribute('title'), '[de]題');
  e.start('fr');
  await sleep(150);
  assert.strictEqual(e.$('a').textContent, '[fr]本文', 'retranslated from the original');
  e.stop();
  assert.strictEqual(e.$('a').textContent, '本文');
});

/* ------------------------------------------------------------- shadow DOM etc. */
test('open shadow DOM content, and later changes inside it, are translated', async () => {
  const e = setup('<body><div id=host></div></body>');
  const sr = e.$('host').attachShadow({ mode: 'open' });
  sr.innerHTML = '<span id=s title="影の説明">影の中</span>';
  e.start();
  await sleep(150);
  assert.strictEqual(sr.getElementById('s').textContent, '[en]影の中');
  assert.strictEqual(sr.getElementById('s').getAttribute('title'), '[en]影の説明');
  const x = e.doc.createElement('p');
  x.textContent = '追加';
  sr.appendChild(x);
  await sleep(150);
  assert.strictEqual(x.textContent, '[en]追加');
  e.stop();
  assert.strictEqual(sr.getElementById('s').textContent, '影の中');
});

test('a page that keeps resetting a node cannot trap us in an endless loop', async () => {
  const e = setup('<body><p id=a>戻される</p></body>');
  const node = e.$('a').firstChild;
  const mo = new e.w.MutationObserver(() => { if (node.data !== '戻される') node.data = '戻される'; });
  mo.observe(node, { characterData: true });
  e.start();
  await sleep(1200);
  const n = e.calls.length;
  await sleep(400);
  assert.strictEqual(e.calls.length, n);
  assert.ok(n <= 14, 'bounded: ' + n);
});

test('slow, legitimate changes to the same node keep being translated for a whole session', async () => {
  let now = 1000000;
  const e = setup('<body><p id=a>最初</p></body>', { beforeLoad: (w) => { w.Date.now = () => now; } });
  e.start();
  await sleep(150);
  const node = e.$('a').firstChild;
  for (let i = 0; i < 20; i++) {
    now += 6000;
    node.data = `動画${i}`;
    await sleep(90);
    assert.strictEqual(node.data, `[en]動画${i}`, 'change #' + i);
  }
});

/* -------------------------------------------------------------- errors / retry */
test('a failed unit is retried and then applied', async () => {
  let n = 0;
  const e = setup('<body><p id=a>再試行</p></body>', {
    translate: (u, to) => (++n === 1 ? { results: [null], error: 'HTTP 429', retryAt: Date.now() + 100 } : defaultTranslate(u, to)),
  });
  e.start();
  await sleep(150);
  assert.strictEqual(e.$('a').textContent, '再試行');
  await sleep(900);
  assert.strictEqual(e.$('a').textContent, '[en]再試行');
});

test('repeated failures are reported; a permanent error is not retried at all', async () => {
  const e = setup('<body><p id=a>失敗</p></body>', { translate: () => ({ results: [null], error: 'HTTP 503', retryAt: Date.now() + 10 }) });
  e.start();
  await sleep(2600);
  const s = e.page.status();
  assert.strictEqual(s.failed, 1);
  assert.strictEqual(s.lastError, 'HTTP 503');
  assert.strictEqual(e.$('a').textContent, '失敗');
  const p = setup('<body><p>鍵</p></body>', { translate: () => ({ results: [null], error: 'DeepL rejected the API key.', permanent: true }) });
  p.start();
  await sleep(300);
  assert.strictEqual(p.calls.length, 1, 'no retries');
  assert.strictEqual(p.page.status().lastError, 'DeepL rejected the API key.');
});

test('a malformed reply (wrong number of pieces) is ignored, never half-applied', async () => {
  const e = setup('<body><p id=p>前<b>中</b>後</p></body>', { translate: () => ({ results: [['only one']] }) });
  e.start();
  await sleep(200);
  assert.strictEqual(e.$('p').textContent, '前中後');
});

test('text off-screen is translated only when it nears the viewport', async () => {
  const e = setup('<body><p id=top>上</p><p id=far>下</p></body>', { manualIO: true });
  e.start();
  await sleep(100);
  assert.strictEqual(e.calls.length, 0);
  e.io.fire(e.$('top'), true);
  await sleep(120);
  assert.strictEqual(e.$('top').textContent, '[en]上');
  assert.strictEqual(e.$('far').textContent, '下');
  assert.strictEqual(e.page.status().pending, 1);
  e.io.fire(e.$('far'), true);
  await sleep(120);
  assert.strictEqual(e.$('far').textContent, '[en]下');
});

test('originalOf() reports the original of anything translated (used for show-original-on-hover)', async () => {
  const e = setup('<body><p id=p title="説明">元</p></body>');
  e.start();
  await sleep(150);
  assert.strictEqual(e.page.originalOf(e.$('p').firstChild), '元');
  assert.strictEqual(e.page.originalOf(e.$('p'), 'title'), '説明');
  assert.strictEqual(e.page.originalOf(e.doc.body), null);
});

test('text already in the target language is left alone', async () => {
  const e = setup('<body><p id=a>Hello there</p></body>', { translate: (u) => ({ results: u.map((x) => x.map((s) => s.trim())) }) });
  e.start();
  await sleep(150);
  assert.strictEqual(e.$('a').textContent, 'Hello there');
  e.stop();
  assert.strictEqual(e.$('a').textContent, 'Hello there');
});

run();
