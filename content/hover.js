'use strict';

/*
 * Hermeneus - point at text and hold a key:
 *   hoverKey    translates the text under the pointer,
 *   originalKey shows what the page said before it was translated.
 * Neither changes the page; the result appears in a small tooltip.
 */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.hover) return;
  const ui = HC.ui;

  const MAX_CHARS = 1200;
  const ATTRS = ['title', 'alt', 'aria-label', 'placeholder'];
  let mouse = { x: -1, y: -1 };
  let shownAt = null;
  let tip = null;
  let heldKey = null;
  let lastTarget = null;
  let lastAnchor = null; // the element being pointed at (decides where the tooltip is mounted)
  let seq = 0;
  let moveTimer = 0;

  /* -------------------------------------------------------- finding the text */

  function caretNode(x, y) {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      return p ? p.offsetNode : null;
    }
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      return r ? r.startContainer : null;
    }
    return null;
  }

  const isInlineEl = (e) => /^inline/.test(getComputedStyle(e).display);

  function blockOf(node) {
    let e = node.nodeType === 1 ? node : node.parentElement;
    while (e && e.parentElement && (isInlineEl(e) || e.localName === 'a')) e = e.parentElement;
    return e;
  }

  function textNodesIn(block) {
    const out = [];
    const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (/\S/.test(n.data) && !/^(script|style|noscript)$/i.test(n.parentElement && n.parentElement.localName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n);
    return out;
  }

  /** An attribute on the pointed element (or a title on one of its ancestors, like the browser's own tooltip). */
  function probeAttr(pointed) {
    for (let e = pointed, i = 0; e && i < 6; e = e.parentElement, i++) {
      for (const a of i === 0 ? ATTRS : ['title']) {
        const v = e.getAttribute && e.getAttribute(a);
        if (v && v.trim()) {
          const orig = HC.page && HC.page.originalOf ? HC.page.originalOf(e, a) : null;
          return { key: e, a, text: v.trim().slice(0, MAX_CHARS), original: orig ? orig.trim() : null };
        }
      }
    }
    return null;
  }

  /** The block of text under the pointer: what is on screen and, if the page is translated, what it said before. */
  function probeText(x, y, pointed) {
    const node = caretNode(x, y);
    const block = blockOf(node && node.nodeType === 3 ? node : pointed);
    if (!block || block === document.documentElement) return null;
    const nodes = textNodesIn(block);
    if (!nodes.length) return null;
    let text = '';
    let original = '';
    let changed = false;
    for (const n of nodes) {
      const o = HC.page && HC.page.originalOf ? HC.page.originalOf(n) : null;
      if (o !== null && o !== undefined) changed = true;
      text += n.data;
      original += o !== null && o !== undefined ? o : n.data;
      if (text.length > MAX_CHARS) break;
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return { key: block, a: '', text: text.slice(0, MAX_CHARS), original: changed ? original.replace(/\s+/g, ' ').trim().slice(0, MAX_CHARS) : null };
  }

  /** What is under the pointer, as { text, attr } candidates (either may be null). */
  function probe(x, y) {
    const pointed = document.elementFromPoint(x, y);
    if (!pointed || ui.isOurs(pointed)) return null;
    return { text: probeText(x, y, pointed), attr: probeAttr(pointed) };
  }

  /* ---------------------------------------------------------------- showing */

  function hide() {
    seq++;
    if (tip) tip.remove();
    tip = null;
    shownAt = null;
    lastTarget = null;
  }

  function show(label, text) {
    if (tip) tip.remove();
    tip = ui.el('div', 'h-pos h-tip');
    tip.appendChild(ui.el('span', 'h-label', label));
    tip.appendChild(document.createTextNode(text));
    ui.mount(tip, lastAnchor);
    ui.place(tip, { left: mouse.x + 12, top: mouse.y, bottom: mouse.y + 18 }, true);
    shownAt = { x: mouse.x, y: mouse.y };
  }

  async function trigger(key) {
    const found = probe(mouse.x, mouse.y);
    if (!found) return;
    const s = HC.settings;
    let pick = null;
    let original = false;
    if (key === s.originalKey) {
      pick = [found.attr, found.text].find((c) => c && c.original);
      original = !!pick;
    }
    if (!pick && key === s.hoverKey) pick = found.text || found.attr;
    if (!pick) return;
    if (lastTarget && lastTarget.key === pick.key && lastTarget.a === pick.a && lastTarget.original === original && tip) return;
    lastTarget = { key: pick.key, a: pick.a, original };
    lastAnchor = pick.key;
    const mine = ++seq;
    if (original) {
      show('Original', pick.original);
      return;
    }
    show('Translating…', pick.text);
    try {
      const out = await ui.translateText(pick.text, HC.targetLanguage());
      if (mine !== seq) return;
      show('Translation', out);
    } catch (e) {
      if (mine !== seq) return;
      show('Could not translate', String((e && e.message) || e));
    }
  }

  /* ----------------------------------------------------------------- events */

  const configured = (k) => k === HC.settings.hoverKey || k === HC.settings.originalKey;
  const isOff = (v) => !v || v === 'off';

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') hide();
      else if (shownAt && !configured(e.key)) hide();
      if (isOff(HC.settings.hoverKey) && isOff(HC.settings.originalKey)) return;
      if (e.repeat || !configured(e.key) || mouse.x < 0) return;
      // Ctrl/Alt/Shift together with another key is a shortcut, not a hover request.
      if (e.key !== 'Control' && e.ctrlKey) return;
      if (e.key !== 'Alt' && e.altKey) return;
      if (e.key !== 'Shift' && e.shiftKey) return;
      heldKey = e.key;
      trigger(e.key);
    },
    true
  );
  document.addEventListener(
    'keyup',
    (e) => {
      if (e.key === heldKey) heldKey = null;
    },
    true
  );
  window.addEventListener('blur', () => {
    heldKey = null;
    hide();
  });

  document.addEventListener(
    'mousemove',
    (e) => {
      mouse = { x: e.clientX, y: e.clientY };
      if (shownAt && !heldKey && Math.hypot(mouse.x - shownAt.x, mouse.y - shownAt.y) > 40) hide();
      if (heldKey && !moveTimer) {
        moveTimer = setTimeout(() => {
          moveTimer = 0;
          if (heldKey) trigger(heldKey);
        }, 120);
      }
    },
    true
  );
  document.addEventListener('mousedown', () => hide(), true);
  window.addEventListener('scroll', hide, true);

  HC.hover = { probe, hide, trigger };
})();
