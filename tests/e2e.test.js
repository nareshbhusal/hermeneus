'use strict';
/*
 * End to end: load the background scripts the way Firefox does (classic scripts, one shared
 * global scope, in manifest order), load the content scripts into a jsdom page in manifest
 * order, connect them through mock runtime messaging, and talk to a mock Google/Bing network.
 */
const { JSDOM } = require('jsdom');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { test, run } = require('./harness.js');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const codec = require('../lib/textcodec.js');

/* ---------------------------------------------------------------- mock network */
const KEY = 'AIzaSy' + 'k'.repeat(33);
const net = { log: [] };
const res = (data, status = 200) => ({ ok: status < 300, status, json: async () => data, text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) });
const tag = (to, s) => s.replace(/^(\s*)([\s\S]*?)(\s*)$/, (m, a, b, c) => (b === 'Hello, World' ? `${a}hello world${c}` : `${a}[${to}]${b}${c}`)); // 'Hello, World' stands for an engine that only retouches case and punctuation
async function mockFetch(url, init = {}) {
  url = String(url);
  net.log.push({ url, body: init.body });
  if (url.includes('/_/translate_http/')) return res(`{'x-goog-api-key':'${KEY}'}`);
  if (url.startsWith('https://translate-pa.googleapis.com/v1/translateHtml')) {
    const [[wires, , to]] = JSON.parse(init.body);
    const out = wires.map((w) => {
      const marks = [...w.matchAll(/<a i=(\d+)>([\s\S]*?)<\/a>/g)];
      if (!marks.length) return `<pre>${codec.escapeHtml(tag(to, codec.unescapeHtml(w.replace(/^<pre>|<\/pre>$/g, ''))))}</pre>`;
      return `<pre>${marks.map((m) => `<a i=${m[1]}>${codec.escapeHtml(tag(to, codec.unescapeHtml(m[2])))}</a>`).join('')}</pre>`;
    });
    return res([out, out.map(() => 'ja')]);
  }
  if (url.startsWith('https://edge.microsoft.com/translate/translatetext')) {
    const to = new URL(url).searchParams.get('to');
    return res(JSON.parse(init.body).map((w) => ({ detectedLanguage: { language: 'ja' }, translations: [{ text: w.replace(/>([^<]+)</g, (m, t) => `>${tag('bing-' + to, t)}<`) }] })));
  }
  throw new Error('unexpected URL ' + url);
}

/* ------------------------------------------------------------------- the world */
async function world({ html = '<body></body>', autoHost = null, storage = {}, tabActive = false, lang = 'ja', pageUrl = 'https://ja.example/' } = {}) {
  const navListeners = [];
  const cmdListeners = [];
  const menuClicks = [];
  const menuItems = [];
  const sent = [];
  const store = JSON.parse(JSON.stringify(storage));
  const bgListeners = [];
  const contentListeners = [];
  const badge = [];
  const changeListeners = [];
  const stored = {
    get: async (k) => (k == null ? { ...store } : typeof k === 'string' ? (k in store ? { [k]: store[k] } : {}) : {}),
    set: async (o) => {
      const copy = JSON.parse(JSON.stringify(o));
      Object.assign(store, copy);
      for (const l of changeListeners) l(Object.fromEntries(Object.entries(copy).map(([k, v]) => [k, { newValue: v }])), 'local');
      return undefined;
    },
    remove: async (k) => { delete store[k]; },
  };
  const bgBrowser = {
    storage: { local: stored, onChanged: { addListener: (fn) => changeListeners.push(fn) } },
    webNavigation: { onCommitted: { addListener: (fn) => navListeners.push(fn) } },
    contextMenus: { create: (o) => menuItems.push(o), onClicked: { addListener: (fn) => menuClicks.push(fn) } },
    tabs: {
      onRemoved: { addListener() {} },
      detectLanguage: async () => lang,
      get: async () => ({ id: 1, url: 'https://ja.example/' }),
      query: async () => [{ id: 1, url: 'https://ja.example/' }],
      sendMessage: async (tabId, msg, opts) => { sent.push({ msg, opts }); for (const l of contentListeners) l(msg); },
    },
    runtime: { onMessage: { addListener: (fn) => bgListeners.push(fn) } },
    browserAction: { setBadgeText: async (o) => badge.push(o.text), setBadgeBackgroundColor: async () => {} },
    commands: { onCommand: { addListener: (fn) => cmdListeners.push(fn) } },
    // Stand-in for Firefox's detector: confident about long ASCII (English) and about CJK, unsure otherwise.
    i18n: { detectLanguage: async (t) => (/[\u3040-\u30ff\u4e00-\u9fff]/.test(t) ? { isReliable: true, languages: [{ language: 'ja', percentage: 95 }] } : t.length >= 20 && /^[\x00-\x7f]+$/.test(t) ? { isReliable: true, languages: [{ language: 'en', percentage: 99 }] } : { isReliable: false, languages: [] }) },
  };
  // background: classic scripts in one shared global scope, in manifest order, NO require/module
  const ctx = vm.createContext({
    browser: bgBrowser, fetch: mockFetch, setTimeout, clearTimeout, setInterval, clearInterval, console,
    URL, URLSearchParams, AbortSignal, Date, JSON, Promise, Map, Set, WeakMap, Error, navigator: { language: 'en-US' },
  });
  for (const f of manifest.background.scripts) vm.runInContext(read(f), ctx, { filename: f });

  const sendToBg = (msg, sender) => {
    for (const l of bgListeners) {
      const r = l(msg, sender);
      if (r !== undefined) return Promise.resolve(r);
    }
    return Promise.resolve(undefined);
  };

  // content: jsdom page, scripts in manifest order
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: pageUrl });
  const w = dom.window;
  w.IntersectionObserver = class { constructor(cb) { this.cb = cb; } observe(el) { Promise.resolve().then(() => this.cb([{ target: el, isIntersecting: true }])); } unobserve() {} disconnect() {} };
  w.browser = {
    runtime: {
      sendMessage: (msg) => sendToBg(msg, { tab: { id: 1, url: pageUrl } }),
      onMessage: { addListener: (fn) => contentListeners.push(fn) },
      getURL: (p) => 'moz-extension://test/' + p,
    },
    storage: { local: stored, onChanged: { addListener: (fn) => changeListeners.push(fn) } },
  };
  if (autoHost) await sendToBg({ type: 'setAuto', host: autoHost, enabled: true, target: 'en' });
  if (tabActive) await sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  for (const f of manifest.content_scripts[0].js) w.eval(read(f));
  return { w, contentListeners, navListeners, cmdListeners, menuClicks, menuItems, sent, doc: w.document, $: (id) => w.document.getElementById(id), sendToBg, store, badge, bgCtx: ctx };
}

