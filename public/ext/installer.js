/* global BTDB, JSZip */
// Installs extensions from a .zip, a .crx, a folder, or the Chrome Web Store.
// Files are stored in IndexedDB and served back by the service worker.
(function () {
  const MIME = {
    html: "text/html", htm: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css",
    json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    svg: "image/svg+xml", webp: "image/webp", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2",
    ttf: "font/ttf", otf: "font/otf", wasm: "application/wasm", txt: "text/plain", map: "application/json",
  };
  const mimeOf = (p) => MIME[p.split(".").pop().toLowerCase()] || "application/octet-stream";

  // Which chrome.* permissions work here. Shown to the user on install.
  const SUPPORT = {
    full: ["storage", "unlimitedStorage", "tabs", "activeTab", "scripting", "alarms", "notifications", "declarativeNetRequest",
      "declarativeNetRequestWithHostAccess", "declarativeNetRequestFeedback", "offscreen", "sidePanel", "webNavigation", "i18n"],
    partial: ["contextMenus", "menus", "management", "idle", "commands", "windows", "permissions"],
  };

  function supportOf(perm) {
    if (SUPPORT.full.includes(perm)) return "full";
    if (SUPPORT.partial.includes(perm)) return "partial";
    if (/^(\*|https?|<all_urls>|file|ftp|wss?)/.test(perm)) return "full"; // host permission
    return "none";
  }

  // Chrome allows // and /* */ comments in manifest.json.
  function parseJsonWithComments(text) {
    text = text.replace(/^﻿/, "");
    try {
      return JSON.parse(text);
    } catch {
      let out = "";
      let inStr = false;
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inStr) {
          out += c;
          if (c === "\\") out += text[++i] ?? "";
          else if (c === '"') inStr = false;
        } else if (c === '"') {
          inStr = true;
          out += c;
        } else if (c === "/" && text[i + 1] === "/") {
          while (i < text.length && text[i] !== "\n") i++;
          out += "\n";
        } else if (c === "/" && text[i + 1] === "*") {
          i += 2;
          while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
          i++;
        } else out += c;
      }
      return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
    }
  }

  // A .crx is a small header followed by a normal zip.
  function stripCrxHeader(buf) {
    const u8 = new Uint8Array(buf);
    const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (magic !== "Cr24") return buf;
    const dv = new DataView(buf);
    const version = dv.getUint32(4, true);
    if (version === 2) {
      const pk = dv.getUint32(8, true);
      const sig = dv.getUint32(12, true);
      return buf.slice(16 + pk + sig);
    }
    if (version === 3) return buf.slice(12 + dv.getUint32(8, true));
    throw new Error(`Unknown .crx version ${version}.`);
  }

  // Chrome derives an extension's id from its public key ("key" in the manifest).
  async function idFromBytes(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    let id = "";
    for (let i = 0; i < 16; i++) id += String.fromCharCode(97 + (hash[i] >> 4)) + String.fromCharCode(97 + (hash[i] & 15));
    return id;
  }
  async function computeId(manifest, fallbackSeed) {
    if (manifest.key) {
      try {
        const der = Uint8Array.from(atob(manifest.key.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
        return idFromBytes(der);
      } catch {
        /* fall through */
      }
    }
    return idFromBytes(new TextEncoder().encode(fallbackSeed));
  }

  // files: Map(path -> Blob). Finds manifest.json even if it's inside a folder.
  function normalizeRoot(files) {
    if (files.has("manifest.json")) return files;
    const candidates = [...files.keys()].filter((p) => p.endsWith("/manifest.json")).sort((a, b) => a.length - b.length);
    if (!candidates.length) throw new Error("No manifest.json found. Is this a Chrome extension?");
    const prefix = candidates[0].slice(0, -"manifest.json".length);
    const out = new Map();
    for (const [p, b] of files) if (p.startsWith(prefix)) out.set(p.slice(prefix.length), b);
    return out;
  }

  async function filesFromZip(buf) {
    const zip = await JSZip.loadAsync(buf);
    const files = new Map();
    const jobs = [];
    zip.forEach((path, entry) => {
      if (entry.dir || path.startsWith("__MACOSX/") || path.includes("/.") || path.startsWith(".")) return;
      jobs.push(entry.async("blob").then((b) => files.set(path, b)));
    });
    await Promise.all(jobs);
    return files;
  }

  function filesFromFolder(fileList) {
    const files = new Map();
    for (const f of fileList) {
      const rel = f.webkitRelativePath || f.name;
      const parts = rel.split("/");
      if (parts.some((p) => p.startsWith("."))) continue;
      files.set(parts.length > 1 ? parts.slice(1).join("/") : rel, f);
    }
    return files;
  }

  // Build the page that hosts the extension's background script(s).
  function backgroundPage(manifest) {
    const bg = manifest.background || {};
    const esc = (s) => s.replace(/"/g, "&quot;");
    if (bg.service_worker) {
      const type = bg.type === "module" ? ' type="module"' : "";
      return `<!doctype html><html><head><meta charset="utf-8"><script src="../../ext/worker-env.js"></script><script src="/${esc(bg.service_worker.replace(/^\/+/, ""))}"${type}></script></head><body></body></html>`;
    }
    if (bg.scripts) {
      return `<!doctype html><html><head><meta charset="utf-8">${bg.scripts.map((s) => `<script src="/${esc(s.replace(/^\/+/, ""))}"></script>`).join("")}</head><body></body></html>`;
    }
    return null;
  }

  async function install(files, { source, knownId, builtin = false } = {}) {
    files = normalizeRoot(files);
    const manifest = parseJsonWithComments(await files.get("manifest.json").text());
    if (!manifest.name || !manifest.version) throw new Error("manifest.json is missing a name or version.");
    if (manifest.theme && !manifest.content_scripts && !manifest.background) throw new Error("Chrome themes aren't supported, only extensions.");
    if (manifest.app) throw new Error("Chrome apps aren't supported, only extensions.");

    const id = knownId || (await computeId(manifest, `${manifest.name}|${builtin ? "builtin" : source}`));
    const previous = await BTDB.get("extensions", id);

    // The background page is served from <base>extfs/<id>/, so its script
    // paths are made relative to that folder.
    const bgHtml = backgroundPage(manifest);

    await BTDB.delPrefix("files", `${id}/`);
    const entries = [];
    for (const [path, blob] of files) entries.push([`${id}/${path}`, { blob, type: mimeOf(path) }]);
    if (bgHtml) {
      const html = bgHtml.replace(/src="\//g, 'src="');
      entries.push([`${id}/__bt_background.html`, { blob: new Blob([html], { type: "text/html" }), type: "text/html" }]);
    } else if (manifest.background && manifest.background.page) {
      // MV2 background.page: alias it so the host can always load __bt_background.html
      const page = files.get(manifest.background.page.replace(/^\/+/, ""));
      if (page) entries.push([`${id}/__bt_background.html`, { blob: page, type: "text/html" }]);
    }
    // Write in chunks so huge extensions don't blow up one transaction.
    for (let i = 0; i < entries.length; i += 200) await BTDB.putMany("files", entries.slice(i, i + 200));

    const perms = [...(manifest.permissions || []), ...(manifest.host_permissions || [])].filter((p) => typeof p === "string");
    const record = {
      id,
      name: manifest.name,
      manifest,
      enabled: previous ? previous.enabled : true,
      builtin,
      source,
      installedAt: previous ? previous.installedAt : Date.now(),
      updatedAt: Date.now(),
      fileCount: files.size,
      support: perms.map((p) => ({ perm: p, level: supportOf(p) })),
      pendingInstallEvent: previous ? "update" : "install",
      previousVersion: previous ? previous.manifest.version : undefined,
      errors: [],
    };
    // Resolve a localized name (e.g. "__MSG_appName__") for lists.
    if (/__MSG_/.test(manifest.name) && manifest.default_locale) {
      const msgs = files.get(`_locales/${manifest.default_locale}/messages.json`);
      if (msgs) {
        try {
          const m = parseJsonWithComments(await msgs.text());
          const lower = Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]));
          record.name = manifest.name.replace(/__MSG_(\w+)__/g, (_, k) => (lower[k.toLowerCase()] || {}).message || k);
        } catch {
          /* keep raw name */
        }
      }
    }
    await BTDB.put("extensions", id, record);
    return record;
  }

  async function installFromFile(file) {
    let buf = await file.arrayBuffer();
    const isCrx = /\.crx$/i.test(file.name) || new TextDecoder().decode(new Uint8Array(buf, 0, 4)) === "Cr24";
    if (isCrx) buf = stripCrxHeader(buf);
    return install(await filesFromZip(buf), { source: isCrx ? "crx" : "zip" });
  }

  async function installFromFolder(fileList) {
    return install(filesFromFolder(fileList), { source: "folder" });
  }

  // Accepts a Web Store link or a bare 32-letter id.
  async function installFromWebStore(input) {
    const m = /([a-p]{32})/.exec(String(input).toLowerCase());
    if (!m) throw new Error("Paste a Chrome Web Store link or a 32-letter extension id.");
    // Download through the proxy, because Google's servers don't allow
    // cross-site requests from pages.
    const url =
      "https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx2,crx3" +
      `&prodversion=131.0.0.0&x=id%3D${m[1]}%26installsource%3Dondemand%26uc`;
    let res;
    try {
      res = await new BareMux.BareClient().fetch(url);
    } catch (e) {
      throw new Error(`Couldn't reach the Web Store: ${e.message || e}`);
    }
    if (!res.ok) throw new Error(`The Web Store answered ${res.status}.`);
    const data = await res.arrayBuffer();
    if (data.byteLength < 16) throw new Error("No package found for that id.");
    const buf = stripCrxHeader(data);
    return install(await filesFromZip(buf), { source: "webstore", knownId: m[1] });
  }

  // Built-in extensions ship as plain folders under builtin/<name>/ with a files.json list.
  async function installBuiltin(name) {
    const list = await (await fetch(`${self.__bt$base}builtin/${name}/files.json`)).json();
    const files = new Map();
    for (const p of list) files.set(p, await (await fetch(`${self.__bt$base}builtin/${name}/${p}`)).blob());
    return install(files, { source: "builtin", builtin: true });
  }

  self.BTInstaller = { install, installFromFile, installFromFolder, installFromWebStore, installBuiltin, supportOf };
})();
