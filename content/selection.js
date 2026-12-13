'use strict';

/*
 * Hermeneus - translate selected text: a small button next to the selection (or straight away),
 * a panel with the translation, copy, and "replace" inside editable fields.
 * Also answers the context-menu item and the hotkey (message "translateSelection").
 */
(() => {
  const HC = (window.HC = window.HC || {});
  if (HC.selection) return;
  const ui = HC.ui;

  const MAX_CHARS = 5000;
  let bubble = null;
  let panel = null;
  let seq = 0; // newest request wins

  /* -------------------------------------------------------- reading a selection */

  function textFieldOf(node) {
    const a = document.activeElement;
    if (a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && /^(text|search|url|email|tel|)$/i.test(a.type)))) return a;
    return null;
  }

  /** What is selected, where it is on screen, and where a replacement would go. */
  function readSelection() {
    const field = textFieldOf();
    if (field && field.selectionStart != null && field.selectionEnd > field.selectionStart) {
      const text = field.value.slice(field.selectionStart, field.selectionEnd);
      const r = field.getBoundingClientRect();
      return { text, rect: r, field, start: field.selectionStart, end: field.selectionEnd };
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const text = sel.toString();
    if (!text.trim()) return null;
    const rects = range.getClientRects();
    const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    let editable = null;
    for (let n = range.commonAncestorContainer; n; n = n.parentNode) {
      if (n.nodeType === 1 && n.isContentEditable) {
        editable = n;
        break;
      }
    }
    return { text, rect, range: range.cloneRange(), editable };
  }

  /* ------------------------------------------------------------------- the UI */

  function closeBubble() {
    if (bubble) bubble.remove();
    bubble = null;
  }

  function closePanel() {
    seq++;
    if (panel) panel.remove();
    panel = null;
  }

  function closeAll() {
    closeBubble();
    closePanel();
  }

  function showBubble(info) {
    closeAll();
    const root = ui.ensureHost();
    bubble = ui.el('div', 'h-pos');
    const b = ui.el('button', 'h-bubble', '文');
    b.type = 'button';
    b.title = 'Translate selection';
    // mousedown would collapse the selection before click runs
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => openPanel(info));
    bubble.appendChild(b);
    root.appendChild(bubble);
    const r = info.rect;
    ui.place(bubble, { left: r.right + 4, top: r.top, bottom: r.bottom }, true);
  }

  function openPanel(info) {
    closeAll();
    const root = ui.ensureHost();
    const mine = ++seq;
    let target = HC.targetLanguage();
    let result = '';

    panel = ui.el('div', 'h-pos h-panel');
    const head = ui.el('div', 'h-head');
    const title = ui.el('span', 'h-grow', 'Translate to');
    const sel = ui.languageSelect(target, (v) => {
      target = v;
      run();
    });
    const x = ui.el('button', 'h-x', '×');
    x.type = 'button';
    x.title = 'Close';
    x.addEventListener('click', closePanel);
    head.append(title, sel, x);
    const body = ui.el('div', 'h-body h-wait', 'Translating…');
    const actions = ui.el('div', 'h-actions');
    const copy = ui.button('Copy', '', async () => {
      try {
        await navigator.clipboard.writeText(result);
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = 'Copy'), 1200);
      } catch (_) {
        copy.textContent = 'Copy failed';
      }
    });
    copy.disabled = true;
    actions.appendChild(copy);
    let replace = null;
    if (info.field || info.editable) {
      replace = ui.button('Replace selection', 'h-primary', () => {
        replaceSelection(info, result);
        closePanel();
      });
      replace.disabled = true;
      actions.appendChild(replace);
    }
    panel.append(head, body, actions);
    root.appendChild(panel);
    ui.place(panel, info.rect, true);

    async function run() {
      const id = ++seq;
      body.className = 'h-body h-wait';
      body.textContent = 'Translating…';
      copy.disabled = true;
      if (replace) replace.disabled = true;
      try {
        const text = await ui.translateText(info.text.slice(0, MAX_CHARS), target);
        if (id !== seq || !panel) return;
        result = text;
        body.className = 'h-body';
        body.textContent = text;
        copy.disabled = false;
        if (replace) replace.disabled = false;
      } catch (e) {
        if (id !== seq || !panel) return;
        body.className = 'h-body h-err';
        body.textContent = String((e && e.message) || e);
      }
      ui.place(panel, info.rect, true);
    }
    void mine;
    run();
  }

  function replaceSelection(info, text) {
    if (!text) return;
    if (info.field) {
      const f = info.field;
      f.focus();
      f.setRangeText(text, info.start, info.end, 'end');
      f.dispatchEvent(new Event('input', { bubbles: true }));
      f.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (info.editable && info.range) {
      info.editable.focus();
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(info.range);
      document.execCommand('insertText', false, text);
    }
  }

  /* ------------------------------------------------------------------ triggers */

  document.addEventListener(
    'mouseup',
    (e) => {
      if (ui.eventIsOurs(e)) return;
      const mode = HC.settings.selection;
      if (mode === 'off') return;
      // Let the browser finish updating the selection first.
      setTimeout(() => {
        const info = readSelection();
        if (!info || !info.text.trim()) {
          closeBubble();
          return;
        }
        if (mode === 'auto') openPanel(info);
        else showBubble(info);
      }, 10);
    },
    true
  );

  document.addEventListener(
    'mousedown',
    (e) => {
      if (ui.eventIsOurs(e)) return;
      closeAll();
    },
    true
  );

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') closeAll();
    },
    true
  );
  window.addEventListener('scroll', closeBubble, true);

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'translateSelection') return undefined;
    const info = readSelection() || (msg.text ? { text: msg.text, rect: { left: window.innerWidth / 2 - 190, top: 80, bottom: 80, right: 0 } } : null);
    if (info && info.text.trim()) openPanel(info);
    return undefined;
  });

  HC.selection = { open: openPanel, read: readSelection, close: closeAll };
})();
