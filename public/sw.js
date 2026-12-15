/* global UVServiceWorker, __uv$config, BTDB, BTNet */
// Service worker: runs the Ultraviolet proxy, serves installed extensions'
// files under <base>extfs/<id>/..., and applies extensions' network rules
// (declarativeNetRequest) to proxied requests.
importScripts("uv/uv.bundle.js", "uv-config.js", "uv/uv.sw.js", "ext/idb.js", "ext/netrules.js");

const uv = new UVServiceWorker();
const PREFIX = __uv$config.prefix;
const BASE = self.__bt$base;
const EXTFS = BASE + "extfs/";

let compiledRules = null;
const initiatorCache = new Map();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", (e) => {
  if (e.data && e.data.type === "bt-rules-updated") compiledRules = null;
});

const MIME = {
  html: "text/html", htm: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css",
  json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  svg: "image/svg+xml", webp: "image/webp", ico: "image/x-icon", woff: "font/woff", woff2: "font/woff2",
  ttf: "font/ttf", otf: "font/otf", wasm: "application/wasm", txt: "text/plain", map: "application/json",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm",
};

function decodeProxied(pathname) {
  try {
    return new URL(__uv$config.decodeUrl(pathname.slice(PREFIX.length)));
  } catch {
    return null;
  }
}

// Serve "<id>/<path>" from the extension's stored files.
async function serveExtFile(rest) {
  const slash = rest.indexOf("/");
  if (slash < 1) return new Response("Not found", { status: 404 });
  const id = rest.slice(0, slash);
  let path = decodeURIComponent(rest.slice(slash + 1)).replace(/^\/+/, "");
  if (!path) path = "index.html";
  const rec = await BTDB.get("files", `${id}/${path}`);
  if (!rec) return new Response(`Extension file not found: ${path}`, { status: 404 });
  const type = rec.type || MIME[path.split(".").pop().toLowerCase()] || "application/octet-stream";
  const headers = { "content-type": type, "cache-control": "no-cache" };
  if (type.startsWith("text/html")) {
    // Give every extension page (popup, options, background) the chrome.* API.
    const shim = `<script src="${BASE}ext/page-shim.js" data-ext-id="${id}"></script>`;
    let html = await rec.blob.text();
    const head = /<head[^>]*>/i.exec(html);
    const root = /<html[^>]*>/i.exec(html);
    if (head) html = html.slice(0, head.index + head[0].length) + shim + html.slice(head.index + head[0].length);
    else if (root) html = html.slice(0, root.index + root[0].length) + shim + html.slice(root.index + root[0].length);
    else html = shim + html;
    return new Response(html, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
  }
  return new Response(rec.blob, { headers });
}

async function getRules() {
  if (!compiledRules) compiledRules = BTNet.compile((await BTDB.get("kv", "netRules")) || []);
  return compiledRules;
}

async function initiatorHost(event) {
  const id = event.clientId;
  if (!id) return null;
  if (initiatorCache.has(id)) return initiatorCache.get(id);
  const client = await self.clients.get(id);
  let host = null;
  if (client) {
    const u = new URL(client.url);
    if (u.pathname.startsWith(PREFIX)) host = decodeProxied(u.pathname)?.hostname || null;
  }
  if (initiatorCache.size > 500) initiatorCache.clear();
  initiatorCache.set(id, host);
  return host;
}

function blockedPage(url, extName) {
  const safe = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Blocked</title>
<body style="font:15px system-ui;background:#16181d;color:#e6e8ee;display:grid;place-items:center;height:100vh;margin:0">
<div style="max-width:520px;text-align:center"><div style="font-size:42px">⛔</div>
<h2 style="margin:.4em 0">This page was blocked</h2>
<p style="color:#9aa0ad">${safe(extName)} blocked <code style="word-break:break-all">${safe(url)}</code></p></div>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

async function applyRules(event, real) {
  const rules = await getRules();
  if (!rules.size) return null;
  const req = event.request;
  const isTabFrame = req.mode === "navigate" && !new URL(req.referrer || self.location.origin).pathname.startsWith(PREFIX);
  const type = BTNet.resourceType(req.destination, isTabFrame);
  const initiator = rules.needsInitiator ? await initiatorHost(event) : null;
  const rule = BTNet.check(rules, real, type, initiator);
  if (!rule) return null;
  const a = rule.action;
  if (a.type === "block") {
    if (req.mode === "navigate") {
      const ext = await BTDB.get("extensions", rule.extId);
      return blockedPage(real.href, ext ? ext.name : "An extension");
    }
    return Response.error();
  }
  if (a.type === "upgradeScheme" && real.protocol === "http:") {
    real.protocol = "https:";
    return Response.redirect(self.location.origin + PREFIX + __uv$config.encodeUrl(real.href), 302);
  }
  if (a.type === "redirect" && a.redirect) {
    let to = a.redirect.url;
    if (!to && a.redirect.extensionPath) to = `${self.location.origin}${EXTFS}${rule.extId}${a.redirect.extensionPath}`;
    if (!to && a.redirect.regexSubstitution && rule.test) to = real.href.replace(rule.test, a.redirect.regexSubstitution.replace(/\\(\d)/g, "$$$1"));
    if (to) {
      const target = to.startsWith(self.location.origin) ? to : self.location.origin + PREFIX + __uv$config.encodeUrl(to);
      return Response.redirect(target, 302);
    }
  }
  return null; // allow / allowAllRequests / unsupported: let it through
}

async function handle(event) {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith(EXTFS)) {
    return serveExtFile(url.pathname.slice(EXTFS.length));
  }
  if (uv.route(event)) {
    const real = decodeProxied(url.pathname);
    if (real) {
      // chrome.runtime.getURL() links used inside proxied pages come back here.
      if (real.origin === self.location.origin && real.pathname.startsWith(EXTFS)) {
        return serveExtFile(real.pathname.slice(EXTFS.length));
      }
      try {
        const ruled = await applyRules(event, real);
        if (ruled) return ruled;
      } catch (e) {
        console.warn("[browser-thing] network rule check failed", e);
      }
    }
    return uv.fetch(event);
  }
  return fetch(event.request);
}

self.addEventListener("fetch", (event) => event.respondWith(handle(event)));
