// romaji-worker.js — runs kuromoji dictionary download, gzip decompression, and tokenization
// in a background Web Worker so the main UI and visualizer never freeze.
const CDNS = [
  { js: 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/build/kuromoji.js', dic: 'https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/dict/' },
  { js: 'https://unpkg.com/kuromoji@0.1.2/build/kuromoji.js', dic: 'https://unpkg.com/kuromoji@0.1.2/dict/' }
];

const TOTAL_FILES = 12;
let loadedCount = 0, activeRun = 0;

// Patch XMLHttpRequest.prototype.open so:
// 1. Any collapsed protocol slash from path.join ("https:/...") is repaired to "https://..."
// 2. Download progress is reported back to the main thread as dictionary chunks arrive
const origOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (method, url, ...rest) {
  if (typeof url === 'string') {
    url = url.replace(/^(https?):\/(?!\/)/i, '$1://');
    if (url.endsWith('.dat.gz')) {
      const run = activeRun;
      this.addEventListener('load', () => {
        if (run !== activeRun || this.status < 200 || this.status >= 300) return;
        loadedCount++;
        self.postMessage({ type: 'progress', done: Math.min(loadedCount, TOTAL_FILES), total: TOTAL_FILES });
        if (loadedCount >= TOTAL_FILES) self.postMessage({ type: 'progress', phase: 'parse' });
      }, { once: true });
    }
  }
  return origOpen.call(this, method, url, ...rest);
};

let tokenizer = null, initP = null;

function buildWithCdn(cdn) {
  return new Promise((ok, no) => {
    activeRun++;
    loadedCount = 0;
    try {
      if (!self.kuromoji) importScripts(cdn.js);
    } catch (e) {
      return no(new Error('Could not load kuromoji script: ' + (e.message || e)));
    }
    if (!self.kuromoji) return no(new Error('kuromoji failed to initialize'));
    self.kuromoji.builder({ dicPath: cdn.dic }).build((err, tok) => {
      if (err) no(err instanceof Error ? err : new Error(String(err)));
      else ok(tok);
    });
  });
}

async function ensureTokenizer() {
  if (tokenizer) return tokenizer;
  if (!initP) {
    initP = (async () => {
      let lastErr;
      for (const cdn of CDNS) {
        try {
          tokenizer = await buildWithCdn(cdn);
          return tokenizer;
        } catch (e) {
          lastErr = e;
        }
      }
      initP = null;
      throw lastErr || new Error('Could not load the Japanese dictionary');
    })();
  }
  return initP;
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    try {
      await ensureTokenizer();
      self.postMessage({ type: 'ready' });
    } catch (e) {
      self.postMessage({ type: 'error', error: e.message || String(e) });
    }
  } else if (data.type === 'tokenize') {
    try {
      const tok = await ensureTokenizer();
      const tokens = (data.texts || []).map(s =>
        tok.tokenize(s).map(w => [w.pos, w.surface_form, w.reading || ''])
      );
      self.postMessage({ type: 'result', id: data.id, tokens });
    } catch (e) {
      self.postMessage({ type: 'error', id: data.id, error: e.message || String(e) });
    }
  }
};
