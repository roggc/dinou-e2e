/**
 * Dinou Dev Build Error Overlay (Shadow DOM, zero external dependencies).
 * Shared by Esbuild, Rollup (inlined into /__hmr_client__.js) and Webpack clients.
 */

const DINOU_OVERLAY_TAG_ID = "dinou-dev-build-error-overlay";

function escapeOverlayHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderCodeFrameHtml(frame) {
  if (!frame) return "";
  const lines = String(frame).replace(/\r\n/g, "\n").split("\n");
  const isSwcCaret = (l) => /^\s*[:·]\s*[\^~─┬╰]/.test(l);
  return lines
    .map((line, idx) => {
      const nextLine = lines[idx + 1] || "";
      const isHighlight =
        /^\s*>/.test(line) || (/^\s*\d+\s*[|│]/.test(line) && isSwcCaret(nextLine));
      const isCaret = /^\s*\|\s*[\^~]/.test(line) || isSwcCaret(line);
      const cls = isHighlight
        ? "dinou-frame-line dinou-frame-line-err"
        : isCaret
          ? "dinou-frame-line dinou-frame-line-caret"
          : "dinou-frame-line";
      return `<div class="${cls}">${escapeOverlayHtml(line) || " "}</div>`;
    })
    .join("");
}

let dinouOverlayKeyHandler = null;
let dinouOverlayHadActiveError = false;
let dinouOverlayErrors = [];
let dinouOverlayActiveIndex = 0;
let dinouHydrationWaitTimer = null;
const dinouLoggedErrorKeys = new Set();

function cancelDinouHydrationWait() {
  if (dinouHydrationWaitTimer !== null) {
    clearInterval(dinouHydrationWaitTimer);
    dinouHydrationWaitTimer = null;
  }
}

function getOverlayErrorConsoleKey(err) {
  return `${err?.file || ""}:${err?.line || 0}:${err?.column || 0}:${err?.message || ""}`;
}

function detachDinouOverlayKeyHandler() {
  if (dinouOverlayKeyHandler && typeof window !== "undefined") {
    window.removeEventListener("keydown", dinouOverlayKeyHandler, true);
    dinouOverlayKeyHandler = null;
  }
}

function dismissDinouOverlayElement() {
  if (typeof document === "undefined") return;
  const el = document.getElementById(DINOU_OVERLAY_TAG_ID);
  if (el) el.remove();
  detachDinouOverlayKeyHandler();
}

