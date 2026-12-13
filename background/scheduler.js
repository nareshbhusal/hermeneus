'use strict';

/* Hermeneus - request scheduler: caps concurrency and spaces out request starts. */

function createScheduler(opts = {}) {
  const concurrent = opts.concurrent || 3;
  const gapMs = opts.gapMs === undefined ? 80 : opts.gapMs;
  const queue = [];
  let running = 0;
  let lastStart = 0;
  let timer = 0;

  function pump() {
    if (running >= concurrent || !queue.length) return;
    const wait = lastStart + gapMs - Date.now();
    if (wait > 0) {
      if (!timer) {
        timer = setTimeout(() => {
          timer = 0;
          pump();
        }, wait);
      }
      return;
    }
    const item = queue.shift();
    running++;
    lastStart = Date.now();
    item.job().then(item.resolve, item.reject).finally(() => {
      running--;
      pump();
    });
    pump();
  }

  return {
    run(job) {
      return new Promise((resolve, reject) => {
        queue.push({ job, resolve, reject });
        pump();
      });
    },
    get running() {
      return running;
    },
    get queued() {
      return queue.length;
    },
  };
}

if (typeof module !== 'undefined') module.exports = { createScheduler };