/* ----------------------------------------------------------------------- tests */
test('every background script loads together in one shared scope (no clashing top-level names)', async () => {
  const x = await world();
  assert.ok(x.bgCtx);
});

test('popup-style message translates the page through the real background and engine', async () => {
  net.log = [];
  const x = await world({ html: '<body><p id=p>ここを<a id=a href="#" title="詳細">クリック</a>してください。</p></body>' });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await sleep(500);
  assert.strictEqual(x.$('p').textContent, '[en]ここを [en]クリック [en]してください。');
  assert.strictEqual(x.$('a').getAttribute('title'), '[en]詳細');
  assert.strictEqual(x.$('a').getAttribute('href'), '#');
  const sentences = net.log.filter((l) => l.url.includes('translateHtml')).map((l) => JSON.parse(l.body)[0][0]).flat();
  assert.ok(sentences.includes('<pre><a i=0>ここを</a><a i=1>クリック</a><a i=2>してください。</a></pre>'), JSON.stringify(sentences));
  assert.deepStrictEqual(x.badge.filter(Boolean), ['✓']);
});

test('tab state is queryable and "Show original" restores the page', async () => {
  const x = await world({ html: '<body><p id=p>元の文</p></body>' });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'de' });
  await sleep(400);
  assert.strictEqual(x.$('p').textContent, '[de]元の文');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(await x.sendToBg({ type: 'getTabState', tabId: 1 }))), { active: true, target: 'de' });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: false });
  assert.strictEqual(x.$('p').textContent, '元の文');
  assert.strictEqual((await x.sendToBg({ type: 'getTabState', tabId: 1 })).active, false);
});

test('a page that opens in an already-active tab (e.g. an iframe) starts translating by itself', async () => {
  const x = await world({ html: '<body><p id=p>子フレーム</p></body>', tabActive: true });
  await sleep(500);
  assert.strictEqual(x.$('p').textContent, '[en]子フレーム');
});

test('"always translate this site": page in another language is translated on load', async () => {
  const x = await world({ html: '<body><p id=p>自動翻訳</p></body>', autoHost: 'ja.example' });
  await sleep(700);
  assert.strictEqual(x.$('p').textContent, '[en]自動翻訳');
});

test('the engine chosen in settings is the one used', async () => {
  net.log = [];
  const x = await world({ html: '<body><p id=p>ビング</p></body>', storage: { settings: { engine: 'bing' } } });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'fr' });
  await sleep(500);
  assert.strictEqual(x.$('p').textContent, '[bing-fr]ビング');
  assert.ok(net.log.some((l) => l.url.startsWith('https://edge.microsoft.com')));
  assert.ok(!net.log.some((l) => l.url.includes('translateHtml')));
});

test('cache info and clearing work', async () => {
  const x = await world({ html: '<body><p>キャッシュ確認</p></body>' });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await sleep(400);
  const info = await x.sendToBg({ type: 'cacheInfo' });
  assert.ok(info.entries >= 1 && info.bytes > 0);
  await x.sendToBg({ type: 'clearCache' });
  assert.strictEqual((await x.sendToBg({ type: 'cacheInfo' })).entries, 0);
});

test('manifest is consistent: every referenced file exists and options/popup scripts are present', () => {
  const files = [
    ...manifest.background.scripts,
    ...manifest.content_scripts.flatMap((c) => c.js),
    manifest.browser_action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
  ];
  for (const f of files) assert.ok(fs.existsSync(path.join(root, f)), 'missing ' + f);
  for (const page of [manifest.browser_action.default_popup, manifest.options_ui.page]) {
    const dir = path.dirname(page);
    const html = read(page);
    for (const m of html.matchAll(/<script src="([^"]+)"/g)) assert.ok(fs.existsSync(path.join(root, dir, m[1])), `${page} references missing ${m[1]}`);
  }
});

test('settings: defaults, saving merges, browser language mapping', async () => {
  const S = require('../lib/settings.js');
  const mem = {};
  const storage = { get: async (k) => (k in mem ? { [k]: mem[k] } : {}), set: async (o) => Object.assign(mem, o) };
  assert.strictEqual((await S.load(storage)).engine, 'google');
  await S.save(storage, { engine: 'bing' });
  await S.save(storage, { deeplKey: 'k:fx' });
  assert.deepStrictEqual(await S.load(storage), { ...S.DEFAULTS, engine: 'bing', deeplKey: 'k:fx' });
  assert.strictEqual(S.browserLanguage({ language: 'pt-BR' }), 'pt');
  assert.strictEqual(S.browserLanguage({ language: 'zh-Hant-TW' }), 'zh-TW');
  assert.strictEqual(S.browserLanguage({ language: 'zh' }), 'zh-CN');
  assert.strictEqual(S.target({ targetLanguage: 'de' }, { language: 'en' }), 'de');
  assert.strictEqual(S.target({ targetLanguage: '' }, { language: 'ja-JP' }), 'ja');
});

