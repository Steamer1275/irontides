// A page at a test address keeps everything apart from the normal page (tools/build_web.ps1 -Channel <name>: in front of all else in index.html and iron_war.js).
// Pages of one host name share one storage, whatever their folder is called: a war begun here goes by newer rules than the normal page knows, which would then offer
// CONTINUE for it. So each name under which something is kept gets this page's own beginning. Nothing of the other page is read, changed or removed.
(() => {
	if (self.itChannel) return;
	const C = self.itChannel = 'test', own = `${C}:`;
	const D = self.IDBFactory && IDBFactory.prototype;       // (user:// of the engine, the war's memory in the worker)
	if (D) for (const f of ['open', 'deleteDatabase']) { const raw = D[f]; D[f] = function (name, ...a) { return raw.call(this, own + name, ...a); }; }
	const S = self.Storage && Storage.prototype;             // (localStorage, sessionStorage)
	if (S) {
		for (const f of ['getItem', 'setItem', 'removeItem']) { const raw = S[f]; S[f] = function (name, ...a) { return raw.call(this, own + name, ...a); }; }
		S.clear = function () { for (const k of Object.keys(this)) if (k.startsWith(own)) this.removeItem(k.slice(own.length)); };
	}
	const K = self.CacheStorage && CacheStorage.prototype;   // (not used today)
	if (K) for (const f of ['open', 'delete', 'has']) { const raw = K[f]; K[f] = function (name) { return raw.call(this, own + name); }; }
})();
// IRON TIDES: the war of a page, run by the Rust war server (rust/iron_web, iron_war.wasm). Loaded by the page (a <script> tag in
// index.html, put there by tools/build_web.ps1 -Rust) and, as a Web Worker, by itself.
//
//   window.ironWar     what the game (game/src/net/rust_war.gd) talks to, through JavaScriptBridge
//     .state           "idle" | "loading" | "ready" | "error"       .error  the reason       .mode  "worker" | "main"
//     .start(json)     {args: [switches...], saveB64: "", thread: "auto"|"main", engine: ""}: a new war, or the save's war. Loads the wasm and the data.
//                      engine: the id (first 12 hex of the wasm's sha256) of the engine that made the save; "" = the newest. A page keeps the engines of
//                      the builds before it (engines/<id>/iron_war.wasm + iron_data.json, listed in iron_engines.json): a saved war is the war's journal
//                      played again, so a change of the rules would fail its digest. Not there: state "error", errorKind "engine_missing".
//                      key: a name for the war's slot (the save file's name): the war's memory is then kept beside the save, see "the war's memory" below.
//                      data: the file with the war's numbers beside the engine, one for each world ("iron_data.json" = the modern war, the default).
//     .progress        0-100 while a long war is played again (CONTINUE), else -1       .how  "new" | "replay" | "memory" (how the war came)
//     .engine          the id of the engine that was loaded (the page writes it into the save file)
//                      iron_engines.json may also say "replaced_by": {old id: new id}: a save of the old engine starts the NEW one (a rules-neutral build that fixed what the old
//                      one sent), and "keep_own_on_fail": [old ids]: if the new one cannot bring the war back (it says "did not come back the same"), the old one is tried; the
//                      save is not touched by a failed try.
//     .send(b64)       frames from the game: [kind u8][peer u32][length u32][bytes] ... 1 knock, 2 login, 3 packet, 4 left, 5 backlog (u32)
//     .take()          the server's frames since the last call (a Uint8Array) or null: see iron_server/src/mem.rs (drain)
//     .takeSave()      the newest save (a Uint8Array) or null              .saveNow()  asks for one now (arrives with takeSave)
//     .stats()         a JSON string of the numbers the tests print       .stop()
//
// Why a Worker: the war's steps then take no time from the game's frames, and a game that is loading or continuing a long war
// (the replay of the save) does not freeze the page. It needs no SharedArrayBuffer and no special headers: plain files. If a Worker
// cannot be made the same code runs on the page's own thread (the game then calls pump() each frame).
(function () {
  'use strict';
  const SELF_URL = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || (typeof location !== 'undefined' ? location.href : '');
  const IS_WORKER = typeof window === 'undefined' && typeof importScripts === 'function';
  const VERSION = 1;
  const dec = new TextDecoder();
  const enc = new TextEncoder();

  // ----------------------------------------------------------------------------------------------------- the wasm
  class Core {
    constructor(onProgress) { this.x = null; this.logs = []; this.panic = ''; this.onProgress = onProgress || null; }
    async load(wasmBytes) {
      const self = this;
      const mem = () => new Uint8Array(self.x.exports.memory.buffer);
      const env = {
        iw_panic(ptr, len) { self.panic = dec.decode(mem().subarray(ptr, ptr + len)); },
        iw_log(ptr, len) { const t = dec.decode(mem().subarray(ptr, ptr + len)); if (t.startsWith('@progress ')) { if (self.onProgress) self.onProgress(parseInt(t.slice(10), 10) || 0); return; } self.logs.push(t); if (self.logs.length > 200) self.logs.shift(); },
      };
      const r = await WebAssembly.instantiate(wasmBytes, { env });
      this.x = r.instance;
      this.e = this.x.exports;
      if (this.e.iw_version() !== VERSION) throw new Error('iron_war.wasm is another version than iron_war.js');
    }
    mem() { return new Uint8Array(this.e.memory.buffer); }
    put(u8) {
      const n = u8.length;
      const p = this.e.iw_alloc(n);
      if (n) this.mem().set(u8, p);
      return p;
    }
    str(s) { return this.put(enc.encode(s)); }
    blob() {
      const n = this.e.iw_blob_len();
      return n ? this.mem().slice(this.e.iw_blob_ptr(), this.e.iw_blob_ptr() + n) : new Uint8Array(0);
    }
    errorText() {
      const n = this.e.iw_error_len();
      return n ? dec.decode(this.mem().subarray(this.e.iw_error_ptr(), this.e.iw_error_ptr() + n)) : '';
    }
    data(name, text) {
      const nb = enc.encode(name), tb = enc.encode(text);
      const a = this.put(nb), b = this.put(tb);
      this.e.iw_data(a, nb.length, b, tb.length);
      this.e.iw_free(a, nb.length); this.e.iw_free(b, tb.length);
    }
    // The module's whole memory put back as it was (`bytes`: a copy of it, made between two calls).
    restore(bytes) {
      const need = Math.ceil(bytes.length / 65536) - this.e.memory.buffer.byteLength / 65536;
      if (need < 0) throw new Error('the stored memory is smaller than the module\'s');
      if (need > 0) this.e.memory.grow(need);
      this.mem().set(bytes);
    }
    newWar(args, save, nowMs, wallMs, resume) {
      const ab = enc.encode(args.join('\n'));
      const a = this.put(ab), s = this.put(save);
      const r = (resume ? this.e.iw_resume : this.e.iw_new)(a, ab.length, s, save.length, nowMs, wallMs);
      this.e.iw_free(a, ab.length); this.e.iw_free(s, save.length);
      return r === 0 ? '' : (dec.decode(this.blob()) || 'the war could not be made');
    }
    send(kind, peer, bytes) {
      const e = this.e;
      if (kind === 1) e.iw_knock(peer);
      else if (kind === 4) e.iw_left(peer);
      else if (kind === 5) e.iw_backlog(peer, new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true));
      else if (kind === 2 || kind === 3) {
        const p = this.put(bytes);
        (kind === 2 ? e.iw_auth : e.iw_packet)(peer, p, bytes.length);
        e.iw_free(p, bytes.length);
      }
    }
  }

  // ----------------------------------------------------------------------------------------------------- the loop
  // Runs the war: frames in, steps, frames out. `post(kind, u8)` hands results on (a message to the page, or the page's own queue).
  class Runner {
    constructor(core, post) {
      this.core = core; this.post = post;
      this.peers = new Map();          // peer -> the backlog the game reported
      this.pending = 0;                 // bytes the page has not taken yet (reported by the page)
      this.t0 = 0;
      this.s = { calls: 0, steps: 0, stepMsTotal: 0, stepMsMax: 0, drainMs: 0, sinceReport: [], outBytes: 0, saves: 0, busyMs: 0, dead: '' };
      this.saveWanted = false;
    }
    now() { return performance.now(); }
    input(u8) {
      let i = 0;
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.length);
      while (i + 9 <= u8.length) {
        const kind = u8[i], peer = dv.getUint32(i + 1, true), n = dv.getUint32(i + 5, true);
        const bytes = u8.subarray(i + 9, i + 9 + n);
        if (kind === 5) this.peers.set(peer, dv.getUint32(i + 9, true));
        else if (kind === 4) this.peers.delete(peer);
        else if (kind === 1) this.peers.set(peer, 0);
        else if (kind === 6) { this.saveWanted = true; }
        else if (kind === 7) { this.core.e.iw_max_steps(dv.getUint32(i + 9, true)); }
        try { this.core.send(kind, peer, bytes); } catch (e) { this.die(e); return; }
        i += 9 + n;
      }
    }
    die(e) {
      this.s.dead = (this.core.panic || String(e && e.message || e));
      this.post('dead', enc.encode(this.s.dead));
    }
    step() {
      if (this.s.dead) return;
      const t = this.now();
      try {
        // (a page the game has not emptied for a while gets no snapshots: the backlog the server sees says so)
        for (const [p, b] of this.peers) this.core.e.iw_backlog(p, this.pending > 262144 ? 1e9 : b);
        const steps = this.core.e.iw_tick(t, Date.now());
        const t1 = this.now();
        if (steps > 0) {
          const per = (t1 - t) / steps;
          this.s.steps += steps; this.s.stepMsTotal += t1 - t; this.s.stepMsMax = Math.max(this.s.stepMsMax, per);
          for (let k = 0; k < steps; k += 1) { this.s.sinceReport.push(per); }
        }
        this.s.calls += 1;
        const n = this.core.e.iw_drain();
        if (n > 0) { const b = this.core.blob(); this.s.outBytes += n; this.post('out', b); }
        const sv = this.core.e.iw_save();
        if (sv > 0) { this.s.saves += 1; this.post('save', this.core.blob()); }
        if (this.saveWanted) {
          this.saveWanted = false;
          const k = this.core.e.iw_save_now();
          this.post('savenow', k > 0 ? this.core.blob() : new Uint8Array(0));
        }
        this.s.busyMs += this.now() - t;
      } catch (e) { this.die(e); }
    }
    report() {
      const a = this.s.sinceReport; this.s.sinceReport = [];
      a.sort((x, y) => x - y);
      const q = (f) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : 0);
      let status = '';
      try { if (!this.s.dead) { const n = this.core.e.iw_status(); status = n ? dec.decode(this.core.blob()) : ''; } } catch (e) { /* dead */ }
      const mem = this.core.e.memory.buffer.byteLength;
      const n = a.length, sum = a.reduce((x, y) => x + y, 0);
      return { win: { n, sum, max: n ? a[n - 1] : 0, p95: q(0.95), p99: q(0.99) }, steps: this.s.steps, calls: this.s.calls, stepMsAvg: this.s.steps ? this.s.stepMsTotal / this.s.steps : 0, stepMsMax: this.s.stepMsMax,
        how: this.s.how, why: this.s.why, kept: this.s.kept, stepMsP50: q(0.5), stepMsP95: q(0.95), stepMsP99: q(0.99), outBytes: this.s.outBytes, saves: this.s.saves,
        busyPct: this.t0 ? (100 * this.s.busyMs / (this.now() - this.t0)) : 0, wasmMB: mem / 1048576, status, dead: this.s.dead, logs: this.core.logs.slice(-10) };
    }
  }

  async function loadParts(wasmUrl, dataUrl) {
    const [w, d] = await Promise.all([fetch(wasmUrl).then((r) => { if (!r.ok) throw new Error(`${wasmUrl}: ${r.status}`); return r.arrayBuffer(); }),
      fetch(dataUrl).then((r) => { if (!r.ok) throw new Error(`${dataUrl}: ${r.status}`); return r.json(); })]);
    return { wasm: w, data: d };
  }

  // ----------------------------------------------------------------------------------------------------- the war's memory
  // A save is the war's orders, and CONTINUE plays the whole war again: exact, but a war of two hours and a half takes half a minute and more. So the
  // worker also keeps a copy of the module's memory (the war itself, as it stands between two steps) in the browser's own store (IndexedDB), packed:
  // with an autosave every few minutes, and when the war is left. CONTINUE puts it back and plays only what came after it (iw_resume), and the end is
  // checked like every save's (the digest). Anything wrong with it (another module, another war, no room, an old browser): the whole war is played again,
  // as before. The two newest copies are kept: the page can be closed between a copy and the save it belongs to.
  const Mem = {
    EVERY_MS: 240000,
    able() { return typeof indexedDB !== 'undefined' && typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined' && typeof crypto !== 'undefined' && !!crypto.subtle; },
    async id(wasmBytes) { const h = new Uint8Array(await crypto.subtle.digest('SHA-256', wasmBytes)); return Array.from(h.subarray(0, 12), (b) => b.toString(16).padStart(2, '0')).join(''); },
    _db() {
      return new Promise((ok, no) => {
        const r = indexedDB.open('iron_tides_war_memory', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('mem');
        r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); r.onblocked = () => no(new Error('blocked'));
      });
    },
    async _do(mode, f) {
      const db = await this._db();
      try {
        return await new Promise((ok, no) => {
          const t = db.transaction('mem', mode); let out;
          const r = f(t.objectStore('mem')); if (r) r.onsuccess = () => { out = r.result; };
          t.oncomplete = () => ok(out); t.onerror = () => no(t.error); t.onabort = () => no(t.error || new Error('aborted'));
        });
      } finally { db.close(); }
    },
    async pack(u8) { return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()); },
    async unpack(u8) { return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); },
    async list(key) {   // the newest first
      const all = [];
      for (const n of ['a', 'b']) { const m = await this._do('readonly', (s) => s.get(`${key}#${n}`)); if (m && m.gz) all.push({ ...m, n }); }
      return all.sort((x, y) => y.at - x.at);
    },
    async drop(key) { await this._do('readwrite', (s) => { s.delete(`${key}#a`); s.delete(`${key}#b`); }); },
    async put(key, n, m) { await this._do('readwrite', (s) => s.put(m, `${key}#${n}`)); },
  };

  async function boot(core, opts, parts) {
    await core.load(parts.wasm);
    for (const k of Object.keys(parts.data)) core.data(k, parts.data[k]);
    const save = opts.saveB64 ? fromB64(opts.saveB64) : new Uint8Array(0);
    return core.newWar(opts.args, save, performance.now(), Date.now());
  }

  function fromB64(s) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
    const bin = atob(s), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) u[i] = bin.charCodeAt(i);
    return u;
  }

  // ----------------------------------------------------------------------------------------------------- the worker
  if (IS_WORKER) {
    let runner = null, timer = 0, reportAt = 0;
    let key = '', wasmId = '', side = 'a', keeping = null, keptAt = 0;
    // A copy of the war's memory goes into the browser's store (nothing waits for it; one at a time).
    const keep = () => {
      if (!key || !wasmId || keeping || !runner || runner.s.dead) return keeping;
      keptAt = performance.now();
      const t = keptAt;
      const raw = new Uint8Array(runner.core.e.memory.buffer.slice(0));
      const copyMs = performance.now() - t;
      keeping = (async () => {
        try {
          const gz = await Mem.pack(raw);
          await Mem.put(key, side, { wasm: wasmId, at: Date.now(), size: raw.length, gz });
          side = side === 'a' ? 'b' : 'a';
          runner.s.kept = { n: ((runner.s.kept || {}).n || 0) + 1, mb: raw.length / 1048576, gzMB: gz.length / 1048576, copyMs, ms: performance.now() - t };
        } catch (e) { key = ''; runner.s.kept = { error: String(e && e.message || e) }; }   // (no room, a private window: not tried again)
        keeping = null;
      })();
      return keeping;
    };
    // The war out of a stored memory: a core that runs it, or null (the whole war is played again).
    const fromMemory = async (m, parts, onP) => {
      for (const s of await Mem.list(key).catch(() => [])) {
        if (s.wasm !== wasmId) continue;
        try {
          const core = new Core(onP);
          await core.load(parts.wasm);
          if (!core.e.iw_resume) return null;
          core.restore(await Mem.unpack(s.gz));
          core.logs.length = 0;
          const err = core.newWar(m.opts.args, fromB64(m.opts.saveB64), performance.now(), Date.now(), true);
          const no = core.logs.find((l) => l.startsWith('the war kept in memory'));
          if (!err) { side = s.n === 'a' ? 'b' : 'a'; return { core, how: no ? 'replay' : 'memory', no: no || '' }; }
        } catch (e) { /* the next one, or the whole war */ }
      }
      return null;
    };
    const send = (t, u8) => { const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength); self.postMessage({ t, buf: ab }, [ab]); };
    self.onmessage = async (ev) => {
      const m = ev.data;
      if (m.t === 'start') {
        try {
          let lastP = -1;
          const onP = (p) => { if (p !== lastP) { lastP = p; self.postMessage({ t: 'progress', p }); } };
          const parts = await loadParts(m.wasmUrl, m.dataUrl);
          const t0 = performance.now();
          let core = null, how = m.opts.saveB64 ? 'replay' : 'new', no = '';
          if (m.opts.key && Mem.able()) {
            key = m.opts.key;
            wasmId = await Mem.id(parts.wasm);
            if (!m.opts.saveB64) await Mem.drop(key).catch(() => { key = ''; });
            else { const got = await fromMemory(m, parts, onP); if (got) { core = got.core; how = got.how; no = got.no; } }
          }
          if (!core) {
            core = new Core(onP);
            const err = await boot(core, m.opts, parts);
            if (err) { self.postMessage({ t: 'error', error: err }); return; }
          }
          runner = new Runner(core, (t, u8) => { send(t, u8); if (t === 'save' && performance.now() - keptAt > (m.opts.keepMs || Mem.EVERY_MS)) keep(); });
          keptAt = performance.now();
          runner.s.how = how; runner.s.why = no;
          if (!core.e.iw_resume) key = '';   // (an engine from before this: its wars are only played again)
          else if (how === 'replay') keep();   // (a long war just played again: the next CONTINUE need not)
          runner.t0 = performance.now();
          core.e.iw_max_steps(12);   // (a worker whose timers a browser slows down in a background tab catches up on 0.4 s a call)
          self.postMessage({ t: 'ready', bootMs: performance.now() - t0, how });
          timer = setInterval(() => {
            runner.step();
            const n = runner.now();
            if (n > reportAt) { reportAt = n + 1000; self.postMessage({ t: 'stats', s: runner.report() }); }
          }, 6);
        } catch (e) { self.postMessage({ t: 'error', error: String(e && e.message || e) }); }
      } else if (m.t === 'in' && runner) {
        runner.pending = m.pending || 0;
        runner.input(new Uint8Array(m.buf));
        runner.step();   // (an order is answered at once, not at the next timer)
      } else if (m.t === 'pending' && runner) {
        runner.pending = m.pending;
      } else if (m.t === 'stop') {
        clearInterval(timer);
        if (runner && !runner.s.dead) {
          try { const n = runner.core.e.iw_save_now(); send('final', n > 0 ? runner.core.blob() : new Uint8Array(0)); } catch (e) { send('final', new Uint8Array(0)); }
        } else send('final', new Uint8Array(0));
        self.postMessage({ t: 'stopped' });
        // the war as it was left: the next CONTINUE starts from here (the page lets this worker go by itself, see reset())
        if (keeping) await keeping;
        const k = keep();
        if (k) await k;
        self.close();
      }
    };
    return;
  }

  // ----------------------------------------------------------------------------------------------------- the page
  const base = SELF_URL.replace(/[^/]*$/, '');
  const W = {
    available: true, state: 'idle', error: '', errorKind: '', engine: '', newest: '', mode: '', bootMs: 0, progress: -1, how: '',
    _q: [], _qBytes: 0, _save: null, _worker: null, _runner: null, _stats: null, _final: null, _stopped: false, _poll: 0,
    _win: { n: 0, sum: 0, max: 0, p95: 0, p99: 0 },
    _merge(w) {
      if (!w || !w.n) return;
      const a = this._win;
      a.n += w.n; a.sum += w.sum; a.max = Math.max(a.max, w.max); a.p95 = Math.max(a.p95, w.p95); a.p99 = Math.max(a.p99, w.p99);
    },
    _post(kind, u8) {
      if (kind === 'out') {
        this._q.push(u8); this._qBytes += u8.length;
        if (this._qBytes > 8 * 1048576) this._thin();
      } else if (kind === 'save' || kind === 'savenow') { this._save = u8; }
      else if (kind === 'final') { this._final = u8; }
      else if (kind === 'dead') { this.state = 'error'; this.error = 'the war crashed: ' + dec.decode(u8); }
    },
    _thin() {   // (the game is not taking frames, a page in the background: the snapshots go, nothing else)
      const keep = [];
      for (const c of this._q) {
        const o = []; let i = 0;
        while (i + 11 <= c.length) {
          const n = new DataView(c.buffer, c.byteOffset + i + 7, 4).getUint32(0, true);
          if (!(c[i] === 0 && c[i + 1] === 1)) o.push(c.subarray(i, i + 11 + n));
          i += 11 + n;
        }
        keep.push(...o);
      }
      this._q = keep; this._qBytes = keep.reduce((a, c) => a + c.length, 0);
    },
    start(json) {
      const o = JSON.parse(json);
      this.state = 'loading'; this.error = ''; this.errorKind = ''; this.progress = -1; this.how = ''; this._q = []; this._qBytes = 0; this._save = null; this._final = null; this._stopped = false;
      // which engine: the list of this build (iron_engines.json; a build without one has the one engine at the top)
      fetch(new URL('iron_engines.json', base)).then((r) => (r.ok ? r.json() : { newest: '', engines: [] })).catch(() => ({ newest: '', engines: [] })).then((info) => {
        const newest = info.newest || '';
        const asked = o.engine || newest;
        this.newest = newest;
        // the engines to try, in order: a replaced engine's save goes to the new one first (and back to its own engine when the war does not come back the same)
        const repl = (info.replaced_by || {})[asked];
        const chain = repl && repl !== asked ? [repl].concat((info.keep_own_on_fail || []).includes(asked) ? [asked] : []) : [asked];
        const have = (id) => !newest || id === newest || (info.engines || []).includes(id);
        const urlsOf = (id) => { const dir = !newest || id === newest ? '' : `engines/${id}/`; return { wasmUrl: new URL(`${dir}iron_war.wasm`, base).href, dataUrl: new URL(dir + (o.data || 'iron_data.json'), base).href }; };
        const missing = chain.filter((id) => !have(id));
        if (missing.length === chain.length) {
          this.engine = asked;
          this.state = 'error'; this.errorKind = 'engine_missing'; this.error = `this page has no engine ${asked} (it has ${(info.engines || []).join(', ') || newest})`;
          return;
        }
        const tries = chain.filter(have);
        const go = (i) => {
          this.engine = tries[i];
          this._launch(o, urlsOf(tries[i]), (err) => {   // (a try that failed: the next engine, when the war "did not come back the same")
            if (i + 1 < tries.length && /come back the same/.test(err)) { console.log(`ironWar: engine ${tries[i]} could not bring the war back (${err.slice(0, 120)}): trying ${tries[i + 1]}`); this.reset(); this.state = 'loading'; go(i + 1); return true; }
            return false;
          });
        };
        go(0);
      });
    },
    _launch(o, urls, onfail) {
      const viaMain = () => {
        this.mode = 'main';
        loadParts(urls.wasmUrl, urls.dataUrl).then(async (parts) => {
          const core = new Core();
          const t0 = performance.now();
          const err = await boot(core, o, parts);
          if (err) { if (onfail && onfail(err)) return; this.state = 'error'; this.error = err; return; }
          this._runner = new Runner(core, (k, u) => this._post(k, u));
          this._runner.t0 = performance.now();
          core.e.iw_max_steps(3);
          this.bootMs = performance.now() - t0;
          this.state = 'ready';
        }).catch((e) => { this.state = 'error'; this.error = String(e && e.message || e); });
      };
      if (o.thread === 'main' || typeof Worker === 'undefined') { viaMain(); return; }
      let w;
      try { w = new Worker(SELF_URL); } catch (e) { viaMain(); return; }
      this.mode = 'worker'; this._worker = w;
      let up = false;
      w.onerror = (e) => { if (!up) { try { w.terminate(); } catch (x) { /* gone */ } this._worker = null; viaMain(); } else { this.state = 'error'; this.error = 'the war\'s worker failed: ' + (e.message || e); } };
      w.onmessage = (ev) => {
        const m = ev.data;
        if (this._worker !== w) return;   // (an old war's worker, finishing)
        if (m.t === 'ready') { up = true; this.state = 'ready'; this.bootMs = m.bootMs; this.how = m.how || ''; this.progress = -1; }
        else if (m.t === 'progress') { this.progress = m.p; }
        else if (m.t === 'error') { up = true; try { w.terminate(); } catch (e) { /* gone */ } if (onfail && onfail(m.error)) return; this.state = 'error'; this.error = m.error; }
        else if (m.t === 'out') this._post('out', new Uint8Array(m.buf));
        else if (m.t === 'save') this._post('save', new Uint8Array(m.buf));
        else if (m.t === 'savenow') this._post('savenow', new Uint8Array(m.buf));
        else if (m.t === 'final') this._post('final', new Uint8Array(m.buf));
        else if (m.t === 'dead') this._post('dead', new Uint8Array(m.buf));
        else if (m.t === 'stats') { this._stats = m.s; this._merge(m.s.win); }
        else if (m.t === 'stopped') this._stopped = true;
      };
      w.postMessage({ t: 'start', opts: o, ...urls });
      setTimeout(() => { if (!up && this.mode === 'worker') { /* no word from the worker: not fatal; the game's own timeout decides */ } }, 0);
    },
    send(b64) {
      const u = fromB64(b64);
      if (this._worker) { const ab = u.buffer; this._worker.postMessage({ t: 'in', buf: ab, pending: this._qBytes }, [ab]); }
      else if (this._runner) { this._runner.pending = this._qBytes; this._runner.input(u); this._runner.step(); }
    },
    take() {
      if (this._runner) { this._runner.pending = this._qBytes; this._runner.step(); }
      if (!this._q.length) return null;
      let n = 0; for (const c of this._q) n += c.length;
      const o = new Uint8Array(n); let i = 0;
      for (const c of this._q) { o.set(c, i); i += c.length; }
      this._q = []; this._qBytes = 0;
      if (this._worker) this._worker.postMessage({ t: 'pending', pending: 0 });
      return o;
    },
    takeSave() { const s = this._save; this._save = null; return s; },
    takeFinal() { const s = this._final; this._final = null; return s; },
    stopped() { return this._stopped; },
    // the war's step times since the last call with reset (win*), and the totals of the whole run
    stats(reset) {
      const s = this._runner ? this._runner.report() : (this._stats || {});
      if (this._runner) this._merge(s.win);
      const w = this._win;
      const out = { mode: this.mode, state: this.state, bootMs: this.bootMs, queued: this._qBytes, ...s,
        winN: w.n, winAvg: w.n ? w.sum / w.n : 0, winMax: w.max, winP95: w.p95, winP99: w.p99 };
      if (reset) this._win = { n: 0, sum: 0, max: 0, p95: 0, p99: 0 };
      return JSON.stringify(out);
    },
    stop() {
      if (this._worker) { this._worker.postMessage({ t: 'stop' }); }
      else if (this._runner) {
        const r = this._runner; this._runner = null;
        try { const n = r.core.e.iw_save_now(); this._final = n > 0 ? r.core.blob() : new Uint8Array(0); } catch (e) { this._final = new Uint8Array(0); }
        this._stopped = true;
      } else { this._final = new Uint8Array(0); this._stopped = true; }
    },
    reset() {
      // (a war that was stopped properly: its worker still stores the war's memory for the next CONTINUE, then closes itself)
      if (this._worker && !this._stopped) { try { this._worker.terminate(); } catch (e) { /* gone */ } }
      this._worker = null; this._runner = null; this.state = 'idle'; this._q = []; this._qBytes = 0; this._save = null; this._win = { n: 0, sum: 0, max: 0, p95: 0, p99: 0 };
    },
  };
  window.ironWar = W;
}());
