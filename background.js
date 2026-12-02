// Full Page Screenshot — background service worker
// Captures the entire scrollable page using the Chrome DevTools Protocol
// (Page.captureScreenshot with captureBeyondViewport), then opens a result
// page where the user picks an export format.

const PROTOCOL_VERSION = "1.3";
const MAX_CAPTURE_DIMENSION = 16384; // Chrome canvas hard limit

// Force a wide desktop layout viewport before capturing so responsive UIs render
// their full layout (e.g. Akamai Cloud Manager hides table columns when its
// content area is narrow) instead of the debugger-shrunk live window. The empty
// right margin this leaves on narrower pages is cropped back off afterwards.
// ponytail: fixed width — bump it if a page still hides content; per-page
// auto-sizing isn't worth it until one needs more than this.
const CAPTURE_VIEWPORT_WIDTH = 2560;
const CAPTURE_VIEWPORT_HEIGHT = 1440;

let capturing = false;

// Promisified chrome.debugger helpers ----------------------------------------

function attach(target) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(target, PROTOCOL_VERSION, () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

function detach(target) {
  return new Promise((resolve) => {
    chrome.debugger.detach(target, () => {
      // Ignore errors on detach (target may already be gone).
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function send(target, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(target, method, params, (result) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(result);
    });
  });
}

// Core capture ---------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function measure(metrics) {
  // cssContentSize is the modern field; fall back to contentSize.
  const content = metrics.cssContentSize || metrics.contentSize;
  return { width: Math.ceil(content.width), height: Math.ceil(content.height) };
}

async function evalIn(target, contextId, expression) {
  const params = { expression, returnByValue: true, awaitPromise: true };
  if (contextId != null) params.contextId = contextId;
  const { result, exceptionDetails } = await send(target, "Runtime.evaluate", params);
  if (exceptionDetails) throw new Error(exceptionDetails.text || "page eval failed");
  return result.value;
}

// Force a frame's real INNER scroll container to flow into the document so its
// off-screen content is laid out, and return the resulting content size. Apps
// like Grafana keep html/body at viewport height and scroll inside a div, so
// getLayoutMetrics/captureBeyondViewport would otherwise clip everything below
// the fold. Run per-frame so nested iframes (e.g. sandboxed Claude artifacts)
// expand too. Reverted by RESTORE_ALL.
//
// Pages that scroll the window/document natively (body/documentElement is the
// scroller) are left ALONE — captureBeyondViewport already handles those, and
// forcing height:auto/overflow:visible on html/body collapses some apps' layout
// down to one viewport (seen on Akamai Cloud Manager). So body/documentElement
// are never treated as the scroller, and when there's no inner scroller this is
// a no-op that touches nothing.
// ponytail: expands only the single tallest inner scroller per frame (+ its
// ancestors); won't help virtualized lists that don't render off-screen rows.
const EXPAND_SCROLLERS = `(() => {
  const de = document.documentElement, body = document.body;
  let best = null, bestH = 0;
  const vh = window.innerHeight, docked = [];
  for (const el of document.querySelectorAll('*')) {
    if (el === de || el === body) continue; // native window scroll — don't touch
    const cs = getComputedStyle(el), oy = cs.overflowY;
    // Bottom-pinned fixed bars (Zendesk's reply footer) would otherwise paint
    // at the live viewport's bottom, mid-image. Collected here, docked below.
    if (cs.position === 'fixed') {
      const r = el.getBoundingClientRect();
      if (r.height && r.top > vh / 2 && r.bottom >= vh - 1) docked.push(el);
    }
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 1 && el.scrollHeight > bestH) {
      bestH = el.scrollHeight; best = el;
    }
  }
  if (!best) return { width: Math.ceil(de.scrollWidth), height: Math.ceil(de.scrollHeight) };
  const mark = new Set([de, body, best]);
  for (let e = best; e && e !== de; e = e.parentElement) mark.add(e);
  for (const el of mark) if (el) {
    el.setAttribute('data-fps-expand', '');
    // Fixed/absolute ancestors don't contribute to their parent's height
    // (Zendesk pins <html>/<body> and nests the ticket pane in absolutes), so
    // the grown content never reaches the scroll height — put them in flow. Relative, not static,
    // so they stay the containing block for their own absolute children; top/left
    // are kept (same spot among absolute siblings), only bottom is cleared.
    const pos = getComputedStyle(el).position;
    if (pos === 'fixed' || pos === 'absolute') {
      el.setAttribute('data-fps-unfix', '');
      // Keep its current width: an absolute pane sized by left+right insets
      // would otherwise go full-width once relative and overhang on the right.
      if (!el.hasAttribute('data-fps-orig-style')) el.setAttribute('data-fps-orig-style', el.getAttribute('style') || '');
      el.style.setProperty('width', el.getBoundingClientRect().width + 'px', 'important');
    }
    // A flex:1 1 0 item in a column flexbox adds nothing to its parent's auto
    // height (Zendesk ticket pane), so size it from its content instead. Column
    // only — on a row flexbox flex-basis is width, which we must not touch.
    const pd = el.parentElement && getComputedStyle(el.parentElement);
    if (pd && pd.display.includes('flex') && pd.flexDirection.startsWith('column')) el.setAttribute('data-fps-colflex', '');
  }
  // Dock those bars at the bottom of their (now grown) containing block.
  for (const el of docked) if (!mark.has(el)) el.setAttribute('data-fps-dock', '');
  let s = document.getElementById('__fps_expand');
  if (!s) { s = document.createElement('style'); s.id = '__fps_expand'; (document.head || de).appendChild(s); }
  s.textContent = '[data-fps-expand]{overflow:visible !important;height:auto !important;max-height:none !important;contain:none !important;content-visibility:visible !important;}[data-fps-unfix]{position:relative !important;bottom:auto !important;}[data-fps-colflex]{flex-basis:auto !important;}[data-fps-dock]{position:absolute !important;top:auto !important;bottom:0 !important;}';
  return { width: Math.ceil(de.scrollWidth), height: Math.ceil(de.scrollHeight) };
})()`;

// Undo everything EXPAND_SCROLLERS did, plus restore any <iframe> host elements
// resized by resizeFrameOwner. Run in every frame.
const RESTORE_ALL = `(() => {
  const s = document.getElementById('__fps_expand'); if (s) s.remove();
  for (const el of document.querySelectorAll('[data-fps-expand]')) el.removeAttribute('data-fps-expand');
  for (const a of ['data-fps-unfix', 'data-fps-colflex', 'data-fps-dock']) for (const el of document.querySelectorAll('[' + a + ']')) el.removeAttribute(a);
  for (const el of document.querySelectorAll('[data-fps-orig-style]')) {
    const o = el.getAttribute('data-fps-orig-style');
    if (o === '') el.removeAttribute('style'); else el.setAttribute('style', o);
    el.removeAttribute('data-fps-orig-style');
  }
  return true;
})()`;

// Grow the <iframe> element that hosts `frameId` to its content's real size so
// the parent's layout (and captureBeyondViewport) includes all of it. Runs in
// the parent frame via the element's remote handle.
async function resizeFrameOwner(target, frameId, size) {
  try {
    const { backendNodeId } = await send(target, "DOM.getFrameOwner", { frameId });
    const { object } = await send(target, "DOM.resolveNode", { backendNodeId });
    await send(target, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      arguments: [{ value: size.width }, { value: size.height }],
      functionDeclaration: `function (w, h) {
        this.setAttribute('data-fps-orig-style', this.getAttribute('style') || '');
        this.style.setProperty('width', w + 'px', 'important');
        this.style.setProperty('height', h + 'px', 'important');
        this.style.setProperty('max-height', 'none', 'important');
      }`,
    });
  } catch (_) {}
}

// Post-order walk of the same-process frame tree: expand each frame's scrollers
// innermost-first, resizing every child iframe's host element before its parent
// is measured. Cross-process (OOPIF) frames have no context here — their host
// <iframe> element is grown by ENLARGE_CONTENT_IFRAMES instead.
async function expandFrameTree(target, frameCtx, node, isRoot) {
  for (const child of node.childFrames || []) {
    await expandFrameTree(target, frameCtx, child, false);
  }
  const frameId = node.frame.id;
  const ctx = frameCtx.get(frameId);
  if (ctx == null) return; // no in-process context (OOPIF or scriptless iframe)
  let size = null;
  try {
    size = await evalIn(target, ctx, EXPAND_SCROLLERS);
  } catch (_) {}
  if (!isRoot && size) await resizeFrameOwner(target, frameId, size);
}

// A *cross-origin* iframe (e.g. a sandboxed Claude artifact) runs out-of-process:
// its content is invisible to us AND chrome.debugger forbids the Target domain,
// so we can't attach into it, and captureBeyondViewport only paints its live
// viewport. But the <iframe> *element* lives in a frame we can script. Grow every
// dominant cross-origin iframe to the max capture height: that makes the TOP
// document scrollable through the whole thing, so captureByScrolling can page
// through it and stitch. Same-origin iframes (Google Docs' editor) are left
// alone — captureBeyondViewport already composites those. Also neutralise
// fixed/sticky elements so they don't repeat in every stitched tile.
// ponytail: "dominant" = ≥50% width, ≥40% height of its viewport, to skip
// ad/embed iframes. Widen if a real case slips past.
const ENLARGE_CONTENT_IFRAMES = `(() => {
  const vw = window.innerWidth, vh = window.innerHeight, MAX = ${MAX_CAPTURE_DIMENSION};
  const save = (el) => { if (!el.hasAttribute('data-fps-orig-style')) el.setAttribute('data-fps-orig-style', el.getAttribute('style') || ''); };
  let n = 0;
  for (const f of document.querySelectorAll('iframe')) {
    let crossOrigin = false;
    try { crossOrigin = !f.contentDocument; } catch (e) { crossOrigin = true; }
    const r = f.getBoundingClientRect();
    if (crossOrigin && r.width >= vw * 0.5 && r.height >= vh * 0.4) {
      save(f);
      f.style.setProperty('height', MAX + 'px', 'important');
      f.style.setProperty('max-height', 'none', 'important');
      n++;
    }
  }
  if (n) for (const el of document.querySelectorAll('*')) {
    const p = getComputedStyle(el).position;
    if (p === 'fixed' || p === 'sticky') { save(el); el.style.setProperty('position', 'static', 'important'); }
  }
  return n;
})()`;

async function blobToDataUrl(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
  }
  return "data:image/png;base64," + btoa(bin);
}

