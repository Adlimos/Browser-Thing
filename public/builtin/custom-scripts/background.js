// Adds a couple of example scripts the first time the extension is installed.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== "install") return;
  const { scripts } = await chrome.storage.local.get({ scripts: [] });
  if (scripts.length) return;
  await chrome.storage.local.set({
    scripts: [
      {
        id: crypto.randomUUID(),
        name: "Example: bigger text on Wikipedia",
        type: "css",
        matches: "*://*.wikipedia.org/*",
        runAt: "start",
        frames: "top",
        enabled: false,
        code: "body { font-size: 112% !important; }\n.mw-body-content { line-height: 1.7 !important; }",
      },
      {
        id: crypto.randomUUID(),
        name: "Example: say hello in the console",
        type: "js",
        matches: "<all_urls>",
        runAt: "end",
        frames: "top",
        enabled: false,
        code: 'console.log("Hello from Custom Scripts on", location.hostname);',
      },
    ],
  });
});

// The popup asks which scripts matched the current tab.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "ping") sendResponse({ ok: true, from: "background" });
});
