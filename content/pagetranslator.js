'use strict';

/*
 * Hermeneus - page translator (content script)
 *
 * Translates a page in place, one *block* at a time:
 *
 *   <p>Click <a href=..>here</a> for <b>more</b> info.</p>
 *      -> one unit of four segments: "Click ", "here", " for ", "more", " info."
 *
 * The whole unit is sent to the translation engine as a single sentence (with numbered
 * markers around each piece), and every translated piece is written back into the text node
 * it came from, so links, bold text and event handlers stay exactly where they were.
 *
 * Also translates hover tooltips (title), alt text, placeholders, aria-labels, button labels
 * and the tab title, follows pages as they change, and remembers every original so that
 * "Show original" restores the page exactly.
 */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.page) return;

  const codec = window.HCodec;
  const ATTRS = ['title', 'alt', 'placeholder', 'aria-label'];
  const HAS_LETTER = /\p{L}/u;
  const BATCH_UNITS = 40; // units per message to the background page
  const MAX_UNIT_NODES = 40; // longer runs are cut into several units
  const MAX_UNIT_CHARS = 3000;
  const MAX_TRIES = 4;
  // A page that rewrites a node more than MAX_FIGHTS times within FIGHT_WINDOW ms is fighting
  // us (framework re-render loop); back off until it calms down. Slow changes are fine.
  const MAX_FIGHTS = 10;
  const FIGHT_WINDOW = 5000;

  // Elements that sit inside a line of text. Anything else (div, p, li, td, custom elements,
  // img, br ...) ends the current run. Tags here are still checked for display:block below.
  const INLINE = new Set([
    'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'cite', 'data', 'del', 'dfn', 'em', 'font',
    'i', 'ins', 'label', 'mark', 'q', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
    'time', 'tt', 'u', 'var', 'wbr',
  ]);
  // Inline code-like elements: read as context for the sentence, but their text is left alone.
  const KEEP_INLINE = new Set(['code', 'kbd', 'samp']);
  const HARD_SKIP = new Set(['script', 'style', 'noscript', 'template', 'head']);
  const SOFT_SKIP = new Set(['pre', 'textarea', 'iframe', 'canvas', 'object', 'embed']);
  const BASE_NO_TRANSLATE = '[translate="no"], .notranslate';
  const BLOCKERS = ', pre, textarea, script, style, noscript, template, iframe, canvas, object, embed, [contenteditable=""], [contenteditable="true"]';
  // Elements matching these are never translated. A site module can add to them (see content/youtube.js).
  let NO_TRANSLATE = BASE_NO_TRANSLATE;
  let ANCESTOR_BLOCK = NO_TRANSLATE + BLOCKERS;

  /** Extra CSS selector for elements to leave alone; '' clears it. An invalid selector is ignored. */
  function setSkipSelector(css) {
    let extra = String(css || '').trim();
    if (extra) {
      try {
        document.createDocumentFragment().querySelector(extra);
      } catch (_) {
        extra = '';
      }
    }
    NO_TRANSLATE = extra ? BASE_NO_TRANSLATE + ', ' + extra : BASE_NO_TRANSLATE;
    ANCESTOR_BLOCK = NO_TRANSLATE + BLOCKERS;
  }

  /* ------------------------------------------------------------------ state */

  let active = false;
  let target = 'en';
  let gen = 0; // bumped on every stop; late replies from older runs are dropped

  const all = new Set(); // every tracked item (for restore + cleanup)
  let textItems = new WeakMap(); // Text node -> item
  let attrItems = new WeakMap(); // Element -> Map(attr -> item)
  let titleItem = null;

  const queue = []; // units ready to be sent
  let flushTimer = 0;
  let inflight = 0;
  const stats = { done: 0, failed: 0, lastError: '' };

  const pendingEls = new Map(); // Element -> Set(units) waiting for it to scroll near the viewport
  let io = null;
  const observers = [];
  let observedRoots = new WeakSet();
  let sweepTimer = 0;
  const timers = new Set();

  /* ---------------------------------------------------------------- helpers */

  const hasLetter = (s) => HAS_LETTER.test(s);

  function later(fn, ms) {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  }

  function isEditable(el) {
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    return ce === '' || ce === 'true';
  }

  function blockedByAncestor(el) {
    while (el) {
      if (el.nodeType === 1 && el.closest(ANCESTOR_BLOCK)) return true;
      const root = el.getRootNode ? el.getRootNode() : null;
      el = root && root.host ? root.host : null;
    }
    return false;
  }

  /** Is this element part of a running line of text (as opposed to a block of its own)? */
  function isInlineEl(el) {
    const tag = el.localName;
    if (!INLINE.has(tag) && !KEEP_INLINE.has(tag)) return false;
    // Inline tags are often restyled as blocks (flex items, display:block spans).
    const d = getComputedStyle(el).display;
    return d === 'inline' || d === 'contents' || d === '';
  }

  /** The block (element or shadow root) whose inline runs contain this node. */
  function blockOf(node) {
    let n = node.nodeType === 1 ? node : node.parentNode;
    while (n) {
      if (n.nodeType === 11) return n;
      if (n.nodeType !== 1) return null;
      if (n === document.body || n === document.documentElement || !isInlineEl(n)) return n;
      n = n.parentNode;
    }
    return null;
  }

  function fighting(it) {
    const now = Date.now();
    if (!(now - it.fightStart < FIGHT_WINDOW)) {
      it.fightStart = now;
      it.fights = 0;
    }
    return ++it.fights > MAX_FIGHTS;
  }

  function setSource(it, raw) {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
    it.orig = raw;
    it.lead = m[1];
    it.trail = m[3];
    it.core = m[2].replace(/\s+/g, ' ');
    // What goes on the wire: the words, plus one space where the original had edge whitespace.
    it.wire = (m[1] ? ' ' : '') + it.core + (m[3] ? ' ' : '');
    it.applied = null;
    it.state = 'idle';
    it.tries = 0;
  }

  function readRaw(it) {
    if (it.kind === 'text') return it.node.data;
    if (it.kind === 'attr') return it.el.getAttribute(it.attr);
    return document.title;
  }

  function writeRaw(it, value) {
    if (it.kind === 'text') it.node.data = value;
    else if (it.kind === 'attr') it.el.setAttribute(it.attr, value);
    else document.title = value;
  }

  const isConnected = (it) => (it.kind === 'text' ? it.node.isConnected : it.kind === 'attr' ? it.el.isConnected : true);

  /** Still showing what we last saw (the original, or our own translation of it)? */
  function isCurrent(it) {
    if (!isConnected(it)) return false;
    const cur = readRaw(it);
    return cur === it.orig || (it.applied !== null && cur === it.applied);
  }

  function setUnitState(unit, state) {
    unit.state = state;
    for (const it of unit.items) if (it.state !== 'done' || state === 'done') it.state = state;
  }

  /* ----------------------------------------------------------------- units */

  /**
   * Walk one block and report its runs of text. A run is the text of consecutive inline
   * content: text nodes, plus anything nested in <a>, <b>, <span>, ... A child block ends it.
   * With descend=false, child blocks are left to their own scan.
   */
  function walkBlock(block, out, descend) {
    let run = [];
    const flush = () => {
      if (run.some((r) => !r.keep)) out.push({ block, nodes: run });
      run = [];
    };
    const visit = (n, keep) => {
      if (n.nodeType === 3) {
        if (hasLetter(n.data)) run.push({ node: n, keep });
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.localName;
      if (HARD_SKIP.has(tag)) return;
      if (n.matches(NO_TRANSLATE)) {
        // Left alone, but inline ones are still part of the sentence's context. A block-level one
        // is its own line, so it ends the text before it and starts afresh after it.
        const own = !isInlineEl(n);
        if (own) flush();
        for (let c = n.firstChild; c; c = c.nextSibling) visit(c, true);
        if (own) flush();
        return;
      }
      if (!keep) trackAttrs(n);
      const sr = n.openOrClosedShadowRoot || n.shadowRoot;
      if (sr && !keep) {
        observeRoot(sr);
        if (descend) walkBlock(sr, out, true);
      }
      if (SOFT_SKIP.has(tag) || isEditable(n)) {
        flush();
        return;
      }
      if (isInlineEl(n)) {
        const k = keep || KEEP_INLINE.has(tag);
        for (let c = n.firstChild; c; c = c.nextSibling) visit(c, k);
        return;
      }
      if (tag === 'img' || tag === 'input') return; // no text of their own, do not break the line
      flush();
      if (descend && !keep) walkBlock(n, out, true); // a block inside a kept element stays untouched
    };
    for (let c = block.firstChild; c; c = c.nextSibling) visit(c, false);
    flush();
  }

  /** Cut an over-long run into several units. */
  function chunkRun(nodes) {
    const chunks = [];
    let cur = [];
    let chars = 0;
    for (const r of nodes) {
      if (cur.length && (cur.length >= MAX_UNIT_NODES || chars + r.node.data.length > MAX_UNIT_CHARS)) {
        chunks.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(r);
      chars += r.node.data.length;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  function trackRun(block, nodes) {
    const items = [];
    let fresh = false;
    for (const { node, keep } of nodes) {
      const data = node.data;
      let it = textItems.get(node);
      if (it) {
        if (it.applied !== null && data === it.applied) {
          items.push(it); // our own translation, unchanged
          continue;
        }
        if (it.state !== 'idle' && it.state !== 'done' && data === it.orig) {
          items.push(it); // already on its way
          continue;
        }
        if (fighting(it)) return; // the page keeps resetting this block; back off
      } else {
        it = { kind: 'text', node, fights: 0, fightStart: 0 };
        textItems.set(node, it);
        all.add(it);
      }
      setSource(it, data);
      it.keep = keep;
      items.push(it);
      fresh = true;
    }
    if (!fresh) return;
    // Items already translated take part again with their original text, so the whole
    // sentence is re-translated consistently.
    const unit = { items, anchor: nodes[0].node.parentElement, block, state: 'idle', tries: 0 };
    items.forEach((it) => {
      it.unit = unit;
    });
    place(unit);
  }

  function trackBlock(block, descend) {
    const out = [];
    walkBlock(block, out, descend);
    for (const u of out) for (const chunk of chunkRun(u.nodes)) trackRun(u.block, chunk);
  }

  function trackAttr(el, attr, value) {
    if (!hasLetter(value)) return;
    let map = attrItems.get(el);
    if (!map) {
      map = new Map();
      attrItems.set(el, map);
    }
    let it = map.get(attr);
    if (it) {
      if (it.applied !== null && value === it.applied) return;
      if (it.state !== 'idle' && it.state !== 'done' && value === it.orig) return;
      if (fighting(it)) return;
    } else {
      it = { kind: 'attr', el, attr, fights: 0, fightStart: 0 };
      map.set(attr, it);
      all.add(it);
    }
    setSource(it, value);
    it.keep = false;
    const unit = { items: [it], anchor: el, state: 'idle', tries: 0 };
    it.unit = unit;
    place(unit);
  }

  function trackAttrs(el) {
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v) trackAttr(el, a, v);
    }
    if (el.localName === 'input') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') {
        const v = el.getAttribute('value');
        if (v) trackAttr(el, 'value', v);
      }
    }
  }

  function checkTitle() {
    const t = document.title;
    if (!t || !hasLetter(t)) return;
    if (titleItem && titleItem.applied !== null && t === titleItem.applied) return;
    if (!titleItem) {
      titleItem = { kind: 'title', fights: 0, fightStart: 0, keep: false };
      all.add(titleItem);
    } else if (fighting(titleItem)) {
      return;
    }
    setSource(titleItem, t);
    const unit = { items: [titleItem], anchor: null, state: 'idle', tries: 0 };
    titleItem.unit = unit;
    place(unit);
  }

  /* ----------------------------------------------- viewport prioritising */

  function place(unit) {
    setUnitState(unit, 'waiting');
    if (!io || !unit.anchor) {
      enqueue(unit);
      return;
    }
    let set = pendingEls.get(unit.anchor);
    if (!set) {
      set = new Set();
      pendingEls.set(unit.anchor, set);
      io.observe(unit.anchor);
    }
    set.add(unit);
  }

  function release(el) {
    const set = pendingEls.get(el);
    if (!set) return;
    pendingEls.delete(el);
    if (io) io.unobserve(el);
    for (const unit of set) if (unit.state === 'waiting') enqueue(unit);
  }

  function onIntersect(entries) {
    for (const e of entries) if (e.isIntersecting) release(e.target);
  }

  /* -------------------------------------------------------------- observing */

  function inHead(node) {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return !!(el && el.closest && el.closest('head'));
  }

  function handleMutations(records) {
    if (!active) return;
    const blocks = new Set();
    const added = new Set();
    let titleDirty = false;
    for (const r of records) {
      if (r.type === 'childList') {
        if (inHead(r.target)) {
          titleDirty = true;
          continue;
        }
        const host = r.target.nodeType === 1 ? r.target : r.target.host || null;
        if (host && blockedByAncestor(host)) continue;
        const b = blockOf(r.target);
        if (b) blocks.add(b);
        for (const n of r.addedNodes) {
          if (n.nodeType === 1 && !isInlineEl(n)) added.add(n);
        }
      } else if (r.type === 'characterData') {
        if (inHead(r.target)) {
          titleDirty = true;
        } else if (r.target.parentElement && !blockedByAncestor(r.target.parentElement)) {
          const b = blockOf(r.target);
          if (b) blocks.add(b);
        }
      } else if (r.type === 'attributes') {
        const el = r.target;
        if (!el.isConnected || blockedByAncestor(el)) continue;
        const v = el.getAttribute(r.attributeName);
        if (v) trackAttr(el, r.attributeName, v);
      }
    }
    for (const b of blocks) trackBlock(b, false);
    for (const n of added) if (n.isConnected) trackBlock(n, true);
    if (titleDirty) checkTitle();
  }

  function observeRoot(root) {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    const mo = new MutationObserver(handleMutations);
    mo.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS.concat('value'),
    });
    observers.push(mo);
  }

  /* -------------------------------------------------- translate + apply */

  function enqueue(unit) {
    setUnitState(unit, 'queued');
    queue.push(unit);
    if (!flushTimer) flushTimer = later(flush, 40);
  }

  const unitCurrent = (unit) => unit.items.every(isCurrent);

  function flush() {
    flushTimer = 0;
    if (!active) return;
    const batch = [];
    while (queue.length && batch.length < BATCH_UNITS) {
      const unit = queue.shift();
      if (unit.state !== 'queued') continue;
      if (!unitCurrent(unit)) {
        setUnitState(unit, 'idle'); // changed since it was queued; its own mutation re-queues it
        continue;
      }
      setUnitState(unit, 'sent');
      batch.push(unit);
    }
    if (queue.length) flushTimer = later(flush, 30);
    if (!batch.length) return;

    const myGen = gen;
    inflight += batch.length;
    browser.runtime
      .sendMessage({ type: 'translate', units: batch.map((u) => u.items.map((it) => it.wire)), to: target, from: 'auto', page: true })
      .then(
        (res) => {
          if (myGen !== gen) return;
          const results = (res && res.results) || [];
          const langs = (res && res.langs) || [];
          const sure = (res && res.sure) || [];
          batch.forEach((unit, i) => {
            if (Array.isArray(results[i])) applyUnit(unit, results[i], langs[i], !!sure[i]);
            else retryUnit(unit, res || {});
          });
        },
        (e) => {
          if (myGen !== gen) return;
          batch.forEach((unit) => retryUnit(unit, { error: String((e && e.message) || e) }));
        }
      )
      .finally(() => {
        if (myGen === gen) inflight -= batch.length;
      });
  }

  /* ------------------------------------------------- "translated from" mark */

  const MARK = 'data-hermeneus-from';
  const VIDEO_SITE = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;
  // Where a video's title lives, in the old and the new YouTube layouts.
  const TITLE_SELECTOR = 'h1, h2, h3, #video-title, #video-title-link, a[href*="/watch"], a[href*="/shorts/"]';
  const MIN_LETTERS_UNCONFIRMED = 30; // below this the engine's language guess must be confirmed locally
  const marked = new Set(); // elements carrying the mark, so Show original can clear them
  const langBase = (l) => String(l || '').split('-')[0].toLowerCase();
  const letters = (t) => (t.match(/\p{L}/gu) || []).length;
  // Words, digits and nothing else: "Hello, World" and "hello world" are the same text.
  const plain = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

  function youtubeSettings() {
    return { enabled: true, markTitlesOnly: true, ...((HC.settings && HC.settings.youtube) || {}) };
  }

  /** Should this block get a mark, ignoring whether it was really translated? */
  function markWanted(block) {
    const mode = (HC.settings && HC.settings.sourceBadge) || 'youtube';
    if (mode === 'off') return false;
    const video = VIDEO_SITE.test(location.hostname);
    const yt = youtubeSettings();
    if (video && yt.enabled) return mode === 'youtube' || mode === 'all' ? !yt.markTitlesOnly || !!block.closest(TITLE_SELECTOR) : false;
    return mode === 'all';
  }

  function logMark(entry) {
    if (!(HC.settings && HC.settings.debugMarks)) return;
    browser.runtime.sendMessage({ type: 'markLog', entry: { host: location.hostname, ...entry } }).catch(() => {});
  }

  /**
   * Tell the reader a block was translated, and from what. Normally a small pill drawn by
   * content/marks.css from the attribute. Where the block's layout would turn a pseudo-element into a
   * separate flex/box item (line-clamped titles often are), a short text prefix is used instead.
   * Returns the prefix to write in front of the block's first piece of text ('' for none).
   *
   * A mark claims "this was foreign". It is only made when the text really changed (not just
   * punctuation or case) and the source language is believable: confirmed by a second detector, or
   * the text is long enough for the engine's own guess to be trusted.
   */
  function markUnit(unit, lang, material, sure, textLen, preview) {
    const block = unit.block && unit.block.nodeType === 1 && unit.block !== document.body && unit.block !== document.documentElement ? unit.block : null;
    if (!block) return '';
    if (marked.has(block)) {
      block.removeAttribute(MARK);
      marked.delete(block);
    }
    if (!lang || langBase(lang) === langBase(target)) return '';
    const log = (decision) => logMark({ from: lang, sure, material, letters: textLen, decision, ...preview });
    if (!markWanted(block)) return log('no mark: not wanted here (settings, or not a title)'), '';
    if (!material) return log('no mark: only punctuation/case differs'), '';
    if (!sure && textLen < MIN_LETTERS_UNCONFIRMED) return log('no mark: short text, language guess not confirmed'), '';
    const code = String(lang).toUpperCase();
    log('marked ' + code);
    if (/flex|box|grid/.test(getComputedStyle(block).display)) return code + ' \u00b7 ';
    block.setAttribute(MARK, code);
    marked.add(block);
    return '';
  }

  function applyUnit(unit, segs, lang, sure) {
    const items = unit.items;
    if (segs.length !== items.length || !unitCurrent(unit)) {
      setUnitState(unit, 'idle'); // stale or malformed; the page change will re-queue it
      return;
    }
    const firstText = items.findIndex((it) => !it.keep && it.kind === 'text');
    // An engine that "translates" text already in the right language often only touches quotes, case or
    // spacing. That is not a translation: keep the page's own wording.
    const material = items.some((it, i) => !it.keep && plain(segs[i]) !== plain(it.core));
    if (!material) segs = items.map((it) => it.core);
    let prefix = '';
    if (items[0].kind === 'text') {
      const whole = items.filter((it) => !it.keep).map((it) => it.core).join(' ');
      prefix = markUnit(unit, lang, material && firstText >= 0, sure, letters(whole), {
        orig: whole.slice(0, 100),
        out: segs.filter((_, i) => !items[i].keep).join(' ').slice(0, 100),
      });
    }
    let prev = null;
    let prevOut = '';
    items.forEach((it, i) => {
      const cur = readRaw(it);
      let tr = it.keep ? it.core : segs[i];
      let lead = it.lead;
      if (prev && codec.needsJoinSpace(prev.orig, it.orig, prevOut, tr, target)) lead = ' ' + lead;
      let value = tr === it.core && lead === it.lead ? it.orig : lead + tr + it.trail;
      if (prefix && i === firstText) value = prefix + value;
      if (value !== cur) writeRaw(it, value);
      it.applied = value;
      it.state = 'done';
      prev = it;
      prevOut = tr;
    });
    unit.state = 'done';
    stats.done += items.length;
  }

  function retryUnit(unit, res) {
    if (res.error) stats.lastError = res.error;
    if (res.permanent || ++unit.tries >= MAX_TRIES) {
      setUnitState(unit, 'failed');
      stats.failed++;
      return;
    }
    setUnitState(unit, 'retry');
    const wait = res.retryAt ? Math.min(Math.max(res.retryAt - Date.now(), 500), 30000) : 1200 * unit.tries;
    later(() => {
      if (active && unit.state === 'retry') enqueue(unit);
    }, wait);
  }

  /* ----------------------------------------------------------- housekeeping */

  function sweep() {
    for (const it of all) if (!isConnected(it)) all.delete(it);
    let checked = 0;
    for (const el of Array.from(pendingEls.keys())) {
      if (!el.isConnected) {
        pendingEls.delete(el);
        if (io) io.unobserve(el);
        continue;
      }
      // display:contents elements have no box, so IntersectionObserver never fires for them.
      if (++checked <= 200 && getComputedStyle(el).display === 'contents') release(el);
    }
  }

  /* -------------------------------------------------------------- lifecycle */

  function start(lang) {
    if (active && lang === target) return;
    if (active) stop();
    active = true;
    target = lang;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(onIntersect, { rootMargin: '600px 0px' });
    }
    observeRoot(document);
    if (document.body) trackBlock(document.body, true);
    checkTitle();
    sweepTimer = setInterval(sweep, 3000);
  }

  function stop() {
    if (!active) return;
    active = false;
    gen++;
    for (const mo of observers) mo.disconnect();
    observers.length = 0;
    if (io) io.disconnect();
    io = null;
    pendingEls.clear();
    clearInterval(sweepTimer);
    for (const id of timers) clearTimeout(id);
    timers.clear();
    flushTimer = 0;
    queue.length = 0;
    inflight = 0;
    for (const it of all) {
      // Put the original back, unless the page changed the text itself in the meantime.
      if (it.applied !== null && it.applied !== it.orig && isConnected(it) && readRaw(it) === it.applied) writeRaw(it, it.orig);
    }
    for (const el of marked) el.removeAttribute(MARK);
    marked.clear();
    all.clear();
    titleItem = null;
    stats.done = 0;
    stats.failed = 0;
    stats.lastError = '';
    // WeakMaps/WeakSets cannot be cleared: swap in fresh ones so a later start() begins clean.
    textItems = new WeakMap();
    attrItems = new WeakMap();
    observedRoots = new WeakSet();
  }

  function status() {
    let waiting = 0;
    for (const set of pendingEls.values()) waiting += set.size;
    return {
      active,
      target,
      translated: stats.done,
      pending: queue.length + waiting + inflight,
      failed: stats.failed,
      lastError: stats.lastError,
    };
  }

  HC.page = {
    start,
    stop,
    status,
    setSkipSelector,
    get active() {
      return active;
    },
    get target() {
      return target;
    },
    /** The original text for a text node or attribute that was translated (for show-original-on-hover). */
    originalOf(node, attr) {
      const it = attr ? attrItems.get(node) && attrItems.get(node).get(attr) : textItems.get(node);
      return it && it.applied !== null && it.applied !== it.orig ? it.orig : null;
    },
  };
})();