function renderDinouMinimizedBadge() {
  if (typeof document === "undefined" || dinouOverlayErrors.length === 0) return;
  detachDinouOverlayKeyHandler();

  const total = dinouOverlayErrors.length;
  const label = total === 1 ? "1 Build Error" : `${total} Build Errors`;

  let host = document.getElementById(DINOU_OVERLAY_TAG_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = DINOU_OVERLAY_TAG_ID;
    (document.body || document.documentElement).appendChild(host);
  }
  host.style.cssText =
    "position:fixed;left:16px;bottom:16px;z-index:2147483647;display:block;pointer-events:auto;";

  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      * { box-sizing: border-box; }
      .reopen-pill {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        background: #e11d48;
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.22);
        border-radius: 9999px;
        padding: 8px 14px;
        font-size: 12.5px;
        font-weight: 650;
        letter-spacing: 0.01em;
        cursor: pointer;
        box-shadow: 0 10px 28px -4px rgba(225, 29, 72, 0.55), 0 4px 10px rgba(0, 0, 0, 0.35);
        transition: transform 140ms ease, background 140ms ease, box-shadow 140ms ease;
        animation: dinouPillIn 160ms ease-out;
      }
      .reopen-pill:hover {
        background: #be123c;
        transform: translateY(-1px);
        box-shadow: 0 14px 32px -4px rgba(225, 29, 72, 0.65), 0 6px 14px rgba(0, 0, 0, 0.4);
      }
      .reopen-pill:active {
        transform: translateY(0);
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 9999px;
        background: #ffe4e6;
        box-shadow: 0 0 0 3px rgba(255, 228, 230, 0.28);
        flex-shrink: 0;
      }
      @keyframes dinouPillIn {
        from { opacity: 0; transform: translateY(6px) scale(0.96); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
    </style>
    <button
      type="button"
      class="reopen-pill"
      id="dinou-reopen-btn"
      title="Show Dinou Build Error Overlay"
      aria-label="Show ${escapeOverlayHtml(label)}"
    >
      <span class="dot" aria-hidden="true"></span>
      <span>${escapeOverlayHtml(label)}</span>
    </button>
  `;

  const reopenBtn = shadow.getElementById("dinou-reopen-btn");
  if (reopenBtn) {
    reopenBtn.addEventListener("click", () => {
      renderDinouOverlayAt(dinouOverlayActiveIndex);
    });
  }
}

function renderDinouOverlayAt(index) {
  if (typeof document === "undefined" || dinouOverlayErrors.length === 0) return;

  const total = dinouOverlayErrors.length;
  dinouOverlayActiveIndex = ((index % total) + total) % total;
  const error = dinouOverlayErrors[dinouOverlayActiveIndex];

  const title = error.title || "Dinou Build Error";
  const source = error.source || "Compiler";
  const message = error.message || "Compilation failed.";
  const file = error.file || "";
  const locationSuffix =
    file && error.line
      ? `:${error.line}${error.column ? `:${error.column}` : ""}`
      : "";
  const fullLocation = file ? `${file}${locationSuffix}` : "";
  const frame = error.frame || "";
  const stack = !frame && error.stack ? error.stack : "";
  const hasMultiple = total > 1;

  let host = document.getElementById(DINOU_OVERLAY_TAG_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = DINOU_OVERLAY_TAG_ID;
    (document.body || document.documentElement).appendChild(host);
  }
  host.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;display:block;pointer-events:auto;";

  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });

  const copyPayload = [
    `${title} (${source})${hasMultiple ? ` [${dinouOverlayActiveIndex + 1}/${total}]` : ""}`,
    fullLocation ? `File: ${fullLocation}` : "",
    message,
    frame || stack,
  ]
    .filter(Boolean)
    .join("\n\n");

  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      * { box-sizing: border-box; }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(9, 13, 24, 0.80);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        display: flex;
        align-items: flex-start;
        justify-content: center;
        padding: 40px 20px;
        overflow-y: auto;
        animation: dinouFadeIn 140ms ease-out;
      }
      @keyframes dinouFadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      .card {
        width: 100%;
        max-width: 880px;
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid rgba(244, 63, 94, 0.38);
        border-radius: 14px;
        box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.65);
        overflow: hidden;
      }
      .accent {
        height: 4px;
        background: linear-gradient(90deg, #e11d48, #fb7185, #f43f5e);
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        padding: 16px 20px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        background: rgba(225, 29, 72, 0.08);
      }
      .badges {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        min-width: 0;
      }
      .badge-primary {
        background: #e11d48;
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.03em;
        text-transform: uppercase;
        padding: 3px 9px;
        border-radius: 9999px;
      }
      .badge-source {
        background: rgba(148, 163, 184, 0.14);
        color: #cbd5e1;
        border: 1px solid rgba(148, 163, 184, 0.22);
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 6px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      }
      .pager {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        background: rgba(15, 23, 42, 0.78);
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 8px;
        padding: 2px;
      }
      .pager-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: #e2e8f0;
        font-size: 13px;
        line-height: 1;
        padding: 4px 8px;
        border-radius: 6px;
        cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }
      .pager-btn:hover {
        background: rgba(51, 65, 85, 0.95);
        color: #ffffff;
      }
      .pager-count {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11.5px;
        font-weight: 600;
        color: #cbd5e1;
        padding: 0 6px;
        user-select: none;
      }
      .header-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      .btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(30, 41, 59, 0.85);
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 500;
        padding: 5px 10px;
        border-radius: 7px;
        cursor: pointer;
        transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
      }
      .btn:hover {
        background: rgba(51, 65, 85, 0.95);
        border-color: rgba(148, 163, 184, 0.45);
        color: #ffffff;
      }
      .body {
        padding: 20px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .location {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12.5px;
        color: #fda4af;
        background: rgba(244, 63, 94, 0.12);
        border: 1px solid rgba(244, 63, 94, 0.25);
        padding: 6px 10px;
        border-radius: 8px;
        word-break: break-all;
        width: fit-content;
        max-width: 100%;
      }
      .message {
        margin: 0;
        font-size: 16px;
        line-height: 1.45;
        font-weight: 650;
        color: #ffffff;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .frame {
        margin: 0;
        background: #020617;
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 10px;
        padding: 14px 0;
        overflow-x: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12.5px;
        line-height: 1.6;
        color: #cbd5e1;
      }
      .dinou-frame-line {
        padding: 0 16px;
        white-space: pre;
      }
      .dinou-frame-line-err {
        background: rgba(225, 29, 72, 0.22);
        color: #fff1f2;
        border-left: 3px solid #f43f5e;
        padding-left: 13px;
        font-weight: 600;
      }
      .dinou-frame-line-caret {
        color: #fb7185;
        font-weight: 700;
      }
      .stack {
        margin: 0;
        background: #020617;
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 10px;
        padding: 14px 16px;
        overflow-x: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12px;
        line-height: 1.55;
        color: #cbd5e1;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        padding: 12px 20px;
        border-top: 1px solid rgba(148, 163, 184, 0.12);
        background: rgba(15, 23, 42, 0.6);
        font-size: 12px;
        color: #94a3b8;
      }
      kbd {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        padding: 1px 5px;
        border-radius: 4px;
        border: 1px solid rgba(148, 163, 184, 0.3);
        background: rgba(30, 41, 59, 0.9);
        color: #e2e8f0;
      }
    </style>
    <div class="backdrop" part="backdrop">
      <div class="card" role="alertdialog" aria-modal="true" aria-label="${escapeOverlayHtml(title)}">
        <div class="accent"></div>
        <div class="header">
          <div class="badges">
            <span class="badge-primary">${escapeOverlayHtml(title)}</span>
            <span class="badge-source">${escapeOverlayHtml(source)}</span>
            ${
              hasMultiple
                ? `<div class="pager" aria-label="Error pagination">
              <button type="button" class="pager-btn" id="dinou-prev-btn" title="Previous error (←)" aria-label="Previous error">&larr;</button>
              <span class="pager-count" id="dinou-pager-count">${dinouOverlayActiveIndex + 1} / ${total}</span>
              <button type="button" class="pager-btn" id="dinou-next-btn" title="Next error (→)" aria-label="Next error">&rarr;</button>
            </div>`
                : ""
            }
          </div>
          <div class="header-actions">
            <button type="button" class="btn" id="dinou-copy-btn">Copy</button>
            <button type="button" class="btn" id="dinou-close-btn" title="Dismiss (Esc)">&times; Dismiss</button>
          </div>
        </div>
        <div class="body">
          ${fullLocation ? `<div class="location">${escapeOverlayHtml(fullLocation)}</div>` : ""}
          <p class="message">${escapeOverlayHtml(message)}</p>
          ${frame ? `<pre class="frame">${renderCodeFrameHtml(frame)}</pre>` : ""}
          ${stack ? `<pre class="stack">${escapeOverlayHtml(stack)}</pre>` : ""}
        </div>
        <div class="footer">
          <span>Fix the error${hasMultiple ? "s" : ""} and save — this overlay will close automatically.</span>
          <span>${hasMultiple ? `Use <kbd>&larr;</kbd> <kbd>&rarr;</kbd> to switch &middot; ` : ""}<kbd>Esc</kbd> to dismiss</span>
        </div>
      </div>
    </div>
  `;

  const prevBtn = shadow.getElementById("dinou-prev-btn");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      renderDinouOverlayAt(dinouOverlayActiveIndex - 1);
    });
  }

  const nextBtn = shadow.getElementById("dinou-next-btn");
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      renderDinouOverlayAt(dinouOverlayActiveIndex + 1);
    });
  }

  const closeBtn = shadow.getElementById("dinou-close-btn");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      renderDinouMinimizedBadge();
    });
  }

  const copyBtn = shadow.getElementById("dinou-copy-btn");
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(copyPayload);
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1500);
      } catch (e) {}
    });
  }

  detachDinouOverlayKeyHandler();
  dinouOverlayKeyHandler = (evt) => {
    if (!document.getElementById(DINOU_OVERLAY_TAG_ID)) {
      detachDinouOverlayKeyHandler();
      return;
    }
    if (evt.key === "Escape") {
      renderDinouMinimizedBadge();
    } else if (evt.key === "ArrowLeft" && dinouOverlayErrors.length > 1) {
      evt.preventDefault();
      renderDinouOverlayAt(dinouOverlayActiveIndex - 1);
    } else if (evt.key === "ArrowRight" && dinouOverlayErrors.length > 1) {
      evt.preventDefault();
      renderDinouOverlayAt(dinouOverlayActiveIndex + 1);
    }
  };
  window.addEventListener("keydown", dinouOverlayKeyHandler, true);
}