/* ------------------------------------------------------------ phase 2: rules, UI, hotkeys */
const settle = (ms = 400) => sleep(ms);
const nav = (x, d) => x.navListeners.forEach((l) => l({ frameId: 0, tabId: 1, transitionType: 'link', url: 'https://ja.example/next', ...d }));
const saveSettings = (x, patch) => x.w.browser.storage.local.set({ settings: { ...require('../lib/settings.js').DEFAULTS, ...(x.store.settings || {}), ...patch } });

test('rules: sites, languages, subdomains and precedence', () => {
  const R = require('../lib/rules.js');
  const s = { neverSites: ['bad.com'], alwaysSites: { 'ja.example': 'de' }, alwaysLangs: ['ko'], neverLangs: ['fr'], pagePrompt: true };
  const d = (host, lang) => R.decide({ settings: s, host, lang, target: 'en' });
  assert.deepStrictEqual(d('x.ja.example', 'ja'), { action: 'translate', target: 'de' });
  assert.strictEqual(d('bad.com', 'ja').action, 'none');
  assert.strictEqual(d('notbad.com', 'ja').action, 'ask'); // suffix match must respect the dot
  assert.strictEqual(d('a.com', 'ko-KR').action, 'translate');
  assert.strictEqual(d('a.com', 'fr').action, 'none');
  assert.strictEqual(d('a.com', 'en-GB').action, 'none');
  assert.strictEqual(d('a.com', 'und').action, 'none');
  // an "always" site applies even when the page is detected as the target language, or undetermined
  assert.deepStrictEqual(d('ja.example', 'en'), { action: 'translate', target: 'de' });
  assert.deepStrictEqual(d('ja.example', 'und'), { action: 'translate', target: 'de' });
  assert.strictEqual(d('bad.com', 'en').action, 'none');
  assert.strictEqual(R.decide({ settings: { ...s, pagePrompt: false }, host: 'a.com', lang: 'ja', target: 'en' }).action, 'none');
});

test('dictionary: whole words, longest first, case-insensitive, comments ignored', () => {
  const R = require('../lib/rules.js');
  const f = R.dictionaryApplier('# c\nart => Kunst\nKyoto University => Kyōto University\nKyoto => Kioto');
  assert.strictEqual(f('The party art, Kyoto University and Kyoto'), 'The party Kunst, Kyōto University and Kioto');
  assert.strictEqual(R.dictionaryApplier(''), null);
});

test('a page in another language gets the "translate this page?" card; the Translate button starts translation', async () => {
  const x = await world({ html: '<body><p id=p>確認</p></body>' });
  await settle();
  const host = x.doc.querySelector('hermeneus-ui');
  assert.ok(host, 'card host exists');
  assert.strictEqual(host.getAttribute('translate'), 'no');
  const card = host.shadowRoot.querySelector('.h-card');
  assert.ok(/Japanese/.test(card.textContent) && /English/.test(card.textContent), card.textContent);
  assert.strictEqual(x.$('p').textContent, '確認'); // nothing translated yet
  card.querySelector('.h-primary').click();
  await settle();
  assert.strictEqual(x.$('p').textContent, '[en]確認');
  assert.ok(!host.shadowRoot.querySelector('.h-card'), 'card closed');
  assert.ok(!/h-card|Translate this page/.test(x.$('p').textContent), 'page translator leaves our own UI alone');
});

test('no card when the page is already in the target language, on a "never" site, or with the prompt switched off', async () => {
  const same = await world({ lang: 'en' });
  await settle();
  assert.ok(!same.doc.querySelector('hermeneus-ui'));
  const never = await world({ storage: { settings: { neverSites: ['ja.example'] } } });
  await settle();
  assert.ok(!never.doc.querySelector('hermeneus-ui'));
  const off = await world({ storage: { settings: { pagePrompt: false } } });
  await settle();
  assert.ok(!off.doc.querySelector('hermeneus-ui'));
});

test('card "More…" saves a rule and, for always-rules, translates at once', async () => {
  const x = await world({ html: '<body><p id=p>言語</p></body>' });
  await settle();
  const sel = x.doc.querySelector('hermeneus-ui').shadowRoot.querySelector('select');
  sel.value = 'alwaysLang';
  sel.dispatchEvent(new x.w.Event('change'));
  await settle();
  assert.deepStrictEqual(x.store.settings.alwaysLangs, ['ja']);
  assert.strictEqual(x.$('p').textContent, '[en]言語');
  const y = await world({ html: '<body><p id=p>言語</p></body>' });
  await settle();
  const s2 = y.doc.querySelector('hermeneus-ui').shadowRoot.querySelector('select');
  s2.value = 'neverSite';
  s2.dispatchEvent(new y.w.Event('change'));
  await settle();
  assert.deepStrictEqual(y.store.settings.neverSites, ['ja.example']);
  assert.strictEqual(y.$('p').textContent, '言語');
});

test('"always translate this site" works on a page detected as the target language (mixed-language sites)', async () => {
  const x = await world({ html: '<body><p id=p>混在</p></body>', lang: 'en', storage: { settings: { alwaysSites: { 'ja.example': '' } } } });
  await settle(700);
  assert.strictEqual(x.$('p').textContent, '[en]混在');
});

test('text already in the target language is not sent to the engine; other text on the same page still is', async () => {
  net.log = [];
  const x = await world({ html: '<body><p id=a>This sentence is already in English.</p><p id=b>日本語の文</p><p id=c>Hi</p></body>', storage: { settings: { alwaysSites: { 'ja.example': '' } } } });
  await settle(700);
  const sentText = net.log.filter((l) => l.url.includes('translateHtml')).map((l) => l.body).join(' ');
  assert.ok(!sentText.includes('already in English'), 'English text was sent');
  assert.ok(sentText.includes('日本語の文'));
  assert.ok(sentText.includes('Hi'), 'short text the detector is unsure about still goes to the engine');
  assert.strictEqual(x.$('a').textContent, 'This sentence is already in English.');
  assert.strictEqual(x.$('b').textContent, '[en]日本語の文');
  const d = await x.sendToBg({ type: 'diagnostics' });
  assert.strictEqual(d.skippedSameLanguage, 1);
});

