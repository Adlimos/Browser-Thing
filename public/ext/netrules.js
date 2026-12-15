// A small implementation of Chrome's declarativeNetRequest matching, used by the
// service worker to block (or allow) requests made by proxied pages.
// Supports: block / allow / allowAllRequests / upgradeScheme / redirect (url only),
// conditions urlFilter, regexFilter, requestDomains, excludedRequestDomains,
// initiatorDomains, excludedInitiatorDomains, resourceTypes, excludedResourceTypes,
// domainType, and the old domains/excludedDomains names.
(function () {
  const ACTION_RANK = { allow: 5, allowAllRequests: 4, block: 3, upgradeScheme: 2, redirect: 1 };

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }

  // Convert a DNR urlFilter ("||ads.example.com^", "|https://x/*.js|", ...) to a RegExp.
  function urlFilterToRegex(filter, caseSensitive) {
    let re = "";
    let body = filter;
    if (body.startsWith("||")) {
      re = "^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#]*\\.)?";
      body = body.slice(2);
    } else if (body.startsWith("|")) {
      re = "^";
      body = body.slice(1);
    }
    let anchoredEnd = false;
    if (body.endsWith("|")) {
      anchoredEnd = true;
      body = body.slice(0, -1);
    }
    for (const ch of body) {
      if (ch === "*") re += ".*";
      else if (ch === "^") re += "(?:[^a-zA-Z0-9_\\-.%]|$)";
      else re += escapeRe(ch);
    }
    if (anchoredEnd) re += "$";
    return new RegExp(re, caseSensitive ? "" : "i");
  }

  function hostMatches(host, domains) {
    for (const d of domains) if (host === d || host.endsWith("." + d)) return true;
    return false;
  }

  function compileRule(rule) {
    const c = rule.condition || {};
    const out = {
      extId: rule.extId,
      id: rule.id,
      priority: rule.priority || 1,
      action: rule.action || { type: "block" },
      requestDomains: c.requestDomains || null,
      excludedRequestDomains: c.excludedRequestDomains || null,
      initiatorDomains: c.initiatorDomains || c.domains || null,
      excludedInitiatorDomains: c.excludedInitiatorDomains || c.excludedDomains || null,
      resourceTypes: c.resourceTypes || null,
      excludedResourceTypes: c.excludedResourceTypes || (c.resourceTypes ? null : ["main_frame"]),
      domainType: c.domainType || null,
      test: null,
    };
    try {
      if (c.regexFilter) out.test = new RegExp(c.regexFilter, c.isUrlFilterCaseSensitive ? "" : "i");
      else if (c.urlFilter) out.test = urlFilterToRegex(c.urlFilter, c.isUrlFilterCaseSensitive);
    } catch {
      return null; // bad regex: skip, like Chrome does
    }
    // Fast path: "||domain^" with nothing else that needs the full URL.
    const m = !c.regexFilter && c.urlFilter && /^\|\|([a-z0-9.-]+)\^?$/i.exec(c.urlFilter);
    if (m) out.fastDomain = m[1].toLowerCase();
    return out;
  }

  // rules: flat array of DNR rules, each with an extId.
  function compile(rules) {
    const byDomain = new Map();
    const general = [];
    for (const r of rules || []) {
      const cr = compileRule(r);
      if (!cr) continue;
      if (cr.fastDomain) {
        if (!byDomain.has(cr.fastDomain)) byDomain.set(cr.fastDomain, []);
        byDomain.get(cr.fastDomain).push(cr);
      } else general.push(cr);
    }
    const needsInitiator = (rules || []).some(
      (r) => r.condition && (r.condition.initiatorDomains || r.condition.excludedInitiatorDomains || r.condition.domains || r.condition.excludedDomains || r.condition.domainType)
    );
    return { byDomain, general, needsInitiator, size: (rules || []).length };
  }

  function ruleApplies(r, url, host, type, initiatorHost) {
    if (r.resourceTypes && !r.resourceTypes.includes(type)) return false;
    if (r.excludedResourceTypes && r.excludedResourceTypes.includes(type)) return false;
    if (r.requestDomains && !hostMatches(host, r.requestDomains)) return false;
    if (r.excludedRequestDomains && hostMatches(host, r.excludedRequestDomains)) return false;
    if (r.initiatorDomains && !(initiatorHost && hostMatches(initiatorHost, r.initiatorDomains))) return false;
    if (r.excludedInitiatorDomains && initiatorHost && hostMatches(initiatorHost, r.excludedInitiatorDomains)) return false;
    if (r.domainType && initiatorHost) {
      const third = !sameSite(host, initiatorHost);
      if ((r.domainType === "thirdParty") !== third) return false;
    }
    if (r.test && !r.test.test(url)) return false;
    return true;
  }

  function sameSite(a, b) {
    const base = (h) => h.split(".").slice(-2).join(".");
    return base(a) === base(b);
  }

  // Returns the winning rule, or null.
  function check(compiled, urlObj, type, initiatorHost) {
    if (!compiled || !compiled.size) return null;
    const url = urlObj.href;
    const host = urlObj.hostname.toLowerCase();
    const candidates = [];
    const parts = host.split(".");
    for (let i = 0; i < parts.length - 1; i++) {
      const list = compiled.byDomain.get(parts.slice(i).join("."));
      if (list) candidates.push(...list);
    }
    candidates.push(...compiled.general);
    let best = null;
    for (const r of candidates) {
      if (!ruleApplies(r, url, host, type, initiatorHost)) continue;
      if (
        !best ||
        r.priority > best.priority ||
        (r.priority === best.priority && (ACTION_RANK[r.action.type] || 0) > (ACTION_RANK[best.action.type] || 0))
      )
        best = r;
    }
    return best;
  }

  function resourceType(destination, isTabFrame) {
    switch (destination) {
      case "document":
      case "iframe":
      case "frame":
        return isTabFrame ? "main_frame" : "sub_frame";
      case "script":
      case "worker":
      case "sharedworker":
        return "script";
      case "style":
        return "stylesheet";
      case "image":
        return "image";
      case "font":
        return "font";
      case "audio":
      case "video":
      case "track":
        return "media";
      case "object":
      case "embed":
        return "object";
      case "":
        return "xmlhttprequest";
      default:
        return "other";
    }
  }

  self.BTNet = { compile, check, resourceType, urlFilterToRegex };
})();