// True if every pixel matches the top-left one — i.e. a uniform (blank) tile,
// meaning we've scrolled past the end of the content.
function isBlankTile(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h).data;
  const r = d[0], g = d[1], b = d[2], tol = 6;
  for (let i = 4; i < d.length; i += 4) {
    if (Math.abs(d[i] - r) > tol || Math.abs(d[i + 1] - g) > tol || Math.abs(d[i + 2] - b) > tol) return false;
  }
  return true;
}

// Page through a (now top-level-scrollable) document one viewport at a time,
// letting each region paint — the only way to get full content out of an
// out-of-process iframe. Offsets come from window.scrollY (read back, exact), so
// tiles stitch without overlap detection. Stops at the first blank tail tile.
async function captureByScrolling(target, ctx, width, viewportH, maxH) {
  const outH = Math.min(maxH, MAX_CAPTURE_DIMENSION);
  const canvas = new OffscreenCanvas(width, outH);
  const g = canvas.getContext("2d");
  let outY = 0;
  for (let y = 0; y < maxH && outY < outH; y += viewportH) {
    const actualY = await evalIn(target, ctx, `(window.scrollTo(0, ${y}), Math.round(window.scrollY))`);
    await sleep(180); // let the out-of-process content paint at this position
    const tileH = Math.min(viewportH, outH - outY);
    const { data } = await send(target, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: actualY, width, height: tileH, scale: 1 },
    });
    const bmp = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob());
    const tile = new OffscreenCanvas(width, tileH);
    const tctx = tile.getContext("2d");
    tctx.drawImage(bmp, 0, 0);
    if (outY > 0 && isBlankTile(tctx, width, tileH)) break; // past the content
    g.drawImage(bmp, 0, outY);
    outY += tileH;
    if (actualY + viewportH >= maxH) break; // hit the bottom of the document
  }
  const cropped = new OffscreenCanvas(width, outY);
  cropped.getContext("2d").drawImage(canvas, 0, 0);
  const dataUrl = await blobToDataUrl(await cropped.convertToBlob({ type: "image/png" }));
  return trimBlankBottom(dataUrl, width, outY);
}

