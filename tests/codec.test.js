'use strict';
const assert = require('assert');
const C = require('../lib/textcodec.js');
const { test, run } = require('./harness.js');

test('escape/unescape round trip and single-pass decoding', () => {
  const s = `a & b < c > d "e" 'f'`;
  assert.strictEqual(C.unescapeHtml(C.escapeHtml(s)), s);
  assert.strictEqual(C.unescapeHtml('&amp;lt;'), '&lt;', 'must not double-decode');
  assert.strictEqual(C.unescapeHtml('&#39;x&#x41;&nbsp;'), "'xA ");
  assert.strictEqual(C.unescapeHtml('&unknown; &#99999999;'), '&unknown; &#99999999;');
});

test('build: google wraps in <pre>, numbers segments only when there are several', () => {
  assert.strictEqual(C.build('google', ['Hello']), '<pre>Hello</pre>');
  assert.strictEqual(C.build('google', ['Click ', 'here']), '<pre><a i=0>Click </a><a i=1>here</a></pre>');
  assert.strictEqual(C.build('google', ['a<b']), '<pre>a&lt;b</pre>');
});

test('build: bing numbers from 10 and always wraps; deepl uses <x i="n">', () => {
  assert.strictEqual(C.build('bing', ['A', 'B']), '<b10>A</b10><b11>B</b11>');
  assert.strictEqual(C.build('bing', ['A']), '<b10>A</b10>');
  assert.strictEqual(C.build('deepl', ['A', 'B']), '<x i="0">A</x><x i="1">B</x>');
  assert.strictEqual(C.build('deepl', ['A']), 'A');
});

test('build collapses inner whitespace but keeps an edge space as one space', () => {
  assert.strictEqual(C.build('google', ['  two\n lines  ', 'x']), '<pre><a i=0> two lines </a><a i=1>x</a></pre>');
});

test('round trip for every engine, with awkward characters', () => {
  const segs = ['Tom & Jerry ', '<b>bold</b>', ' "quoted" it\'s'];
  for (const kind of ['google', 'bing', 'deepl']) {
    const out = C.parse(kind, C.build(kind, segs), 3, segs);
    assert.deepStrictEqual(out, segs.map((s) => s.trim()), kind);
  }
});

test('markers come back in a different order: results are still keyed by index', () => {
  const out = C.parse('google', '<pre><a i=1>B</a><a i=0>A</a></pre>', 2);
  assert.deepStrictEqual(out, ['A', 'B']);
});

test('google sentence echo (<b>translated</b><i>original</i>) is stripped', () => {
  const reply = '<pre><b><a i=0>Hola </a><a i=1>mundo</a></b><i><a i=0>Hello </a><a i=1>world</a></i></pre>';
  assert.deepStrictEqual(C.parse('google', reply, 2), ['Hola', 'mundo']);
  const two = '<pre><b>Hola.</b><i>Hello.</i> <b>Adiós.</b><i>Bye.</i></pre>';
  assert.deepStrictEqual(C.parse('google', two, 1), ['Hola. Adiós.']);
});

test("TWP's documented worst case: nested, duplicated and out-of-place markers", () => {
  const reply =
    '<pre><a i=0>\n</a>Artigos já podem ser indicados <a i=0>para o</a> <a i=1>37º Concurso de Redação <a i=2>e</a></a> <a i=3><a i=4>18º</a> Concurso de Miniaturas</a> .</pre>';
  const out = C.parse('google', reply, 5);
  assert.ok(out, 'all five markers recovered');
  assert.strictEqual(out.length, 5);
  assert.strictEqual(out[0], 'Artigos já podem ser indicados para o');
  assert.strictEqual(out[1], '37º Concurso de Redação');
  assert.strictEqual(out[2], 'e');
  assert.ok(out[3].includes('Concurso de Miniaturas'));
  assert.ok(out[4].startsWith('18º'));
});

test('text outside any marker joins the following marker; trailing text joins the last', () => {
  assert.deepStrictEqual(C.parse('google', '<pre>Intro <a i=0>A</a> mid <a i=1>B</a> end</pre>', 2), ['Intro A', 'mid B end']);
});

test('missing marker, unknown marker, or markerless reply for several segments => null', () => {
  assert.strictEqual(C.parse('google', '<pre><a i=0>A</a></pre>', 2), null);
  assert.strictEqual(C.parse('google', '<pre><a i=0>A</a><a i=7>B</a></pre>', 2), null);
  assert.strictEqual(C.parse('google', '<pre>just text</pre>', 2), null);
  assert.deepStrictEqual(C.parse('google', '<pre>just text</pre>', 1), ['just text']);
  assert.strictEqual(C.parse('google', null, 1), null);
});

test('a segment that had letters must not come back empty', () => {
  const reply = '<pre><a i=0>Hola</a><a i=1></a></pre>';
  assert.strictEqual(C.parse('google', reply, 2, ['Hello', 'world']), null);
  assert.deepStrictEqual(C.parse('google', reply, 2, ['Hello', '123']), ['Hola', '']);
});

test('tolerates attribute spacing/casing and stray tags', () => {
  const reply = '<PRE><A I = "0">A</A><br><a  i=\'1\'>B</a></PRE>';
  assert.deepStrictEqual(C.parse('google', reply, 2), ['A', 'B']);
  // text inside an unknown tag is never thrown away: it is kept and joins the next marker
  assert.deepStrictEqual(C.parse('google', '<pre><a i=0>A</a><span>x</span><a i=1>B</a></pre>', 2), ['A', 'xB']);
});

test('bing reply with stray outside text', () => {
  assert.deepStrictEqual(C.parse('bing', '<b10>Hallo </b10> und <b11>Welt</b11>', 2), ['Hallo', 'und Welt']);
  assert.strictEqual(C.parse('bing', '<b12>x</b12>', 1), null);
});

test('deepl reply', () => {
  assert.deepStrictEqual(C.parse('deepl', '<x i="0">Hallo</x> <x i="1">Welt</x>', 2), ['Hallo', 'Welt']);
  assert.deepStrictEqual(C.parse('deepl', 'Hallo', 1), ['Hallo']);
});

test('entities in replies are decoded exactly once', () => {
  assert.deepStrictEqual(C.parse('google', '<pre>Tom &amp;amp; Jerry &lt;3</pre>', 1), ['Tom &amp; Jerry <3']);
});

test('needsJoinSpace: only where CJK text sat directly against other text', () => {
  const f = C.needsJoinSpace;
  assert.strictEqual(f('日本語の', 'リンク', 'Japanese', 'link', 'en'), true);
  assert.strictEqual(f('Click ', 'here', 'Cliquez', 'ici', 'fr'), false, 'original had a space');
  assert.strictEqual(f('Foo', 'bar', 'Foo', 'bar', 'en'), false, 'Latin glued stays glued');
  assert.strictEqual(f('日本', 'です', 'Japan', 'is', 'ja'), false, 'target without spaces');
  assert.strictEqual(f('日本語', '。', 'Japanese', '.', 'en'), false, 'no space before punctuation');
  assert.strictEqual(f('「', '日本', '"', 'Japan', 'en'), false, 'no space after an opening quote');
});

run();
