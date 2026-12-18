'use strict';

/*
 * Hermeneus - translation orchestrator.
 *
 * translateUnits({ units, from, to, engine }) takes units (arrays of segment strings, one
 * unit per block of a page) and returns, for each unit, the translated segments in the same
 * order, or null if that unit could not be translated.
 *
 * It owns everything between "the page wants this" and "an engine answered":
 *   cache lookup, de-duplication, batching, retries with backoff, and the two fallbacks:
 *     1. reply with broken/missing markers  -> translate the unit's segments one by one
 *     2. engine path unusable or exhausted  -> the engine's marker-free "plain" path
 */

function createTranslator(deps) {
  const { engines, scheduler, cache, getSettings, codec, splitLong } = deps;
  // Optional local language detection: detect(text) -> language code, or null when unsure.
  const detect = deps.detect || null;
  const baseLang = deps.baseLang || ((l) => String(l || '').split('-')[0].toLowerCase());
  const isAllowed = deps.allowed || (() => true);
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const MAX_ATTEMPTS = 3;
  // What actually happened, so problems with a live service are visible instead of silent.
  const diag = { batches: 0, markerBatches: 0, plainFallbacks: 0, parseFailures: 0, singleRetries: 0, skippedSameLanguage: 0, skippedByFilter: 0, lastPath: '', lastError: '' };
  const SPLIT_AT = 3000; // a single segment longer than this is split on sentences

  async function withRetry(fn) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (e.permanent || e.fallback || attempt >= MAX_ATTEMPTS) throw e;
        const wait = e.retryAt ? Math.min(Math.max(e.retryAt - Date.now(), 500), 30000) : 800 * attempt;
        await sleep(wait);
      }
    }
  }

  function batchWires(items, wires, eng) {
    const batches = [];
    let cur = { items: [], wires: [] };
    let chars = 0;
    items.forEach((it, i) => {
      const w = wires[i];
      if (cur.items.length && (cur.items.length >= eng.maxItems || chars + w.length > eng.maxChars)) {
        batches.push(cur);
        cur = { items: [], wires: [] };
        chars = 0;
      }
      cur.items.push(it);
      cur.wires.push(w);
      chars += w.length;
    });
    if (cur.items.length) batches.push(cur);
    return batches;
  }

  async function plainFallback(eng, items, to, ctx) {
    const lines = items.flatMap((it) => it.segs);
    const out = await eng.plain(lines, to, ctx);
    let at = 0;
    for (const it of items) {
      it.result = out.slice(at, at + it.n).map((s) => String(s).trim());
      at += it.n;
      it.lang = null;
    }
  }

  /** One pass: send every item (marker-wrapped) to the engine, in batches. */
  async function sendItems(eng, items, from, to, ctx) {
    if (!items.length) return;
    const wires = items.map((it) => codec.build(eng.kind, it.segs));
    const batches = batchWires(items, wires, eng);
    await Promise.all(
      batches.map(async (b) => {
        try {
          const raw = await scheduler.run(() => withRetry(() => eng.sendBatch(b.wires, from, to, ctx)));
          diag.batches++;
          diag.lastPath = 'markers (' + eng.id + ')';
          b.items.forEach((it, j) => {
            const segs = codec.parse(eng.kind, raw[j].text, it.n, it.segs);
            if (segs) {
              it.result = segs;
              it.lang = raw[j].lang || null;
            } else {
              it.parseFailed = true;
              diag.parseFailures++;
            }
          });
          if (b.items.some((it) => !it.parseFailed)) diag.markerBatches++;
        } catch (err) {
          diag.lastError = String(err.message || err);
          if (eng.plain && !err.permanent) {
            try {
              diag.plainFallbacks++;
              diag.lastPath = 'plain fallback (' + eng.id + ')';
              await plainFallback(eng, b.items, to, ctx);
              return;
            } catch (err2) {
              b.items.forEach((it) => (it.error = err2));
              return;
            }
          }
          b.items.forEach((it) => (it.error = err));
        }
      })
    );
  }

  async function runItems(eng, items, from, to, ctx) {
    await sendItems(eng, items, from, to, ctx);

    // Markers did not survive for these: translate their segments one by one instead.
    const broken = items.filter((it) => !it.result && it.parseFailed && it.n > 1);
    if (!broken.length) return;
    diag.singleRetries += broken.length;
    const singles = new Map();
    for (const it of broken) {
      for (const s of it.segs) {
        const key = JSON.stringify(s);
        if (!singles.has(key)) singles.set(key, { segs: [s], n: 1, result: null, lang: null });
      }
    }
    await sendItems(eng, [...singles.values()], from, to, ctx);
    for (const it of broken) {
      const parts = it.segs.map((s) => singles.get(JSON.stringify(s)));
      const bad = parts.find((p) => !p.result);
      if (bad) {
        it.error = bad.error || new Error('Translation did not keep the text structure');
        continue;
      }
      it.result = parts.map((p) => p.result[0]);
      it.lang = parts[0].lang;
    }
  }

  async function translateUnits(req) {
    const { units, from = 'auto', to } = req;
    const eng = engines[req.engine] || engines.google;
    await cache.ready;
    const settings = (await getSettings()) || {};
    const ctx = { schedule: (job) => scheduler.run(job), settings };
    const joiner = codec.usesSpaces(to) ? ' ' : '';

    // Plan: each requested unit maps to one work item, or (long single text) to several.
    const items = new Map(); // key -> work item
    const keyOf = (segs) => `${eng.id}|${from}|${to}|${JSON.stringify(segs)}`;
    const want = (segs) => {
      const wire = segs.map(codec.wireSegment);
      const key = keyOf(wire);
      let it = items.get(key);
      if (!it) {
        it = { key, segs: wire, n: wire.length, result: null, lang: null, error: null, parseFailed: false };
        const hit = cache.get(key);
        if (hit) {
          it.result = hit.segs;
          it.lang = hit.lang;
          it.sure = !!hit.sure;
          it.cached = true;
        }
        items.set(key, it);
      }
      return it;
    };

    const plan = units.map((segs) => {
      if (!segs.length) return { parts: [] };
      if (segs.length === 1 && segs[0].length > SPLIT_AT) {
        return { parts: splitLong(segs[0], SPLIT_AT).map((p) => want([p])), split: true };
      }
      return { parts: [want(segs)] };
    });

    let todo = [...items.values()].filter((it) => !it.result);
    // Text that needs no translation is not worth a network round trip: it is already in the target
    // language, or the user's language filter excludes it. The check is local and only trusts a
    // confident answer; anything unsure still goes to the engine (the filter is applied again to
    // the engine's own language guess below).
    const filter = req.filter || null;
    if (detect && from === 'auto' && todo.length) {
      const wanted = baseLang(to);
      await Promise.all(
        todo.map(async (it) => {
          let lang = null;
          try {
            lang = await detect(it.segs.join(' '));
          } catch (_) {
            /* detection is optional */
          }
          it.localLang = lang;
          if (!lang) return;
          if (baseLang(lang) === wanted) {
            it.result = it.segs.slice();
            it.lang = lang;
            it.skipped = true;
            diag.skippedSameLanguage++;
          } else if (!isAllowed(filter, lang)) {
            it.result = it.segs.slice();
            it.lang = lang;
            it.skipped = true;
            diag.skippedByFilter++;
          }
        })
      );
      todo = todo.filter((it) => !it.result);
    }
    if (todo.length) await runItems(eng, todo, from, to, ctx);

    let error = null;
    let retryAt = 0;
    let permanent = false;
    const results = [];
    const langs = [];
    const sure = []; // did a second, local opinion agree with the engine's guess at the source language?
    // The engine's guess is weak on short text. It counts as confirmed when Firefox's own detector,
    // working only from the text, names the same language.
    const confirmed = (it) => it.sure === true || (!!it.localLang && !!it.lang && baseLang(it.localLang) === baseLang(it.lang));
    plan.forEach((p, idx) => {
      if (!p.parts.length) {
        results.push([]);
        langs.push(null);
        sure.push(false);
        return;
      }
      const bad = p.parts.find((it) => !it.result);
      if (bad) {
        results.push(null);
        langs.push(null);
        sure.push(false);
        if (!error) {
          const e = bad.error || new Error('Translation failed');
          error = String(e.message || e);
          retryAt = e.retryAt || 0;
          permanent = !!e.permanent;
        }
        return;
      }
      // The engine's own language guess can still exclude a block it was sent (cache keeps the true translation).
      if (filter && p.parts.some((it) => it.lang && !isAllowed(filter, it.lang))) {
        if (p.parts.some((it) => !it.skipped)) diag.skippedByFilter++;
        results.push(units[idx].map(codec.wireSegment));
        langs.push(p.parts[0].lang);
        sure.push(false);
        return;
      }
      results.push(p.split ? [p.parts.map((it) => it.result[0]).join(joiner)] : p.parts[0].result.slice());
      langs.push(p.parts[0].lang);
      sure.push(p.parts.every(confirmed));
    });

    for (const it of items.values()) {
      if (it.result && !it.cached && !it.skipped) cache.set(it.key, { segs: it.result, lang: it.lang, sure: confirmed(it) });
    }
    return { results, langs, sure, error, retryAt, permanent };
  }

  return { translateUnits, diagnostics: () => ({ ...diag }) };
}

if (typeof module !== 'undefined') module.exports = { createTranslator };
