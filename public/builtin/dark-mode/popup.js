(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = "";
  try {
    host = new URL(tab.url).hostname;
  } catch (e) {}
  const all = document.getElementById("all");
  const site = document.getElementById("site");
  const s = await chrome.storage.local.get({ enabled: true, off: [] });
  all.checked = s.enabled;
  site.checked = !s.off.includes(host);
  site.disabled = !host || !s.enabled;
  if (host) document.getElementById("site-label").textContent = `On for ${host}`;
  all.addEventListener("change", async () => {
    await chrome.storage.local.set({ enabled: all.checked });
    site.disabled = !host || !all.checked;
  });
  site.addEventListener("change", async () => {
    const { off } = await chrome.storage.local.get({ off: [] });
    await chrome.storage.local.set({ off: site.checked ? off.filter((h) => h !== host) : [...new Set([...off, host])] });
  });
})();
