// Added to the top of every extension page (popup, options, background).
// Gives the page a chrome.* / browser.* API backed by the Browser-Thing host.
(function () {
  const script = document.currentScript;
  const id = script && script.dataset.extId;
  let host = null;
  try {
    host = window.top !== window ? window.top.__bt : null;
  } catch (e) {
    /* opened outside Browser-Thing */
  }
  if (!id || !host) {
    console.warn("[browser-thing] extension page opened outside the browser; chrome.* APIs are unavailable.");
    return;
  }
  const api = host.makeExtensionPageApi(id, window);
  for (const name of ["chrome", "browser"]) {
    try {
      Object.defineProperty(window, name, { value: api, configurable: true, writable: true });
    } catch (e) {
      window[name] = api;
    }
  }
})();
