/* global Ultraviolet */
// Ultraviolet settings, plus the site's base path.
//
// Browser-Thing can live at the root of a domain (the Node server) or in a
// sub-folder (GitHub Pages: /browser-thing/). This file sits at the base, and
// it's loaded by the service worker, the browser window and every proxied
// page, so it works out the base from its own address.
(function () {
  let here;
  if (typeof document !== "undefined" && document.currentScript && document.currentScript.src) here = document.currentScript.src;
  else if (typeof document !== "undefined") {
    const s = [...document.querySelectorAll("script[src]")].find((x) => /uv-config\.js(\?|$)/.test(x.src));
    here = s ? s.src : location.href;
  } else here = self.location.href; // service worker: sw.js sits next to this file
  let base = new URL(".", here).pathname;
  // Web workers inside proxied pages load this with importScripts, and their
  // own address is a proxied one (<base>service/...).
  const cut = base.indexOf("/service/");
  if (cut >= 0) base = base.slice(0, cut + 1);
  self.__bt$base = base;
  self.__uv$config = {
    prefix: base + "service/",
    encodeUrl: Ultraviolet.codec.xor.encode,
    decodeUrl: Ultraviolet.codec.xor.decode,
    // uv.handler.js has the extension runtime attached (by server.js, or by
    // the static build in scripts/build.js).
    handler: base + "uv/uv.handler.js",
    client: base + "uv/uv.client.js",
    bundle: base + "uv/uv.bundle.js",
    config: base + "uv-config.js",
    sw: base + "uv/uv.sw.js",
  };
})();
