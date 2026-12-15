/* global Ultraviolet */
// Ultraviolet settings. Proxied pages live under /service/<encoded url>.
self.__uv$config = {
  prefix: "/service/",
  encodeUrl: Ultraviolet.codec.xor.encode,
  decodeUrl: Ultraviolet.codec.xor.decode,
  // uv.handler.js is served by server.js with the extension runtime attached.
  handler: "/uv/uv.handler.js",
  client: "/uv/uv.client.js",
  bundle: "/uv/uv.bundle.js",
  config: "/uv-config.js",
  sw: "/uv/uv.sw.js",
};
