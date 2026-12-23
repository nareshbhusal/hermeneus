'use strict';

/*
 * Hermeneus - shared bits for the in-page UI: one shadow-root host per page, element helpers,
 * a synchronous copy of the settings, and small positioning code.
 * The host carries translate="no", so the page translator never touches our own text.
 */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.ui) return;

  /* --------------------------------------------------------------- settings */

  HC.settings = { ...HSettings.DEFAULTS };
  HC.settingsReady = browser.storage.local
    .get('settings')
    .then((r) => {
      HC.settings = { ...HSettings.DEFAULTS, ...((r && r.settings) || {}) };
    })
    .catch(() => {});
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings && changes.settings.newValue) {
      HC.settings = { ...HSettings.DEFAULTS, ...changes.settings.newValue };
    }
  });
  HC.targetLanguage = () => HSettings.target(HC.settings);
  HC.languageName = (code) => {
    const b = String(code || '').toLowerCase();
    const hit = HLanguages.LANGUAGES.find(([c]) => c.toLowerCase() === b) || HLanguages.LANGUAGES.find(([c]) => c.toLowerCase() === b.split('-')[0]);
    if (!hit) return code || '?';
    const m = hit[1].match(/\(([^)]+)\)$/);
    return m ? m[1] : hit[1];
  };

  /* ----------------------------------------------------------------- styling */

  /*
   * Everything is styled through the element's style object (CSSOM), not a stylesheet. Pages with a strict
   * Content-Security-Policy can refuse an extension's <link>/<style> in Firefox, and without styles the
   * button would sit unpositioned at the bottom of the page where nobody sees it. CSSOM property
   * assignments are not subject to that policy.
   */
  const dark = () => !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);

  function palette() {
    return dark()
      ? { bg: '#26262b', fg: '#ececf0', muted: '#a0a0aa', line: '#3d3d45', accent: '#6b9bff', accentFg: '#101018', shadow: '0 6px 24px rgba(0,0,0,.6)' }
      : { bg: '#ffffff', fg: '#1b1b1f', muted: '#66666e', line: '#d9d9e0', accent: '#2f6fed', accentFg: '#ffffff', shadow: '0 6px 24px rgba(0,0,0,.22)' };
  }

  function styleTable(p) {
    const box = { background: p.bg, color: p.fg, border: `1px solid ${p.line}`, borderRadius: '10px', boxShadow: p.shadow };
    return {
      'h-root': { font: '13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif', color: p.fg },
      // inset/margin/border/padding/background undo the browser's default popover box
      'h-pos': { position: 'fixed', zIndex: '2147483647', inset: 'auto', margin: '0', border: '0', padding: '0', background: 'transparent', overflow: 'visible', color: p.fg },
      'h-bubble': { width: '30px', height: '30px', borderRadius: '50%', border: `1px solid ${p.line}`, background: p.bg, color: p.accent, boxShadow: p.shadow, cursor: 'pointer', font: '700 14px/1 system-ui, sans-serif', padding: '0', display: 'flex', alignItems: 'center', justifyContent: 'center' },
      'h-panel': { ...box, width: 'min(380px, calc(100vw - 16px))', padding: '10px 12px 12px' },
      'h-tip': { ...box, maxWidth: 'min(420px, calc(100vw - 16px))', padding: '7px 10px', fontSize: '14px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', pointerEvents: 'none' },
      'h-card': { ...box, top: '12px', right: '12px', width: 'min(340px, calc(100vw - 24px))', padding: '12px' },
      'h-head': { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: p.muted, fontSize: '12px' },
      'h-grow': { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      'h-hsel': { maxWidth: '150px' },
      'h-x': { background: 'none', border: '0', color: p.muted, fontSize: '18px', lineHeight: '1', cursor: 'pointer', padding: '0 2px' },
      'h-body': { maxHeight: '40vh', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '14px' },
      'h-wait': { color: p.muted },
      'h-err': { color: '#c0392b' },
      'h-actions': { display: 'flex', gap: '6px', marginTop: '10px', flexWrap: 'wrap' },
      'h-btn': { border: `1px solid ${p.line}`, background: p.bg, color: p.fg, borderRadius: '6px', padding: '4px 10px', font: 'inherit', cursor: 'pointer' },
      'h-primary': { background: p.accent, borderColor: p.accent, color: p.accentFg },
      'h-label': { display: 'block', color: p.muted, fontSize: '11px', marginBottom: '2px', textTransform: 'uppercase', letterSpacing: '.04em' },
      'tag:select': { font: 'inherit', background: p.bg, color: p.fg, border: `1px solid ${p.line}`, borderRadius: '6px', padding: '3px 6px', maxWidth: '100%' },
      'tag:p': { margin: '0 0 10px', fontSize: '14px' },
    };
  }

  /** Apply the inline styles that go with an element's tag and classes. */
  function style(e) {
    const table = styleTable(palette());
    const parts = ['tag:' + e.localName].concat(String(e.className || '').split(/\s+/));
    e.style.boxSizing = 'border-box';
    for (const k of parts) if (table[k]) Object.assign(e.style, table[k]);
    return e;
  }

  /** Change an element's classes and restyle it from scratch (inline styles of the old classes go away). */
  function setClass(e, cls) {
    e.removeAttribute('style');
    e.className = cls;
    return style(e);
  }

  /* ------------------------------------------------------------------- host */

  let host = null;
  let rootEl = null;

  function ensureHost() {
    if (host && host.isConnected) return rootEl;
    host = document.createElement('hermeneus-ui');
    host.setAttribute('translate', 'no');
    host.className = 'notranslate';
    host.style.setProperty('all', 'initial', 'important');
    const shadow = host.attachShadow({ mode: 'open' });
    rootEl = style(Object.assign(document.createElement('div'), { className: 'h-root' }));
    shadow.append(rootEl);
    (document.documentElement || document).appendChild(host);
    return rootEl;
  }

  /** The open modal dialog around a node, if any (looking out through shadow roots). */
  function modalAround(node) {
    for (let n = node; n; n = n.parentNode || n.host) {
      if (n.localName === 'dialog' && n.open) {
        try {
          if (n.matches(':modal')) return n;
        } catch (_) {
          return null;
        }
      }
    }
    return null;
  }

  /*
   * Show a positioned element of ours so the page's design cannot hide it:
   *  - as a manual popover it goes in the browser's top layer, above every z-index and unaffected by
   *    transforms, clipping or stacking contexts on the page;
   *  - a modal <dialog> makes everything outside it unclickable, so for text inside one we live inside it.
   * Where popovers are unavailable the fixed position and maximum z-index still apply.
   */
  function mount(node, anchor) {
    const root = ensureHost();
    const home = modalAround(anchor) || document.documentElement;
    if (host.parentNode !== home) home.appendChild(host);
    root.appendChild(node);
    // Moving the host closes popovers, so (re)open every one of ours, newest last.
    for (const child of root.children) {
      if (!child.showPopover) continue;
      child.setAttribute('popover', 'manual');
      try {
        if (!child.matches(':popover-open')) child.showPopover();
      } catch (_) {
        child.removeAttribute('popover'); // stay a plain fixed element rather than disappear
      }
    }
    return node;
  }

  /** True for events that came from inside our own UI. */
  const isOurs = (target) => !!host && (target === host || (target && target.getRootNode && target.getRootNode() === host.shadowRoot));
  const eventIsOurs = (e) => (e.composedPath ? e.composedPath().includes(host) : isOurs(e.target));

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    style(e);
    if (/\bh-(bubble|btn)\b/.test(cls || '')) {
      // :hover without a stylesheet
      const hover = (on) => {
        const p = palette();
        if (e.classList.contains('h-primary')) return;
        e.style.borderColor = on ? p.accent : e.classList.contains('h-bubble') ? p.line : p.line;
        if (e.classList.contains('h-bubble')) {
          e.style.background = on ? p.accent : p.bg;
          e.style.color = on ? p.accentFg : p.accent;
        }
      };
      e.addEventListener('mouseenter', () => hover(true));
      e.addEventListener('mouseleave', () => hover(false));
    }
    return e;
  }

  function button(label, cls, onClick) {
    const b = el('button', 'h-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  /** Put a fixed-position element near a rectangle, inside the viewport. */
  function place(node, rect, below = true) {
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    node.style.left = '0px';
    node.style.top = '0px';
    const w = node.offsetWidth;
    const h = node.offsetHeight;
    let x = Math.min(Math.max(8, rect.left), Math.max(8, vw - w - 8));
    let y = below ? rect.bottom + 8 : rect.top - h - 8;
    if (y + h > vh - 8) y = rect.top - h - 8;
    if (y < 8) y = Math.min(Math.max(8, rect.bottom + 8), Math.max(8, vh - h - 8));
    node.style.left = Math.round(x) + 'px';
    node.style.top = Math.round(y) + 'px';
  }

  function languageSelect(value, onChange) {
    const s = el('select', 'h-hsel');
    for (const [code, name] of HLanguages.LANGUAGES) {
      const o = el('option', '', name);
      o.value = code;
      s.appendChild(o);
    }
    s.value = value;
    if (!s.value) s.value = 'en';
    s.addEventListener('change', () => onChange(s.value));
    return s;
  }

  /** Translate plain text (one or more paragraphs) through the background. Resolves to the translated string. */
  async function translateText(text, target, engine) {
    const parts = String(text)
      .split(/\n+/)
      .map((p) => p.trim())
      .filter(Boolean)
      .slice(0, 60);
    if (!parts.length) return '';
    const res = await browser.runtime.sendMessage({ type: 'translate', units: parts.map((p) => [p]), to: target, from: 'auto', engine });
    if (!res) throw new Error('No answer from the extension.');
    const out = parts.map((p, i) => {
      const r = res.results && res.results[i];
      return Array.isArray(r) && typeof r[0] === 'string' ? r[0] : null;
    });
    if (out.every((x) => x === null)) throw new Error(res.error || 'Translation failed.');
    return out.map((t, i) => (t === null ? parts[i] : t)).join('\n');
  }

  HC.ui = { ensureHost, mount, isOurs, eventIsOurs, el, button, place, languageSelect, translateText, setClass, hostElement: () => host };
})();