test('old "autoSites" storage is migrated into the always-translate rules', async () => {
  const x = await world({ html: '<body><p id=p>移行</p></body>', storage: { autoSites: { 'ja.example': 'fr' } } });
  await settle(700);
  assert.deepStrictEqual(x.store.settings.alwaysSites, { 'ja.example': 'fr' });
  assert.strictEqual('autoSites' in x.store, false);
  assert.strictEqual(x.$('p').textContent, '[fr]移行');
});

test('setAuto / getAuto still work and can be undone; never and always exclude each other', async () => {
  const x = await world({});
  await x.sendToBg({ type: 'setAuto', host: 'a.com', enabled: true, target: 'de' });
  assert.deepStrictEqual(x.store.settings.alwaysSites, { 'a.com': 'de' });
  assert.strictEqual((await x.sendToBg({ type: 'getAuto', host: 'sub.a.com' })).enabled, true);
  await x.sendToBg({ type: 'rule', kind: 'neverSite', host: 'a.com', enabled: true });
  assert.deepStrictEqual(x.store.settings.alwaysSites, {});
  assert.deepStrictEqual(x.store.settings.neverSites, ['a.com']);
  await x.sendToBg({ type: 'rule', kind: 'alwaysSite', host: 'a.com', enabled: true, target: 'en' });
  assert.deepStrictEqual(x.store.settings.neverSites, []);
});

test('following a link on the same site keeps translating; another site or a typed address does not', async () => {
  const x = await world({ html: '<body><p id=p>続き</p></body>', storage: { settings: { pagePrompt: false } } });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await settle();
  nav(x, { url: 'https://ja.example/page2' });
  assert.strictEqual((await x.sendToBg({ type: 'getTabState', tabId: 1 })).active, true);
  nav(x, { url: 'https://other.example/', transitionType: 'link' });
  assert.strictEqual((await x.sendToBg({ type: 'getTabState', tabId: 1 })).active, false);
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await settle(100);
  nav(x, { url: 'https://ja.example/x', transitionType: 'typed' });
  assert.strictEqual((await x.sendToBg({ type: 'getTabState', tabId: 1 })).active, false);
  await saveSettings(x, { followLinks: false });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await settle(100);
  nav(x, { url: 'https://ja.example/y' });
  assert.strictEqual((await x.sendToBg({ type: 'getTabState', tabId: 1 })).active, false);
});

test('dictionary is applied to translated page text (cache stays untouched)', async () => {
  const x = await world({ html: '<body><p id=p>京都大学</p></body>', storage: { settings: { pagePrompt: false, dictionary: '[en]京都大学 => Kyōto University' } } });
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await settle();
  assert.strictEqual(x.$('p').textContent, 'Kyōto University');
});

test('selection: button appears, panel translates, Copy works; editable fields can be replaced', async () => {
  const x = await world({ html: '<body><p id=p>選択したい文章</p><textarea id=t>こんにちは世界</textarea></body>', storage: { settings: { pagePrompt: false } } });
  await settle();
  const w = x.w;
  // select the paragraph text
  const range = x.doc.createRange();
  range.selectNodeContents(x.$('p'));
  range.getClientRects = () => [{ left: 10, right: 100, top: 10, bottom: 30 }];
  w.getSelection().removeAllRanges();
  w.getSelection().addRange(range);
  x.doc.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true }));
  await settle(100);
  const ui = x.doc.querySelector('hermeneus-ui').shadowRoot;
  const bubble = ui.querySelector('.h-bubble');
  assert.ok(bubble, 'bubble shown');
  bubble.click();
  await settle();
  assert.strictEqual(ui.querySelector('.h-body').textContent, '[en]選択したい文章');
  assert.strictEqual(x.$('p').textContent, '選択したい文章', 'page text untouched');
  // textarea: select all, open the panel via the message, then replace
  const t = x.$('t');
  t.focus();
  t.setSelectionRange(0, t.value.length);
  w.getSelection().removeAllRanges();
  x.contentListeners.forEach((l) => l({ type: 'translateSelection' }));
  await settle();
  const replace = [...ui.querySelectorAll('.h-btn')].find((b) => /Replace/.test(b.textContent));
  assert.ok(replace, 'replace offered in a text field');
  replace.click();
  assert.strictEqual(t.value, '[en]こんにちは世界');
});

test('selection mode "off" shows nothing; "auto" opens the panel directly', async () => {
  const mk = async (mode) => {
    const x = await world({ html: '<body><p id=p>自動表示</p></body>', storage: { settings: { pagePrompt: false, selection: mode } } });
    await settle(100);
    const range = x.doc.createRange();
    range.selectNodeContents(x.$('p'));
    range.getClientRects = () => [{ left: 10, right: 100, top: 10, bottom: 30 }];
    x.w.getSelection().addRange(range);
    x.doc.dispatchEvent(new x.w.MouseEvent('mouseup', { bubbles: true }));
    await settle(300);
    return x.doc.querySelector('hermeneus-ui');
  };
  assert.strictEqual(await mk('off'), null);
  const auto = await mk('auto');
  assert.ok(auto.shadowRoot.querySelector('.h-panel'));
  assert.strictEqual(auto.shadowRoot.querySelector('.h-body').textContent, '[en]自動表示');
});

