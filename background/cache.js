'use strict';

/*
 * Hermeneus - translation cache.
 * In-memory LRU, optionally mirrored to extension storage so translations survive restarts.
 */

function createCache(opts = {}) {
  const max = opts.max || 20000;
  const persistMax = opts.persistMax || 4000;
  const storageKey = opts.key || 'cache';
  const storage = opts.storage || null; // browser.storage.local-like
  const map = new Map();
  let persistEnabled = opts.persist !== false;
  let timer = 0;

  const ready = storage
    ? storage
        .get(storageKey)
        .then((r) => {
          if (r && Array.isArray(r[storageKey])) for (const [k, v] of r[storageKey]) map.set(k, v);
        })
        .catch(() => {})
    : Promise.resolve();

  function schedulePersist() {
    if (!storage || !persistEnabled || timer) return;
    timer = setTimeout(() => {
      timer = 0;
      storage.set({ [storageKey]: Array.from(map).slice(-persistMax) }).catch(() => {});
    }, 15000);
  }

  return {
    ready,
    get(k) {
      const v = map.get(k);
      if (v !== undefined) {
        map.delete(k); // refresh recency
        map.set(k, v);
      }
      return v;
    },
    set(k, v) {
      map.set(k, v);
      if (map.size > max) map.delete(map.keys().next().value);
      schedulePersist();
    },
    async clear() {
      map.clear();
      if (storage) await storage.remove(storageKey).catch(() => {});
    },
    setPersist(on) {
      persistEnabled = !!on;
      if (!on && storage) storage.remove(storageKey).catch(() => {});
      else schedulePersist();
    },
    get size() {
      return map.size;
    },
    /** Approximate size of what would be stored, in characters. */
    bytes() {
      let n = 0;
      for (const [k, v] of map) n += k.length + JSON.stringify(v).length;
      return n;
    },
  };
}

if (typeof module !== 'undefined') module.exports = { createCache };
