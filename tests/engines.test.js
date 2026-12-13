'use strict';
const assert = require('assert');
const { test, run } = require('./harness.js');

/* ---- virtual time: setTimeout fires immediately but advances a fake clock ---- */
let clock = 5_000_000;
const realSetTimeout = setTimeout;
global.setTimeout = (fn, ms = 0) => realSetTimeout(() => { clock += ms; fn(); }, 0);
Date.now = () => clock;

const codec = require('../lib/textcodec.js');
const E = require('../background/engines.js');
const { createScheduler } = require('../background/scheduler.js');
const { createCache } = require('../background/cache.js');
const { createTranslator } = require('../background/translator.js');

/* ---- mock network ------------------------------------------------------------------ */
const KEY = 'AIzaSy' + 'x'.repeat(33);
const net = { log: [], google: 'normal', widget: 'ok', bing: 'normal', deepl: 'normal', gtx: 'normal', throttleUntil: 0 };
const res = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) });
// A real translator keeps edge whitespace outside the translated words; the mock does the same.
const tag = (to, s) => s.replace(/^(\s*)([\s\S]*?)(\s*)$/, (m, a, b, c) => `${a}[${to}]${b}${c}`);

function googleHtml(body) {
  const [[wires, from, to]] = JSON.parse(body);
  const out = wires.map((w) => {
    const marks = [...w.matchAll(/<a i=(\d+)>([\s\S]*?)<\/a>/g)].map((m) => ({ i: +m[1], t: codec.unescapeHtml(m[2]) }));
    if (!marks.length) {
      const t = codec.unescapeHtml(w.replace(/^<pre>|<\/pre>$/g, ''));
      const tr = codec.escapeHtml(tag(to, t));
      return net.google === 'echo' ? `<pre><b>${tr}</b><i>${codec.escapeHtml(t)}</i></pre>` : `<pre>${tr}</pre>`;
    }
    let list = marks.map((m) => `<a i=${m.i}>${codec.escapeHtml(tag(to, m.t))}</a>`);
    const orig = marks.map((m) => `<a i=${m.i}>${codec.escapeHtml(m.t)}</a>`);
    if (net.google === 'reorder') list = list.reverse();
    if (net.google === 'dropMarker') list = list.slice(0, -1);
    if (net.google === 'echo') return `<pre><b>${list.join('')}</b><i>${orig.join('')}</i></pre>`;
    return `<pre>${list.join('')}</pre>`;
  });
  return [out, out.map(() => 'ja')];
}

function gtx(url, init) {
  const u = new URL(url);
  const q = init.method === 'POST' ? decodeURIComponent(init.body.slice(2).replace(/\+/g, '%20')) : u.searchParams.get('q');
  const to = u.searchParams.get('tl');
  const lines = q.split('\n');
  return [lines.map((l, i) => [tag(to, l) + (i < lines.length - 1 ? '\n' : ''), l]), null, 'ja'];
}

function bingReply(wires) {
  return wires.map((w) => ({
    detectedLanguage: { language: 'ja', score: 1 },
    translations: [{ text: w.replace(/>([^<]+)</g, (m, t) => `>${codec.escapeHtml(tag('x', codec.unescapeHtml(t)))}<`), to: 'x' }],
  }));
}

function deeplReply(params) {
  const to = params.get('target_lang');
  return { translations: params.getAll('text').map((w) => ({ detected_source_language: 'JA', text: /<x /.test(w) ? w.replace(/(<x i="\d+">)([^<]*)/g, (m, a, t) => a + codec.escapeHtml(tag(to, codec.unescapeHtml(t)))) : codec.escapeHtml(tag(to, codec.unescapeHtml(w))) })) };
}

global.fetch = async (url, init = {}) => {
  url = String(url);
  const entry = { url, method: init.method || 'GET', headers: init.headers || {}, body: init.body, at: clock };
  net.log.push(entry);
  if (url.startsWith('https://translate.googleapis.com/_/translate_http')) {
    return net.widget === 'ok' ? res(`var a={'x-goog-api-key':'${KEY}'};`) : res('nothing here');
  }
  if (url.startsWith('https://translate-pa.googleapis.com/v1/translateHtml')) {
    if (clock < net.throttleUntil) return res({}, 429);
    if (/^status:/.test(net.google)) return res({}, +net.google.slice(7));
    if (net.google === 'badshape') return res({ nope: 1 });
    if (init.headers['X-goog-api-key'] !== KEY) return res({}, 403);
    return res(googleHtml(init.body));
  }
  if (url.startsWith('https://translate.googleapis.com/translate_a/single') || url.startsWith('https://translate.google.com/translate_a/single')) {
    if (net.gtx === '429') return res({}, 429);
    return res(gtx(url, init));
  }
  if (url.startsWith('https://edge.microsoft.com/translate/translatetext')) {
    if (net.bing !== 'normal') return res({}, +net.bing);
    return res(bingReply(JSON.parse(init.body)));
  }
  if (/^https:\/\/api(-free)?\.deepl\.com\/v2\/translate$/.test(url)) {
    const key = (init.headers.Authorization || '').replace('DeepL-Auth-Key ', '');
    if (net.deepl !== 'normal') return res({}, +net.deepl);
    if (key !== 'good-key:fx' && key !== 'pro-key') return res({}, 403);
    return res(deeplReply(new URLSearchParams(init.body)));
  }
  throw new Error('unexpected URL ' + url);
};

