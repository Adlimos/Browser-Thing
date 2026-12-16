// Makes bright sites dark by inverting them. Sites that are already dark are
// left alone, and pictures (including CSS background pictures) are turned
// back so they keep their real colours.
(function () {
  const root = document.documentElement;
  const host = location.hostname;
  const DEFAULTS = { enabled: true, off: [], on: [], darkSites: {} };
  let settings = DEFAULTS;
  let pageDark = null; // null until we've looked at the page

  // Add the class straight away to avoid a white flash, unless we already
  // know this site is dark.
  root.classList.add("bt-dark-mode");

  function wanted() {
    if (!settings.enabled || settings.off.includes(host)) return false;
    if (settings.on.includes(host)) return true;
    const dark = pageDark != null ? pageDark : settings.darkSites[host];
    return !dark;
  }

  function apply() {
    const on = wanted();
    root.classList.toggle("bt-dark-mode", on);
    if (on) markPictures(document.body);
  }

  function load() {
    chrome.storage.local.get(DEFAULTS, (v) => {
      settings = { ...DEFAULTS, ...v };
      apply();
    });
  }
  load();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && !changes.darkSites) load();
  });

  // ---- is the page already dark? ----
  function parseColor(c) {
    const m = /rgba?\(([^)]+)\)/.exec(c || "");
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  const luminance = ({ r, g, b }) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

  // The colour behind a point: "dark", "light", or null for a picture.
  function backgroundAt(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (/url\(/.test(cs.backgroundImage)) return null;
      const c = parseColor(cs.backgroundColor);
      if (c && c.a > 0.5) return luminance(c) < 0.45 ? "dark" : "light";
      if (/gradient\(/.test(cs.backgroundImage)) {
        const stops = cs.backgroundImage.match(/rgba?\([^)]+\)/g) || [];
        const ls = stops.map(parseColor).filter((s) => s && s.a > 0.5).map(luminance);
        if (ls.length) return ls.reduce((a, b) => a + b, 0) / ls.length < 0.45 ? "dark" : "light";
      }
    }
    return /\bdark\b/.test(getComputedStyle(root).colorScheme) && !/\blight\b/.test(getComputedStyle(root).colorScheme) ? "dark" : "light";
  }

  function detect() {
    if (!document.body) return;
    const scheme = getComputedStyle(root).colorScheme || "";
    let dark = 0;
    let light = 0;
    if (scheme.trim() === "dark") dark += 5;
    const w = innerWidth;
    const h = innerHeight;
    for (let i = 1; i <= 5; i++) {
      for (let j = 1; j <= 5; j++) {
        const el = document.elementFromPoint((w * i) / 6, (h * j) / 6);
        if (!el) continue;
        const v = backgroundAt(el);
        if (v === "dark") dark++;
        else if (v === "light") light++;
      }
    }
    if (!dark && !light) return; // all pictures: keep the last answer
    pageDark = dark > light;
    if (settings.darkSites[host] !== pageDark) {
      const darkSites = { ...settings.darkSites, [host]: pageDark };
      const keys = Object.keys(darkSites);
      if (keys.length > 300) delete darkSites[keys[0]];
      settings.darkSites = darkSites;
      chrome.storage.local.set({ darkSites });
    }
    apply();
  }

  // ---- keep pictures in their real colours ----
  let budget = 6000;
  function markPictures(scope) {
    if (!scope || budget <= 0) return;
    const els = scope.querySelectorAll ? [scope, ...scope.querySelectorAll("*")] : [];
    for (const el of els) {
      if (--budget <= 0) break;
      if (el.nodeType !== 1 || el.classList.contains("bt-dm-keep")) continue;
      const bg = getComputedStyle(el).backgroundImage;
      if (bg && /url\(/.test(bg)) el.classList.add("bt-dm-keep");
    }
  }

  let pending = [];
  let timer = null;
  new MutationObserver((records) => {
    if (!root.classList.contains("bt-dark-mode")) return;
    for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) pending.push(n);
    if (!timer)
      timer = setTimeout(() => {
        timer = null;
        const list = pending;
        pending = [];
        for (const n of list) if (n.isConnected) markPictures(n);
      }, 300);
  }).observe(root, { childList: true, subtree: true });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", detect, { once: true });
  else detect();
  addEventListener("load", () => setTimeout(detect, 300), { once: true });
})();
