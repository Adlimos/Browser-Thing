/* global BTDB, BTMakeApi */
// The extension host. Lives in the top Browser-Thing window and is exposed to
// every frame as window.__bt. It:
//   - keeps installed extensions in memory (manifest, content scripts, rules)
//   - injects content scripts/styles into proxied pages (frameStarted)
//   - runs background pages, popups, options and offscreen documents
//   - routes chrome.runtime / chrome.tabs messages and ports between contexts
//   - stores chrome.storage data and fires onChanged
(function () {
  const ORIGIN = location.origin;
  const EXTFS = self.__bt$base + "extfs/";

  // ---------- helpers ----------
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

  function matchPatternToRegex(p) {
    if (p === "<all_urls>") return /^(https?|wss?|ftp|file):\/\//;
    const m = /^(\*|https?|wss?|file|ftp):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/.exec(p);
    if (!m) return null;
    const [, scheme, host, path] = m;
    let re = "^" + (scheme === "*" ? "https?" : esc(scheme)) + ":\\/\\/";
    if (host === "*") re += "[^/]*";
    else if (host.startsWith("*.")) re += "(?:[^/]*\\.)?" + esc(host.slice(2).toLowerCase());
    else re += esc(host.toLowerCase());
    re += path.split("*").map(esc).join(".*") + "$";
    return new RegExp(re);
  }

  function globToRegex(g) {
    return new RegExp("^" + g.split("").map((c) => (c === "*" ? ".*" : c === "?" ? "." : esc(c))).join("") + "$");
  }

  function urlForMatching(u) {
    try {
      const x = new URL(u);
      return `${x.protocol}//${x.hostname}${x.pathname}${x.search}`;
    } catch {
      return "";
    }
  }

  function compileMatcher(entry) {
    const inc = (entry.matches || []).map(matchPatternToRegex).filter(Boolean);
    const exc = (entry.exclude_matches || entry.excludeMatches || []).map(matchPatternToRegex).filter(Boolean);
    const incG = (entry.include_globs || []).map(globToRegex);
    const excG = (entry.exclude_globs || []).map(globToRegex);
    return (url) => {
      const u = urlForMatching(url);
      if (!u || !inc.some((r) => r.test(u)) || exc.some((r) => r.test(u))) return false;
      if (incG.length && !incG.some((r) => r.test(url))) return false;
      if (excG.some((r) => r.test(url))) return false;
      return true;
    };
  }

  // Copy a value into another window's realm (like Chrome's JSON message cloning).
  function toRealm(win, value) {
    if (value === undefined) return undefined;
    const json = JSON.stringify(value);
    if (json === undefined) return undefined;
    try {
      return win.JSON.parse(json);
    } catch {
      return JSON.parse(json);
    }
  }
  const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v) ?? "null"));

  function isAlive(ctx) {
    try {
      return !!ctx.win && !ctx.win.closed && ctx.win.document === ctx.doc;
    } catch {
      return false;
    }
  }

  function localizeString(str, messages) {
    if (typeof str !== "string") return str;
    return str.replace(/__MSG_(\w+)__/g, (_, k) => (messages[k.toLowerCase()] ? messages[k.toLowerCase()].message : ""));
  }

  // Ultraviolet rewrites `x.postMessage(...)` in page code to
  // `x.__uv$setSource(__uv).postMessage(...)` and defines that helper on the
  // page's Object.prototype. Objects we hand to content scripts (ports, the
  // chrome API) come from this window instead, so give them the helper too.
  if (!Object.prototype.hasOwnProperty("__uv$setSource")) {
    Object.defineProperty(Object.prototype, "__uv$setSource", {
      value: function () {
        return this;
      },
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }

  class Host {
    constructor() {
      this.exts = new Map();
      this.contexts = new Set();
      this.listeners = new Map(); // "extId|event" -> Set<{ctx, fn}>
      this.globalListeners = new Map(); // "event" -> Set<{ctx, fn, extId}> (tabs.onUpdated etc.)
      this.frames = new Set(); // proxied frames we've seen
      this.frameIds = new WeakMap();
      this.nextFrameId = 1;
      this.nextCtxId = 1;
      this.storageCache = new Map();
      this.sessionRules = new Map();
      this.alarms = new Map();
      this.ports = new Set();
      this.changeListeners = new Set();
      this.browser = null; // set by the app: tab/UI functions
      this.bare = null;
      setInterval(() => this.sweep(), 4000);
    }

    // ---------- lifecycle ----------
    async init(browser) {
      this.browser = browser;
      try {
        this.bare = new self.BareMux.BareClient();
      } catch (e) {
        console.warn("[browser-thing] bare client unavailable", e);
      }
      const records = await BTDB.entries("extensions");
      for (const [, rec] of records) await this.load(rec);
      await this.rebuildNetRules();
      for (const ext of this.exts.values()) if (ext.record.enabled) this.startBackground(ext);
    }

    onChange(fn) {
      this.changeListeners.add(fn);
      return () => this.changeListeners.delete(fn);
    }
    notifyChange(id) {
      for (const fn of this.changeListeners) {
        try {
          fn(id);
        } catch (e) {
          console.error(e);
        }
      }
    }

    async readFile(id, path) {
      const rec = await BTDB.get("files", `${id}/${String(path).replace(/^\/+/, "")}`);
      return rec ? rec.blob.text() : null;
    }

    async loadMessages(id, manifest) {
      const def = manifest.default_locale;
      if (!def) return {};
      const langs = [def];
      const ui = (navigator.language || "en").replace("-", "_");
      if (ui.split("_")[0] !== def) langs.push(ui.split("_")[0]);
      if (ui !== def && ui.includes("_")) langs.push(ui);
      const out = {};
      for (const l of langs) {
        const txt = await this.readFile(id, `_locales/${l}/messages.json`);
        if (!txt) continue;
        try {
          const obj = JSON.parse(txt.replace(/^﻿/, ""));
          for (const [k, v] of Object.entries(obj)) out[k.toLowerCase()] = v;
        } catch (e) {
          console.warn(`[browser-thing] bad messages.json for ${id}/${l}`, e);
        }
      }
      return out;
    }

    async load(record) {
      const id = record.id;
      const manifest = record.manifest;
      const messages = await this.loadMessages(id, manifest);
      const ext = {
        id,
        record,
        manifest,
        messages,
        name: localizeString(manifest.name, messages) || id,
        contentScripts: [],
        dynamicScripts: (await BTDB.get("kv", `dynCS:${id}`)) || [],
        staticRules: [],
        action: {
          title: localizeString((manifest.action || manifest.browser_action || manifest.page_action || {}).default_title, messages) || "",
          popup: (manifest.action || manifest.browser_action || manifest.page_action || {}).default_popup || "",
          icon: null,
          badge: {}, // tabId|"*" -> {text, color, textColor}
          enabled: true,
        },
        errors: record.errors || [],
        bgFrame: null,
        offscreen: null,
      };
      // content scripts from the manifest (text is loaded now so injection can be synchronous)
      for (const cs of manifest.content_scripts || []) ext.contentScripts.push(await this.compileContentScript(ext, cs));
      for (const cs of ext.dynamicScripts) ext.contentScripts.push(await this.compileContentScript(ext, cs, true));
      // declarativeNetRequest static rulesets
      const dnr = manifest.declarative_net_request;
      if (dnr && Array.isArray(dnr.rule_resources)) {
        const enabledOverride = await BTDB.get("kv", `dnrEnabled:${id}`);
        for (const res of dnr.rule_resources) {
          const enabled = enabledOverride ? enabledOverride.includes(res.id) : res.enabled !== false;
          let rules = [];
          if (enabled) {
            try {
              rules = JSON.parse((await this.readFile(id, res.path)) || "[]");
            } catch (e) {
              this.logError(ext, `Couldn't read rule file ${res.path}: ${e.message}`, false);
            }
          }
          ext.staticRules.push({ id: res.id, enabled, rules });
        }
      }
      this.exts.set(id, ext);
      return ext;
    }

    async compileContentScript(ext, cs, dynamic = false) {
      const fix = (css) =>
        css
          .replaceAll("__MSG_@@extension_id__", ext.id)
          .replace(/chrome-extension:\/\/[a-p0-9_@]*\//g, `${ORIGIN}${EXTFS}${ext.id}/`);
      const jsParts = [];
      for (const f of cs.js || []) {
        const t = await this.readFile(ext.id, f);
        if (t == null) this.logError(ext, `Content script file missing: ${f}`, false);
        else jsParts.push(`${t}\n//# sourceURL=${ORIGIN}${EXTFS}${ext.id}/${f}\n`);
      }
      const cssParts = [];
      for (const f of cs.css || []) {
        const t = await this.readFile(ext.id, f);
        if (t != null) cssParts.push(fix(t));
      }
      return {
        id: cs.id || null,
        dynamic,
        match: compileMatcher(cs),
        js: jsParts.length ? jsParts.join("\n;\n") : null,
        css: cssParts.length ? cssParts.join("\n") : null,
        runAt: cs.run_at || cs.runAt || "document_idle",
        allFrames: !!(cs.all_frames || cs.allFrames),
        world: cs.world || "ISOLATED",
        raw: cs,
      };
    }

    async reload(id) {
      const old = this.exts.get(id);
      if (old) this.stopBackground(old);
      const rec = await BTDB.get("extensions", id);
      if (!rec) {
        this.exts.delete(id);
      } else {
        const ext = await this.load(rec);
        if (rec.enabled) this.startBackground(ext);
      }
      await this.rebuildNetRules();
      this.notifyChange(id);
    }

    async setEnabled(id, enabled) {
      const rec = await BTDB.get("extensions", id);
      if (!rec) return;
      rec.enabled = enabled;
      await BTDB.put("extensions", id, rec);
      await this.reload(id);
    }

    async uninstall(id) {
      const ext = this.exts.get(id);
      if (ext) this.stopBackground(ext);
      await BTDB.del("extensions", id);
      await BTDB.delPrefix("files", `${id}/`);
      for (const a of ["local", "sync"]) await BTDB.del("storage", `${id}:${a}`);
      for (const k of [`dynCS:${id}`, `dnrEnabled:${id}`, `dnrDynamic:${id}`]) await BTDB.del("kv", k);
      this.exts.delete(id);
      await this.rebuildNetRules();
      this.notifyChange(id);
    }

    enabledExts() {
      return [...this.exts.values()].filter((e) => e.record.enabled);
    }

    logError(ext, message, persist = true) {
      const entry = { message: String(message).slice(0, 2000), time: Date.now() };
      ext.errors.push(entry);
      if (ext.errors.length > 50) ext.errors.shift();
      console.warn(`[${ext.name}]`, message);
      if (persist) {
        BTDB.get("extensions", ext.id).then((rec) => {
          if (rec) {
            rec.errors = ext.errors;
            BTDB.put("extensions", ext.id, rec);
          }
        });
      }
      this.notifyChange(ext.id);
    }

    // ---------- network rules ----------
    async rebuildNetRules() {
      const all = [];
      for (const ext of this.enabledExts()) {
        for (const rs of ext.staticRules) if (rs.enabled) for (const r of rs.rules) all.push({ ...r, extId: ext.id });
        for (const r of (await BTDB.get("kv", `dnrDynamic:${ext.id}`)) || []) all.push({ ...r, extId: ext.id });
        for (const r of this.sessionRules.get(ext.id) || []) all.push({ ...r, extId: ext.id });
      }
      await BTDB.put("kv", "netRules", all);
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (sw) sw.postMessage({ type: "bt-rules-updated" });
    }

    // ---------- contexts & events ----------
    addContext(ctx) {
      ctx.ctxId = this.nextCtxId++;
      try {
        ctx.doc = ctx.win.document;
      } catch {
        ctx.doc = null;
      }
      this.contexts.add(ctx);
      return ctx;
    }

    sweep() {
      for (const ctx of this.contexts) {
        if (isAlive(ctx)) continue;
        this.contexts.delete(ctx);
        for (const set of this.listeners.values()) for (const l of set) if (l.ctx === ctx) set.delete(l);
        for (const set of this.globalListeners.values()) for (const l of set) if (l.ctx === ctx) set.delete(l);
        for (const p of this.ports) if (p.ctx === ctx) p._disconnect(true);
      }
      for (const f of this.frames) if (!isAlive(f)) this.frames.delete(f);
    }

    addListener(ctx, extId, event, fn, global = false) {
      const map = global ? this.globalListeners : this.listeners;
      const key = global ? event : `${extId}|${event}`;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add({ ctx, fn, extId });
    }
    removeListener(ctx, extId, event, fn, global = false) {
      const set = (global ? this.globalListeners : this.listeners).get(global ? event : `${extId}|${event}`);
      if (set) for (const l of set) if (l.ctx === ctx && l.fn === fn) set.delete(l);
    }
    hasListener(ctx, extId, event, fn, global = false) {
      const set = (global ? this.globalListeners : this.listeners).get(global ? event : `${extId}|${event}`);
      if (!set) return false;
      for (const l of set) if (l.ctx === ctx && (!fn || l.fn === fn)) return true;
      return false;
    }

    // Call listeners of one extension's event. filter(ctx) chooses which contexts.
    emit(extId, event, args, filter) {
      const set = this.listeners.get(`${extId}|${event}`);
      if (!set) return;
      for (const l of [...set]) {
        if (!isAlive(l.ctx) || (filter && !filter(l.ctx))) continue;
        this.callListener(l, args);
      }
    }
    // Events every extension can see (tabs.onUpdated, webNavigation.*, ...)
    emitGlobal(event, args) {
      const set = this.globalListeners.get(event);
      if (!set) return;
      for (const l of [...set]) {
        const ext = this.exts.get(l.extId);
        if (!ext || !ext.record.enabled || !isAlive(l.ctx)) continue;
        this.callListener(l, args);
      }
    }
    callListener(l, args) {
      try {
        l.fn(...args.map((a) => toRealm(l.ctx.win, a)));
      } catch (e) {
        const ext = this.exts.get(l.extId);
        if (ext) this.logError(ext, e && e.stack ? e.stack : e);
      }
    }

    // ---------- messaging ----------
    senderFor(ctx) {
      const s = { id: ctx.extId, url: ctx.url ? ctx.url() : undefined, origin: undefined };
      try {
        s.origin = new URL(s.url).origin;
      } catch {
        /* ignore */
      }
      if (ctx.tabId != null) {
        const tab = this.browser.getTab(ctx.tabId);
        if (tab) s.tab = tab;
        s.frameId = ctx.frameId || 0;
      }
      return s;
    }

    // Deliver a one-off message. Resolves with the first response.
    sendMessage(senderCtx, extId, message, filter) {
      const set = this.listeners.get(`${extId}|runtime.onMessage`);
      const targets = set ? [...set].filter((l) => l.ctx !== senderCtx && isAlive(l.ctx) && filter(l.ctx)) : [];
      if (!targets.length) return Promise.reject(new Error("Could not establish connection. Receiving end does not exist."));
      const sender = this.senderFor(senderCtx);
      const msg = plain(message);
      return new Promise((resolve) => {
        let done = false;
        let waiting = 0;
        const respond = (v) => {
          if (!done) {
            done = true;
            resolve(plain(v));
          }
        };
        for (const l of targets) {
          let ret;
          try {
            ret = l.fn(toRealm(l.ctx.win, msg), toRealm(l.ctx.win, sender), (v) => respond(v));
          } catch (e) {
            const ext = this.exts.get(extId);
            if (ext) this.logError(ext, e && e.stack ? e.stack : e);
          }
          if (ret === true) waiting++;
          else if (ret && typeof ret.then === "function") {
            waiting++;
            ret.then(respond, (e) => respond(undefined, e));
          }
        }
        if (!waiting) setTimeout(() => respond(undefined), 0);
      });
    }

    // Long-lived connections (runtime.connect / tabs.connect).
    connect(senderCtx, extId, name, filter) {
      const host = this;
      const sender = this.senderFor(senderCtx);
      const makePort = (ctx, portSender) => {
        const port = {
          ctx,
          peers: new Set(),
          connected: true,
          msgListeners: new Set(),
          discListeners: new Set(),
          _disconnect(fromSweep) {
            if (!this.connected) return;
            this.connected = false;
            host.ports.delete(this);
            for (const peer of this.peers) {
              peer.peers.delete(this);
              if (!peer.peers.size && peer.connected) {
                peer.connected = false;
                host.ports.delete(peer);
                for (const fn of [...peer.discListeners]) setTimeout(() => fn(peer.api), 0);
              }
            }
            this.peers.clear();
            if (fromSweep) return;
          },
        };
        port.api = {
          name,
          sender: portSender ? toRealm(ctx.win, portSender) : undefined,
          postMessage(m) {
            if (!port.connected) throw new Error("Attempting to use a disconnected port object");
            const data = plain(m);
            if (port.queue) {
              port.queue.push(data);
              return;
            }
            for (const peer of port.peers)
              setTimeout(() => {
                if (!peer.connected) return;
                for (const fn of [...peer.msgListeners]) {
                  try {
                    fn(toRealm(peer.ctx.win, data), peer.api);
                  } catch (e) {
                    const ext = host.exts.get(extId);
                    if (ext) host.logError(ext, e && e.stack ? e.stack : e);
                  }
                }
              }, 0);
          },
          disconnect() {
            port._disconnect(false);
          },
          onMessage: simpleEvent(port.msgListeners),
          onDisconnect: simpleEvent(port.discListeners),
        };
        this.ports.add(port);
        return port;
      };
      const local = makePort(senderCtx, null);
      local.queue = []; // messages sent before the other end exists
      const set = this.listeners.get(`${extId}|runtime.onConnect`);
      const targets = set ? [...set].filter((l) => l.ctx !== senderCtx && isAlive(l.ctx) && filter(l.ctx)) : [];
      setTimeout(() => {
        for (const l of targets) {
          const remote = makePort(l.ctx, sender);
          remote.peers.add(local);
          local.peers.add(remote);
          try {
            l.fn(remote.api);
          } catch (e) {
            const ext = this.exts.get(extId);
            if (ext) this.logError(ext, e && e.stack ? e.stack : e);
          }
        }
        const queued = local.queue;
        local.queue = null;
        if (!targets.length) {
          local.connected = false;
          for (const fn of [...local.discListeners]) fn(local.api);
        } else for (const m of queued) local.api.postMessage(m);
      }, 0);
      return local.api;
    }

    // ---------- storage ----------
    async storageArea(id, area) {
      const key = `${id}:${area}`;
      if (!this.storageCache.has(key)) {
        const data = area === "session" || area === "managed" ? {} : (await BTDB.get("storage", key)) || {};
        if (!this.storageCache.has(key)) this.storageCache.set(key, data);
      }
      return this.storageCache.get(key);
    }

    async storageGet(id, area, keys) {
      const data = await this.storageArea(id, area);
      const out = {};
      if (keys == null) Object.assign(out, data);
      else if (typeof keys === "string") {
        if (keys in data) out[keys] = data[keys];
      } else if (Array.isArray(keys)) {
        for (const k of keys) if (k in data) out[k] = data[k];
      } else if (typeof keys === "object") {
        for (const [k, def] of Object.entries(keys)) out[k] = k in data ? data[k] : def;
      }
      return plain(out);
    }

    async storageSet(id, area, items) {
      if (area === "managed") throw new Error("This is a read-only store.");
      const data = await this.storageArea(id, area);
      const changes = {};
      for (const [k, v] of Object.entries(plain(items) || {})) {
        if (v === undefined) continue;
        const old = data[k];
        if (JSON.stringify(old) === JSON.stringify(v)) continue;
        changes[k] = old === undefined ? { newValue: v } : { oldValue: old, newValue: v };
        data[k] = v;
      }
      await this.storagePersist(id, area, data, changes);
    }

    async storageRemove(id, area, keys) {
      const data = await this.storageArea(id, area);
      const changes = {};
      for (const k of typeof keys === "string" ? [keys] : keys || []) {
        if (k in data) {
          changes[k] = { oldValue: data[k] };
          delete data[k];
        }
      }
      await this.storagePersist(id, area, data, changes);
    }

    async storageClear(id, area) {
      const data = await this.storageArea(id, area);
      const changes = {};
      for (const k of Object.keys(data)) {
        changes[k] = { oldValue: data[k] };
        delete data[k];
      }
      await this.storagePersist(id, area, data, changes);
    }

    async storagePersist(id, area, data, changes) {
      if (area !== "session") await BTDB.put("storage", `${id}:${area}`, data);
      if (!Object.keys(changes).length) return;
      this.emit(id, "storage.onChanged", [changes, area]);
      this.emit(id, `storage.${area}.onChanged`, [changes]);
    }

    // ---------- proxied frames: content scripts ----------
    toRealUrl(u) {
      if (typeof u !== "string") return u;
      const prefix = ORIGIN + self.__uv$config.prefix;
      if (u.startsWith(prefix)) {
        try {
          return self.__uv$config.decodeUrl(u.slice(prefix.length).split("#")[0]) + (u.includes("#") ? u.slice(u.indexOf("#")) : "");
        } catch {
          return u;
        }
      }
      return u;
    }

    locateTab(win) {
      let w = win;
      try {
        while (w.parent && w.parent !== w && w.parent !== window) w = w.parent;
      } catch {
        return { tabId: null, isTop: false };
      }
      const tabId = this.browser ? this.browser.tabIdForWindow(w) : null;
      return { tabId, isTop: w === win };
    }

    frameIdFor(win, isTop) {
      if (isTop) return 0;
      if (!this.frameIds.has(win)) this.frameIds.set(win, this.nextFrameId++);
      return this.frameIds.get(win);
    }

    // Called by ext/runtime.js inside each proxied page, at document start.
    frameStarted(win, uv) {
      const { tabId, isTop } = this.locateTab(win);
      const frame = {
        win,
        doc: win.document,
        uv,
        tabId,
        isTop,
        frameId: this.frameIdFor(win, isTop),
        url: () => {
          try {
            return uv.location.href;
          } catch {
            return this.toRealUrl(win.location.href);
          }
        },
        ctxByExt: new Map(),
        styles: [],
      };
      let parentFrameId = -1;
      if (!isTop) {
        for (const f of this.frames) if (f.win === win.parent) parentFrameId = f.frameId;
      }
      frame.parentFrameId = parentFrameId;
      this.frames.add(frame);
      const url = frame.url();
      this.installPageHooks(frame);

      const nav = () => ({ tabId, frameId: frame.frameId, parentFrameId, url: frame.url(), timeStamp: Date.now(), processId: 0 });
      this.emitGlobal("webNavigation.onCommitted", [{ ...nav(), transitionType: "link", transitionQualifiers: [] }]);
      if (isTop && this.browser) this.browser.frameCommitted(tabId, url);

      // Pick content scripts for this URL.
      const todo = [];
      for (const ext of this.enabledExts()) {
        for (const cs of ext.contentScripts) {
          if (!isTop && !cs.allFrames) continue;
          if (!cs.match(url)) continue;
          todo.push({ ext, cs });
        }
      }
      const runPhase = (phase) => {
        for (const { ext, cs } of todo) if (cs.runAt === phase) this.injectInto(frame, ext, cs);
      };
      // CSS always goes in as early as possible (Chrome injects it before any DOM).
      for (const { ext, cs } of todo) if (cs.css) this.insertCss(frame, ext.id, cs.css);
      runPhase("document_start");
      const doc = win.document;
      let ended = false;
      let idled = false;
      const onEnd = () => {
        if (ended) return;
        ended = true;
        runPhase("document_end");
        this.emitGlobal("webNavigation.onDOMContentLoaded", [nav()]);
        setTimeout(onIdle, 50);
      };
      const onIdle = () => {
        if (idled) return;
        idled = true;
        runPhase("document_idle");
      };
      if (doc.readyState !== "loading") onEnd();
      else doc.addEventListener("DOMContentLoaded", onEnd, { once: true });
      win.addEventListener(
        "load",
        () => {
          onEnd();
          onIdle();
          this.emitGlobal("webNavigation.onCompleted", [nav()]);
          if (isTop && this.browser) this.browser.frameLoaded(tabId);
        },
        { once: true }
      );
    }

    // A content-script context for (frame, extension), shared by everything that
    // extension injects into that document.
    contentContext(frame, extId) {
      let ctx = frame.ctxByExt.get(extId);
      if (ctx && isAlive(ctx)) return ctx;
      ctx = this.addContext({ type: "content", extId, win: frame.win, tabId: frame.tabId, frameId: frame.frameId, url: frame.url, frame });
      ctx.api = BTMakeApi(this, ctx);
      frame.ctxByExt.set(extId, ctx);
      return ctx;
    }

    injectInto(frame, ext, cs) {
      if (!cs.js) return;
      this.runInFrame(frame, ext.id, cs.js);
    }

    // Run extension code in a proxied frame with chrome/browser bound to the
    // extension's API. The page's eval is Ultraviolet-hooked, so the code is
    // rewritten to see the real site's location, cookies, etc.
    runInFrame(frame, extId, code) {
      const ext = this.exts.get(extId);
      const ctx = this.contentContext(frame, extId);
      try {
        const fn = this.evalInFrame(frame, `(function (chrome, browser) {\n${code}\n})`);
        return fn.call(frame.win, ctx.api, ctx.api);
      } catch (e) {
        if (ext) this.logError(ext, `Content script error on ${frame.url()}: ${e && e.stack ? e.stack : e}`);
        throw e;
      }
    }

    // Ultraviolet rewrites page code so `location`, `document.cookie`, etc. show
    // the real site. Extension code has to go through the same rewriter.
    evalInFrame(frame, source) {
      let code = source;
      if (frame.uv && typeof frame.uv.rewriteJS === "function") {
        try {
          code = frame.uv.rewriteJS(source);
        } catch (e) {
          const err = new SyntaxError(`Couldn't parse extension code: ${e.message}`);
          throw err;
        }
      }
      return frame.win.eval(code);
    }

    runFunctionInFrame(frame, extId, funcSource, args) {
      const ctx = this.contentContext(frame, extId);
      const fn = this.evalInFrame(frame, `(function (chrome, browser) { return (${funcSource}); })`).call(frame.win, ctx.api, ctx.api);
      return fn.apply(frame.win, toRealm(frame.win, args || []));
    }

    insertCss(frame, extId, css) {
      const doc = frame.win.document;
      const style = doc.createElement("style");
      style.setAttribute("data-bt-ext", extId);
      style.textContent = css;
      (doc.head || doc.documentElement).appendChild(style);
      frame.styles.push({ extId, css, el: style });
    }

    removeCss(frame, extId, css) {
      frame.styles = frame.styles.filter((s) => {
        if (s.extId === extId && (css == null || s.css === css)) {
          s.el.remove();
          return false;
        }
        return true;
      });
    }

    framesForTab(tabId, opts = {}) {
      this.sweep();
      return [...this.frames].filter(
        (f) =>
          f.tabId === tabId &&
          (opts.allFrames || (opts.frameIds ? opts.frameIds.includes(f.frameId) : f.frameId === (opts.frameId ?? 0)))
      );
    }

    // Links with target=_blank / _top, middle clicks and window.open -> our tabs.
    installPageHooks(frame) {
      const win = frame.win;
      const host = this;
      const realHref = (a) => {
        let href = a.href;
        if (href && typeof href === "object") href = String(href);
        return host.toRealUrl(href);
      };
      const handle = (e, newTabForced) => {
        if (e.defaultPrevented) return;
        const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
        if (!a) return;
        const href = realHref(a);
        if (!/^https?:/i.test(href)) return;
        const target = (a.getAttribute("target") || "").toLowerCase();
        const modifier = e.ctrlKey || e.metaKey || newTabForced;
        if (modifier || target === "_blank" || target === "_new") {
          e.preventDefault();
          host.browser.createTab({ url: href, active: !modifier || e.shiftKey, openerTabId: frame.tabId });
        } else if (target === "_top" || (target === "_parent" && frame.isTop)) {
          e.preventDefault();
          host.browser.navigateTab(frame.tabId, href);
        }
      };
      win.addEventListener("keydown", (e) => host.browser.handleKey(e), true);
      win.addEventListener("click", (e) => e.button === 0 && handle(e, false));
      win.addEventListener("auxclick", (e) => e.button === 1 && handle(e, true));
      try {
        const nativeOpen = win.open;
        win.open = function (url, target, features) {
          const t = String(target || "_blank").toLowerCase();
          let real = "about:blank";
          try {
            real = new URL(String(url || "about:blank"), frame.url()).href;
          } catch {
            /* keep about:blank */
          }
          if (t === "_self" || (t === "_parent" && !frame.isTop)) return nativeOpen.call(win, url, target, features);
          if (t === "_top" || (t === "_parent" && frame.isTop)) {
            host.browser.navigateTab(frame.tabId, real);
            return null;
          }
          const tabId = host.browser.createTab({ url: real, active: true, openerTabId: frame.tabId });
          return {
            closed: false,
            close() {
              this.closed = true;
              host.browser.closeTab(tabId);
            },
            focus() {
              host.browser.activateTab(tabId);
            },
            blur() {},
            postMessage() {},
            location: { href: real },
          };
        };
      } catch (e) {
        /* some pages freeze window.open; ignore */
      }
    }

    // ---------- extension pages ----------
    makeExtensionPageApi(extId, win) {
      const ext = this.exts.get(extId);
      const fe = win.frameElement;
      const role = (fe && fe.dataset && fe.dataset.btRole) || "page";
      const { tabId } = role === "page" ? this.locateTab(win) : { tabId: null };
      const ctx = this.addContext({
        type: role,
        extId,
        win,
        tabId,
        frameId: tabId != null ? 0 : undefined,
        url: () => {
          try {
            return win.location.href;
          } catch {
            return "";
          }
        },
      });
      ctx.api = BTMakeApi(this, ctx);
      if (ext) {
        win.addEventListener("error", (e) => this.logError(ext, e.error && e.error.stack ? e.error.stack : e.message));
        win.addEventListener("unhandledrejection", (e) =>
          this.logError(ext, `Uncaught (in promise) ${e.reason && e.reason.stack ? e.reason.stack : e.reason}`)
        );
      }
      if (role === "page" || role === "popup" || role === "sidepanel") win.addEventListener("keydown", (e) => this.browser.handleKey(e), true);
      if (role === "popup") win.close = () => this.browser.closePopup();
      if (role === "sidepanel") win.close = () => this.browser.closeSidePanel();
      // Extension pages may fetch any site (host permissions), so cross-origin
      // fetches go through the proxy instead of hitting CORS.
      if (this.bare) {
        const nativeFetch = win.fetch.bind(win);
        const bare = this.bare;
        win.fetch = function (input, init) {
          let url;
          try {
            url = new URL(typeof input === "string" || input instanceof win.URL ? String(input) : input.url, win.location.href);
          } catch {
            return nativeFetch(input, init);
          }
          if (url.origin === ORIGIN || !/^https?:$/.test(url.protocol)) return nativeFetch(input, init);
          return bare.fetch(url.href, init || (typeof input === "object" ? input : undefined));
        };
      }
      return ctx.api;
    }

    // Script text for importScripts() in MV3 service workers. It has to be
    // synchronous, and sync XHR skips the service worker, so preload it here.
    async preloadScripts(ext) {
      if (ext.scriptCache) return;
      ext.scriptCache = new Map();
      for (const [key, rec] of await BTDB.entriesWithPrefix("files", `${ext.id}/`)) {
        if (/\.m?js$/i.test(key)) ext.scriptCache.set(key.slice(ext.id.length + 1), await rec.blob.text());
      }
    }

    importScriptSync(extId, url) {
      const ext = this.exts.get(extId);
      const base = `${ORIGIN}${EXTFS}${extId}/`;
      const path = url.startsWith(base) ? decodeURIComponent(url.slice(base.length).split(/[?#]/)[0]) : null;
      if (!ext || !ext.scriptCache || path == null || !ext.scriptCache.has(path)) return null;
      return ext.scriptCache.get(path);
    }

    async startBackground(ext) {
      const bg = ext.manifest.background;
      if (!bg || ext.bgFrame) return;
      if (!(bg.page || bg.service_worker || (bg.scripts && bg.scripts.length))) return;
      if (bg.service_worker) await this.preloadScripts(ext);
      if (ext.bgFrame || !this.exts.has(ext.id) || !ext.record.enabled) return;
      const page = bg.page && !bg.service_worker && !bg.scripts ? bg.page.replace(/^\/+/, "") : "__bt_background.html";
      const frame = this.browser.createHiddenFrame(`${EXTFS}${ext.id}/${page}`, "background", ext.id);
      ext.bgFrame = frame;
      frame.addEventListener(
        "load",
        () => {
          setTimeout(() => {
            if (ext.record.pendingInstallEvent) {
              this.emit(ext.id, "runtime.onInstalled", [{ reason: ext.record.pendingInstallEvent, previousVersion: ext.record.previousVersion }]);
              ext.record.pendingInstallEvent = null;
              BTDB.get("extensions", ext.id).then((rec) => {
                if (rec) {
                  delete rec.pendingInstallEvent;
                  BTDB.put("extensions", ext.id, rec);
                }
              });
            } else {
              this.emit(ext.id, "runtime.onStartup", []);
            }
          }, 30);
        },
        { once: true }
      );
    }

    stopBackground(ext) {
      if (ext.bgFrame) ext.bgFrame.remove();
      ext.bgFrame = null;
      if (ext.offscreen) ext.offscreen.remove();
      ext.offscreen = null;
      for (const [key, a] of this.alarms) {
        if (key.startsWith(`${ext.id}|`)) {
          clearTimeout(a.timer);
          clearInterval(a.timer);
          this.alarms.delete(key);
        }
      }
    }

    // ---------- toolbar action ----------
    actionState(extId, tabId) {
      const ext = this.exts.get(extId);
      if (!ext) return null;
      const a = ext.action;
      const badge = { ...(a.badge["*"] || {}), ...(a.badge[tabId] || {}) };
      return { title: a.title || ext.name, popup: a.popup, icon: a.icon, badge, enabled: a.enabled };
    }

    clickAction(extId, tabId) {
      const ext = this.exts.get(extId);
      if (!ext) return;
      if (ext.action.popup) this.browser.openPopup(extId, `${EXTFS}${extId}/${ext.action.popup.replace(/^\/+/, "")}`);
      else this.emit(extId, "action.onClicked", [this.browser.getTab(tabId)]);
    }

    openOptions(extId) {
      const ext = this.exts.get(extId);
      if (!ext) return;
      const page = (ext.manifest.options_ui && ext.manifest.options_ui.page) || ext.manifest.options_page;
      if (page) this.browser.createTab({ url: `${ORIGIN}${EXTFS}${extId}/${page.replace(/^\/+/, "")}`, active: true });
    }

    // Tab events from the app.
    tabEvent(event, ...args) {
      this.emitGlobal(`tabs.${event}`, args);
    }
  }

  function simpleEvent(set) {
    return {
      addListener: (fn) => set.add(fn),
      removeListener: (fn) => set.delete(fn),
      hasListener: (fn) => set.has(fn),
      hasListeners: () => set.size > 0,
    };
  }

  self.BTHost = Host;
  self.BTHostUtil = { matchPatternToRegex, compileMatcher, toRealm, plain, localizeString, simpleEvent };
})();
