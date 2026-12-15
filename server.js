// Browser-Thing server
// - serves the browser UI from ./public
// - serves the open-source proxy pieces (Ultraviolet, bare-mux, transports) from node_modules
// - runs a Wisp server on /wisp/ that the in-browser proxy tunnels traffic through
//
// WISP_ONLY=1 runs just the Wisp server, for when the UI is hosted elsewhere
// (GitHub Pages). See README.md.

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

const WISP_ONLY = process.env.WISP_ONLY === "1";

const app = express();
app.disable("x-powered-by");

if (WISP_ONLY) {
  app.get("/", (_req, res) => res.type("text/plain").send("Browser-Thing Wisp server. Point the browser at wss://<this host>/wisp/\n"));
} else {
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
}

app.use((_req, res) => res.status(404).type("text/plain").send("Not found"));

const server = createServer(app);
server.on("upgrade", (req, socket, head) => {
  if (req.url.endsWith("/wisp/")) wisp.routeRequest(req, socket, head);
  else socket.end();
});

server.listen(PORT, HOST, () => {
  if (WISP_ONLY) console.log(`Browser-Thing Wisp server on ws://localhost:${PORT}/wisp/`);
  else console.log(`Browser-Thing running at http://localhost:${PORT}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
