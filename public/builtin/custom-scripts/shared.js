// Match-pattern helpers shared by the runner, popup and options page.
// A pattern is a Chrome match pattern like *://*.example.com/* or <all_urls>.
function csPatternToRegex(p) {
  p = p.trim();
  if (!p) return null;
  if (p === "<all_urls>" || p === "*") return /^https?:\/\//;
  const m = /^(\*|https?):\/\/(\*|\*\.[^/*]+|[^/*]+)(\/.*)?$/.exec(p);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  if (!m) {
    // Plain domain like "example.com": match it and its subdomains.
    if (/^[\w.-]+$/.test(p)) return new RegExp("^https?:\\/\\/(?:[^/]*\\.)?" + esc(p) + "(?:[/:?#]|$)");
    return null;
  }
  const [, scheme, host, path = "/*"] = m;
  let re = "^" + (scheme === "*" ? "https?" : scheme) + ":\\/\\/";
  if (host === "*") re += "[^/]*";
  else if (host.startsWith("*.")) re += "(?:[^/]*\\.)?" + esc(host.slice(2));
  else re += esc(host);
  return new RegExp(re + "(?::\\d+)?" + path.split("*").map(esc).join(".*") + "$");
}
function csMatches(script, url) {
  return (script.matches || "")
    .split("\n")
    .map(csPatternToRegex)
    .some((r) => r && r.test(url));
}