/* ---- harness ----------------------------------------------------------------------- */
function make(settings = {}) {
  const scheduler = createScheduler();
  const cache = createCache({});
  const t = createTranslator({ engines: E.ENGINES, scheduler, cache, codec, splitLong: E.splitLong, getSettings: async () => settings });
  return { ...t, cache };
}
function reset() {
  net.log = []; net.google = 'normal'; net.widget = 'ok'; net.bing = 'normal'; net.deepl = 'normal'; net.gtx = 'normal'; net.throttleUntil = 0;
  Object.assign(E.googleKey, { value: null, fetchedAt: 0, failedAt: 0, pending: null });
  E.GTX_STRATEGIES.forEach((s) => { s.fails = 0; s.blockedUntil = 0; });
}
const calls = (prefix) => net.log.filter((l) => l.url.startsWith(prefix));
const html = () => calls('https://translate-pa.googleapis.com');

/* ---- Google ------------------------------------------------------------------------ */
test('google: a block is sent as ONE marked-up string and mapped back segment by segment', async () => {
  reset();
  const T = make();
  const r = await T.translateUnits({ units: [['Click ', 'here', ' now']], to: 'en', engine: 'google' });
  assert.deepStrictEqual(r.results, [['[en]Click', '[en]here', '[en]now']]);
  assert.strictEqual(r.error, null);
  assert.strictEqual(r.langs[0], 'ja');
  const h = html();
  assert.strictEqual(h.length, 1);
  assert.strictEqual(h[0].method, 'POST');
  assert.strictEqual(h[0].headers['Content-Type'], 'application/json+protobuf');
  assert.strictEqual(h[0].headers['X-goog-api-key'], KEY);
  assert.deepStrictEqual(JSON.parse(h[0].body), [[['<pre><a i=0>Click </a><a i=1>here</a><a i=2> now</a></pre>'], 'auto', 'en'], 'te']);
});

test('google: the widget key is fetched once and reused', async () => {
  reset();
  const T = make();
  await T.translateUnits({ units: [['一']], to: 'en' });
  await T.translateUnits({ units: [['二']], to: 'en' });
  assert.strictEqual(calls('https://translate.googleapis.com/_/translate_http').length, 1);
});

test('google: sentence-echo replies (<b>translated</b><i>original</i>) are understood', async () => {
  reset(); net.google = 'echo';
  const r = await make().translateUnits({ units: [['A ', 'B'], ['C']], to: 'de' });
  assert.deepStrictEqual(r.results, [['[de]A', '[de]B'], ['[de]C']]);
});

test('google: markers returned in a different order still land on the right segments', async () => {
  reset(); net.google = 'reorder';
  const r = await make().translateUnits({ units: [['A', 'B', 'C']], to: 'fr' });
  assert.deepStrictEqual(r.results, [['[fr]A', '[fr]B', '[fr]C']]);
});

