// Hides common ad containers, unless Ad Shield is paused on this site.
(function () {
  const SELECTORS = [
    "ins.adsbygoogle", "[id^='google_ads_iframe']", "[id^='div-gpt-ad']", "[data-google-query-id]",
    "iframe[src*='doubleclick.net']", "iframe[src*='googlesyndication']", "[id^='taboola-']", ".taboola",
    ".OUTBRAIN", "[data-widget-id^='outbrain']", ".ad-slot", ".ad-banner", ".adsbox", ".ad-container",
    "[aria-label='Advertisement']", "[data-ad-slot]", "[data-adunit]", "div[id^='ad-'][class*='ad']",
    ".sponsored-ad", "amp-ad", "amp-embed[type='taboola']",
  ];
  const style = document.createElement("style");
  style.textContent = SELECTORS.join(",\n") + " { display: none !important; }";
  (document.head || document.documentElement).appendChild(style);
  chrome.storage.local.get({ paused: [] }, ({ paused }) => {
    if (paused.includes(location.hostname)) style.remove();
  });
})();
