// Browser-Thing server
// - serves the browser UI from ./public
// - serves the open-source proxy pieces (Ultraviolet, bare-mux, transports) from node_modules
// - runs a Wisp server on /wisp/ that the in-browser proxy tunnels traffic through
// - offers /api/webstore/:id to download an extension's .crx from the Chrome Web Store

import express from "express";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import { uvPath } from "@titaniumnetwork-dev/ultraviolet";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";

const __dirname = dirname(fileURLToPath(import.meta.url));
const nm = (p) => join(__dirname, "node_modules", p);

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "0.0.0.0";

// Wisp settings. Private/loopback addresses are blocked so the proxy can't be
// used to poke at the machine it runs on. ALLOW_LOCAL=1 lifts that (for testing).
logging.set_level(process.env.WISP_DEBUG ? logging.DEBUG : logging.WARN);
wisp.options.allow_private_ips = process.env.ALLOW_LOCAL === "1";
wisp.options.allow_loopback_ips = process.env.ALLOW_LOCAL === "1";
wisp.options.allow_udp_streams = false;

const app = express();
app.disable("x-powered-by");

// The proxied page's UV handler, with our extension runtime glued around it.
// Order matters: ext/pre.js grabs untouched browser APIs before UV hooks them,
// then UV's handler runs, then ext/runtime.js injects content scripts.
let handlerCache = null;
app.get("/uv/uv.handler.js", async (_req, res) => {
  if (!handlerCache || process.env.NODE_ENV !== "production") {
    const [pre, handler, runtime] = await Promise.all([
      readFile(join(__dirname, "public/ext/pre.js"), "utf8"),
      readFile(join(uvPath, "uv.handler.js"), "utf8"),
      readFile(join(__dirname, "public/ext/runtime.js"), "utf8"),
    ]);
    handlerCache = `${pre}\n;\n${handler}\n;\n${runtime}`;
  }
  res.type("application/javascript").send(handlerCache);
});

app.use("/uv/", express.static(uvPath, { index: false }));
app.use("/baremux/", express.static(baremuxPath));
app.use("/epoxy/", express.static(nm("@mercuryworkshop/epoxy-transport/dist")));
app.use("/libcurl/", express.static(nm("@mercuryworkshop/libcurl-transport/dist")));
app.use("/vendor/jszip/", express.static(nm("jszip/dist")));
app.use(express.static(join(__dirname, "public"), { extensions: ["html"] }));

// Download an extension package from the Chrome Web Store by its 32-letter id.
app.get("/api/webstore/:id", async (req, res) => {
  const id = String(req.params.id || "").toLowerCase();
  if (!/^[a-p]{32}$/.test(id)) return res.status(400).json({ error: "That isn't a valid extension id." });
  const url =
    "https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx2,crx3" +
    `&prodversion=131.0.0.0&x=id%3D${id}%26installsource%3Dondemand%26uc`;
  try {
    const r = await fetch(url, { redirect: "follow" });
    if (!r.ok) return res.status(502).json({ error: `Web Store answered ${r.status}.` });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 16) return res.status(404).json({ error: "No package found for that id." });
    res.type("application/x-chrome-extension").send(buf);
  } catch (e) {
    res.status(502).json({ error: `Couldn't reach the Web Store: ${e.message}` });
  }
});

// Unknown paths fall back to the browser shell.
app.use((_req, res) => res.status(404).sendFile(join(__dirname, "public/index.html")));

const server = createServer(app);
server.on("upgrade", (req, socket, head) => {
  if (req.url.endsWith("/wisp/")) wisp.routeRequest(req, socket, head);
  else socket.end();
});

server.listen(PORT, HOST, () => {
  console.log(`Browser-Thing running at http://localhost:${PORT}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