test('google: when a marker is lost, that block is retried segment by segment', async () => {
  reset(); net.google = 'dropMarker';
  const r = await make().translateUnits({ units: [['One ', 'two', ' three'], ['solo']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]One', '[en]two', '[en]three'], ['[en]solo']]);
  assert.strictEqual(r.error, null);
  const bodies = html().map((h) => JSON.parse(h.body)[0][0]);
  assert.ok(bodies.length >= 2, 'a second round of requests was needed');
  assert.ok(bodies.slice(1).flat().every((w) => !/<a i=/.test(w)), 'second round is marker-free');
});

test('google: no widget key => marker-free fallback endpoint carries the work', async () => {
  reset(); net.widget = 'bad';
  const r = await make().translateUnits({ units: [['Click ', 'here']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]Click', '[en]here']]);
  assert.strictEqual(html().length, 0);
  assert.ok(calls('https://translate.googleapis.com/translate_a/single').length >= 1);
});

test('google: key rejected (403) => fallback now, and the failed path is not hammered', async () => {
  reset(); net.google = 'status:403';
  const T = make();
  const r = await T.translateUnits({ units: [['x1']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]x1']]);
  const first = html().length;
  await T.translateUnits({ units: [['x2']], to: 'en' });
  assert.ok(html().length <= first + 0, 'no new attempts on the HTML path while the key is parked');
});

test('google: throttled (429) => backs off, then falls back instead of failing', async () => {
  reset(); net.google = 'status:429';
  const r = await make().translateUnits({ units: [['待つ']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]待つ']]);
  assert.ok(html().length >= 2, 'retried before giving up on this path: ' + html().length);
});

test('google: unexpected reply shape => fallback', async () => {
  reset(); net.google = 'badshape';
  const r = await make().translateUnits({ units: [['形']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]形']]);
});

test('google: everything blocked => null results plus an error, never garbage', async () => {
  reset(); net.google = 'status:500'; net.widget = 'bad'; net.gtx = '429';
  const r = await make().translateUnits({ units: [['駄目']], to: 'en' });
  assert.strictEqual(r.results[0], null);
  assert.ok(r.error);
});

/* ---- Bing -------------------------------------------------------------------------- */
test('bing: request shape, language mapping, numbered tags from 10', async () => {
  reset();
  const r = await make().translateUnits({ units: [['A ', 'B']], to: 'zh-CN', engine: 'bing' });
  assert.deepStrictEqual(r.results, [['[x]A', '[x]B']]);
  const b = calls('https://edge.microsoft.com')[0];
  assert.strictEqual(new URL(b.url).searchParams.get('to'), 'zh-Hans');
  assert.strictEqual(new URL(b.url).searchParams.has('from'), false, 'auto-detect omits from=');
  assert.deepStrictEqual(JSON.parse(b.body), ['<b10>A </b10><b11>B</b11>']);
  assert.strictEqual(r.langs[0], 'ja');
});

test('bing: HTTP failure surfaces as an error without crashing', async () => {
  reset(); net.bing = '500';
  const r = await make().translateUnits({ units: [['x']], to: 'en', engine: 'bing' });
  assert.strictEqual(r.results[0], null);
  assert.match(r.error, /500/);
});

/* ---- DeepL ------------------------------------------------------------------------- */
test('deepl: without a key it fails clearly and permanently, with no network call', async () => {
  reset();
  const r = await make({}).translateUnits({ units: [['x']], to: 'en', engine: 'deepl' });
  assert.strictEqual(r.results[0], null);
  assert.match(r.error, /API key/);
  assert.strictEqual(r.permanent, true);
  assert.strictEqual(calls('https://api').length, 0);
});

test('deepl: free key uses api-free host, xml tag handling, repeated text params, auth header', async () => {
  reset();
  const r = await make({ deeplKey: 'good-key:fx' }).translateUnits({ units: [['A ', 'B'], ['C']], to: 'pt', engine: 'deepl' });
  assert.deepStrictEqual(r.results, [['[PT-BR]A', '[PT-BR]B'], ['[PT-BR]C']]);
  const d = calls('https://api')[0];
  assert.ok(d.url.startsWith('https://api-free.deepl.com/v2/translate'));
  assert.strictEqual(d.headers.Authorization, 'DeepL-Auth-Key good-key:fx');
  const p = new URLSearchParams(d.body);
  assert.deepStrictEqual(p.getAll('text'), ['<x i="0">A </x><x i="1">B</x>', 'C']);
  assert.strictEqual(p.get('tag_handling'), 'xml');
  assert.strictEqual(p.get('non_splitting_tags'), 'x');
  assert.strictEqual(r.langs[0], 'ja');
});

test('deepl: a paid key goes to api.deepl.com', async () => {
  reset();
  await make({ deeplKey: 'pro-key' }).translateUnits({ units: [['x']], to: 'en', engine: 'deepl' });
  assert.ok(calls('https://api')[0].url.startsWith('https://api.deepl.com/v2/translate'));
});

test('deepl: bad key (403) and used-up quota (456) are permanent, readable errors', async () => {
  reset();
  let r = await make({ deeplKey: 'wrong' }).translateUnits({ units: [['x']], to: 'en', engine: 'deepl' });
  assert.match(r.error, /rejected the API key/); assert.strictEqual(r.permanent, true);
  reset(); net.deepl = '456';
  r = await make({ deeplKey: 'good-key:fx' }).translateUnits({ units: [['x']], to: 'en', engine: 'deepl' });
  assert.match(r.error, /quota/); assert.strictEqual(r.permanent, true);
});

/* ---- orchestrator ------------------------------------------------------------------ */
test('cache: repeat requests cost nothing; another engine or language is a separate entry', async () => {
  reset();
  const T = make();
  await T.translateUnits({ units: [['キャッシュ']], to: 'en' });
  const n = net.log.length;
  const r = await T.translateUnits({ units: [['キャッシュ']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]キャッシュ']]);
  assert.strictEqual(net.log.length, n);
  await T.translateUnits({ units: [['キャッシュ']], to: 'fr' });
  assert.ok(net.log.length > n);
});

test('identical blocks in one call are sent once but every position is filled', async () => {
  reset();
  const r = await make().translateUnits({ units: [['同じ'], ['別'], ['同じ'], ['同じ']], to: 'en' });
  assert.deepStrictEqual(r.results, [['[en]同じ'], ['[en]別'], ['[en]同じ'], ['[en]同じ']]);
  assert.strictEqual(JSON.parse(html()[0].body)[0][0].length, 2);
});

test('many blocks are batched within the per-request limits', async () => {
  reset();
  const units = Array.from({ length: 120 }, (_, i) => [`これは${i}番目の文章です。`]);
  const r = await make().translateUnits({ units, to: 'en' });
  assert.ok(r.results.every((x, i) => x && x[0] === `[en]${units[i][0]}`));
  const reqs = html().map((h) => JSON.parse(h.body)[0][0]);
  assert.ok(reqs.length >= 5);
  for (const wires of reqs) {
    assert.ok(wires.length <= E.google.maxItems);
    assert.ok(wires.join('').length <= E.google.maxChars + 100);
  }
});

test('a very long single text is split on sentences and reassembled with the right joiner', async () => {
  reset();
  const long = 'This is a sentence. '.repeat(400); // 8000 chars
  let r = await make().translateUnits({ units: [[long]], to: 'en' });
  assert.ok(r.results[0][0].startsWith('[en]This is a sentence.'));
  assert.strictEqual(r.results[0][0].replace(/\[en\]|\s/g, ''), long.replace(/\s/g, ''));
  reset();
  r = await make().translateUnits({ units: [[long]], to: 'ja' });
  assert.ok(!/\. \[ja\]/.test(r.results[0][0]), 'no space joiner for ja');
});

test('empty units are answered with empty results and cost nothing', async () => {
  reset();
  const r = await make().translateUnits({ units: [[], ['x']], to: 'en' });
  assert.deepStrictEqual(r.results, [[], ['[en]x']]);
});

test('awkward characters survive the whole trip exactly', async () => {
  reset();
  const segs = ['Tom & Jerry ', '<b>not a tag</b>', ' "q" it\'s'];
  const r = await make().translateUnits({ units: [segs], to: 'en' });
  assert.deepStrictEqual(r.results[0], segs.map((s) => '[en]' + s.trim()));
});

test('one failing batch does not lose the others', async () => {
  reset();
  const units = Array.from({ length: 80 }, (_, i) => [i === 70 ? '毒' : `文${i}`]);
  const T = make();
  const orig = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes('translateHtml') && init.body.includes('毒')) return res({}, 500);
    return orig(url, init);
  };
  net.gtx = '429';
  const r = await T.translateUnits({ units, to: 'en' });
  global.fetch = orig;
  assert.strictEqual(r.results[0][0], '[en]文0');
  assert.strictEqual(r.results[70], null);
  assert.ok(r.error);
});

/* ---- plain fallback internals ------------------------------------------------------ */
test('plain: line count mismatch is bisected until every line is right', async () => {
  reset();
  const orig = global.fetch;
  global.fetch = async (url, init) => {
    if (!String(url).includes('translate_a/single')) return orig(url, init);
    const q = decodeURIComponent(init.body.slice(2).replace(/\+/g, '%20'));
    if (q.includes('\n')) return res([[[ '[en]' + q.replace(/\n/g, ' '), q ]], null, 'ja']);
    return res(gtx(url, init));
  };
  const out = await E.google.plain(['あ', 'い', 'う', 'え'], 'en', {});
  global.fetch = orig;
  assert.deepStrictEqual(out, ['[en]あ', '[en]い', '[en]う', '[en]え']);
});

test('plain: falls through to another strategy when one is refused', async () => {
  reset();
  const orig = global.fetch;
  global.fetch = async (url, init) => {
    if (String(url).includes('client=gtx') && init.method === 'POST' && String(url).includes('googleapis')) return res({}, 403);
    return orig(url, init);
  };
  const out = await E.google.plain(['一'], 'en', {});
  global.fetch = orig;
  assert.deepStrictEqual(out, ['[en]一']);
});

test('splitLong never cuts inside 3.14 or a URL', () => {
  const text = 'The value is 3.14 and the site is https://example.com/a.b.c today. '.repeat(120);
  const parts = E.splitLong(text, 500);
  assert.ok(parts.every((p) => p.length <= 500));
  const joined = parts.join(' ');
  assert.strictEqual((joined.match(/3\.14/g) || []).length, 120);
  assert.strictEqual((joined.match(/https:\/\/example\.com\/a\.b\.c/g) || []).length, 120);
  const cjk = 'あ'.repeat(2500);
  assert.strictEqual(E.splitLong(cjk, 1000).join(''), cjk);
});

run();
