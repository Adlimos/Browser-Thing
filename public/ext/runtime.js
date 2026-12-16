// Ultraviolet opens a page's WebSockets without the site's cookies, and
// never reports which sub-protocol the server picked. Game and chat servers
// often need both (the cookie is how they know you're logged in), so fill
// them in here.
(function () {
  if (typeof window === "undefined") return;
  const uv = window.__uv;
  const UV = self.Ultraviolet;
  if (!uv || !UV || !UV.BareClient || !uv.cookie) return;

  // UV keeps the proxied sites' cookies in IndexedDB. Keep a copy here so a
  // socket can be opened straight away.
  let cookies = [];
  const refresh = () =>
    uv.cookie
      .db()
      .then((db) => uv.cookie.getCookies(db))
      .then((list) => (cookies = list))
      .catch(() => {});

  function cookieFor(url) {
    try {
      const u = new URL(url, uv.meta.url);
      u.protocol = u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
      return uv.cookie.serialize(cookies, { url: u }, false);
    } catch {
      return "";
    }
  }

  let lastSocket = null;
  const proto = UV.BareClient.prototype;
  const create = proto.createWebSocket;
  if (!create || create.__bt) return;
  proto.createWebSocket = function (url, protocols, worker, headers) {
    headers = { ...(headers || {}) };
    const real = this.worker;
    // The socket is opened by a message to the bare-mux worker. Hold that
    // message until the cookies are read, then add them to the headers.
    const later = {
      sendMessage(msg, transfer) {
        return refresh().then(() => {
          if (!Object.keys(headers).some((k) => k.toLowerCase() === "cookie")) {
            const c = cookieFor(url);
            if (c) headers.Cookie = c;
          }
          return real.sendMessage(msg, transfer);
        });
      },
    };
    const sock = create.call(Object.create(this, { worker: { value: later } }), url, protocols, worker, headers);
    sock.__btRequested = [].concat(protocols || []).map(String);
    lastSocket = sock;
    return sock;
  };
  proto.createWebSocket.__bt = true;

  // Map each page-side WebSocket to the tunnelled one, to answer .protocol.
  const sockets = new WeakMap();
  const PageWS = window.WebSocket;
  let patchedProto = null;
  const Wrapped = new Proxy(PageWS, {
    construct(target, args, newTarget) {
      lastSocket = null;
      const ws = Reflect.construct(target, args, newTarget === Wrapped ? target : newTarget);
      if (lastSocket) sockets.set(ws, lastSocket);
      const p = Object.getPrototypeOf(ws);
      if (p && p !== patchedProto) {
        patchedProto = p;
        const desc = Object.getOwnPropertyDescriptor(p, "protocol");
        Object.defineProperty(p, "protocol", {
          configurable: true,
          enumerable: true,
          get() {
            const b = sockets.get(this);
            if (b) {
              if (b.readyState === 0) return "";
              // The transport doesn't pass on the server's choice; like
              // libcurl itself, assume the first one asked for.
              if (typeof b.protocols === "string" && b.protocols) return b.protocols;
              return b.__btRequested[0] || "";
            }
            return desc && desc.get ? desc.get.call(this) : "";
          },
        });
      }
      return ws;
    },
  });
  try {
    Object.defineProperty(window, "WebSocket", { value: Wrapped, writable: true, configurable: true });
  } catch {
    /* leave UV's version in place */
  }
})();

// Runs in every proxied page right *after* Ultraviolet's handler has hooked it.
// Hands the page to the Browser-Thing host, which injects extension content
// scripts and styles and wires up links that open new tabs.
(function () {
  if (typeof window === "undefined") return;
  const pre = window.__btPre;
  if (!pre) return;
  delete window.__btPre;
  try {
    pre.host.frameStarted(window, window.__uv);
  } catch (e) {
    console.warn("[browser-thing] extension runtime failed to start", e);
  }
})();