// Crop trailing blank rows (content ends part-way down the final tile). Scans
// bottom-up against the very bottom row's colour, so mid-content blank margins
// that share that colour don't fool it the way a binary search would.
async function trimBlankBottom(dataUrl, width, height) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, width, height).data;
  const row = (y) => y * width * 4;
  const bg = px.subarray(row(height - 1), row(height - 1) + 4);
  const tol = 6;
  // A row is real content only if it has more than a few off-background pixels,
  // so a stray text caret / scrollbar fleck in the empty canvas doesn't stop us.
  const minPixels = Math.max(6, Math.floor(width * 0.004));
  let bottom = height;
  for (let y = height - 1; y >= 0; y--) {
    const o = row(y);
    let diff = 0;
    for (let x = 0; x < width; x++) {
      const i = o + x * 4;
      if (
        Math.abs(px[i] - bg[0]) > tol ||
        Math.abs(px[i + 1] - bg[1]) > tol ||
        Math.abs(px[i + 2] - bg[2]) > tol
      ) {
        if (++diff > minPixels) {
          bottom = Math.min(height, y + 24); // small breathing room below content
          break;
        }
      }
    }
    if (bottom < height) break;
  }
  if (bottom >= height) return { dataUrl, width, height };
  const out = new OffscreenCanvas(width, bottom);
  out.getContext("2d").drawImage(canvas, 0, 0);
  return {
    dataUrl: await blobToDataUrl(await out.convertToBlob({ type: "image/png" })),
    width,
    height: bottom,
  };
}

