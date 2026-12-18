# Browser-Thing

A web browser that runs inside a web page. It has tabs, an address bar, bookmarks, history, and support for **Chrome extensions**.

Sites load through [Ultraviolet](https://github.com/titaniumnetwork-dev/Ultraviolet), an open-source web proxy that runs in a service worker. Traffic is tunnelled to a small server over [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) and encrypted end to end by [libcurl.js](https://github.com/MercuryWorkshop/CurlTransport) (or [Epoxy](https://github.com/MercuryWorkshop/EpoxyTransport)). On top of that sits an extension engine that installs real Chrome extensions and gives them a `chrome.*` API.

## Run it

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:8080. Set `PORT` to use another port.

Use a recent Chrome, Edge or Firefox. The proxy needs service workers, and the transport uses `SharedWorker`.

## What's in the browser

- **Tabs**: open, close, drag to reorder, and reopen the last closed tab. Links that open new windows land in new tabs.
- **Address bar**: type a URL or search. It suggests matches from bookmarks and history. The search engine is set in Settings.
- **Bookmarks bar**, plus **History**, **Settings**, **Extensions** and **About** pages (`bt://history`, `bt://settings`, ...).
- **Keyboard shortcuts**: Ctrl+T, Ctrl+W, Ctrl+Shift+T, Ctrl+L, Ctrl+R, Ctrl+D, Ctrl+H, Ctrl+Tab, Ctrl+1…9, and Alt+←/→.
- **Restores your tabs** when you come back, and has a light and a dark theme.
- **Installs as an app** in Chrome and Edge (menu → Install as app, or the install icon in the address bar), so it opens in its own window like a normal program.

## Extensions

Open the puzzle icon, then **Manage extensions**. You can install from:

- a **.zip** or **.crx** file (drag it in, or choose it)
- an **unpacked folder** (like Chrome's "Load unpacked")
- a **Chrome Web Store** link or extension id. The package is downloaded through the proxy.

Three extensions come built in. They're ordinary Chrome extensions in `public/builtin/`, so they double as examples:

| Extension | What it does |
| --- | --- |
| **Ad Shield** | Blocks ~120 ad and tracking servers with `declarativeNetRequest` and hides leftover ad boxes. Can be paused per site. |
| **Dark Mode** | Makes bright sites dark. Can be turned off per site or everywhere. |
| **Custom Scripts** | A small userscript manager: write JavaScript or CSS and choose which sites it runs on. |

### What works

Chrome extensions can't fully run inside a web page, because a real extension hooks into the browser engine itself. Browser-Thing re-creates the parts that can be built in a page:

| Works | Partly works | Doesn't work |
| --- | --- | --- |
| Content scripts and CSS (`run_at`, `all_frames`, match patterns and globs) | `contextMenus` (no menu shows) | `webRequest` (blocking or watching requests) |
| `storage` (local, sync, session, plus `onChanged`) | `windows` (there's one window) | `cookies`, `history`, `bookmarks`, `downloads` |
| `runtime` messaging, ports, `onInstalled` | `commands` (no shortcuts) | `identity`, `proxy`, `debugger`, native messaging |
| `tabs` (query, create, update, sendMessage, executeScript, events) | `notifications` (shown as toasts) | DevTools pages |
| Popups, options pages, side panels | | |
| MV2 background pages and MV3 service workers (`importScripts` included) | | |
| `scripting`, `alarms`, `i18n`, `offscreen`, `webNavigation` events | | |
| `declarativeNetRequest` (static, dynamic and session rules) | | |

So page tweakers, dark modes, translators, reading tools and `declarativeNetRequest`-based blockers have a good chance of working. Password managers, VPNs and anything built on `webRequest` won't. After installing, an extension's card lists each permission it asks for and how well it's supported, and shows any errors it hits.

### How it works

- **Installing** unpacks the extension into IndexedDB. The service worker (`public/sw.js`) serves its files at `extfs/<id>/…`.
- **Content scripts**: Ultraviolet injects a handler script into every proxied page. `server.js` (or the build script) wraps that handler with `public/ext/pre.js` and `public/ext/runtime.js`, which hand each new page to the extension host. The host injects matching scripts and styles at `document_start`, `document_end` or `document_idle`. Extension code goes through Ultraviolet's rewriter, so `location` and similar values show the real site.
- **The host** (`public/ext/host.js`) lives in the top window. It keeps every extension context (content scripts, popups, background pages) connected for messaging, ports, storage and events. `public/ext/api.js` builds the `chrome.*` object each context sees.
- **Background pages and MV3 service workers** run in hidden iframes. `public/ext/worker-env.js` adds what a service worker script expects, such as `importScripts`, `registration` and install/activate events.
- **Network rules** from `declarativeNetRequest` are matched in the service worker (`public/ext/netrules.js`) before a request reaches the proxy.

## Project layout

```
server.js               Express server + Wisp server (WISP_ONLY=1: just Wisp)
scripts/build.js        builds the static site into dist/ for GitHub Pages
render.yaml             Render blueprint for the Wisp server
.github/workflows/      deploys dist/ to GitHub Pages
public/
  index.html            the browser window
  js/app.js             tabs, address bar, toolbar, popups, bookmarks, history
  css/                  styles for the browser and its pages
  pages/                bt:// pages (new tab, extensions, settings, history, ...)
  sw.js                 service worker: proxy + extension files + network rules
  uv-config.js          Ultraviolet settings (works out the site's base path)
  config.js             which Wisp server to use
  ext/                  the extension engine (host, chrome.* API, installer, ...)
  builtin/              the built-in extensions
```

## Hosting it

The browser itself is static files, but the proxy needs a **Wisp server**, a small WebSocket server that opens connections to websites for it. Static hosts like GitHub Pages can't run that, so there are two ways to host Browser-Thing.

### All in one

Run `npm start` on any host that runs Node and allows WebSockets (Render, Railway, Fly.io, a VPS, ...). It serves the browser and the Wisp server together.

### GitHub Pages + a separate Wisp server

1. **Start the Wisp server.** On [Render](https://render.com): New → Blueprint, pick this repository, and it uses `render.yaml` to create a free web service that runs `node server.js` with `WISP_ONLY=1`. Its address is `wss://<your-service>.onrender.com/wisp/`. Any other Node host works the same way.
2. **Turn on Pages.** In the GitHub repository, open Settings → Pages and set Source to **GitHub Actions**.
3. **Tell the build where the server is (optional).** In Settings → Secrets and variables → Actions → Variables, add `WISP_URL` with the address from step 1. If you skip this, the browser asks for the address on first start, and it can be changed any time in `bt://settings` → Proxy.
4. Push, or run the **Deploy to GitHub Pages** workflow by hand. The site appears at `https://<user>.github.io/<repo>/`.

To build the static site yourself: `WISP_URL=wss://… npm run build`, then upload `dist/` anywhere. It works from any folder of a site, not only the root.

Free Render services go to sleep when idle, so the first page after a break can take up to a minute. If the browser can't reach the server at start, it says so and offers to continue anyway.

### Safety

Serve the browser over **HTTPS**, because service workers only run on secure origins (or `localhost`).

The Wisp server refuses to connect to private and loopback addresses, so it can't be used to reach the machine it runs on. `ALLOW_LOCAL=1` turns that off for local testing only. Anyone who knows your Wisp server's address can browse through it, so think about who you share it with.

## Credits and licence

Built on Ultraviolet (GPL-3.0), bare-mux, libcurl.js transport, Epoxy transport (AGPL-3.0), wisp-js and JSZip. Because of those licences, Browser-Thing is licensed under **AGPL-3.0-or-later**.
