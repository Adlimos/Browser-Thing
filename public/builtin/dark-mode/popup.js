(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let host = "";
  try {
    host = new URL(tab.url).hostname;
  } catch (e) {}
  const all = document.getElementById("all");
  const site = document.getElementById("site");
  const note = document.getElementById("note");
  const s = await chrome.storage.local.get({ enabled: true, off: [], on: [], darkSites: {} });
  const alreadyDark = !!s.darkSites[host];
  all.checked = s.enabled;
  site.checked = !s.off.includes(host) && (!alreadyDark || s.on.includes(host));
  site.disabled = !host || !s.enabled;
  if (host) document.getElementById("site-label").textContent = `On for ${host}`;
  note.hidden = !alreadyDark;
  all.addEventListener("change", async () => {
    await chrome.storage.local.set({ enabled: all.checked });
    site.disabled = !host || !all.checked;
  });
  site.addEventListener("change", async () => {
    const { off, on } = await chrome.storage.local.get({ off: [], on: [] });
    const without = (list) => list.filter((h) => h !== host);
    if (site.checked) await chrome.storage.local.set({ off: without(off), on: alreadyDark ? [...new Set([...on, host])] : without(on) });
    else await chrome.storage.local.set({ off: [...new Set([...off, host])], on: without(on) });
  });
})();
