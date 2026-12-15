/* global BTDB, BTHostUtil */
// Builds the chrome.* object handed to one extension context (content script,
// popup, background page, options page...). Everything is backed by the host.
// APIs Browser-Thing can't provide exist as stubs that report "not supported"
// so extensions don't crash just by touching them.
(function () {
  const ORIGIN = location.origin;
  const EXTFS = self.__bt$base + "extfs/";
  const { toRealm, plain, localizeString, compileMatcher } = BTHostUtil;

  function BTMakeApi(host, ctx) {
    const extId = ctx.extId;
    const ext = () => host.exts.get(extId);
    const win = ctx.win;
    const api = {};

    // Chrome APIs take an optional trailing callback, otherwise return a promise.
    const fn =
      (impl, { sync = false } = {}) =>
      (...args) => {
        const cb = typeof args[args.length - 1] === "function" ? args.pop() : null;
        const P = win.Promise || Promise;
        const p = new P((resolve, reject) => {
          Promise.resolve()
            .then(() => impl(...args))
            .then((v) => resolve(toRealm(win, v)), reject);
        });
        if (!cb) {
          return sync ? undefined : p;
        }
        p.then(
          (v) => cb(v),
          (err) => {
            api.runtime.lastError = { message: err && err.message ? err.message : String(err) };
            try {
              cb();
            } finally {
              api.runtime.lastError = undefined;
            }
          }
        );
        return undefined;
      };

    const event = (name, global = false) => ({
      addListener: (f) => host.addListener(ctx, extId, name, f, global),
      removeListener: (f) => host.removeListener(ctx, extId, name, f, global),
      hasListener: (f) => host.hasListener(ctx, extId, name, f, global),
      hasListeners: () => host.hasListener(ctx, extId, name, null, global),
      addRules() {},
      removeRules() {},
      getRules(cb) {
        if (cb) cb([]);
      },
    });
    const stubEvent = () => ({ addListener() {}, removeListener() {}, hasListener: () => false, hasListeners: () => false });
    const unsupported = (ns) =>
      new Proxy(
        {},
        {
          get(_, prop) {
            if (typeof prop !== "string") return undefined;
            if (prop.startsWith("on")) return stubEvent();
            if (/^[A-Z_]+$/.test(prop)) return undefined;
            return fn(() => {
              throw new Error(`chrome.${ns}.${prop} isn't supported in Browser-Thing.`);
            });
          },
        }
      );

    const getURL = (p = "") => `${ORIGIN}${EXTFS}${extId}/${String(p).replace(/^\/+/, "")}`;
    const resolveExtUrl = (u) => {
      if (!u) return u;
      if (/^chrome-extension:\/\//.test(u)) return getURL(u.replace(/^chrome-extension:\/\/[^/]*\/?/, ""));
      if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
      return getURL(u);
    };
    const tabObj = (id) => host.browser.getTab(id);
    const currentTabId = () => (ctx.tabId != null ? ctx.tabId : host.browser.activeTabId());

    // ---------- runtime ----------
    api.runtime = {
      id: extId,
      lastError: undefined,
      getURL,
      getManifest: () => toRealm(win, ext() ? ext().manifest : {}),
      sendMessage: fn((...args) => {
        let message = args[0];
        if (args.length >= 2 && typeof args[0] === "string" && (args[0] === extId || /^[a-p]{32}$/.test(args[0]))) message = args[1];
        if (args.length >= 2 && args[0] !== extId && typeof args[0] === "string" && /^[a-p]{32}$/.test(args[0]))
          throw new Error("Messaging other extensions isn't supported.");
        return host.sendMessage(ctx, extId, message, (c) => c.type !== "content");
      }),
      connect: (...args) => {
        let info = args[0];
        if (typeof args[0] === "string") info = args[1];
        return host.connect(ctx, extId, (info && info.name) || "", (c) => c.type !== "content");
      },
      onMessage: event("runtime.onMessage"),
      onConnect: event("runtime.onConnect"),
      onInstalled: event("runtime.onInstalled"),
      onStartup: event("runtime.onStartup"),
      onSuspend: stubEvent(),
      onSuspendCanceled: stubEvent(),
      onUpdateAvailable: stubEvent(),
      onMessageExternal: stubEvent(),
      onConnectExternal: stubEvent(),
      onUserScriptMessage: stubEvent(),
      getPlatformInfo: fn(() => {
        const ua = navigator.userAgent;
        const os = /Win/.test(ua) ? "win" : /Mac/.test(ua) ? "mac" : /CrOS/.test(ua) ? "cros" : /Android/.test(ua) ? "android" : "linux";
        return { os, arch: "x86-64", nacl_arch: "x86-64" };
      }),
      getBrowserInfo: fn(() => ({ name: "Browser-Thing", vendor: "Browser-Thing", version: "0.1", buildID: "0" })),
      openOptionsPage: fn(() => host.openOptions(extId)),
      getBackgroundPage: fn(() => {
        throw new Error("getBackgroundPage isn't supported; use messaging instead.");
      }),
      setUninstallURL: fn(() => undefined),
      reload: () => host.reload(extId),
      requestUpdateCheck: fn(() => ({ status: "no_update" })),
      getContexts: fn(() => []),
      sendNativeMessage: fn(() => {
        throw new Error("Native messaging isn't available in a web browser.");
      }),
      connectNative: () => {
        throw new Error("Native messaging isn't available in a web browser.");
      },
      PlatformOs: { MAC: "mac", WIN: "win", ANDROID: "android", CROS: "cros", LINUX: "linux", OPENBSD: "openbsd" },
      OnInstalledReason: { INSTALL: "install", UPDATE: "update", CHROME_UPDATE: "chrome_update", SHARED_MODULE_UPDATE: "shared_module_update" },
    };

    // ---------- storage ----------
    const area = (name) => ({
      get: fn((keys) => host.storageGet(extId, name, keys)),
      set: fn((items) => host.storageSet(extId, name, items)),
      remove: fn((keys) => host.storageRemove(extId, name, keys)),
      clear: fn(() => host.storageClear(extId, name)),
      getBytesInUse: fn(async (keys) => JSON.stringify(await host.storageGet(extId, name, keys)).length),
      getKeys: fn(async () => Object.keys(await host.storageGet(extId, name, null))),
      setAccessLevel: fn(() => undefined),
      onChanged: event(`storage.${name}.onChanged`),
      QUOTA_BYTES: name === "sync" ? 102400 : 10485760,
    });
    api.storage = {
      local: area("local"),
      sync: area("sync"),
      session: area("session"),
      managed: area("managed"),
      onChanged: event("storage.onChanged"),
    };

    // ---------- i18n ----------
    api.i18n = {
      getMessage(name, subs) {
        const e = ext();
        if (!e || typeof name !== "string") return "";
        const special = {
          "@@extension_id": extId,
          "@@ui_locale": (navigator.language || "en").replace("-", "_"),
          "@@bidi_dir": "ltr",
          "@@bidi_reversed_dir": "rtl",
          "@@bidi_start_edge": "left",
          "@@bidi_end_edge": "right",
        };
        if (name in special) return special[name];
        const entry = e.messages[name.toLowerCase()];
        if (!entry) return "";
        const list = subs == null ? [] : Array.isArray(subs) ? subs.map(String) : [String(subs)];
        const fill = (s) => s.replace(/\$(\d)/g, (_, n) => list[Number(n) - 1] ?? "");
        let msg = entry.message || "";
        if (entry.placeholders) {
          const ph = {};
          for (const [k, v] of Object.entries(entry.placeholders)) ph[k.toLowerCase()] = fill(v.content || "");
          msg = msg.replace(/\$([a-zA-Z0-9_@]+)\$/g, (m, k) => (k.toLowerCase() in ph ? ph[k.toLowerCase()] : m));
        }
        return fill(msg).replace(/\$\$/g, "$");
      },
      getUILanguage: () => navigator.language || "en",
      getAcceptLanguages: fn(() => [...(navigator.languages || ["en"])]),
      detectLanguage: fn(() => ({ isReliable: false, languages: [] })),
    };

    // ---------- tabs ----------
    const queryTabs = (q = {}) => {
      let tabs = host.browser.listTabs();
      if (q.active != null) tabs = tabs.filter((t) => t.active === q.active);
      if (q.highlighted != null) tabs = tabs.filter((t) => t.active === q.highlighted);
      if (q.status) tabs = tabs.filter((t) => t.status === q.status);
      if (q.index != null) tabs = tabs.filter((t) => t.index === q.index);
      if (q.pinned) tabs = [];
      if (q.title) {
        const re = new RegExp("^" + q.title.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
        tabs = tabs.filter((t) => re.test(t.title || ""));
      }
      if (q.url) {
        const m = compileMatcher({ matches: Array.isArray(q.url) ? q.url : [q.url] });
        tabs = tabs.filter((t) => m(t.url || ""));
      }
      return tabs;
    };
    const tabTarget = (args) => (typeof args[0] === "number" ? args.shift() : currentTabId());

    const executeScriptLegacy = async (tabId, details = {}) => {
      const frames = host.framesForTab(tabId, { allFrames: details.allFrames, frameId: details.frameId });
      if (!frames.length) throw new Error("Cannot access contents of the page.");
      let code = details.code;
      if (details.file) code = await host.readFile(extId, details.file);
      if (code == null) throw new Error("Could not load file.");
      const results = [];
      for (const f of frames) {
        try {
          results.push(host.evalInFrame(f, code));
        } catch (e) {
          results.push(undefined);
          host.logError(ext(), e && e.stack ? e.stack : e);
        }
      }
      return plain(results);
    };

    api.tabs = {
      TAB_ID_NONE: -1,
      query: fn((q) => queryTabs(q)),
      get: fn((id) => {
        const t = tabObj(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return t;
      }),
      getCurrent: fn(() => (ctx.type === "page" && ctx.tabId != null ? tabObj(ctx.tabId) : undefined)),
      create: fn((props = {}) => {
        const id = host.browser.createTab({ url: resolveExtUrl(props.url) || "bt://newtab", active: props.active !== false });
        return tabObj(id);
      }),
      update: fn((...args) => {
        const id = typeof args[0] === "number" ? args.shift() : currentTabId();
        const props = args[0] || {};
        if (props.url) host.browser.navigateTab(id, resolveExtUrl(props.url));
        if (props.active || props.highlighted) host.browser.activateTab(id);
        if (props.muted != null) host.browser.muteTab && host.browser.muteTab(id, props.muted);
        return tabObj(id);
      }),
      remove: fn((ids) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) host.browser.closeTab(id);
      }),
      reload: fn((...args) => host.browser.reloadTab(tabTarget(args))),
      goBack: fn((...args) => host.browser.goBack(tabTarget(args))),
      goForward: fn((...args) => host.browser.goForward(tabTarget(args))),
      duplicate: fn((id) => tabObj(host.browser.createTab({ url: tabObj(id).url, active: true }))),
      highlight: fn((info) => host.browser.activateTab(host.browser.listTabs()[[].concat(info.tabs)[0]].id)),
      move: fn((ids) => ids),
      discard: fn((id) => tabObj(id)),
      setZoom: fn(() => undefined),
      getZoom: fn(() => 1),
      captureVisibleTab: fn(() => {
        throw new Error("captureVisibleTab isn't supported in Browser-Thing.");
      }),
      detectLanguage: fn(() => "und"),
      sendMessage: fn((tabId, message, options = {}) =>
        host.sendMessage(ctx, extId, message, (c) => c.type === "content" && c.tabId === tabId && (options.frameId == null ? true : c.frameId === options.frameId))
      ),
      connect: (tabId, info = {}) =>
        host.connect(ctx, extId, info.name || "", (c) => c.type === "content" && c.tabId === tabId && (info.frameId == null || c.frameId === info.frameId)),
      executeScript: fn((...args) => {
        const tabId = typeof args[0] === "number" ? args.shift() : currentTabId();
        return executeScriptLegacy(tabId, args[0]);
      }),
      insertCSS: fn(async (...args) => {
        const tabId = typeof args[0] === "number" ? args.shift() : currentTabId();
        const d = args[0] || {};
        const css = d.code != null ? d.code : await host.readFile(extId, d.file);
        for (const f of host.framesForTab(tabId, { allFrames: d.allFrames, frameId: d.frameId })) host.insertCss(f, extId, css);
      }),
      removeCSS: fn(async (...args) => {
        const tabId = typeof args[0] === "number" ? args.shift() : currentTabId();
        const d = args[0] || {};
        const css = d.code != null ? d.code : await host.readFile(extId, d.file);
        for (const f of host.framesForTab(tabId, { allFrames: d.allFrames, frameId: d.frameId })) host.removeCss(f, extId, css);
      }),
      onUpdated: event("tabs.onUpdated", true),
      onActivated: event("tabs.onActivated", true),
      onCreated: event("tabs.onCreated", true),
      onRemoved: event("tabs.onRemoved", true),
      onHighlighted: event("tabs.onHighlighted", true),
      onReplaced: stubEvent(),
      onMoved: stubEvent(),
      onAttached: stubEvent(),
      onDetached: stubEvent(),
      onZoomChange: stubEvent(),
    };

    // ---------- scripting (MV3) ----------
    const targetFrames = (target = {}) =>
      host.framesForTab(target.tabId, { allFrames: target.allFrames, frameIds: target.frameIds, frameId: 0 });
    api.scripting = {
      executeScript: fn(async (inj = {}) => {
        const frames = targetFrames(inj.target);
        if (!frames.length) throw new Error("Cannot access contents of the page.");
        let code = null;
        if (inj.files) code = (await Promise.all(inj.files.map((f) => host.readFile(extId, f)))).join("\n;\n");
        const funcSrc = inj.func || inj.function;
        const out = [];
        for (const f of frames) {
          let result;
          try {
            if (funcSrc) result = await host.runFunctionInFrame(f, extId, String(funcSrc), inj.args);
            else if (code != null) result = host.runInFrame(f, extId, code);
          } catch (e) {
            host.logError(ext(), e && e.stack ? e.stack : e);
          }
          out.push({ frameId: f.frameId, documentId: String(f.frameId), result: plain(result) });
        }
        return out;
      }),
      insertCSS: fn(async (inj = {}) => {
        const css = inj.css != null ? inj.css : (await Promise.all((inj.files || []).map((f) => host.readFile(extId, f)))).join("\n");
        for (const f of targetFrames(inj.target)) host.insertCss(f, extId, css);
      }),
      removeCSS: fn(async (inj = {}) => {
        const css = inj.css != null ? inj.css : (await Promise.all((inj.files || []).map((f) => host.readFile(extId, f)))).join("\n");
        for (const f of targetFrames(inj.target)) host.removeCss(f, extId, css);
      }),
      registerContentScripts: fn(async (scripts) => {
        const e = ext();
        const list = (await BTDB.get("kv", `dynCS:${extId}`)) || [];
        for (const s of plain(scripts)) {
          const raw = { id: s.id, matches: s.matches, exclude_matches: s.excludeMatches, js: s.js, css: s.css, run_at: s.runAt, all_frames: s.allFrames, world: s.world };
          list.push(raw);
          e.contentScripts.push(await host.compileContentScript(e, raw, true));
        }
        await BTDB.put("kv", `dynCS:${extId}`, list);
      }),
      getRegisteredContentScripts: fn(async (filter = {}) => {
        const list = (await BTDB.get("kv", `dynCS:${extId}`)) || [];
        return list
          .filter((s) => !filter.ids || filter.ids.includes(s.id))
          .map((s) => ({ id: s.id, matches: s.matches, excludeMatches: s.exclude_matches, js: s.js, css: s.css, runAt: s.run_at, allFrames: s.all_frames, persistAcrossSessions: true }));
      }),
      unregisterContentScripts: fn(async (filter = {}) => {
        const e = ext();
        let list = (await BTDB.get("kv", `dynCS:${extId}`)) || [];
        const drop = (id) => !filter.ids || filter.ids.includes(id);
        list = list.filter((s) => !drop(s.id));
        e.contentScripts = e.contentScripts.filter((c) => !c.dynamic || !drop(c.id));
        await BTDB.put("kv", `dynCS:${extId}`, list);
      }),
      updateContentScripts: fn(async () => undefined),
    };

    // ---------- action / browserAction / pageAction ----------
    const setBadge = (key, details) => {
      const e = ext();
      const slot = details.tabId != null ? details.tabId : "*";
      e.action.badge[slot] = { ...(e.action.badge[slot] || {}), [key]: details[key] };
      host.notifyChange(extId);
    };
    const action = {
      setBadgeText: fn((d) => setBadge("text", d)),
      getBadgeText: fn((d = {}) => host.actionState(extId, d.tabId).badge.text || ""),
      setBadgeBackgroundColor: fn((d) => {
        let c = d.color;
        if (Array.isArray(c)) c = `rgba(${c[0]},${c[1]},${c[2]},${(c[3] ?? 255) / 255})`;
        setBadge("color", { ...d, color: c });
      }),
      getBadgeBackgroundColor: fn(() => [0, 0, 0, 255]),
      setBadgeTextColor: fn((d) => setBadge("textColor", d)),
      setTitle: fn((d) => {
        ext().action.title = d.title;
        host.notifyChange(extId);
      }),
      getTitle: fn(() => ext().action.title),
      setPopup: fn((d) => {
        ext().action.popup = d.popup || "";
        host.notifyChange(extId);
      }),
      getPopup: fn(() => (ext().action.popup ? getURL(ext().action.popup) : "")),
      setIcon: fn(async (d = {}) => {
        let icon = null;
        if (d.path) {
          const p = typeof d.path === "string" ? d.path : d.path[Object.keys(d.path).sort((a, b) => b - a)[0]];
          icon = resolveExtUrl(p);
        } else if (d.imageData) {
          const img = d.imageData.width ? d.imageData : d.imageData[Object.keys(d.imageData).sort((a, b) => b - a)[0]];
          try {
            const canvas = document.createElement("canvas");
            canvas.width = img.width;
            canvas.height = img.height;
            canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
            icon = canvas.toDataURL();
          } catch {
            icon = null;
          }
        }
        ext().action.icon = icon;
        host.notifyChange(extId);
      }),
      enable: fn(() => {
        ext().action.enabled = true;
        host.notifyChange(extId);
      }),
      disable: fn(() => {
        ext().action.enabled = false;
        host.notifyChange(extId);
      }),
      show: fn(() => undefined),
      hide: fn(() => undefined),
      isEnabled: fn(() => ext().action.enabled),
      openPopup: fn(() => host.clickAction(extId, host.browser.activeTabId())),
      getUserSettings: fn(() => ({ isOnToolbar: true })),
      onClicked: event("action.onClicked"),
    };
    api.action = action;
    api.browserAction = action;
    api.pageAction = action;

    // ---------- alarms ----------
    const alarmKey = (name) => `${extId}|${name || ""}`;
    const alarmInfo = (a) => ({ name: a.name, scheduledTime: a.scheduledTime, periodInMinutes: a.periodInMinutes });
    api.alarms = {
      create: fn((...args) => {
        const name = typeof args[0] === "string" ? args.shift() : "";
        const info = args[0] || {};
        const key = alarmKey(name);
        const old = host.alarms.get(key);
        if (old) {
          clearTimeout(old.timer);
          clearInterval(old.timer);
        }
        const delay = info.when ? Math.max(0, info.when - Date.now()) : (info.delayInMinutes ?? info.periodInMinutes ?? 0) * 60000;
        const a = { name, periodInMinutes: info.periodInMinutes, scheduledTime: Date.now() + delay };
        const fire = () => {
          a.scheduledTime = Date.now() + (a.periodInMinutes || 0) * 60000;
          host.emit(extId, "alarms.onAlarm", [alarmInfo(a)]);
          if (!a.periodInMinutes) host.alarms.delete(key);
        };
        a.timer = setTimeout(() => {
          fire();
          if (a.periodInMinutes) a.timer = setInterval(fire, Math.max(a.periodInMinutes * 60000, 30000));
        }, delay);
        host.alarms.set(key, a);
      }),
      get: fn((name) => {
        const a = host.alarms.get(alarmKey(name));
        return a ? alarmInfo(a) : undefined;
      }),
      getAll: fn(() => [...host.alarms.entries()].filter(([k]) => k.startsWith(`${extId}|`)).map(([, a]) => alarmInfo(a))),
      clear: fn((name) => {
        const a = host.alarms.get(alarmKey(name));
        if (!a) return false;
        clearTimeout(a.timer);
        clearInterval(a.timer);
        host.alarms.delete(alarmKey(name));
        return true;
      }),
      clearAll: fn(() => {
        for (const [k, a] of host.alarms)
          if (k.startsWith(`${extId}|`)) {
            clearTimeout(a.timer);
            clearInterval(a.timer);
            host.alarms.delete(k);
          }
        return true;
      }),
      onAlarm: event("alarms.onAlarm"),
    };

    // ---------- notifications (shown as in-browser toasts) ----------
    api.notifications = {
      create: fn((...args) => {
        const id = typeof args[0] === "string" ? args.shift() : `n${Date.now()}`;
        const o = args[0] || {};
        host.browser.toast({ title: o.title || ext().name, message: o.message || "", icon: o.iconUrl ? resolveExtUrl(o.iconUrl) : null });
        return id;
      }),
      update: fn(() => true),
      clear: fn(() => true),
      getAll: fn(() => ({})),
      getPermissionLevel: fn(() => "granted"),
      onClicked: stubEvent(),
      onClosed: stubEvent(),
      onButtonClicked: stubEvent(),
    };

    // ---------- declarativeNetRequest ----------
    const dynKey = `dnrDynamic:${extId}`;
    const updateRules = async (getList, setList, opts = {}) => {
      let list = await getList();
      const remove = new Set(opts.removeRuleIds || []);
      list = list.filter((r) => !remove.has(r.id));
      for (const r of plain(opts.addRules || [])) {
        if (list.some((x) => x.id === r.id)) throw new Error(`Rule with id ${r.id} already exists.`);
        list.push(r);
      }
      await setList(list);
      await host.rebuildNetRules();
    };
    api.declarativeNetRequest = {
      MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
      MAX_NUMBER_OF_SESSION_RULES: 5000,
      MAX_NUMBER_OF_REGEX_RULES: 1000,
      MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: 50,
      MAX_NUMBER_OF_STATIC_RULESETS: 100,
      GUARANTEED_MINIMUM_STATIC_RULES: 30000,
      DYNAMIC_RULESET_ID: "_dynamic",
      SESSION_RULESET_ID: "_session",
      updateDynamicRules: fn((o) => updateRules(async () => (await BTDB.get("kv", dynKey)) || [], (l) => BTDB.put("kv", dynKey, l), o)),
      getDynamicRules: fn(async (f = {}) => ((await BTDB.get("kv", dynKey)) || []).filter((r) => !f.ruleIds || f.ruleIds.includes(r.id))),
      updateSessionRules: fn((o) => updateRules(async () => host.sessionRules.get(extId) || [], async (l) => host.sessionRules.set(extId, l), o)),
      getSessionRules: fn((f = {}) => (host.sessionRules.get(extId) || []).filter((r) => !f.ruleIds || f.ruleIds.includes(r.id))),
      updateEnabledRulesets: fn(async (o = {}) => {
        const e = ext();
        const enabled = new Set(e.staticRules.filter((r) => r.enabled).map((r) => r.id));
        for (const id of o.disableRulesetIds || []) enabled.delete(id);
        for (const id of o.enableRulesetIds || []) enabled.add(id);
        await BTDB.put("kv", `dnrEnabled:${extId}`, [...enabled]);
        await host.reload(extId);
      }),
      getEnabledRulesets: fn(() => ext().staticRules.filter((r) => r.enabled).map((r) => r.id)),
      updateStaticRules: fn(() => undefined),
      getDisabledRuleIds: fn(() => []),
      getAvailableStaticRuleCount: fn(() => 300000),
      getMatchedRules: fn(() => ({ rulesMatchedInfo: [] })),
      isRegexSupported: fn((o) => {
        try {
          new RegExp(o.regex);
          return { isSupported: true };
        } catch {
          return { isSupported: false, reason: "syntaxError" };
        }
      }),
      setExtensionActionOptions: fn(() => undefined),
      testMatchOutcome: fn(() => ({ matchedRules: [] })),
      onRuleMatchedDebug: stubEvent(),
    };

    // ---------- offscreen documents ----------
    api.offscreen = {
      createDocument: fn((p = {}) => {
        const e = ext();
        if (e.offscreen) throw new Error("Only a single offscreen document may be created.");
        e.offscreen = host.browser.createHiddenFrame(resolveExtUrl(p.url).replace(ORIGIN, ""), "offscreen", extId);
        return new Promise((r) => e.offscreen.addEventListener("load", () => r(), { once: true }));
      }),
      closeDocument: fn(() => {
        const e = ext();
        if (e.offscreen) e.offscreen.remove();
        e.offscreen = null;
      }),
      hasDocument: fn(() => !!ext().offscreen),
      Reason: new Proxy({}, { get: (_, k) => k }),
    };

    // ---------- side panel ----------
    api.sidePanel = {
      setOptions: fn((o = {}) => {
        if (o.path) ext().sidePanelPath = o.path;
      }),
      getOptions: fn(() => ({ path: ext().sidePanelPath || (ext().manifest.side_panel || {}).default_path, enabled: true })),
      open: fn(() => {
        const p = ext().sidePanelPath || (ext().manifest.side_panel || {}).default_path;
        if (p) host.browser.openSidePanel(extId, getURL(p));
      }),
      setPanelBehavior: fn((b = {}) => {
        ext().openPanelOnActionClick = !!b.openPanelOnActionClick;
      }),
      getPanelBehavior: fn(() => ({ openPanelOnActionClick: !!ext().openPanelOnActionClick })),
    };

    // ---------- misc ----------
    api.extension = {
      getURL,
      getBackgroundPage: () => null,
      getViews: () => [],
      inIncognitoContext: false,
      isAllowedIncognitoAccess: fn(() => false),
      isAllowedFileSchemeAccess: fn(() => false),
      get lastError() {
        return api.runtime.lastError;
      },
    };
    api.permissions = {
      contains: fn(() => true),
      request: fn(() => true),
      remove: fn(() => false),
      getAll: fn(() => {
        const m = ext().manifest;
        return { permissions: m.permissions || [], origins: [...(m.host_permissions || []), ...(m.optional_host_permissions || [])] };
      }),
      onAdded: stubEvent(),
      onRemoved: stubEvent(),
    };
    const windowObj = () => ({
      id: 1,
      focused: true,
      top: 0,
      left: 0,
      width: window.innerWidth,
      height: window.innerHeight,
      incognito: false,
      type: "normal",
      state: "normal",
      alwaysOnTop: false,
      tabs: host.browser.listTabs(),
    });
    api.windows = {
      WINDOW_ID_NONE: -1,
      WINDOW_ID_CURRENT: -2,
      get: fn(() => windowObj()),
      getCurrent: fn(() => windowObj()),
      getLastFocused: fn(() => windowObj()),
      getAll: fn(() => [windowObj()]),
      create: fn((d = {}) => {
        for (const u of [].concat(d.url || "bt://newtab")) host.browser.createTab({ url: resolveExtUrl(u), active: true });
        return windowObj();
      }),
      update: fn(() => windowObj()),
      remove: fn(() => undefined),
      onCreated: stubEvent(),
      onRemoved: stubEvent(),
      onFocusChanged: stubEvent(),
      onBoundsChanged: stubEvent(),
    };
    api.webNavigation = {
      onBeforeNavigate: event("webNavigation.onBeforeNavigate", true),
      onCommitted: event("webNavigation.onCommitted", true),
      onDOMContentLoaded: event("webNavigation.onDOMContentLoaded", true),
      onCompleted: event("webNavigation.onCompleted", true),
      onHistoryStateUpdated: event("webNavigation.onHistoryStateUpdated", true),
      onReferenceFragmentUpdated: stubEvent(),
      onErrorOccurred: stubEvent(),
      onCreatedNavigationTarget: stubEvent(),
      onTabReplaced: stubEvent(),
      getFrame: fn((d) => {
        const f = host.framesForTab(d.tabId, { frameIds: [d.frameId] })[0];
        return f ? { url: f.url(), parentFrameId: f.parentFrameId, errorOccurred: false, frameId: f.frameId } : null;
      }),
      getAllFrames: fn((d) =>
        host.framesForTab(d.tabId, { allFrames: true }).map((f) => ({ url: f.url(), frameId: f.frameId, parentFrameId: f.parentFrameId, errorOccurred: false }))
      ),
    };
    api.commands = {
      getAll: fn(() =>
        Object.entries(ext().manifest.commands || {}).map(([name, c]) => ({ name, description: c.description || "", shortcut: "" }))
      ),
      onCommand: event("commands.onCommand"),
    };
    api.management = {
      getSelf: fn(() => {
        const e = ext();
        return { id: extId, name: e.name, version: e.manifest.version, enabled: true, type: "extension", installType: "development", mayDisable: true };
      }),
      getAll: fn(() => []),
      onEnabled: stubEvent(),
      onDisabled: stubEvent(),
      onInstalled: stubEvent(),
      onUninstalled: stubEvent(),
    };
    const menuItems = new Map();
    api.contextMenus = {
      create: (props = {}, cb) => {
        const id = props.id || `m${menuItems.size + 1}`;
        menuItems.set(id, props);
        if (cb) setTimeout(cb, 0);
        return id;
      },
      update: fn(() => undefined),
      remove: fn((id) => void menuItems.delete(id)),
      removeAll: fn(() => menuItems.clear()),
      onClicked: event("contextMenus.onClicked"),
      ContextType: new Proxy({}, { get: (_, k) => String(k).toLowerCase() }),
    };
    api.menus = api.contextMenus;
    api.idle = {
      queryState: fn(() => "active"),
      setDetectionInterval() {},
      onStateChanged: stubEvent(),
    };
    api.fontSettings = unsupported("fontSettings");
    for (const ns of [
      "webRequest",
      "cookies",
      "history",
      "bookmarks",
      "downloads",
      "identity",
      "proxy",
      "privacy",
      "sessions",
      "topSites",
      "tabGroups",
      "debugger",
      "tts",
      "ttsEngine",
      "system",
      "omnibox",
      "browsingData",
      "contentSettings",
      "declarativeContent",
      "devtools",
      "enterprise",
      "gcm",
      "instanceID",
      "power",
      "printing",
      "search",
      "userScripts",
      "readingList",
      "dns",
      "pageCapture",
      "desktopCapture",
      "tabCapture",
    ]) {
      api[ns] = unsupported(ns);
    }
    return api;
  }

  self.BTMakeApi = BTMakeApi;
})();