test('hover: holding the key over text translates it; over translated text, the other key shows the original', async () => {
  const x = await world({ html: '<body><p id=p>ホバー文</p><img id=i alt="画像の説明" src="data:,"></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  const w = x.w;
  let under = x.$('p');
  x.doc.elementFromPoint = () => under;
  x.doc.caretPositionFromPoint = () => ({ offsetNode: under.firstChild, offset: 0 });
  x.doc.dispatchEvent(new w.MouseEvent('mousemove', { clientX: 20, clientY: 20, bubbles: true }));
  x.doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
  await settle();
  const ui = x.doc.querySelector('hermeneus-ui').shadowRoot;
  assert.ok(/\[en\]ホバー文/.test(ui.querySelector('.h-tip').textContent), ui.querySelector('.h-tip').textContent);
  assert.strictEqual(x.$('p').textContent, 'ホバー文');
  // alt text
  x.doc.dispatchEvent(new w.KeyboardEvent('keyup', { key: 'Control', bubbles: true }));
  under = x.$('i');
  x.doc.caretPositionFromPoint = () => null;
  x.doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
  await settle();
  assert.ok(/\[en\]画像の説明/.test(ui.querySelector('.h-tip').textContent), ui.querySelector('.h-tip').textContent);
  // translate the page, then Shift shows the original
  x.doc.dispatchEvent(new w.KeyboardEvent('keyup', { key: 'Control', bubbles: true }));
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await settle();
  assert.strictEqual(x.$('p').textContent, '[en]ホバー文');
  under = x.$('p');
  x.doc.caretPositionFromPoint = () => ({ offsetNode: under.firstChild, offset: 0 });
  x.doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, bubbles: true }));
  await settle(100);
  const tip = ui.querySelector('.h-tip');
  assert.ok(tip && /Original/.test(tip.textContent) && /ホバー文/.test(tip.textContent) && !/\[en\]/.test(tip.textContent), tip && tip.textContent);
});

test('hover: a modifier pressed as part of a shortcut (Ctrl+Shift) does nothing', async () => {
  const x = await world({ html: '<body><p id=p>無反応2</p></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  x.doc.elementFromPoint = () => x.$('p');
  x.doc.caretPositionFromPoint = () => ({ offsetNode: x.$('p').firstChild, offset: 0 });
  x.doc.dispatchEvent(new x.w.MouseEvent('mousemove', { clientX: 5, clientY: 5, bubbles: true }));
  x.doc.dispatchEvent(new x.w.KeyboardEvent('keydown', { key: 'Control', shiftKey: true, ctrlKey: true, bubbles: true }));
  await settle(200);
  assert.strictEqual(x.doc.querySelector('hermeneus-ui'), null);
});

test('hover: keys set to "off" do nothing', async () => {
  const x = await world({ html: '<body><p id=p>無反応</p></body>', storage: { settings: { pagePrompt: false, hoverKey: 'off', originalKey: 'off' } } });
  await settle(100);
  x.doc.elementFromPoint = () => x.$('p');
  x.doc.caretPositionFromPoint = () => ({ offsetNode: x.$('p').firstChild, offset: 0 });
  x.doc.dispatchEvent(new x.w.MouseEvent('mousemove', { clientX: 5, clientY: 5, bubbles: true }));
  x.doc.dispatchEvent(new x.w.KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
  await settle(200);
  assert.strictEqual(x.doc.querySelector('hermeneus-ui'), null);
});

test('hotkeys: toggle, favourite language, swap engine, translate selection; context menu entries', async () => {
  const x = await world({ html: '<body><p id=p>ホットキー</p></body>', storage: { settings: { pagePrompt: false, favorites: ['de', 'fr'], deeplKey: 'k:fx' } } });
  await settle(100);
  const cmd = (name) => Promise.all(x.cmdListeners.map((l) => l(name)));
  await cmd('translate-favorite-1');
  await settle();
  assert.strictEqual(x.$('p').textContent, '[de]ホットキー');
  await cmd('translate-favorite-2'); // another language: re-translate, not toggle off
  await settle();
  assert.strictEqual(x.$('p').textContent, '[fr]ホットキー');
  await cmd('translate-favorite-2'); // same language again: back to the original
  assert.strictEqual(x.$('p').textContent, 'ホットキー');
  await cmd('translate-favorite-3'); // no third favourite: nothing happens
  assert.strictEqual(x.$('p').textContent, 'ホットキー');
  await cmd('toggle-translation');
  await settle();
  assert.strictEqual(x.$('p').textContent, '[en]ホットキー');
  await cmd('swap-engine');
  assert.strictEqual(x.store.settings.engine, 'bing');
  await cmd('swap-engine');
  assert.strictEqual(x.store.settings.engine, 'deepl');
  await cmd('swap-engine');
  assert.strictEqual(x.store.settings.engine, 'google');
  x.sent.length = 0;
  await cmd('translate-selection');
  assert.ok(x.sent.some((s) => s.msg.type === 'translateSelection'));
  assert.deepStrictEqual(x.menuItems.map((m) => m.id), ['h-selection', 'h-page']);
  x.sent.length = 0;
  await x.menuClicks[0]({ menuItemId: 'h-selection', selectionText: 'abc', frameId: 3 }, { id: 1 });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(x.sent[0])), { msg: { type: 'translateSelection', text: 'abc' }, opts: { frameId: 3 } });
});

test('backup: settings round-trip through the options page sanitiser; unknown or mistyped keys are dropped', () => {
  // options.js is a page script; evaluate just its pure helper in a fresh context
  const src = read('options/options.js');
  const fn = src.slice(src.indexOf('function sanitizeBackup'), src.indexOf('async function importBackup'));
  const ctx = vm.createContext({ HSettings: require('../lib/settings.js') });
  vm.runInContext(fn, ctx);
  const clean = ctx.sanitizeBackup({ hermeneus: 1, settings: { engine: 'bing', favorites: ['de', 3], neverSites: ['a.com'], alwaysSites: { 'b.com': 'de' }, evil: 1, diskCache: 'yes', selection: 'auto' } });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(clean)), { engine: 'bing', neverSites: ['a.com'], alwaysSites: { 'b.com': 'de' }, selection: 'auto' });
  assert.strictEqual(ctx.sanitizeBackup({ settings: {} }), null);
});