// Crop the blank right margin the forced wide viewport leaves on pages narrower
// than CAPTURE_VIEWPORT_WIDTH. Scans right-to-left against the top-right corner
// pixel (which sits in that margin), mirroring trimBlankBottom's approach.
async function trimBlankRight(dataUrl, width, height) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, width, height).data;
  const at = (x, y) => (y * width + x) * 4;
  const tr = at(width - 1, 0); // top-right pixel sits in the margin we're trimming
  const bg = [px[tr], px[tr + 1], px[tr + 2]];
  const tol = 6;
  const minPixels = Math.max(6, Math.floor(height * 0.004));
  let right = width;
  for (let x = width - 1; x >= 0; x--) {
    let diff = 0;
    for (let y = 0; y < height; y++) {
      const i = at(x, y);
      if (
        Math.abs(px[i] - bg[0]) > tol ||
        Math.abs(px[i + 1] - bg[1]) > tol ||
        Math.abs(px[i + 2] - bg[2]) > tol
      ) {
        if (++diff > minPixels) { right = Math.min(width, x + 24); break; }
      }
    }
    if (right < width) break;
  }
  if (right >= width) return { dataUrl, width, height };
  const out = new OffscreenCanvas(right, height);
  out.getContext("2d").drawImage(canvas, 0, 0);
  return {
    dataUrl: await blobToDataUrl(await out.convertToBlob({ type: "image/png" })),
    width: right,
    height,
  };
}

