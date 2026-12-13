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

  /* ------------------------------------------------------------------- host */

  let host = null;
  let rootEl = null;

  function ensureHost() {
    if (host && host.isConnected) return rootEl;
    host = document.createElement('hermeneus-ui');
    host.setAttribute('translate', 'no');
    host.className = 'notranslate';
    const shadow = host.attachShadow({ mode: 'open' });
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = browser.runtime.getURL('content/ui.css');
    rootEl = document.createElement('div');
    rootEl.className = 'h-root';
    shadow.append(link, rootEl);
    (document.documentElement || document).appendChild(host);
    return rootEl;
  }

  /** True for events that came from inside our own UI. */
  const isOurs = (target) => !!host && (target === host || (target && target.getRootNode && target.getRootNode() === host.shadowRoot));
  const eventIsOurs = (e) => (e.composedPath ? e.composedPath().includes(host) : isOurs(e.target));

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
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
    const s = el('select');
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

  HC.ui = { ensureHost, isOurs, eventIsOurs, el, button, place, languageSelect, translateText, hostElement: () => host };
})();
