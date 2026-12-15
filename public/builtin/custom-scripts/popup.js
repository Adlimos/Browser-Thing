(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const { scripts } = await chrome.storage.local.get({ scripts: [] });
  const here = scripts.filter((s) => tab && csMatches(s, tab.url || ""));
  const list = document.getElementById("list");
  if (!here.length) {
    list.innerHTML = '<p class="muted">No scripts for this page.</p>';
  }
  for (const s of here) {
    const row = document.createElement("label");
    row.className = "item";
    const name = document.createElement("span");
    name.textContent = s.name;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = s.enabled;
    box.addEventListener("change", async () => {
      const { scripts } = await chrome.storage.local.get({ scripts: [] });
      const t = scripts.find((x) => x.id === s.id);
      if (t) t.enabled = box.checked;
      await chrome.storage.local.set({ scripts });
      chrome.tabs.reload(tab.id);
    });
    row.append(name, box);
    list.append(row);
  }
  document.getElementById("manage").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
})();
