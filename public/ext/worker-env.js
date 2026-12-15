// Makes a normal page look enough like an extension service worker for MV3
// background scripts to run: importScripts, registration, clients,
// skipWaiting, and the install/activate events.
(function () {
  const loaded = new Set();
  const extId = (/^\/extfs\/([^/]+)\//.exec(location.pathname) || [])[1];
  self.importScripts = function (...urls) {
    for (const u of urls) {
      const abs = new URL(u, location.href).href;
      if (loaded.has(abs)) continue;
      loaded.add(abs);
      let code = null;
      try {
        code = window.top.__bt.importScriptSync(extId, abs);
      } catch (e) {
        /* fall back to XHR below */
      }
      if (code == null) {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", abs, false);
        xhr.send();
        if (xhr.status >= 400) throw new Error(`importScripts failed to load ${u}`);
        code = xhr.responseText;
      }
      (0, eval)(`${code}\n//# sourceURL=${abs}`);
    }
  };
  self.skipWaiting = () => Promise.resolve();
  self.clients = {
    claim: () => Promise.resolve(),
    matchAll: () => Promise.resolve([]),
    get: () => Promise.resolve(undefined),
    openWindow: (url) => {
      try {
        window.top.__bt.browser.createTab({ url: new URL(url, location.href).href, active: true });
      } catch (e) {
        /* ignore */
      }
      return Promise.resolve(null);
    },
  };
  self.registration = {
    scope: location.href.replace(/[^/]*$/, ""),
    active: { state: "activated" },
    showNotification: (title, opts = {}) => {
      try {
        window.top.__bt.browser.toast({ title, message: opts.body || "" });
      } catch (e) {
        /* ignore */
      }
      return Promise.resolve();
    },
    getNotifications: () => Promise.resolve([]),
    unregister: () => Promise.resolve(false),
    update: () => Promise.resolve(),
  };
  self.serviceWorker = self.registration.active;
  // Fire install + activate once the worker script has registered its listeners.
  window.addEventListener("load", () => {
    for (const type of ["install", "activate"]) {
      const ev = new Event(type);
      ev.waitUntil = () => {};
      window.dispatchEvent(ev);
    }
  });
})();