test('manifest: content css exists, commands and permissions declared', () => {
  assert.ok(manifest.content_scripts[0].css.every((f) => fs.existsSync(path.join(root, f))));
  assert.strictEqual(manifest.web_accessible_resources, undefined); // the in-page UI needs no stylesheet from the extension
  assert.ok(manifest.permissions.includes('contextMenus'));
  for (const c of ['toggle-translation', 'translate-selection', 'translate-favorite-1', 'swap-engine']) assert.ok(manifest.commands[c], c);
});


/* -------------------------------------------- language filters and the translated-from mark */
const onSite = (extra = {}) => ({ settings: { pagePrompt: false, alwaysSites: { 'ja.example': '' }, ...extra } });
const sentToGoogle = () => net.log.filter((l) => l.url.includes('translateHtml')).map((l) => l.body).join(' ');

test('filters: filterFor and allowed (modes, site override, aliases, empty "only" list)', () => {
  const R = require('../lib/rules.js');
  const s = { langFilter: { mode: 'exclude', langs: ['es', 'iw'], sites: { 'youtube.com': { mode: 'only', langs: ['ja', 'ko'] }, 'x.com': { mode: 'off' } } } };
  const g = R.filterFor(s, 'a.com');
  assert.deepStrictEqual(g, { mode: 'exclude', langs: ['es', 'he'] });
  assert.strictEqual(R.allowed(g, 'es-MX'), false);
  assert.strictEqual(R.allowed(g, 'he'), false); // Google says "iw" for Hebrew
  assert.strictEqual(R.allowed(g, 'ja'), true);
  const y = R.filterFor(s, 'www.youtube.com');
  assert.strictEqual(R.allowed(y, 'ja'), true);
  assert.strictEqual(R.allowed(y, 'es'), false);
  assert.strictEqual(R.filterFor(s, 'x.com'), null); // site "off" overrides the global filter
  assert.strictEqual(R.filterFor({ langFilter: { mode: 'only', langs: [] } }, 'a.com'), null);
  assert.strictEqual(R.allowed(g, null), true); // unknown language is never blocked
  assert.strictEqual(R.allowed(null, 'ja'), true);
  assert.strictEqual(R.filterFor({}, 'a.com'), null);
});

test('filter "exclude": confidently recognised text in that language is left alone and never sent', async () => {
  net.log = [];
  const x = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ langFilter: { mode: 'exclude', langs: ['ja'], sites: {} } }) });
  await settle(700);
  assert.strictEqual(x.$('p').textContent, '日本語の文');
  assert.ok(!sentToGoogle().includes('日本語の文'));
  assert.strictEqual((await x.sendToBg({ type: 'diagnostics' })).skippedByFilter, 1);
});

test('filter "only": other languages are left alone, listed ones are translated', async () => {
  const no = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ langFilter: { mode: 'only', langs: ['ko'], sites: {} } }) });
  await settle(700);
  assert.strictEqual(no.$('p').textContent, '日本語の文');
  const yes = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ langFilter: { mode: 'only', langs: ['ja'], sites: {} } }) });
  await settle(700);
  assert.strictEqual(yes.$('p').textContent, '[en]日本語の文');
});

test('filter: the engine\'s own language guess applies when local detection was unsure (short text)', async () => {
  net.log = [];
  const x = await world({ html: '<body><p id=p>Hola</p></body>', storage: onSite({ langFilter: { mode: 'exclude', langs: ['ja'], sites: {} } }) });
  await settle(700);
  // the mock engine reports every text as Japanese, so the filter discards the result
  assert.ok(sentToGoogle().includes('Hola'), 'short text goes to the engine');
  assert.strictEqual(x.$('p').textContent, 'Hola');
});

test('filter: a per-site entry replaces the global one; "off" on a site translates everything there', async () => {
  const x = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ langFilter: { mode: 'exclude', langs: ['ja'], sites: { 'ja.example': { mode: 'off', langs: [] } } } }) });
  await settle(700);
  assert.strictEqual(x.$('p').textContent, '[en]日本語の文');
  const y = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ langFilter: { mode: 'off', langs: [], sites: { 'ja.example': { mode: 'exclude', langs: ['ja'] } } } }) });
  await settle(700);
  assert.strictEqual(y.$('p').textContent, '日本語の文');
});

test('filter does not apply to text the user translates on purpose (selection, hover)', async () => {
  const x = await world({ storage: onSite({ langFilter: { mode: 'exclude', langs: ['ja'], sites: {} } }) });
  const r = await x.sendToBg({ type: 'translate', units: [['日本語の文']], to: 'en' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.results)), [['[en]日本語の文']]);
});

test('mark: "all" puts the source language on translated blocks, Show original removes it, unchanged text gets none', async () => {
  const x = await world({ html: '<body><p id=p>日本語の文</p><p id=e>This sentence is already in English.</p></body>', storage: onSite({ sourceBadge: 'all' }) });
  await settle(700);
  assert.strictEqual(x.$('p').getAttribute('data-hermeneus-from'), 'JA');
  assert.strictEqual(x.$('p').textContent, '[en]日本語の文'); // text itself is not touched
  assert.strictEqual(x.$('e').hasAttribute('data-hermeneus-from'), false);
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: false });
  assert.strictEqual(x.$('p').hasAttribute('data-hermeneus-from'), false);
});

test('mark: default is YouTube only; "off" never marks', async () => {
  const dflt = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({}) });
  await settle(700);
  assert.strictEqual(dflt.$('p').hasAttribute('data-hermeneus-from'), false); // ja.example is not YouTube
  const off = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ sourceBadge: 'off' }) });
  await settle(700);
  assert.strictEqual(off.$('p').hasAttribute('data-hermeneus-from'), false);
});

