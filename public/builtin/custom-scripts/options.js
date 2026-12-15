const list = document.getElementById("list");
const tpl = document.getElementById("tpl");
const FIELDS = ["name", "type", "runAt", "frames", "matches", "code"];
let scripts = [];
let writing = false;

// Read-modify-write so edits made elsewhere (like the popup's on/off
// switches) aren't overwritten by this page's copy.
async function update(fn) {
  writing = true;
  const latest = (await chrome.storage.local.get({ scripts: [] })).scripts;
  scripts = fn(latest);
  await chrome.storage.local.set({ scripts });
  writing = false;
}

function render() {
  list.replaceChildren();
  if (!scripts.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "No scripts yet. Click New script to write one.";
    list.append(p);
  }
  for (const s of scripts) {
    const node = tpl.content.firstElementChild.cloneNode(true);
    node.dataset.id = s.id;
    for (const f of FIELDS) node.querySelector("." + f).value = s[f] || "";
    const enabled = node.querySelector(".enabled");
    enabled.checked = !!s.enabled;
    const saved = node.querySelector(".saved");
    let timer;
    const changed = () => {
      const edit = { enabled: enabled.checked };
      for (const f of FIELDS) edit[f] = node.querySelector("." + f).value;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await update((all) => all.map((x) => (x.id === s.id ? { ...x, ...edit } : x)));
        saved.textContent = "Saved. Reload a page to see the change.";
      }, 300);
    };
    node.addEventListener("input", changed);
    node.addEventListener("change", changed);
    node.querySelector(".del").addEventListener("click", async () => {
      if (!confirm(`Delete "${s.name}"?`)) return;
      await update((all) => all.filter((x) => x.id !== s.id));
      render();
    });
    list.append(node);
  }
}

document.getElementById("add").addEventListener("click", async () => {
  const fresh = { id: crypto.randomUUID(), name: "New script", type: "js", runAt: "end", frames: "top", matches: "example.com", code: "// Your code here\n", enabled: true };
  await update((all) => [fresh, ...all]);
  render();
  list.querySelector(".name").select();
});

// Show changes made from the popup, unless the user is typing here.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.scripts || writing) return;
  if (list.contains(document.activeElement)) return;
  scripts = changes.scripts.newValue || [];
  render();
});

chrome.storage.local.get({ scripts: [] }).then((r) => {
  scripts = r.scripts;
  render();
});
