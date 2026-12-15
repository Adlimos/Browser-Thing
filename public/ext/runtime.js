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
