// Runs the user's enabled scripts that match this page.
(function () {
  const url = location.href;
  chrome.storage.local.get({ scripts: [] }, ({ scripts }) => {
    for (const s of scripts) {
      if (!s.enabled || !csMatches(s, url)) continue;
      if (s.frames !== "all" && window !== window.top) continue;
      if (s.type === "css") {
        const style = document.createElement("style");
        style.dataset.customScript = s.name;
        style.textContent = s.code;
        (document.head || document.documentElement).appendChild(style);
        continue;
      }
      const run = () => {
        try {
          (0, eval)(s.code);
        } catch (e) {
          console.error(`[Custom Scripts] "${s.name}" failed:`, e);
        }
      };
      if (s.runAt === "start" || document.readyState === "complete") run();
      else if (s.runAt === "idle") window.addEventListener("load", run, { once: true });
      else if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run, { once: true });
      else run();
    }
  });
})();
