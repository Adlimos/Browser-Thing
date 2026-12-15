// Runs in every proxied page *before* Ultraviolet hooks the page.
// It grabs a reference to the Browser-Thing host (in the top window) while
// window.top is still the real one.
(function () {
  if (typeof window === "undefined") return; // web workers load this too
  try {
    if (window.top && window.top.__bt && window.top !== window) {
      Object.defineProperty(window, "__btPre", { value: { host: window.top.__bt }, configurable: true });
    }
  } catch (e) {
    /* not inside Browser-Thing */
  }
})();
