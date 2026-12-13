'use strict';

/*
 * Hermeneus - text codec
 *
 * A "unit" is the text of one block of a page as an array of segments (one per text node).
 * To translate the whole block in one go (so the sentence is translated as a sentence),
 * every segment is wrapped in a numbered marker, sent as one string, and the numbered
 * pieces are read back out of the reply and handed to their original text nodes.
 *
 *   Google : <pre><a i=0>Click </a><a i=1>here</a></pre>      (the web widget's format)
 *   Bing   : <b10>Click </b10><b11>here</b11>
 *   DeepL  : <x i="0">Click </x><x i="1">here</x>             (with tag_handling=xml)
 *
 * Translation services reorder, nest, duplicate and drop markers, so parsing is tolerant
 * and strict at the end: if any marker is missing the result is null and the caller falls
 * back to translating the segments one by one.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HCodec = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Single pass, so "&amp;lt;" correctly becomes "&lt;" and not "<".
  function unescapeHtml(s) {
    return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try {
          return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        } catch (_) {
          return m;
        }
      }
      const v = NAMED[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  /* ---------------------------------------------------------------- formats */

  const FORMATS = {
    google: {
      open: (i) => `<a i=${i}>`,
      close: () => '</a>',
      wrap: (s) => `<pre>${s}</pre>`,
      isOpen: (t) => /^<\s*a\s+i\s*=\s*["']?(\d+)["']?\s*>$/i.exec(t),
      isClose: (t) => /^<\s*\/\s*a\s*>$/i.test(t),
      index: (m) => parseInt(m[1], 10),
    },
    deepl: {
      open: (i) => `<x i="${i}">`,
      close: () => '</x>',
      wrap: (s) => s,
      isOpen: (t) => /^<\s*x\s+i\s*=\s*["']?(\d+)["']?\s*>$/i.exec(t),
      isClose: (t) => /^<\s*\/\s*x\s*>$/i.test(t),
      index: (m) => parseInt(m[1], 10),
    },
    bing: {
      open: (i) => `<b${10 + i}>`,
      close: (i) => `</b${10 + i}>`,
      wrap: (s) => s,
      isOpen: (t) => /^<\s*b(\d+)\s*>$/i.exec(t),
      isClose: (t) => /^<\s*\/\s*b\d+\s*>$/i.test(t),
      index: (m) => parseInt(m[1], 10) - 10,
    },
  };

  /** Collapse a segment for the wire: inner whitespace to one space, edge whitespace kept as one space. */
  function wireSegment(seg) {
    return seg.replace(/\s+/g, ' ');
  }

  /** Build the string sent to a service for one unit (array of segment strings). */
  function build(kind, segs) {
    const f = FORMATS[kind];
    const parts = segs.map(wireSegment);
    if (kind === 'bing') return parts.map((s, i) => f.open(i) + escapeHtml(s) + f.close(i)).join('');
    if (parts.length === 1) return f.wrap(escapeHtml(parts[0]));
    return f.wrap(parts.map((s, i) => f.open(i) + escapeHtml(s) + f.close(i)).join(''));
  }

  /*
   * Google's HTML endpoint answers sentence by sentence:
   *   <b>translated sentence</b><i>original sentence</i>
   * Keep the translated half, drop the echoed original.
   */
  function stripSentenceEcho(html) {
    if (!/<b>/i.test(html)) return html;
    return html.replace(/<i>[\s\S]*?<\/i>/gi, '').replace(/<\/?b>/gi, '');
  }

  /**
   * Read the translated segments back out of a reply.
   * Returns an array of n strings, or null if the reply cannot be trusted.
   */
  function parse(kind, reply, n, sources) {
    if (typeof reply !== 'string') return null;
    const f = FORMATS[kind];
    let html = kind === 'google' ? stripSentenceEcho(reply) : reply;

    const segs = new Array(n).fill('');
    const seen = new Array(n).fill(false);
    const stack = [];
    let pending = ''; // text that sits outside every marker; goes to the next marker
    let last = -1;

    for (const tok of html.split(/(<[^<>]*>)/)) {
      if (!tok) continue;
      if (tok[0] === '<' && tok[tok.length - 1] === '>') {
        const m = f.isOpen(tok);
        if (m) {
          const i = f.index(m);
          if (i < 0 || i >= n) return null; // a marker we never sent
          if (seen[i] && segs[i]) segs[i] += ' '; // same index twice: keep both pieces
          if (pending) {
            segs[i] += pending;
            pending = '';
          }
          seen[i] = true;
          stack.push(i);
          last = i;
        } else if (f.isClose(tok)) {
          stack.pop();
        } // any other tag (<pre>, <br>, <span>...) is dropped, its text kept
      } else if (stack.length) {
        segs[stack[stack.length - 1]] += tok;
      } else {
        pending += tok;
      }
    }

    if (last === -1) {
      // The service returned plain text with no markers at all: fine for one segment only.
      if (n !== 1) return null;
      segs[0] = pending;
      seen[0] = true;
    } else if (pending) {
      segs[last] += pending;
    }

    if (!seen.every(Boolean)) return null;
    const out = segs.map((s) => unescapeHtml(s).replace(/\s+/g, ' ').trim());
    if (sources) {
      // A segment that had letters must not come back empty.
      for (let i = 0; i < n; i++) if (!out[i] && /\p{L}/u.test(sources[i])) return null;
    }
    return out;
  }

  /* ----------------------------------------------------------- joins & space */

  const CJK = /[⺀-鿿豈-﫿＀-￯぀-ヿㇰ-ㇿ]/;
  const NO_SPACE_LANGS = /^(ja|zh|th|lo|km|my)(-|$)/i;
  const usesSpaces = (lang) => !NO_SPACE_LANGS.test(lang || '');

  /**
   * Whether a space must be inserted between two adjacent translated segments that sat
   * directly against each other in a no-space source (e.g. Japanese text, a link, more text).
   */
  function needsJoinSpace(prevSource, nextSource, prevOut, nextOut, targetLang) {
    if (!usesSpaces(targetLang)) return false;
    if (!prevOut || !nextOut) return false;
    if (/\s$/.test(prevSource) || /^\s/.test(nextSource)) return false; // original already spaced
    const prevEnd = prevSource.slice(-1);
    const nextStart = nextSource.charAt(0);
    if (!CJK.test(prevEnd) && !CJK.test(nextStart)) return false; // Latin|Latin stays glued
    if (/[\s([{"'“‘「『]$/.test(prevOut)) return false;
    if (/^[\s.,;:!?)\]}"'”’、。」』%]/.test(nextOut)) return false;
    return true;
  }

  return { escapeHtml, unescapeHtml, build, parse, wireSegment, needsJoinSpace, usesSpaces, FORMATS };
});
