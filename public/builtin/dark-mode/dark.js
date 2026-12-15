// Adds the dark class straight away (no white flash), then checks settings.
(function () {
  const root = document.documentElement;
  const host = location.hostname;
  root.classList.add("bt-dark-mode");
  const apply = (s) => root.classList.toggle("bt-dark-mode", s.enabled && !s.off.includes(host));
  chrome.storage.local.get({ enabled: true, off: [] }, apply);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") chrome.storage.local.get({ enabled: true, off: [] }, apply);
  });
})();