test('mark: where a pill would become a flex/box item, a text prefix is used and Show original restores the text', async () => {
  const x = await world({ html: '<body><div id=p style="display:flex">日本語の文</div></body>', storage: onSite({ sourceBadge: 'all' }) });
  await settle(700);
  assert.strictEqual(x.$('p').hasAttribute('data-hermeneus-from'), false);
  assert.strictEqual(x.$('p').textContent, 'JA \u00b7 [en]日本語の文');
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: false });
  assert.strictEqual(x.$('p').textContent, '日本語の文');
});


/* ------------------------------------------ YouTube behaviour, stricter marks, kept elements */
const YT = 'https://www.youtube.com/watch?v=abc';
const ytOn = (youtube = {}, extra = {}) => ({ settings: { pagePrompt: false, alwaysSites: { 'youtube.com': '' }, ...extra, youtube: { enabled: true, markTitlesOnly: true, keepChannelNames: true, extraSkipSelectors: '', ...youtube } } });

test('youtube.js: the selector to skip depends on host, master switch, channel toggle and the extra list', () => {
  const { w } = { w: null };
  const load = () => {
    const ctx = vm.createContext({ window: {}, location: { hostname: 'www.youtube.com' }, browser: { storage: { onChanged: { addListener() {} } } } });
    ctx.window = ctx;
    vm.runInContext(read('content/youtube.js'), ctx);
    return ctx.HC.youtube;
  };
  const Y = load();
  const sel = (youtube, host = 'www.youtube.com') => Y.skipSelector({ youtube }, host);
  assert.ok(/a\[href\^="\/@"\]/.test(sel({ enabled: true, keepChannelNames: true })));
  assert.strictEqual(sel({ enabled: true, keepChannelNames: false }), '');
  assert.strictEqual(sel({ enabled: false, keepChannelNames: true }), '');
  assert.strictEqual(sel({ enabled: true, keepChannelNames: true }, 'example.com'), '');
  assert.strictEqual(sel({ enabled: true, keepChannelNames: false, extraSkipSelectors: '.a\n\n  .b  \n#! a comment' }), '.a, .b');
  void w;
});

test('kept elements: inline ones give context, block-level ones (and everything inside them) are left untouched', async () => {
  const x = await world({ html: '<body><p id=p>これは<a class=keep id=k>固有名詞</a>です</p><div class=keep id=b><div id=inner>内側の文章</div></div><div id=other>別の文章</div></body>', storage: { settings: { pagePrompt: false } } });
  x.w.HC.page.setSkipSelector('.keep');
  await x.sendToBg({ type: 'setTabState', tabId: 1, active: true, target: 'en' });
  await settle(700);
  assert.strictEqual(x.$('k').textContent.trim(), '固有名詞'); // at most a joining space is added
  assert.strictEqual(x.$('inner').textContent, '内側の文章');
  assert.strictEqual(x.$('other').textContent, '[en]別の文章');
  assert.ok(x.$('p').textContent.includes('[en]これは') && x.$('p').textContent.includes('固有名詞'));
  x.w.HC.page.setSkipSelector('<<not a selector');
  x.w.HC.page.setSkipSelector('');
});

test('youtube: titles are marked, the channel/view row is not (titles only), and turning it off marks nothing', async () => {
  const html = '<body><h3><span id=t>日本語のタイトル</span></h3><div id=m>三日前</div></body>';
  const a = await world({ html, pageUrl: YT, storage: ytOn() });
  await settle(700);
  assert.strictEqual(a.$('t').parentElement.getAttribute('data-hermeneus-from'), 'JA');
  assert.strictEqual(a.$('m').hasAttribute('data-hermeneus-from'), false);
  assert.strictEqual(a.$('m').textContent, '[en]三日前'); // still translated, just not marked
  const b = await world({ html, pageUrl: YT, storage: ytOn({ markTitlesOnly: false }) });
  await settle(700);
  assert.strictEqual(b.$('m').getAttribute('data-hermeneus-from'), 'JA');
  const c = await world({ html, pageUrl: YT, storage: ytOn({ enabled: false }) });
  await settle(700);
  assert.strictEqual(c.$('t').parentElement.hasAttribute('data-hermeneus-from'), false);
  assert.strictEqual(c.$('t').textContent, '[en]日本語のタイトル');
});

test('youtube: channel names stay untouched; switching the toggle re-translates the open page', async () => {
  const html = '<body><div><a id=c href="/@somechannel">日本語チャンネル</a></div><div id=v>動画の説明文</div></body>';
  const x = await world({ html, pageUrl: YT, storage: ytOn() });
  await settle(700);
  assert.strictEqual(x.$('c').textContent, '日本語チャンネル');
  assert.strictEqual(x.$('v').textContent, '[en]動画の説明文');
  await saveSettings(x, { youtube: { enabled: true, markTitlesOnly: true, keepChannelNames: false, extraSkipSelectors: '' } });
  await settle(700);
  assert.strictEqual(x.$('c').textContent, '[en]日本語チャンネル');
  await saveSettings(x, { youtube: { enabled: true, markTitlesOnly: true, keepChannelNames: true, extraSkipSelectors: '#v' } });
  await settle(700);
  assert.strictEqual(x.$('c').textContent, '日本語チャンネル');
  assert.strictEqual(x.$('v').textContent, '動画の説明文');
});

test('mark: punctuation/case-only "translations" are ignored and the page keeps its own wording', async () => {
  const x = await world({ html: '<body><p id=p>Hello, World</p></body>', storage: onSite({ sourceBadge: 'all' }) });
  await settle(700);
  assert.strictEqual(x.$('p').textContent, 'Hello, World');
  assert.strictEqual(x.$('p').hasAttribute('data-hermeneus-from'), false);
});

