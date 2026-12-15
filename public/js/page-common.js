// Shared by the bt:// pages. They run inside a tab and talk to the browser
// through parent.BT.
(function () {
  let BT = null;
  try {
    BT = window.parent !== window ? window.parent.BT : null;
  } catch {
    BT = null;
  }
  if (!BT) {
    document.addEventListener("DOMContentLoaded", () => {
      document.body.innerHTML = '<div class="page"><h1>Open this inside Browser-Thing</h1><p class="lead"><a href="/">Go to Browser-Thing</a></p></div>';
    });
    return;
  }
  window.BT = BT;
  document.documentElement.dataset.theme = BT.settings.theme;
  window.addEventListener("keydown", (e) => BT.host.browser.handleKey(e), true);

  window.h = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (k === "checked" || k === "value" || k === "disabled") n[k] = v;
      else if (v !== false && v != null) n.setAttribute(k, v === true ? "" : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) n.append(k.nodeType ? k : document.createTextNode(k));
    return n;
  };
  window.toggle = (checked, onchange, label) =>
    h("label", { class: "switch", title: label }, h("input", { type: "checkbox", checked, onchange: (e) => onchange(e.target.checked), "aria-label": label }), h("span"));
  window.favicon = (url) => {
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return "../favicon.svg";
      return location.origin + parent.__uv$config.prefix + parent.__uv$config.encodeUrl(u.origin + "/favicon.ico");
    } catch {
      return "../img/globe.svg";
    }
  };
})();