export function clearDinouBuildErrorOverlay() {
  if (typeof document === "undefined") return;
  cancelDinouHydrationWait();
  dismissDinouOverlayElement();
  dinouOverlayErrors = [];
  dinouOverlayActiveIndex = 0;
  dinouLoggedErrorKeys.clear();
  if (dinouOverlayHadActiveError) {
    dinouOverlayHadActiveError = false;
    console.info("[Dinou Dev] Build error resolved.");
  }
}

export function showDinouBuildErrorOverlay(errorOrErrors) {
  if (typeof document === "undefined" || !errorOrErrors) return;
  const list = Array.isArray(errorOrErrors)
    ? errorOrErrors.filter(Boolean)
    : [errorOrErrors];
  if (list.length === 0) return;

  dinouOverlayHadActiveError = true;
  dinouOverlayErrors = list;

  // Log only errors not yet reported in the current broken session (avoids DevTools spam
  // when adding/fixing one of several active errors)
  const currentKeys = new Set();
  for (const err of list) {
    const key = getOverlayErrorConsoleKey(err);
    currentKeys.add(key);
    if (!dinouLoggedErrorKeys.has(key)) {
      dinouLoggedErrorKeys.add(key);
      const source = err.source || "Compiler";
      const file = err.file || "";
      const locSuffix =
        file && err.line ? `:${err.line}${err.column ? `:${err.column}` : ""}` : "";
      const fullLoc = file ? `${file}${locSuffix}` : "";
      const msg = err.message || "Compilation failed.";
      const frame = err.frame || "";
      console.error(
        `[Dinou Build Error] (${source})${fullLoc ? ` ${fullLoc}` : ""}\n${msg}${frame ? `\n\n${frame}` : ""}`,
      );
    }
  }
  for (const prevKey of Array.from(dinouLoggedErrorKeys)) {
    if (!currentKeys.has(prevKey)) {
      dinouLoggedErrorKeys.delete(prevKey);
    }
  }

  // Never mutate document.body before hydrateRoot(document, app) completes (prevents
  // spurious React hydration warnings on F5 reloads while an error is active).
  cancelDinouHydrationWait();
  if (document.body?.getAttribute("data-hydrated") === "true") {
    renderDinouOverlayAt(0);
    return;
  }

  let attempts = 0;
  dinouHydrationWaitTimer = setInterval(() => {
    attempts++;
    if (dinouOverlayErrors.length === 0) {
      cancelDinouHydrationWait();
      return;
    }
    if (document.body?.getAttribute("data-hydrated") === "true" || attempts >= 20) {
      cancelDinouHydrationWait();
      renderDinouOverlayAt(0);
    }
  }, 50);
}

if (typeof window !== "undefined") {
  window.__DINOU_DEV_OVERLAY__ = {
    show: showDinouBuildErrorOverlay,
    clear: clearDinouBuildErrorOverlay,
  };
}