test('mark: short text whose language is not confirmed is translated but not marked; long unconfirmed text is', async () => {
  const x = await world({ html: '<body><p id=s>Äpfel essen</p><p id=l>Dies ist ein längerer deutscher Satz über Äpfel.</p></body>', storage: onSite({ sourceBadge: 'all' }) });
  await settle(700);
  assert.ok(x.$('s').textContent.startsWith('[en]'));
  assert.strictEqual(x.$('s').hasAttribute('data-hermeneus-from'), false);
  assert.strictEqual(x.$('l').getAttribute('data-hermeneus-from'), 'JA'); // the mock engine reports every text as Japanese
});

test('mark debugging: decisions are recorded only when asked, and appear under diagnostics', async () => {
  const off = await world({ html: '<body><p id=p>日本語の文</p></body>', storage: onSite({ sourceBadge: 'all' }) });
  await settle(700);
  assert.deepStrictEqual(JSON.parse(JSON.stringify((await off.sendToBg({ type: 'diagnostics' })).marks)), []);
  const on = await world({ html: '<body><p id=p>日本語の文</p><p id=q>Äpfel essen</p></body>', storage: onSite({ sourceBadge: 'all', debugMarks: true }) });
  await settle(700);
  const marks = (await on.sendToBg({ type: 'diagnostics' })).marks;
  assert.ok(marks.some((m) => /^marked JA/.test(m.decision) && m.orig === '日本語の文' && m.sure === true), JSON.stringify(marks));
  assert.ok(marks.some((m) => /short text/.test(m.decision) && m.sure === false), JSON.stringify(marks));
});


/* ------------------------------------------------ selection button on strict-CSP, shadow-DOM pages */
const selectAll = (x, el) => {
  const range = x.doc.createRange();
  range.selectNodeContents(el);
  range.getClientRects = () => [{ left: 10, right: 100, top: 10, bottom: 30 }];
  x.w.getSelection().removeAllRanges();
  x.w.getSelection().addRange(range);
};

test('selection button: styled inline (no stylesheet needed), so it is positioned and visible even if the page blocks extension styles', async () => {
  const x = await world({ html: '<body><p id=p>選択する文</p></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  selectAll(x, x.$('p'));
  x.doc.dispatchEvent(new x.w.MouseEvent('mouseup', { bubbles: true }));
  await settle(150);
  const shadow = x.doc.querySelector('hermeneus-ui').shadowRoot;
  assert.strictEqual(shadow.querySelector('link, style'), null, 'no stylesheet of any kind');
  const holder = shadow.querySelector('.h-bubble').parentElement;
  assert.strictEqual(holder.style.position, 'fixed');
  assert.ok(Number(holder.style.zIndex) > 1000000);
  assert.ok(holder.style.left.endsWith('px') && holder.style.top.endsWith('px'));
  shadow.querySelector('.h-bubble').click();
  await settle();
  const panel = shadow.querySelector('.h-panel');
  assert.strictEqual(panel.style.position, 'fixed');
  assert.ok(panel.style.background, 'panel has its own background');
  assert.strictEqual(shadow.querySelector('.h-body').textContent, '[en]選択する文');
});

test('selection button: appears from a selection change alone when the page swallows mouse events', async () => {
  const x = await world({ html: '<body><p id=p>マウス無し</p></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  selectAll(x, x.$('p'));
  x.doc.dispatchEvent(new x.w.Event('selectionchange'));
  await settle(600);
  assert.ok(x.doc.querySelector('hermeneus-ui').shadowRoot.querySelector('.h-bubble'));
  // while the mouse button is down the selection is still being dragged: no button yet
  const y = await world({ html: '<body><p id=p>ドラッグ中</p></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  y.doc.dispatchEvent(new y.w.MouseEvent('mousedown', { bubbles: true }));
  selectAll(y, y.$('p'));
  y.doc.dispatchEvent(new y.w.Event('selectionchange'));
  await settle(600);
  assert.strictEqual(y.doc.querySelector('hermeneus-ui'), null);
});

test('selection button: not re-created for the same selection, and not closed by a scroll right after it appears', async () => {
  const x = await world({ html: '<body><p id=p>安定した表示</p></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  selectAll(x, x.$('p'));
  x.doc.dispatchEvent(new x.w.MouseEvent('mouseup', { bubbles: true }));
  await settle(150);
  const shadow = x.doc.querySelector('hermeneus-ui').shadowRoot;
  const first = shadow.querySelector('.h-bubble');
  x.w.dispatchEvent(new x.w.Event('scroll'));
  assert.ok(shadow.querySelector('.h-bubble') === first, 'an early scroll does not dismiss it');
  x.doc.dispatchEvent(new x.w.Event('selectionchange'));
  await settle(500);
  assert.strictEqual(shadow.querySelector('.h-bubble'), first, 'same button, not rebuilt');
  x.w.dispatchEvent(new x.w.Event('scroll'));
  assert.strictEqual(shadow.querySelector('.h-bubble'), null, 'a later scroll does');
});

test('replace works for a text field that lives inside a shadow root', async () => {
  const x = await world({ html: '<body><div id=h></div></body>', storage: { settings: { pagePrompt: false } } });
  await settle(100);
  const sr = x.$('h').attachShadow({ mode: 'open' });
  sr.innerHTML = '<textarea id=t>シャドウ内</textarea>';
  const t = sr.getElementById('t');
  t.focus();
  t.setSelectionRange(0, t.value.length);
  x.contentListeners.forEach((l) => l({ type: 'translateSelection' }));
  await settle();
  const ui = x.doc.querySelector('hermeneus-ui').shadowRoot;
  const replace = [...ui.querySelectorAll('.h-btn')].find((b) => /Replace/.test(b.textContent));
  assert.ok(replace, 'replace offered');
  replace.click();
  assert.strictEqual(t.value, '[en]シャドウ内');
});


run();
