// Pausing a site adds an "allow" rule for requests the site makes.
async function rebuildRules(paused) {
  const old = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: old.map((r) => r.id),
    addRules: paused.map((host, i) => ({
      id: i + 1,
      priority: 100,
      action: { type: "allow" },
      condition: { initiatorDomains: [host] },
    })),
  });
}

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = "";
  try {
    host = new URL(tab.url).hostname;
  } catch (e) {}
  const toggle = document.getElementById("toggle");
  document.getElementById("count").textContent = (await (await fetch("rules.json")).json()).length;
  if (!/^https?:/.test(tab.url || "")) {
    document.getElementById("site").textContent = "Open a website to control blocking there.";
    toggle.disabled = true;
    return;
  }
  document.getElementById("site").textContent = host;
  const { paused } = await chrome.storage.local.get({ paused: [] });
  toggle.checked = !paused.includes(host);
  toggle.addEventListener("change", async () => {
    const { paused } = await chrome.storage.local.get({ paused: [] });
    const next = toggle.checked ? paused.filter((h) => h !== host) : [...new Set([...paused, host])];
    await chrome.storage.local.set({ paused: next });
    await rebuildRules(next);
    chrome.tabs.reload(tab.id);
  });
})();
