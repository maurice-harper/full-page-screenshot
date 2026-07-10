// Full Page Screenshot — background service worker
// Captures the entire scrollable page using the Chrome DevTools Protocol
// (Page.captureScreenshot with captureBeyondViewport), then opens a result
// page where the user picks an export format.

const PROTOCOL_VERSION = "1.3";
const MAX_CAPTURE_DIMENSION = 16384; // Chrome canvas hard limit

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
  const params = { expression, returnByValue: true };
  if (contextId != null) params.contextId = contextId;
  const { result, exceptionDetails } = await send(target, "Runtime.evaluate", params);
  if (exceptionDetails) throw new Error(exceptionDetails.text || "page eval failed");
  return result.value;
}

// Force a frame's real scroll container to flow into the document so its
// off-screen content is laid out, and return the resulting content size. Apps
// like Grafana keep html/body at viewport height and scroll inside a div, so
// getLayoutMetrics/captureBeyondViewport would otherwise clip everything below
// the fold. Run per-frame so nested iframes (e.g. sandboxed Claude artifacts)
// expand too. Reverted by RESTORE_ALL.
// ponytail: expands only the single tallest scroller per frame (+ its ancestors);
// won't help virtualized lists that don't render off-screen rows.
const EXPAND_SCROLLERS = `(() => {
  const mark = new Set([document.documentElement, document.body]);
  let best = null, bestH = 0;
  for (const el of document.querySelectorAll('*')) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1 && el.scrollHeight > bestH) {
      bestH = el.scrollHeight; best = el;
    }
  }
  if (best) for (let e = best; e && e !== document.documentElement; e = e.parentElement) mark.add(e);
  for (const el of mark) if (el) el.setAttribute('data-fps-expand', '');
  let s = document.getElementById('__fps_expand');
  if (!s) { s = document.createElement('style'); s.id = '__fps_expand'; (document.head || document.documentElement).appendChild(s); }
  s.textContent = '[data-fps-expand]{overflow:visible !important;height:auto !important;max-height:none !important;}';
  const de = document.documentElement;
  return { width: Math.ceil(de.scrollWidth), height: Math.ceil(de.scrollHeight) };
})()`;

// Undo everything EXPAND_SCROLLERS did, plus restore any <iframe> host elements
// resized by resizeFrameOwner. Run in every frame.
const RESTORE_ALL = `(() => {
  const s = document.getElementById('__fps_expand'); if (s) s.remove();
  for (const el of document.querySelectorAll('[data-fps-expand]')) el.removeAttribute('data-fps-expand');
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

  await attach(target);
  try {
    await send(target, "Page.enable");
    await send(target, "DOM.enable");
    await send(target, "Runtime.enable"); // replays existing contexts to onEvent
    await sleep(50); // let context events land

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
    const width = Math.min(size.width, MAX_CAPTURE_DIMENSION);
    const height = Math.min(size.height, MAX_CAPTURE_DIMENSION);

    let shot;
    if (enlarged) {
      // A cross-origin iframe won't paint beyond its live viewport, so page
      // through the (now top-scrollable) document and stitch the tiles.
      const topCtx = frameCtx.get(frameTree.frame.id);
      const viewportH = await evalIn(target, topCtx, "window.innerHeight");
      shot = await captureByScrolling(target, topCtx, width, viewportH, size.height);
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

    shot.clipped = shot.height >= MAX_CAPTURE_DIMENSION;
    return shot;
  } finally {
    for (const ctx of frameCtx.values()) {
      try {
        await evalIn(target, ctx, RESTORE_ALL);
      } catch (_) {}
    }
    await detach(target);
    chrome.debugger.onEvent.removeListener(onEvent);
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
