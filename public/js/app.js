/* global BTDB, BTHost, BTInstaller, BareMux, __uv$config */
// Browser-Thing: the browser UI. Tabs are iframes; web pages load through the
// Ultraviolet proxy (/service/...), internal pages are bt://<name> and
// extension pages are chrome-extension://<id>/<path>.
(function () {
  const ORIGIN = location.origin;
  const PREFIX = __uv$config.prefix;
  const BASE = self.__bt$base;
  const EXTFS = BASE + "extfs/";
  const $ = (s) => document.querySelector(s);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v);
    }
    for (const k of kids.flat()) if (k != null) n.append(k.nodeType ? k : document.createTextNode(k));
    return n;
  };

  const SEARCH = {
    duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
    google: { name: "Google", url: "https://www.google.com/search?q=%s" },
    bing: { name: "Bing", url: "https://www.bing.com/search?q=%s" },
    brave: { name: "Brave Search", url: "https://search.brave.com/search?q=%s" },
    startpage: { name: "Startpage", url: "https://www.startpage.com/do/search?q=%s" },
  };
  const DEFAULT_SETTINGS = {
    searchEngine: "duckduckgo",
    homepage: "bt://newtab",
    transport: "libcurl",
    wispUrl: "",
    showBookmarksBar: true,
    theme: "dark",
    restoreTabs: true,
  };
  const BUILTINS = ["ad-shield", "dark-mode", "custom-scripts"];
  const BUILTINS_VERSION = 2;
  const INTERNAL = ["newtab", "extensions", "settings", "history", "bookmarks", "about"];

  const state = {
    tabs: [],
    activeId: null,
    nextId: 1,
    settings: { ...DEFAULT_SETTINGS },
    bookmarks: [],
    history: [],
    pinned: [],
    closed: [],
  };
  const host = new BTHost();
  window.__bt = host;

  // ---------- URL helpers ----------
  function toUrl(input) {
    const s = input.trim();
    if (!s) return null;
    if (/^bt:\/\//i.test(s)) return s.toLowerCase();
    if (/^chrome-extension:\/\//i.test(s)) return s;
    if (/^chrome:\/\/(extensions|settings|history|newtab|bookmarks)/i.test(s)) return "bt://" + s.slice(9).split(/[/?#]/)[0];
    if (/^(https?|ftp):\/\//i.test(s)) return s;
    if (/^about:blank$/i.test(s)) return "about:blank";
    if (!/\s/.test(s) && (/^localhost(:\d+)?(\/|$)/i.test(s) || /^[^/?#]+\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(s) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#].*)?$/.test(s)))
      return "https://" + s;
    const engine = SEARCH[state.settings.searchEngine] || SEARCH.duckduckgo;
    return engine.url.replace("%s", encodeURIComponent(s));
  }

  function frameSrc(url) {
    if (url.startsWith("bt://")) {
      const [name, rest = ""] = url.slice(5).split(/(?=[?#])/);
      return INTERNAL.includes(name) ? `${BASE}pages/${name}.html${rest}` : `${BASE}pages/newtab.html`;
    }
    if (url.startsWith("chrome-extension://")) return EXTFS + url.slice("chrome-extension://".length);
    if (url.startsWith(ORIGIN + EXTFS)) return url.slice(ORIGIN.length);
    if (url === "about:blank") return "about:blank";
    return PREFIX + __uv$config.encodeUrl(url);
  }

  function displayUrlFromLocation(loc) {
    const p = loc.pathname;
    if (p.startsWith(PREFIX)) return host.toRealUrl(loc.href);
    if (p.startsWith(BASE + "pages/")) return "bt://" + p.slice(BASE.length + 6).replace(/\.html$/, "") + loc.search + loc.hash;
    if (p.startsWith(EXTFS)) return "chrome-extension://" + p.slice(EXTFS.length) + loc.search + loc.hash;
    return null;
  }

  function proxiedAsset(url) {
    if (!url) return null;
    if (url.startsWith(ORIGIN)) return url;
    if (/^(data|blob):/.test(url)) return url;
    if (!/^https?:/.test(url)) return null;
    return ORIGIN + PREFIX + __uv$config.encodeUrl(url);
  }

  function extIcon(ext, size = 32) {
    if (ext.action.icon) return ext.action.icon;
    const m = ext.manifest;
    const pick = (icons) => {
      if (!icons) return null;
      if (typeof icons === "string") return icons;
      const sizes = Object.keys(icons).map(Number).sort((a, b) => a - b);
      const best = sizes.find((s) => s >= size) || sizes[sizes.length - 1];
      return icons[best];
    };
    const p = pick((m.action || m.browser_action || m.page_action || {}).default_icon) || pick(m.icons);
    return p ? `${EXTFS}${ext.id}/${String(p).replace(/^\/+/, "")}` : null;
  }

  // ---------- persistence ----------
  const save = (key, value) => BTDB.put("kv", key, value);
  let saveTabsTimer = null;
  function saveTabsSoon() {
    clearTimeout(saveTabsTimer);
    saveTabsTimer = setTimeout(() => {
      save(
        "openTabs",
        state.tabs.map((t) => ({ url: t.url, title: t.title, active: t.id === state.activeId }))
      );
    }, 400);
  }

  // ---------- tabs ----------
  function tabInfo(t) {
    return {
      id: t.id,
      index: state.tabs.indexOf(t),
      windowId: 1,
      active: t.id === state.activeId,
      highlighted: t.id === state.activeId,
      selected: t.id === state.activeId,
      pinned: false,
      audible: false,
      discarded: false,
      autoDiscardable: true,
      mutedInfo: { muted: false },
      incognito: false,
      groupId: -1,
      url: t.url,
      pendingUrl: t.status === "loading" ? t.url : undefined,
      title: t.title || t.url,
      favIconUrl: t.favicon || undefined,
      status: t.status,
      openerTabId: t.openerTabId,
      width: $("#frames").clientWidth,
      height: $("#frames").clientHeight,
    };
  }
  const getTab = (id) => state.tabs.find((t) => t.id === id);
  const activeTab = () => getTab(state.activeId);

  function createTab({ url = state.settings.homepage, active = true, openerTabId, title } = {}) {
    const id = state.nextId++;
    const frame = el("iframe", {
      class: "tab-frame",
      // No allow-top-navigation: pages can't replace the whole browser.
      sandbox:
        "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-presentation allow-orientation-lock allow-storage-access-by-user-activation",
      allow: "fullscreen; autoplay; clipboard-read; clipboard-write; encrypted-media; picture-in-picture; geolocation; microphone; camera; web-share",
      allowfullscreen: true,
      title: "Page",
    });
    const tab = { id, url, title: title || "", favicon: null, status: "loading", frame, openerTabId, lastFrameUrl: null };
    const openerIdx = openerTabId ? state.tabs.findIndex((t) => t.id === openerTabId) : -1;
    if (openerIdx >= 0) state.tabs.splice(openerIdx + 1, 0, tab);
    else state.tabs.push(tab);
    frame.addEventListener("load", () => onFrameLoad(tab));
    $("#frames").append(frame);
    navigate(tab, url, true);
    host.tabEvent("onCreated", tabInfo(tab));
    if (active || !state.activeId) activateTab(id);
    renderTabs();
    saveTabsSoon();
    return id;
  }

  function navigate(tab, url, fresh = false) {
    if (!tab) return;
    tab.url = url;
    tab.status = "loading";
    tab.favicon = null;
    if (!fresh) tab.title = "";
    tab.frame.src = frameSrc(url);
    host.emitGlobal("webNavigation.onBeforeNavigate", [{ tabId: tab.id, frameId: 0, parentFrameId: -1, url, timeStamp: Date.now() }]);
    updateTab(tab, { status: "loading", url });
  }

  function activateTab(id) {
    const tab = getTab(id);
    if (!tab) return;
    const prev = state.activeId;
    state.activeId = id;
    for (const t of state.tabs) t.frame.classList.toggle("active", t.id === id);
    renderTabs();
    renderToolbar();
    if (prev !== id) host.tabEvent("onActivated", { tabId: id, windowId: 1 });
    if (tab.url === "bt://newtab" && document.activeElement !== $("#omnibox")) setTimeout(() => focusOmnibox(false), 0);
    saveTabsSoon();
  }

  function closeTab(id) {
    const i = state.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [tab] = state.tabs.splice(i, 1);
    if (tab.url && tab.url !== "bt://newtab") state.closed.push({ url: tab.url, title: tab.title });
    tab.frame.remove();
    host.tabEvent("onRemoved", id, { windowId: 1, isWindowClosing: false });
    host.sweep();
    if (!state.tabs.length) {
      createTab();
      return;
    }
    if (state.activeId === id) {
      const next = state.tabs[Math.min(i, state.tabs.length - 1)];
      const opener = tab.openerTabId && getTab(tab.openerTabId);
      activateTab((opener || next).id);
    }
    renderTabs();
    saveTabsSoon();
  }

  function updateTab(tab, changes) {
    const changeInfo = {};
    for (const [k, v] of Object.entries(changes)) {
      if (k === "favicon") changeInfo.favIconUrl = v;
      else changeInfo[k] = v;
    }
    host.tabEvent("onUpdated", tab.id, changeInfo, tabInfo(tab));
    renderTabs();
    if (tab.id === state.activeId) renderToolbar();
    saveTabsSoon();
  }

  function onFrameLoad(tab) {
    pollTab(tab, true);
    if (tab.status !== "complete") {
      tab.status = "complete";
      updateTab(tab, { status: "complete" });
    }
  }

  // Reads URL/title/favicon out of the tab's iframe (they're same-origin).
  function pollTab(tab, fromLoad = false) {
    let w;
    let loc;
    try {
      w = tab.frame.contentWindow;
      loc = w.location;
      if (loc.href === "about:blank" && tab.url !== "about:blank") return;
    } catch {
      return;
    }
    const changes = {};
    const url = displayUrlFromLocation(loc);
    if (url && url !== tab.url) {
      tab.url = url;
      changes.url = url;
    }
    let title = "";
    try {
      title = w.document.title || "";
    } catch {
      /* ignore */
    }
    if (title && title !== tab.title) {
      tab.title = title;
      changes.title = title;
      updateHistoryTitle(tab.url, title);
    }
    if (fromLoad || !tab.favicon) {
      const fav = findFavicon(w, tab.url);
      if (fav && fav !== tab.favicon) {
        tab.favicon = fav;
        changes.favicon = fav;
      }
    }
    if (Object.keys(changes).length) updateTab(tab, changes);
  }

  function findFavicon(w, url) {
    if (url.startsWith("bt://")) return BASE + "favicon.svg";
    try {
      const link = w.document.querySelector('link[rel~="icon" i], link[rel="shortcut icon" i], link[rel="apple-touch-icon" i]');
      if (link) {
        const href = host.toRealUrl(String(link.href));
        const prox = proxiedAsset(href);
        if (prox) return prox;
      }
    } catch {
      /* ignore */
    }
    try {
      const u = new URL(url);
      if (/^https?:$/.test(u.protocol)) return proxiedAsset(u.origin + "/favicon.ico");
    } catch {
      /* ignore */
    }
    return null;
  }

  setInterval(() => {
    for (const t of state.tabs) pollTab(t);
  }, 700);

  // ---------- history & bookmarks ----------
  function addHistory(url, title) {
    if (!url || url.startsWith("bt://") || url === "about:blank") return;
    const last = state.history[0];
    if (last && last.url === url && Date.now() - last.time < 3000) return;
    state.history.unshift({ url, title: title || "", time: Date.now() });
    if (state.history.length > 3000) state.history.length = 3000;
    save("history", state.history);
  }
  function updateHistoryTitle(url, title) {
    const h = state.history.find((x) => x.url === url);
    if (h && h.title !== title && Date.now() - h.time < 60000) {
      h.title = title;
      save("history", state.history);
    }
  }
  function isBookmarked(url) {
    return state.bookmarks.some((b) => b.url === url);
  }
  function toggleBookmark(tab = activeTab()) {
    if (!tab) return;
    if (isBookmarked(tab.url)) state.bookmarks = state.bookmarks.filter((b) => b.url !== tab.url);
    else {
      state.bookmarks.push({ id: crypto.randomUUID(), url: tab.url, title: tab.title || tab.url, favicon: tab.favicon, added: Date.now() });
      toast({ title: "Bookmarked", message: tab.title || tab.url });
    }
    save("bookmarks", state.bookmarks);
    renderBookmarks();
    renderToolbar();
  }

  // ---------- rendering ----------
  const GLOBE = BASE + "img/globe.svg";
  function renderTabs() {
    const box = $("#tabs");
    box.replaceChildren(
      ...state.tabs.map((t) => {
        const icon = t.status === "loading" ? el("span", { class: "spinner" }) : el("img", { src: t.favicon || GLOBE, alt: "", onerror: (e) => (e.target.src = GLOBE) });
        const node = el(
          "div",
          {
            class: "tab" + (t.id === state.activeId ? " active" : ""),
            role: "tab",
            "aria-selected": String(t.id === state.activeId),
            title: `${t.title || t.url}\n${t.url}`,
            draggable: "true",
            onmousedown: (e) => {
              if (e.button === 0 && !e.target.closest(".tab-close")) activateTab(t.id);
            },
            onauxclick: (e) => e.button === 1 && closeTab(t.id),
            ondragstart: (e) => e.dataTransfer.setData("text/bt-tab", String(t.id)),
            ondragover: (e) => e.preventDefault(),
            ondrop: (e) => {
              const from = Number(e.dataTransfer.getData("text/bt-tab"));
              const a = state.tabs.findIndex((x) => x.id === from);
              const b = state.tabs.indexOf(t);
              if (a < 0 || a === b) return;
              const [moved] = state.tabs.splice(a, 1);
              state.tabs.splice(b, 0, moved);
              renderTabs();
              saveTabsSoon();
            },
          },
          el("span", { class: "tab-icon" }, icon),
          el("span", { class: "tab-title" }, t.title || (t.status === "loading" ? "Loading…" : t.url)),
          el(
            "button",
            { class: "tab-close", "aria-label": "Close tab", title: "Close tab (Ctrl+W)", onclick: () => closeTab(t.id) },
            svg("M6 6l12 12M18 6L6 18")
          )
        );
        return node;
      })
    );
  }

  function svg(d) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", d);
    s.append(p);
    return s;
  }

  function renderToolbar() {
    const t = activeTab();
    if (!t) return;
    const omni = $("#omnibox");
    if (document.activeElement !== omni) omni.value = t.url === "bt://newtab" ? "" : t.url;
    $("#reload").classList.toggle("loading", t.status === "loading");
    $("#progress").classList.toggle("on", t.status === "loading");
    $("#star").classList.toggle("on", isBookmarked(t.url));
    const icon = $("#site-icon");
    if (t.url.startsWith("bt://")) icon.dataset.kind = "internal";
    else if (t.url.startsWith("chrome-extension://")) icon.dataset.kind = "ext";
    else if (t.url.startsWith("https://")) icon.dataset.kind = "secure";
    else icon.dataset.kind = "plain";
    icon.title = {
      internal: "Browser-Thing page",
      ext: "Extension page",
      secure: "Connection to the site is encrypted, and goes through the proxy",
      plain: "Connection to this site is not encrypted",
    }[icon.dataset.kind];
    renderActions();
  }

  function renderBookmarks() {
    const bar = $("#bookmarks-bar");
    bar.hidden = !state.settings.showBookmarksBar || !state.bookmarks.length;
    document.body.classList.toggle("no-bookmarks", bar.hidden);
    bar.replaceChildren(
      ...state.bookmarks.map((b) =>
        el(
          "button",
          {
            class: "bookmark",
            title: `${b.title}\n${b.url}`,
            onclick: (e) => (e.ctrlKey || e.metaKey ? createTab({ url: b.url, active: false }) : navigate(activeTab(), b.url)),
            onauxclick: (e) => e.button === 1 && createTab({ url: b.url, active: false }),
          },
          el("img", { src: b.favicon || GLOBE, alt: "", onerror: (e) => (e.target.src = GLOBE) }),
          el("span", {}, b.title || b.url)
        )
      )
    );
  }

  function renderActions() {
    const box = $("#ext-actions");
    const tab = activeTab();
    const items = host.enabledExts().filter((e) => state.pinned.includes(e.id));
    box.replaceChildren(
      ...items.map((ext) => {
        const st = host.actionState(ext.id, tab && tab.id);
        const icon = extIcon(ext, 32);
        const btn = el(
          "button",
          {
            class: "icon-btn ext-action" + (st.enabled ? "" : " disabled"),
            title: st.title,
            "aria-label": st.title,
            "data-ext": ext.id,
            onclick: () => onActionClick(ext.id, btn),
          },
          icon ? el("img", { src: icon, alt: "" }) : el("span", { class: "letter" }, ext.name[0] || "?")
        );
        if (st.badge.text) btn.append(el("span", { class: "badge", style: `background:${st.badge.color || "#d93025"};color:${st.badge.textColor || "#fff"}` }, st.badge.text));
        return btn;
      })
    );
  }

  function onActionClick(extId, anchor) {
    const ext = host.exts.get(extId);
    if (!ext) return;
    if (ext.openPanelOnActionClick && (ext.sidePanelPath || (ext.manifest.side_panel || {}).default_path)) {
      openSidePanel(extId, `${EXTFS}${extId}/${(ext.sidePanelPath || ext.manifest.side_panel.default_path).replace(/^\/+/, "")}`);
      return;
    }
    popupAnchor = anchor || $("#ext-menu-btn");
    host.clickAction(extId, state.activeId);
  }

  // ---------- popups / dropdowns ----------
  let popupAnchor = null;
  let popupTimer = null;
  function placeDropdown(box, anchor) {
    box.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = box.offsetWidth;
    box.style.top = `${r.bottom + 6}px`;
    box.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
  }
  function closeDropdowns(except) {
    for (const id of ["#ext-menu", "#main-menu", "#popup"]) {
      if (id === except) continue;
      const box = $(id);
      if (!box.hidden) {
        box.hidden = true;
        if (id === "#popup") {
          box.replaceChildren();
          clearInterval(popupTimer);
        }
      }
    }
  }

  function openPopup(extId, path) {
    closeDropdowns();
    const box = $("#popup");
    const frame = el("iframe", { "data-bt-role": "popup", "data-ext": extId, src: path, title: "Extension popup" });
    frame.style.width = "40px";
    frame.style.height = "30px";
    box.replaceChildren(frame);
    placeDropdown(box, popupAnchor || $("#ext-menu-btn"));
    const fit = () => {
      try {
        const d = frame.contentDocument;
        if (!d || !d.documentElement) return;
        if (!d.getElementById("bt-popup-fit")) {
          const s = d.createElement("style");
          s.id = "bt-popup-fit";
          s.textContent = "html{width:max-content;height:max-content;max-width:800px}";
          (d.head || d.documentElement).append(s);
        }
        const de = d.documentElement;
        const r = de.getBoundingClientRect();
        const w = Math.min(800, Math.max(40, Math.ceil(r.width), de.scrollWidth));
        const h = Math.min(600, Math.max(30, Math.ceil(r.height), de.scrollHeight, d.body ? d.body.scrollHeight : 0));
        if (frame.style.width !== `${w}px` || frame.style.height !== `${h}px`) {
          frame.style.width = `${w}px`;
          frame.style.height = `${h}px`;
          placeDropdown(box, popupAnchor || $("#ext-menu-btn"));
        }
      } catch {
        /* ignore */
      }
    };
    frame.addEventListener("load", fit);
    clearInterval(popupTimer);
    popupTimer = setInterval(fit, 250);
  }
  function closePopup() {
    const box = $("#popup");
    box.hidden = true;
    box.replaceChildren();
    clearInterval(popupTimer);
  }

  function openSidePanel(extId, path) {
    const panel = $("#sidepanel");
    panel.querySelectorAll("iframe").forEach((f) => f.remove());
    const ext = host.exts.get(extId);
    $("#sidepanel-title").textContent = ext ? ext.name : "Side panel";
    panel.append(el("iframe", { "data-bt-role": "sidepanel", "data-ext": extId, src: path.replace(ORIGIN, ""), title: "Side panel" }));
    panel.hidden = false;
  }
  function closeSidePanel() {
    const panel = $("#sidepanel");
    panel.hidden = true;
    panel.querySelectorAll("iframe").forEach((f) => f.remove());
  }

  function renderExtMenu() {
    const box = $("#ext-menu");
    const exts = [...host.exts.values()].filter((e) => e.record.enabled);
    const rows = exts.map((ext) => {
      const pinned = state.pinned.includes(ext.id);
      const icon = extIcon(ext, 32);
      return el(
        "div",
        { class: "ext-row" },
        el(
          "button",
          { class: "ext-open", onclick: () => onActionClick(ext.id, $("#ext-menu-btn")) },
          icon ? el("img", { src: icon, alt: "" }) : el("span", { class: "letter" }, ext.name[0]),
          el("span", {}, ext.name)
        ),
        el(
          "button",
          {
            class: "icon-btn small pin" + (pinned ? " on" : ""),
            title: pinned ? "Unpin from toolbar" : "Pin to toolbar",
            "aria-label": pinned ? `Unpin ${ext.name}` : `Pin ${ext.name}`,
            onclick: () => {
              state.pinned = pinned ? state.pinned.filter((x) => x !== ext.id) : [...state.pinned, ext.id];
              save("pinned", state.pinned);
              renderExtMenu();
              renderActions();
            },
          },
          svg("M15 4l5 5-3 1-3 3 1 4-2 2-4-4-5 5M9 11l4 4")
        )
      );
    });
    box.replaceChildren(
      el("div", { class: "menu-title" }, "Extensions"),
      ...(rows.length ? rows : [el("p", { class: "muted pad" }, "No extensions turned on.")]),
      el("hr"),
      el("button", { onclick: () => openInternal("extensions") }, "Manage extensions")
    );
  }

  function openInternal(name) {
    closeDropdowns();
    const url = `bt://${name}`;
    const existing = state.tabs.find((t) => t.url.split(/[?#]/)[0] === url);
    if (existing) activateTab(existing.id);
    else createTab({ url });
  }

  // ---------- toasts ----------
  function toast({ title, message = "", icon = null, timeout = 4500 }) {
    const t = el("div", { class: "toast", role: "status" }, icon ? el("img", { src: icon, alt: "" }) : null, el("div", {}, el("strong", {}, title), message ? el("p", {}, message) : null));
    $("#toasts").append(t);
    setTimeout(() => {
      t.classList.add("out");
      setTimeout(() => t.remove(), 300);
    }, timeout);
  }

  // ---------- omnibox ----------
  function focusOmnibox(select = true) {
    const o = $("#omnibox");
    o.focus();
    if (select) o.select();
  }
  let suggestIndex = -1;
  function renderSuggestions() {
    const q = $("#omnibox").value.trim().toLowerCase();
    const list = $("#suggestions");
    if (!q) {
      list.hidden = true;
      return;
    }
    const seen = new Set();
    const items = [];
    for (const src of [state.bookmarks, state.history]) {
      for (const h of src) {
        if (seen.has(h.url)) continue;
        if (h.url.toLowerCase().includes(q) || (h.title || "").toLowerCase().includes(q)) {
          seen.add(h.url);
          items.push(h);
        }
        if (items.length >= 6) break;
      }
    }
    const engine = SEARCH[state.settings.searchEngine] || SEARCH.duckduckgo;
    const go = toUrl($("#omnibox").value);
    const first = { url: go, title: go.startsWith(engine.url.split("%s")[0]) ? `Search ${engine.name} for “${$("#omnibox").value.trim()}”` : go };
    const all = [first, ...items.filter((i) => i.url !== go)];
    suggestIndex = -1;
    list.replaceChildren(
      ...all.map((s, i) =>
        el(
          "li",
          {
            role: "option",
            "data-url": s.url,
            onmousedown: (e) => {
              e.preventDefault();
              commitOmnibox(s.url);
            },
            class: i === 0 ? "primary" : "",
          },
          el("span", { class: "s-title" }, s.title || s.url),
          i ? el("span", { class: "s-url" }, s.url) : null
        )
      )
    );
    list.hidden = false;
  }
  function commitOmnibox(url) {
    $("#suggestions").hidden = true;
    if (!url) return;
    const tab = activeTab();
    navigate(tab, url);
    $("#omnibox").blur();
    tab.frame.focus();
  }

  // ---------- keyboard shortcuts ----------
  function handleKey(e) {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    let handled = true;
    if (mod && k === "t" && !e.shiftKey) {
      createTab();
      focusOmnibox();
    } else if (mod && k === "t" && e.shiftKey) {
      const c = state.closed.pop();
      if (c) createTab({ url: c.url });
    } else if (mod && k === "w") closeTab(state.activeId);
    else if ((mod && k === "l") || (e.altKey && k === "d") || e.key === "F6") focusOmnibox();
    else if ((mod && k === "r") || e.key === "F5") reloadTab(state.activeId);
    else if (mod && k === "d") toggleBookmark();
    else if (mod && k === "h") openInternal("history");
    else if (mod && e.key === "Tab") {
      const i = state.tabs.findIndex((t) => t.id === state.activeId);
      const n = state.tabs.length;
      activateTab(state.tabs[(i + (e.shiftKey ? -1 : 1) + n) % n].id);
    } else if (mod && /^[1-9]$/.test(e.key)) {
      const idx = e.key === "9" ? state.tabs.length - 1 : Number(e.key) - 1;
      if (state.tabs[idx]) activateTab(state.tabs[idx].id);
    } else if (e.altKey && e.key === "ArrowLeft") goBack(state.activeId);
    else if (e.altKey && e.key === "ArrowRight") goForward(state.activeId);
    else if (e.key === "Escape" && !$("#popup").hidden) closePopup();
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
    return handled;
  }

  function reloadTab(id) {
    const t = getTab(id);
    if (!t) return;
    if (t.status === "loading") {
      try {
        t.frame.contentWindow.stop();
      } catch {
        /* ignore */
      }
      t.status = "complete";
      updateTab(t, { status: "complete" });
      return;
    }
    try {
      t.frame.contentWindow.location.reload();
      t.status = "loading";
      updateTab(t, { status: "loading" });
    } catch {
      navigate(t, t.url);
    }
  }
  function goBack(id) {
    try {
      getTab(id).frame.contentWindow.history.back();
    } catch {
      /* ignore */
    }
  }
  function goForward(id) {
    try {
      getTab(id).frame.contentWindow.history.forward();
    } catch {
      /* ignore */
    }
  }

  // ---------- hidden frames (background pages, offscreen docs) ----------
  function createHiddenFrame(src, role, extId) {
    const f = el("iframe", { src, "data-bt-role": role, "data-ext": extId, title: `${role} for ${extId}` });
    $("#hidden-frames").append(f);
    return f;
  }

  // ---------- the interface the extension host uses ----------
  const browserApi = {
    listTabs: () => state.tabs.map(tabInfo),
    getTab: (id) => {
      const t = getTab(id);
      return t ? tabInfo(t) : undefined;
    },
    activeTabId: () => state.activeId,
    tabIdForWindow: (w) => {
      const t = state.tabs.find((x) => x.frame.contentWindow === w);
      return t ? t.id : null;
    },
    createTab: (o) => createTab(o),
    navigateTab: (id, url) => navigate(getTab(id), url),
    activateTab,
    closeTab,
    reloadTab,
    goBack,
    goForward,
    frameCommitted: (tabId, url) => {
      const t = getTab(tabId);
      if (!t) return;
      if (t.status !== "loading") {
        t.status = "loading";
        updateTab(t, { status: "loading" });
      }
      addHistory(url, "");
    },
    frameLoaded: (tabId) => {
      const t = getTab(tabId);
      if (t) onFrameLoad(t);
    },
    openPopup,
    closePopup,
    openSidePanel: (id, url) => openSidePanel(id, url),
    closeSidePanel,
    createHiddenFrame,
    toast,
    handleKey,
  };

  // App-level API for internal pages (bt://...), reached as parent.BT
  window.BT = {
    host,
    installer: BTInstaller,
    SEARCH,
    get settings() {
      return { ...state.settings };
    },
    get wispUrl() {
      return wispUrl();
    },
    normalizeWisp,
    checkWisp,
    async setSettings(patch) {
      const before = { transport: state.settings.transport, wisp: wispUrl() };
      Object.assign(state.settings, patch);
      await save("settings", state.settings);
      applyTheme();
      renderBookmarks();
      if (state.settings.transport !== before.transport || wispUrl() !== before.wisp) await setupTransport();
    },
    get bookmarks() {
      return state.bookmarks.map((b) => ({ ...b }));
    },
    async setBookmarks(list) {
      state.bookmarks = list;
      await save("bookmarks", list);
      renderBookmarks();
      renderToolbar();
    },
    get history() {
      return state.history.map((h) => ({ ...h }));
    },
    async setHistory(list) {
      state.history = list;
      await save("history", list);
    },
    open: (url, newTab = false) => (newTab ? createTab({ url: toUrl(url) || url }) : navigate(activeTab(), toUrl(url) || url)),
    toUrl,
    openInternal,
    restart: () => location.reload(),
    toast,
    extIcon,
    async reinstallBuiltins() {
      for (const name of BUILTINS) {
        const rec = await BTInstaller.installBuiltin(name);
        await host.reload(rec.id);
        if (!state.pinned.includes(rec.id)) state.pinned.push(rec.id);
      }
      await save("pinned", state.pinned);
      await save("builtinsVersion", BUILTINS_VERSION);
      renderActions();
    },
    async afterInstall(rec) {
      await host.reload(rec.id);
      const m = rec.manifest;
      if ((m.action || m.browser_action || m.page_action) && !state.pinned.includes(rec.id)) {
        state.pinned.push(rec.id);
        await save("pinned", state.pinned);
      }
      renderActions();
      // Pages that are already open don't have the new content scripts yet.
      toast({ title: `Installed ${rec.name}`, message: "Reload open pages to use it there." });
    },
  };

  function applyTheme() {
    document.documentElement.dataset.theme = state.settings.theme;
  }

  // ---------- proxy transport ----------
  let muxConn = null;

  // Turns "my-server.onrender.com", "https://my-server.onrender.com" and so on
  // into a full wss://.../wisp/ address.
  function normalizeWisp(input) {
    let s = String(input || "").trim();
    if (!s) return "";
    if (!/^[a-z]+:\/\//i.test(s)) s = (/^(localhost|127\.|\[::1\])/.test(s) ? "ws://" : "wss://") + s;
    const u = new URL(s);
    if (u.protocol === "https:") u.protocol = "wss:";
    else if (u.protocol === "http:") u.protocol = "ws:";
    if (u.protocol !== "wss:" && u.protocol !== "ws:") throw new Error("The address must start with wss://, ws://, https:// or http://.");
    if (u.pathname === "/" || u.pathname === "") u.pathname = "/wisp/";
    else if (!u.pathname.endsWith("/")) u.pathname += "/";
    return u.href;
  }

  // The settings value wins, then the address this copy was built with, then
  // the server that serves these files (when it's node server.js).
  function wispUrl() {
    if (state.settings.wispUrl) return state.settings.wispUrl;
    const built = self.__bt$wisp;
    if (built === "same-origin") return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
    return built ? normalizeWisp(built) : "";
  }

  // Opens a WebSocket to the Wisp server to see whether it answers.
  function checkWisp(url, timeout = 8000) {
    return new Promise((resolve) => {
      let ws;
      const done = (ok, why) => {
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        resolve({ ok, why });
      };
      const timer = setTimeout(() => done(false, "it didn't answer in time"), timeout);
      try {
        ws = new WebSocket(url);
      } catch (e) {
        return done(false, e.message);
      }
      ws.onopen = () => done(true);
      ws.onerror = () => done(false, "the connection was refused");
    });
  }

  async function setupTransport() {
    const wisp = wispUrl();
    if (!wisp) throw new Error("No proxy server is set.");
    muxConn = muxConn || new BareMux.BareMuxConnection(BASE + "baremux/worker.js");
    if (state.settings.transport === "epoxy") await muxConn.setTransport(BASE + "epoxy/index.mjs", [{ wisp }]);
    else await muxConn.setTransport(BASE + "libcurl/index.mjs", [{ websocket: wisp }]);
    // Send one throwaway request so the transport finishes loading (WASM)
    // before pages fire lots of requests at once.
    const warm = new BareMux.BareClient().fetch("http://warmup.invalid/").catch(() => null);
    await Promise.race([warm, new Promise((r) => setTimeout(r, 10000))]);
  }

  async function setupServiceWorker() {
    if (!("serviceWorker" in navigator)) throw new Error("This browser doesn't support service workers, which Browser-Thing needs.");
    await navigator.serviceWorker.register(BASE + "sw.js", { scope: BASE });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((r) => {
        navigator.serviceWorker.addEventListener("controllerchange", r, { once: true });
        setTimeout(r, 3000);
      });
    }
    if (!navigator.serviceWorker.controller) {
      // First visit in some browsers needs one reload before the worker takes over.
      location.reload();
      await new Promise(() => {});
    }
  }

  // ---------- install as an app (Chrome, Edge) ----------
  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installPrompt = e;
    $('#main-menu [data-cmd="install"]').hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    $('#main-menu [data-cmd="install"]').hidden = true;
    toast({ title: "Installed", message: "Browser-Thing now opens in its own window from your apps." });
  });
  async function installApp() {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => null);
    installPrompt = null;
    $('#main-menu [data-cmd="install"]').hidden = true;
  }

  // ---------- wiring ----------
  function wire() {
    $("#new-tab").addEventListener("click", () => {
      createTab();
      focusOmnibox();
    });
    $("#back").addEventListener("click", () => goBack(state.activeId));
    $("#forward").addEventListener("click", () => goForward(state.activeId));
    $("#reload").addEventListener("click", () => reloadTab(state.activeId));
    $("#home").addEventListener("click", () => navigate(activeTab(), state.settings.homepage));
    $("#star").addEventListener("click", () => toggleBookmark());
    $("#omnibox-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const items = [...$("#suggestions").children];
      const chosen = suggestIndex >= 0 && items[suggestIndex] ? items[suggestIndex].dataset.url : toUrl($("#omnibox").value);
      commitOmnibox(chosen);
    });
    const omni = $("#omnibox");
    omni.addEventListener("input", renderSuggestions);
    omni.addEventListener("focus", () => omni.select());
    omni.addEventListener("blur", () => setTimeout(() => ($("#suggestions").hidden = true), 100));
    omni.addEventListener("keydown", (e) => {
      const items = [...$("#suggestions").children];
      if (e.key === "Escape") {
        $("#suggestions").hidden = true;
        renderToolbar();
        omni.select();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length) {
        e.preventDefault();
        suggestIndex = (suggestIndex + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items.forEach((li, i) => li.classList.toggle("sel", i === suggestIndex));
        omni.value = items[suggestIndex].dataset.url;
      }
    });
    $("#ext-menu-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      const box = $("#ext-menu");
      if (!box.hidden) return closeDropdowns();
      closeDropdowns();
      renderExtMenu();
      placeDropdown(box, $("#ext-menu-btn"));
    });
    $("#menu-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      const box = $("#main-menu");
      if (!box.hidden) return closeDropdowns();
      closeDropdowns();
      placeDropdown(box, $("#menu-btn"));
    });
    $("#main-menu").addEventListener("click", (e) => {
      const cmd = e.target.closest("button") && e.target.closest("button").dataset.cmd;
      if (!cmd) return;
      closeDropdowns();
      if (cmd === "newtab") createTab();
      else if (cmd === "install") installApp();
      else openInternal(cmd);
    });
    $("#sidepanel-close").addEventListener("click", closeSidePanel);
    document.addEventListener("mousedown", (e) => {
      if (!e.target.closest(".dropdown") && !e.target.closest("#ext-menu-btn, #menu-btn, .ext-action")) closeDropdowns();
    });
    window.addEventListener("blur", () => {
      // Clicking into a page iframe: close menus (but keep popups the user is using).
      setTimeout(() => {
        const a = document.activeElement;
        if (a && a.classList && a.classList.contains("tab-frame")) closeDropdowns();
      }, 0);
    });
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("resize", () => closeDropdowns());
    host.onChange(() => {
      renderActions();
      if (!$("#ext-menu").hidden) renderExtMenu();
    });
  }

  async function installBuiltinsIfNeeded() {
    const v = await BTDB.get("kv", "builtinsVersion");
    if (v === BUILTINS_VERSION) return;
    // First start: install them all. After an update: only refresh the ones
    // still installed, so removed ones stay removed.
    const installed = v == null ? null : new Set((await BTDB.entries("extensions")).map(([, r]) => r).filter((r) => r.builtin).map((r) => r.name));
    for (const name of BUILTINS) {
      try {
        if (installed) {
          const m = await (await fetch(`${BASE}builtin/${name}/manifest.json`)).json();
          if (!installed.has(m.name)) continue;
        }
        const rec = await BTInstaller.installBuiltin(name);
        if (!installed && !state.pinned.includes(rec.id)) state.pinned.push(rec.id);
      } catch (e) {
        console.warn(`[browser-thing] couldn't install built-in ${name}`, e);
      }
    }
    await save("pinned", state.pinned);
    await save("builtinsVersion", BUILTINS_VERSION);
  }

  // On a static host (GitHub Pages) the Wisp server lives somewhere else. Ask
  // for its address when none is set, or when it doesn't answer.
  async function askForWispIfNeeded(msg) {
    let problem = null;
    const current = wispUrl();
    if (current) {
      msg("Connecting to the proxy server…");
      const res = await checkWisp(current);
      if (res.ok) return;
      problem = `Couldn't reach the proxy server at ${current}: ${res.why}. It may be waking up (free hosts sleep), so try again in a moment, or enter another address.`;
    }
    const form = $("#boot-wisp");
    const input = $("#boot-wisp-url");
    const skip = $("#boot-wisp-skip");
    input.value = state.settings.wispUrl || (self.__bt$wisp !== "same-origin" ? self.__bt$wisp || "" : "");
    msg(problem || "Browser-Thing needs a proxy server (Wisp) to load websites. Enter its address. The README explains how to run one for free.");
    skip.hidden = !problem;
    form.hidden = false;
    input.focus();
    await new Promise((resolve) => {
      skip.onclick = () => resolve();
      form.onsubmit = async (e) => {
        e.preventDefault();
        let url;
        try {
          url = normalizeWisp(input.value);
        } catch (err) {
          msg(`That address doesn't look right: ${err.message}`);
          return;
        }
        msg(`Connecting to ${url}…`);
        const res = await checkWisp(url);
        if (!res.ok) {
          msg(`Couldn't reach ${url}: ${res.why}.`);
          skip.hidden = false;
          return;
        }
        state.settings.wispUrl = url;
        await save("settings", state.settings);
        resolve();
      };
    });
    form.hidden = true;
    msg("Starting the proxy…");
  }

  async function boot() {
    const msg = (t) => ($("#boot-msg").textContent = t);
    try {
      const [settings, bookmarks, history, pinned, openTabs] = await Promise.all(
        ["settings", "bookmarks", "history", "pinned", "openTabs"].map((k) => BTDB.get("kv", k))
      );
      Object.assign(state.settings, settings || {});
      state.bookmarks = bookmarks || [];
      state.history = history || [];
      state.pinned = pinned || [];
      applyTheme();
      wire();
      msg("Starting the proxy…");
      await setupServiceWorker();
      await askForWispIfNeeded(msg);
      await setupTransport();
      msg("Loading extensions…");
      await installBuiltinsIfNeeded();
      await host.init(browserApi);
      renderBookmarks();
      const restore = state.settings.restoreTabs && openTabs && openTabs.length ? openTabs : null;
      if (restore) {
        let active = null;
        for (const t of restore) {
          const id = createTab({ url: t.url, title: t.title, active: false });
          if (t.active) active = id;
        }
        activateTab(active || state.tabs[0].id);
      } else createTab();
      $("#boot").classList.add("done");
      setTimeout(() => $("#boot").remove(), 400);
    } catch (e) {
      console.error(e);
      msg(`Browser-Thing couldn't start: ${e.message}`);
      $("#boot").classList.add("error");
    }
  }

  host.browser = browserApi;
  boot();
})();