// chrome.debugger.attach refuses a tab that contains another extension's frame
// ("Cannot access a chrome-extension:// URL of different extension") — e.g. an
// iframe some other extension injected into Zendesk. Pull those iframes out of
// the page (shadow roots included, via chrome.dom for closed ones) for the
// capture and put them back afterwards. Runs in our isolated world, whose
// globals persist between calls, so the removed nodes are kept there.
// ponytail: top frame only; extend to allFrames if one turns up in a subframe.
function stashForeignExtensionFrames(tabId, restore) {
  return chrome.scripting.executeScript({
    target: { tabId },
    args: [restore, chrome.runtime.id],
    func: (restore, ownId) => {
      if (restore) {
        for (const { el, parent, next } of globalThis.__fpsStash || []) {
          if (parent.isConnected) parent.insertBefore(el, next && next.parentNode === parent ? next : null);
        }
        globalThis.__fpsStash = [];
        return;
      }
      const found = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.tagName === 'IFRAME' || el.tagName === 'FRAME' || el.tagName === 'EMBED' || el.tagName === 'OBJECT') {
            const src = el.src || el.data || '';
            if (src.startsWith('chrome-extension://') && !src.startsWith('chrome-extension://' + ownId)) found.push(el);
          }
          let sr = el.shadowRoot;
          // openOrClosedShadowRoot throws on non-HTML elements (SVG icons).
          if (!sr && el instanceof HTMLElement && chrome.dom) try { sr = chrome.dom.openOrClosedShadowRoot(el); } catch (_) {}
          if (sr) walk(sr);
        }
      };
      walk(document);
      globalThis.__fpsStash = found.map((el) => ({ el, parent: el.parentNode, next: el.nextSibling }));
      for (const el of found) el.remove();
    },
  }).catch(() => {}); // no script access (e.g. restricted page) — just try attaching
}

async function captureFullPage(tab) {
  const target = { tabId: tab.id };

  // Map each frame to its main-world execution context as the debugger reports
  // them, so we can evaluate inside same-process cross-origin/sandboxed iframes.
  const frameCtx = new Map();
  const onEvent = (source, method, params) => {
    if (source.tabId !== target.tabId) return;
    if (method === "Runtime.executionContextCreated") {
      const c = params.context;
      const fid = c.auxData && c.auxData.frameId;
      if (fid && c.auxData.isDefault !== false) frameCtx.set(fid, c.id);
    }
  };
  chrome.debugger.onEvent.addListener(onEvent);

  let emulated = false;
  await stashForeignExtensionFrames(tab.id, false);
  try {
    await attach(target);
  } catch (e) {
    await stashForeignExtensionFrames(tab.id, true);
    throw e;
  }
  try {
    await send(target, "Page.enable");
    await send(target, "DOM.enable");
    await send(target, "Runtime.enable"); // replays existing contexts to onEvent
    await sleep(50); // let context events land

    // Widen the layout viewport so responsive UIs render their full desktop
    // layout (never narrower than the real window). Cleared in the finally.
    try {
      const live = await evalIn(target, null, "({ w: window.innerWidth, h: window.innerHeight })");
      await send(target, "Emulation.setDeviceMetricsOverride", {
        width: Math.max(CAPTURE_VIEWPORT_WIDTH, live.w || 0),
        height: Math.max(CAPTURE_VIEWPORT_HEIGHT, live.h || 0),
        deviceScaleFactor: 1,
        mobile: false,
      });
      emulated = true;
      await sleep(500); // let the responsive relayout / reflow settle
    } catch (_) {}

    const { frameTree } = await send(target, "Page.getFrameTree");
    await expandFrameTree(target, frameCtx, frameTree, true);

    // Grow any out-of-process content iframe (e.g. a Claude artifact) to full
    // height so its content lays out and captureBeyondViewport can composite it.
    let enlarged = 0;
    for (const ctx of frameCtx.values()) {
      try {
        enlarged += await evalIn(target, ctx, ENLARGE_CONTENT_IFRAMES);
      } catch (_) {}
    }

    // Let all the reflows / lazy-loaded content settle before measuring.
    await sleep(enlarged ? 700 : 400);

    const size = measure(await send(target, "Page.getLayoutMetrics"));
    const topCtx = frameCtx.get(frameTree.frame.id);

    // getLayoutMetrics can under-report the scrollable height on pages that
    // scroll the window via <body> (seen on Akamai Cloud Manager: metrics said
    // one viewport, documentElement.scrollHeight was the real content). Use the
    // document's own scroll size as a floor.
    let docSize = { width: 0, height: 0 };
    if (topCtx != null) {
      try {
        docSize = await evalIn(target, topCtx,
          "({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })");
      } catch (_) {}
    }
    const width = Math.min(Math.max(size.width, docSize.width), MAX_CAPTURE_DIMENSION);
    const height = Math.min(Math.max(size.height, docSize.height), MAX_CAPTURE_DIMENSION);

    let shot;
    if (enlarged) {
      // A cross-origin iframe won't paint beyond its live viewport, so page
      // through the (now top-scrollable) document and stitch the tiles.
      const viewportH = await evalIn(target, topCtx, "window.innerHeight");
      shot = await captureByScrolling(target, topCtx, width, viewportH, height);
    } else {
      const { data } = await send(target, "Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 },
      });
      // Some apps (Google Docs) report a scroll area far taller than the actual
      // content — an empty canvas below the last page. Crop that trailing slack.
      shot = await trimBlankBottom("data:image/png;base64," + data, width, height);
    }

    // Drop the blank right margin left by the forced-wide viewport.
    shot = await trimBlankRight(shot.dataUrl, shot.width, shot.height);

    shot.clipped = shot.height >= MAX_CAPTURE_DIMENSION;
    return shot;
  } finally {
    for (const ctx of frameCtx.values()) {
      try {
        await evalIn(target, ctx, RESTORE_ALL);
      } catch (_) {}
    }
    if (emulated) {
      try {
        await send(target, "Emulation.clearDeviceMetricsOverride");
      } catch (_) {}
    }
    await detach(target);
    chrome.debugger.onEvent.removeListener(onEvent);
    await stashForeignExtensionFrames(tab.id, true);
  }
}

// Orchestration --------------------------------------------------------------

async function run(tab) {
  if (capturing) return;
  if (!tab || !tab.id) return;

  // Pages we cannot attach the debugger to.
  const url = tab.url || "";
  if (/^(chrome|edge|brave|about|chrome-extension|devtools|view-source|file|blob|data):/.test(url)) {
    await flashBadge("no", "#c0392b");
    return;
  }

  capturing = true;
  try {
    await flashBadge("...", "#2d7ef7");
    const shot = await captureFullPage(tab);

    await chrome.storage.local.set({
      lastShot: {
        dataUrl: shot.dataUrl,
        width: shot.width,
        height: shot.height,
        clipped: shot.clipped,
        title: tab.title || "screenshot",
        url: url,
        ts: Date.now(),
      },
    });

    await chrome.tabs.create({ url: chrome.runtime.getURL("result.html") });
    // Clear badge immediately — we're still in the active service worker context.
    chrome.action.setBadgeText({ text: "" });
  } catch (err) {
    console.error("Capture failed:", err);
    await flashBadge("err", "#c0392b");
  } finally {
    capturing = false;
  }
}

// Small toolbar badge feedback -----------------------------------------------

async function flashBadge(text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
  } catch (_) {}
}

// Triggers -------------------------------------------------------------------

chrome.action.onClicked.addListener((tab) => run(tab));

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "capture-full-page") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  run(tab);
});
