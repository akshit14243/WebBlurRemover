/**
 * content.js — Clarity: Visual Obstruction Remover
 *
 * Scope (hard boundary): this script only reads/writes CSS presentation
 * properties (filter, backdrop-filter, opacity, visibility, pointer-events,
 * cursor) and DOM class/attribute state on elements already rendered in the
 * page the user has loaded. It never touches network requests, storage,
 * credentials, form values, authentication state, or server responses, and
 * it never interacts with elements it identifies as sensitive (forms,
 * inputs, payment/auth widgets, iframes). See isSensitiveElement().
 *
 * Two complementary engines:
 *
 *  1. Background scan (scanPage): finds elements that are structurally
 *     UNREACHABLE by the pointer at all — blur, pointer-events:none
 *     (whether set directly or inherited from an ancestor), and
 *     disabled/aria-disabled controls. These never show up in a hit-test
 *     because the browser excludes pointer-events:none elements from
 *     elementsFromPoint entirely, and disabled controls are inert by spec.
 *
 *  2. Reactive hit-test engine (diagnose / handlePointerDown): finds
 *     elements that ARE reachable but a different element is winning the
 *     hit test at that screen position — the "invisible overlay sitting on
 *     top of a real button" case. This is what elementsFromPoint is for.
 *
 * These are deliberately not conflated: "remove blur" is a style edit,
 * "make clickable" requires knowing exactly what the pointer would hit.
 */

(() => {
  "use strict";

  // =======================================================================
  // Constants & state
  // =======================================================================

  const ID_ATTR = "data-clarity-id";
  const HIGHLIGHT_CLASS = "clarity-highlight";
  const MIN_OVERLAY_AREA_RATIO = 0.15;

  const SENSITIVE_SELECTOR = [
    "form",
    "input",
    "textarea",
    "select",
    "iframe",
    "[type=password]",
    "[autocomplete*='cc-']",
    "[data-stripe]",
    "[class*='payment' i]",
    "[class*='checkout' i]",
    "[class*='billing' i]",
    "[class*='card-number' i]",
    "[class*='captcha' i]",
    "[id*='captcha' i]",
    "[class*='login' i]",
    "[class*='signin' i]",
    "[class*='sign-in' i]",
    "[class*='auth' i]",
    "[class*='password' i]",
    "[role='dialog'] form",
  ].join(",");

  // Note: plain <button> was removed from SENSITIVE_SELECTOR (v1 had it)
  // because buttons are exactly the elements this fix needs to restore
  // interaction to. Payment/checkout/auth buttons are still excluded via
  // the class/id patterns above and the form/iframe ancestor check.

  const OVERLAY_HINT_PATTERN =
    /overlay|backdrop|scrim|blocker|dim(mer)?|veil|mask(?!ed-image)/i;

  const INTERACTIVE_SELECTOR =
    "a[href], button, [role='button'], [role='link'], [role='menuitem'], " +
    "[role='tab'], [onclick], [class*='btn' i], [class*='button' i], " +
    "input, select, textarea, summary, [tabindex]:not([tabindex='-1'])";

  let settings = {
    globallyEnabled: true,
    removeBlurMode: true,
    restoreClickabilityMode: true,
    clickInspectorEnabled: false,
    domainMode: "blacklist",
    domainList: [],
  };

  // Unified registry for every fix Clarity has ever proposed or applied,
  // whether found by the background scan or the reactive hit-test engine.
  // Map<id, record>
  const registry = new Map();
  let nextId = 1;

  let observer = null;
  let scanScheduled = false;
  let mutationGuard = false; // true while we are making our own DOM edits

  // Reactive-engine bookkeeping
  const reactiveFixedOverlays = new WeakSet(); // overlays already relaxed once
  const staticFlagged = new WeakSet(); // elements already in the registry
  let lastDiagnosis = null;

  // Click event-flow diagnostics (capture vs. bubble on document)
  let lastCaptureClick = null; // { x, y, target, time }

  // Element-selection ("Fix This Element") mode
  let selectionModeActive = false;
  let selectionHoverEl = null;

  // Shadow-DOM host for the Click Inspector panel / toasts, so our UI never
  // collides with page CSS and is never picked up by the page's own JS.
  let uiHost = null;
  let uiRoot = null;

  // =======================================================================
  // Settings / domain gating
  // =======================================================================

  function hostname() {
    try {
      return location.hostname;
    } catch (e) {
      return "";
    }
  }

  function isDomainAllowed() {
    const host = hostname();
    const inList = settings.domainList.some(
      (d) => host === d || host.endsWith("." + d)
    );
    return settings.domainMode === "whitelist" ? inList : !inList;
  }

  async function loadSettings() {
    const stored = await chrome.storage.sync.get([
      "globallyEnabled",
      "removeBlurMode",
      "restoreClickabilityMode",
      "clickInspectorEnabled",
      "domainMode",
      "domainList",
    ]);
    settings = { ...settings, ...stored };
  }

  // =======================================================================
  // Shared element helpers
  // =======================================================================

  function isSensitiveElement(el) {
    if (!el || el.nodeType !== 1) return true;
    try {
      if (el.matches(SENSITIVE_SELECTOR)) return true;
      if (el.closest("form, iframe")) return true;
    } catch (e) {
      return true; // unusual/unmatched element — be conservative
    }
    return false;
  }

  function looksInteractive(el) {
    try {
      return el.matches(INTERACTIVE_SELECTOR);
    } catch (e) {
      return false;
    }
  }

  function parseBlurPx(filterValue) {
    if (!filterValue || filterValue === "none") return 0;
    const m = filterValue.match(/blur\(([\d.]+)px\)/);
    return m ? parseFloat(m[1]) : 0;
  }

  function elementArea(el) {
    const r = el.getBoundingClientRect();
    return Math.max(0, r.width) * Math.max(0, r.height);
  }

  function viewportArea() {
    return Math.max(1, window.innerWidth * window.innerHeight);
  }

  function rectCovers(outer, inner) {
    return (
      outer.left <= inner.left + 1 &&
      outer.top <= inner.top + 1 &&
      outer.right >= inner.right - 1 &&
      outer.bottom >= inner.bottom - 1
    );
  }

  function getOrAssignId(el) {
    let id = el.getAttribute(ID_ATTR);
    if (!id) {
      id = "clarity-" + nextId++;
      mutationGuard = true;
      el.setAttribute(ID_ATTR, id);
      mutationGuard = false;
    }
    return id;
  }

  function snapshotStyle(el) {
    return {
      filter: el.style.filter || "",
      backdropFilter: el.style.backdropFilter || "",
      opacity: el.style.opacity || "",
      visibility: el.style.visibility || "",
      pointerEvents: el.style.pointerEvents || "",
      cursor: el.style.cursor || "",
      disabledAttr: el.hasAttribute("disabled"),
      ariaDisabled: el.getAttribute("aria-disabled"),
    };
  }

  function highlight(el) {
    mutationGuard = true;
    el.classList.add(HIGHLIGHT_CLASS);
    setTimeout(() => {
      el.classList.remove(HIGHLIGHT_CLASS);
      mutationGuard = false;
    }, 1200);
  }

  function describeElement(el) {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      classes: (el.className && el.className.toString()) || "",
      pointerEvents: cs.pointerEvents,
      zIndex: cs.zIndex,
      position: cs.position,
      visibility: cs.visibility,
      opacity: cs.opacity,
      display: cs.display,
      cursor: cs.cursor,
      disabled: el.disabled === true || el.hasAttribute("disabled"),
      ariaDisabled: el.getAttribute("aria-disabled"),
      inert: el.hasAttribute("inert"),
      contentEditable: el.isContentEditable,
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    };
  }

  // =======================================================================
  // ENGINE 1 — Background scan (elements unreachable by the pointer)
  // =======================================================================

  function detectBlurCandidate(el, style) {
    const blurPx = Math.max(parseBlurPx(style.filter), parseBlurPx(style.backdropFilter));
    if (blurPx < 1) return null;
    if (isSensitiveElement(el)) return null;
    return {
      kind: "blur",
      reason: `CSS blur of ~${Math.round(blurPx)}px via ${parseBlurPx(style.filter) ? "filter" : "backdrop-filter"}`,
    };
  }

  function detectOverlayCandidate(el, style) {
    if (isSensitiveElement(el)) return null;
    const area = elementArea(el);
    if (area <= 0) return null;
    const coversViewport = area / viewportArea() >= MIN_OVERLAY_AREA_RATIO;
    const isFixedOrAbsolute = style.position === "fixed" || style.position === "absolute";
    const opacity = parseFloat(style.opacity);
    const nearInvisible = !isNaN(opacity) && opacity <= 0.15;
    const hintedByName =
      OVERLAY_HINT_PATTERN.test(el.className && el.className.toString()) ||
      OVERLAY_HINT_PATTERN.test(el.id || "");
    const blocksPointer = style.pointerEvents !== "none";
    const hasNoInteractiveChildren = el.querySelectorAll(INTERACTIVE_SELECTOR).length === 0;

    if (!isFixedOrAbsolute || !coversViewport) return null;

    let signals = 0;
    if (nearInvisible) signals++;
    if (hintedByName) signals++;
    if (hasNoInteractiveChildren && blocksPointer) signals++;
    if (signals < 2) return null;

    return {
      kind: "overlay",
      reason: `Large fixed/absolute element (${Math.round((area / viewportArea()) * 100)}% of viewport) with ${[
        nearInvisible ? "near-zero opacity" : null,
        hintedByName ? "overlay-style class/id" : null,
        hasNoInteractiveChildren ? "no interactive children" : null,
      ].filter(Boolean).join(", ")}`,
    };
  }

  /**
   * Elements whose OWN computed pointer-events is "none" — whether that
   * was set directly on the element or inherited from an ancestor. Since
   * getComputedStyle() already resolves inheritance, this single check
   * naturally covers both case C (direct) and case D (ancestor) from the
   * spec. We separately identify which ancestor (if any) is the source,
   * purely for the diagnostic reason string — the fix itself is always the
   * smallest possible change: an inline override on the element itself,
   * which takes precedence over any inherited value regardless of source.
   */
  function detectPointerBlockCandidate(el, style) {
    if (style.pointerEvents !== "none") return null;
    if (isSensitiveElement(el)) return null;
    if (!looksInteractive(el)) return null;

    const ownStyleSetsNone = el.style.pointerEvents === "none";
    let source = "the element itself";
    if (!ownStyleSetsNone) {
      let ancestor = el.parentElement;
      while (ancestor && ancestor !== document.body.parentElement) {
        let ancestorCS;
        try {
          ancestorCS = getComputedStyle(ancestor);
        } catch (e) {
          break;
        }
        if (ancestorCS.pointerEvents === "none") {
          source = `an ancestor (<${ancestor.tagName.toLowerCase()}${
            ancestor.className ? "." + ancestor.className.toString().split(" ")[0] : ""
          }>)`;
          break;
        }
        ancestor = ancestor.parentElement;
      }
    }

    return {
      kind: "pointer-block",
      reason: `Interactive-looking element has pointer-events: none, set on ${source}`,
    };
  }

  /**
   * Disabled controls. We only ever FLAG these — never auto-fix — because
   * we cannot tell from the DOM alone whether "disabled" reflects a real
   * server-side/authorization gate (e.g. "submit disabled until payment
   * verified") or a purely cosmetic client-side state. A user-triggered
   * "Enable interaction" action is offered instead of any automatic change.
   */
  function detectDisabledCandidate(el) {
    if (isSensitiveElement(el)) return null;
    const isDisabledAttr = el.hasAttribute("disabled");
    const ariaDisabled = el.getAttribute("aria-disabled");
    if (!isDisabledAttr && ariaDisabled !== "true") return null;
    if (!(el.tagName === "BUTTON" || el.matches("[role='button'], a, [role='link']"))) return null;

    // Heuristic signals only — never used to auto-decide, just surfaced to
    // the user so they can make an informed choice.
    const inRealForm = !!el.closest("form");
    const hintsAtServerGate =
      /pay|purchase|checkout|submit|verify|confirm|subscribe|upgrade/i.test(
        (el.textContent || "") + " " + (el.className || "")
      );

    return {
      kind: "disabled",
      reason: `${isDisabledAttr ? "disabled attribute" : "aria-disabled=\"true\""} set${
        inRealForm ? " (inside a <form> — likely tied to real validation/submission)" : ""
      }${hintsAtServerGate ? "; wording suggests this may gate a real payment/submit action" : ""}`,
      likelyServerGated: inRealForm || hintsAtServerGate,
    };
  }

  function upsertRecord(el, candidate, extra) {
    if (staticFlagged.has(el)) return null;
    const id = getOrAssignId(el);
    const record = {
      id,
      el,
      kind: candidate.kind,
      reason: candidate.reason,
      original: snapshotStyle(el),
      applied: false,
      tag: el.tagName.toLowerCase(),
      classes: (el.className && el.className.toString()) || "",
      source: "scan",
      ...extra,
    };
    registry.set(id, record);
    staticFlagged.add(el);
    return record;
  }

  function scanPage() {
    if (!settings.globallyEnabled || !isDomainAllowed()) return [];
    const results = [];
    const all = document.body ? document.body.querySelectorAll("*") : [];

    for (const el of all) {
      if (staticFlagged.has(el)) continue;
      let style;
      try {
        style = getComputedStyle(el);
      } catch (e) {
        continue;
      }

      const candidate =
        detectBlurCandidate(el, style) ||
        detectOverlayCandidate(el, style) ||
        detectPointerBlockCandidate(el, style) ||
        detectDisabledCandidate(el);

      if (!candidate) continue;
      const record = upsertRecord(el, candidate, {
        likelyServerGated: candidate.likelyServerGated || false,
      });
      if (record) results.push(serializeRecord(record));
    }
    return results;
  }

  // =======================================================================
  // ENGINE 2 — Reactive hit-test engine (overlay-over-target case)
  // =======================================================================

  /**
   * Runs a full elementsFromPoint hit-test at (x, y) and determines:
   *  - the topmost element ("what the browser would naturally hit")
   *  - whether that topmost element is a plausible blocking overlay sitting
   *    over a real interactive element just beneath it in the stack
   *  - the "intended" target (the real interactive element, if different)
   *  - disabled-state info for the intended target
   */
  function diagnose(x, y) {
    let stack = [];
    try {
      stack = document.elementsFromPoint(x, y) || [];
    } catch (e) {
      stack = [];
    }
    if (!stack.length) return { stack: [], topmost: null, target: null, blocker: null, disabledInfo: null };

    const topmost = stack[0];
    let blocker = null;
    let target = topmost;

    if (!isSensitiveElement(topmost) && !looksInteractive(topmost)) {
      const candidateBelow = stack.slice(1).find(
        (el) => looksInteractive(el) && !isSensitiveElement(el)
      );
      if (candidateBelow) {
        const oRect = topmost.getBoundingClientRect();
        const tRect = candidateBelow.getBoundingClientRect();
        const covers = rectCovers(oRect, tRect) || elementArea(topmost) > elementArea(candidateBelow) * 1.5;
        const cs = getComputedStyle(topmost);
        const opacity = parseFloat(cs.opacity);
        const nearInvisibleOrPlain =
          (!isNaN(opacity) && opacity <= 0.2) ||
          OVERLAY_HINT_PATTERN.test((topmost.className || "").toString());
        const noOwnText = !topmost.textContent || !topmost.textContent.trim();

        if (covers && (nearInvisibleOrPlain || noOwnText)) {
          blocker = {
            el: topmost,
            reason: `Sits directly above <${candidateBelow.tagName.toLowerCase()}> at this point (${[
              nearInvisibleOrPlain ? "near-transparent/overlay-styled" : null,
              noOwnText ? "no own text content" : null,
            ].filter(Boolean).join(", ")})`,
          };
          target = candidateBelow;
        }
      }
    }

    const disabledInfo = analyzeDisabled(target);
    return { stack, topmost, target, blocker, disabledInfo };
  }

  function analyzeDisabled(el) {
    if (!el) return null;
    const disabledAttr = el.hasAttribute && el.hasAttribute("disabled");
    const ariaDisabled = el.getAttribute && el.getAttribute("aria-disabled") === "true";
    if (!disabledAttr && !ariaDisabled) return null;
    const inRealForm = !!el.closest("form");
    return {
      disabledAttr,
      ariaDisabled,
      likelyServerGated: inRealForm,
    };
  }

  /**
   * Apply the smallest safe fix for a reactive-engine blocker: relax only
   * the blocking overlay's pointer interaction, and only once per element
   * (tracked via WeakSet) to avoid repeatedly re-touching the same node on
   * every pointerdown.
   */
  function tryFixBlocker(diagResult) {
    const { blocker } = diagResult;
    if (!blocker || !blocker.el) return false;
    if (isSensitiveElement(blocker.el)) return false;
    if (reactiveFixedOverlays.has(blocker.el)) return true; // already handled

    const id = getOrAssignId(blocker.el);
    let record = registry.get(id);
    if (!record) {
      record = {
        id,
        el: blocker.el,
        kind: "reactive-overlay",
        reason: blocker.reason,
        original: snapshotStyle(blocker.el),
        applied: false,
        tag: blocker.el.tagName.toLowerCase(),
        classes: (blocker.el.className && blocker.el.className.toString()) || "",
        source: "hit-test",
      };
      registry.set(id, record);
    }

    blocker.el.style.setProperty("pointer-events", "none", "important");
    record.applied = true;
    reactiveFixedOverlays.add(blocker.el);
    highlight(diagResult.target || blocker.el);
    return true;
  }

  function handlePointerDown(e) {
    if (!settings.globallyEnabled || !settings.restoreClickabilityMode || !isDomainAllowed()) return;
    const diag = diagnose(e.clientX, e.clientY);
    lastDiagnosis = diag;
    if (diag.blocker) {
      tryFixBlocker(diag); // relax overlay BEFORE the native click hit-test runs
    }
  }

  // ---- Click event-flow diagnostics (detect stopPropagation) -----------

  function handleDocumentCaptureClick(e) {
    lastCaptureClick = { x: e.clientX, y: e.clientY, target: e.target, time: performance.now() };
  }

  function handleDocumentBubbleClick(e) {
    const propagationReachedDocument = true; // if this ran, it wasn't stopped
    const info = {
      defaultPrevented: e.defaultPrevented,
      propagationReachedDocument,
    };
    if (settings.clickInspectorEnabled) {
      showInspectorPanel(buildInspectorReport(lastDiagnosis, info));
    }
  }

  // A short async check: if the capture handler fired but the bubble
  // handler did not fire within a tick, something called stopPropagation
  // (or stopImmediatePropagation) before the event reached document.
  function scheduleStoppedPropagationCheck(captureRecord) {
    setTimeout(() => {
      if (
        lastCaptureClick === captureRecord &&
        settings.clickInspectorEnabled
      ) {
        showInspectorPanel(
          buildInspectorReport(lastDiagnosis, {
            defaultPrevented: null,
            propagationReachedDocument: false,
            note: "Click propagation appears to have been stopped before reaching document (stopPropagation/stopImmediatePropagation). Clarity does not attempt to override JavaScript event handling.",
          })
        );
      }
    }, 0);
  }

  // =======================================================================
  // Click Inspector UI (Shadow DOM overlay panel)
  // =======================================================================

  function ensureUiHost() {
    if (uiHost) return uiRoot;
    uiHost = document.createElement("div");
    uiHost.id = "clarity-ui-host";
    uiHost.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;";
    mutationGuard = true;
    document.documentElement.appendChild(uiHost);
    mutationGuard = false;
    uiRoot = uiHost.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      .panel { position: fixed; bottom: 16px; right: 16px; width: 320px;
        background: #1c1e21; color: #f3f4f6; font: 12px/1.5 -apple-system, sans-serif;
        border-radius: 10px; padding: 12px 14px; box-shadow: 0 8px 24px rgba(0,0,0,.35);
        max-height: 70vh; overflow-y: auto; }
      .panel h4 { margin: 0 0 6px; font-size: 12px; color: #93c5fd; text-transform: uppercase; letter-spacing: .04em; }
      .panel .row { margin: 2px 0; }
      .panel .muted { color: #9ca3af; }
      .panel .close { position: absolute; top: 8px; right: 10px; cursor: pointer; color: #9ca3af; }
      .toast { position: fixed; bottom: 16px; right: 16px; background: #1c1e21; color: #fff;
        font: 12px/1.4 -apple-system, sans-serif; padding: 10px 14px; border-radius: 8px;
        box-shadow: 0 8px 24px rgba(0,0,0,.35); display: flex; align-items: center; gap: 10px; }
      .toast button { background: #4f7cff; border: none; color: #fff; padding: 5px 10px;
        border-radius: 6px; cursor: pointer; font-size: 11.5px; }
      .select-crosshair { outline: 2px dashed #4f7cff !important; outline-offset: 2px !important; }
    `;
    uiRoot.appendChild(style);
    return uiRoot;
  }

  function buildInspectorReport(diag, flowInfo) {
    if (!diag || !diag.target) return null;
    return {
      target: describeElement(diag.target),
      blocker: diag.blocker
        ? { ...describeElement(diag.blocker.el), reason: diag.blocker.reason }
        : null,
      disabledInfo: diag.disabledInfo,
      flowInfo,
      action: diag.blocker
        ? "blocker relaxed (pointer-events disabled on overlay)"
        : diag.disabledInfo
        ? "disabled state detected — no automatic change made"
        : "no obstruction detected — normal click flow",
    };
  }

  function showInspectorPanel(report) {
    if (!report) return;
    const root = ensureUiHost();
    let panel = root.querySelector(".panel");
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "panel";
      root.appendChild(panel);
    }
    const t = report.target;
    const b = report.blocker;
    panel.innerHTML = `
      <span class="close">✕</span>
      <h4>Target</h4>
      <div class="row">&lt;${t.tag}&gt; ${t.id ? "#" + t.id : ""} ${t.classes ? "." + t.classes.split(" ").join(".") : ""}</div>
      <div class="row muted">pointer-events: ${t.pointerEvents} · z-index: ${t.zIndex} · disabled: ${t.disabled}</div>
      <h4 style="margin-top:10px;">Click blocker</h4>
      <div class="row">${
        b
          ? `&lt;${b.tag}&gt; ${b.id ? "#" + b.id : ""} — ${b.reason}`
          : `<span class="muted">None detected</span>`
      }</div>
      <h4 style="margin-top:10px;">Disabled state</h4>
      <div class="row">${
        report.disabledInfo
          ? `disabled=${report.disabledInfo.disabledAttr} aria-disabled=${report.disabledInfo.ariaDisabled} — ${
              report.disabledInfo.likelyServerGated
                ? "inside a &lt;form&gt;, likely tied to real validation"
                : "not clearly form-gated"
            }`
          : `<span class="muted">Not disabled</span>`
      }</div>
      <h4 style="margin-top:10px;">Event flow</h4>
      <div class="row muted">${
        report.flowInfo.propagationReachedDocument === false
          ? report.flowInfo.note
          : `defaultPrevented: ${report.flowInfo.defaultPrevented}`
      }</div>
      <h4 style="margin-top:10px;">Action</h4>
      <div class="row">${report.action}</div>
    `;
    panel.querySelector(".close").addEventListener("click", () => panel.remove());
  }

  function showToast(message, onUndo) {
    const root = ensureUiHost();
    let toast = root.querySelector(".toast");
    if (toast) toast.remove();
    toast = document.createElement("div");
    toast.className = "toast";
    toast.innerHTML = `<span>${message}</span>`;
    if (onUndo) {
      const btn = document.createElement("button");
      btn.textContent = "Undo";
      btn.addEventListener("click", () => {
        onUndo();
        toast.remove();
      });
      toast.appendChild(btn);
    }
    root.appendChild(toast);
    setTimeout(() => toast.remove(), 6000);
  }

  // =======================================================================
  // "Fix This Element" selection mode
  // =======================================================================

  function startElementSelection() {
    selectionModeActive = true;
    mutationGuard = true;
    document.documentElement.classList.add("clarity-selecting");
    mutationGuard = false;
    document.addEventListener("mousemove", onSelectionHover, true);
    document.addEventListener("click", onSelectionClick, true);
    document.addEventListener("keydown", onSelectionKeydown, true);
  }

  function stopElementSelection() {
    selectionModeActive = false;
    mutationGuard = true;
    document.documentElement.classList.remove("clarity-selecting");
    mutationGuard = false;
    document.removeEventListener("mousemove", onSelectionHover, true);
    document.removeEventListener("click", onSelectionClick, true);
    document.removeEventListener("keydown", onSelectionKeydown, true);
    if (selectionHoverEl) {
      selectionHoverEl.classList.remove(HIGHLIGHT_CLASS);
      selectionHoverEl = null;
    }
  }

  function onSelectionKeydown(e) {
    if (e.key === "Escape") stopElementSelection();
  }

  function onSelectionHover(e) {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el === selectionHoverEl) return;
    if (selectionHoverEl) selectionHoverEl.classList.remove(HIGHLIGHT_CLASS);
    selectionHoverEl = el;
    if (selectionHoverEl) selectionHoverEl.classList.add(HIGHLIGHT_CLASS);
  }

  function onSelectionClick(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const diag = diagnose(e.clientX, e.clientY);
    lastDiagnosis = diag;

    let applied = false;
    let message = "No safe modification available for this element.";
    let undo = null;

    if (diag.blocker) {
      applied = tryFixBlocker(diag);
      message = applied ? "Blocking overlay relaxed." : message;
      const record = registry.get(getOrAssignId(diag.blocker.el));
      undo = () => record && restoreRecord(record);
    } else if (diag.target) {
      const style = getComputedStyle(diag.target);
      if (style.pointerEvents === "none" && looksInteractive(diag.target)) {
        const candidate = detectPointerBlockCandidate(diag.target, style);
        if (candidate) {
          const record = upsertRecord(diag.target, candidate, {}) || registry.get(diag.target.getAttribute(ID_ATTR));
          applied = applyToRecord(record);
          message = applied ? "Pointer interaction restored on element." : message;
          undo = () => restoreRecord(record);
        }
      } else if (diag.disabledInfo) {
        message = diag.disabledInfo.likelyServerGated
          ? "This control is disabled inside a <form> — likely tied to real validation or a server-side check. Not modified."
          : "This control is disabled. Use \"Enable interaction\" from the popup list if you want to override the cosmetic disabled state.";
      } else {
        message = "This element already appears to be normally clickable.";
      }
    }

    showToast(message, undo);
    stopElementSelection();
  }

  // =======================================================================
  // Apply / restore (shared by both engines)
  // =======================================================================

  function serializeRecord(r) {
    return {
      id: r.id,
      kind: r.kind,
      reason: r.reason,
      tag: r.tag,
      classes: r.classes,
      applied: r.applied,
      likelyServerGated: r.likelyServerGated || false,
      source: r.source || "scan",
    };
  }

  function listDetected() {
    return Array.from(registry.values()).map(serializeRecord);
  }

  function applyToRecord(record) {
    if (!record || isSensitiveElement(record.el)) return false;
    const el = record.el;

    if (record.kind === "blur") {
      el.style.setProperty("filter", "none", "important");
      el.style.setProperty("backdrop-filter", "none", "important");
    } else if (record.kind === "overlay") {
      el.style.setProperty("pointer-events", "none", "important");
      el.style.setProperty("opacity", "0", "important");
      el.style.setProperty("visibility", "hidden", "important");
    } else if (record.kind === "pointer-block") {
      // Smallest safe change: override on the element itself, regardless
      // of whether "none" came from its own style or an ancestor's.
      el.style.setProperty("pointer-events", "auto", "important");
      el.style.setProperty("cursor", "pointer", "important");
    } else if (record.kind === "reactive-overlay") {
      el.style.setProperty("pointer-events", "none", "important");
    } else if (record.kind === "disabled") {
      // Explicit, user-triggered only (never called from applyModeDefaults).
      // Removing "disabled"/"aria-disabled" only changes client-side
      // interactivity — it cannot fabricate server-side authorization, and
      // any action the control triggers still goes through the site's own
      // (unmodified) logic and server checks.
      el.removeAttribute("disabled");
      el.setAttribute("aria-disabled", "false");
    } else {
      return false;
    }

    record.applied = true;
    highlight(el);
    return true;
  }

  function restoreRecord(record) {
    const el = record.el;
    const o = record.original;
    mutationGuard = true;
    el.style.filter = o.filter;
    el.style.backdropFilter = o.backdropFilter;
    el.style.opacity = o.opacity;
    el.style.visibility = o.visibility;
    el.style.pointerEvents = o.pointerEvents;
    el.style.cursor = o.cursor;
    if (record.kind === "disabled") {
      if (o.disabledAttr) el.setAttribute("disabled", "");
      else el.removeAttribute("disabled");
      if (o.ariaDisabled !== null && o.ariaDisabled !== undefined) {
        el.setAttribute("aria-disabled", o.ariaDisabled);
      } else {
        el.removeAttribute("aria-disabled");
      }
    }
    if (record.kind === "reactive-overlay") reactiveFixedOverlays.delete(el);
    mutationGuard = false;
    record.applied = false;
  }

  function restoreAll() {
    for (const record of registry.values()) {
      if (record.applied) restoreRecord(record);
    }
  }

  function applyModeDefaults() {
    for (const record of registry.values()) {
      if (record.applied) continue;
      // "disabled" records are NEVER auto-applied — manual only, always.
      if (record.kind === "blur" && settings.removeBlurMode) {
        applyToRecord(record);
      } else if (
        (record.kind === "overlay" || record.kind === "pointer-block") &&
        settings.restoreClickabilityMode
      ) {
        applyToRecord(record);
      }
    }
  }

  // =======================================================================
  // MutationObserver (throttled, self-mutation-safe, dedupe via WeakSet)
  // =======================================================================

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    const run = () => {
      scanScheduled = false;
      if (!settings.globallyEnabled || !isDomainAllowed()) return;
      const newly = scanPage();
      if (newly.length) applyModeDefaults();
    };
    if ("requestIdleCallback" in window) {
      requestIdleCallback(run, { timeout: 1000 });
    } else {
      setTimeout(run, 300);
    }
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver((mutations) => {
      if (mutationGuard) return;
      let relevant = false;
      for (const m of mutations) {
        if (m.type === "childList" && m.addedNodes.length) {
          relevant = true;
          break;
        }
      }
      if (relevant) scheduleScan();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  // =======================================================================
  // Message handling (popup <-> content script)
  // =======================================================================

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    (async () => {
      switch (msg.type) {
        case "GET_STATE": {
          await loadSettings();
          sendResponse({
            settings,
            domain: hostname(),
            allowed: isDomainAllowed(),
            detected: listDetected(),
          });
          break;
        }
        case "SCAN": {
          const newly = scanPage();
          sendResponse({ newly, detected: listDetected() });
          break;
        }
        case "SET_SETTINGS": {
          settings = { ...settings, ...msg.settings };
          await chrome.storage.sync.set(settings);
          if (settings.globallyEnabled && isDomainAllowed()) {
            startObserver();
            applyModeDefaults();
          } else {
            restoreAll();
            stopObserver();
          }
          sendResponse({ ok: true });
          break;
        }
        case "APPLY_ONE": {
          const record = registry.get(msg.id);
          const ok = record ? applyToRecord(record) : false;
          sendResponse({ ok, detected: listDetected() });
          break;
        }
        case "RESTORE_ONE": {
          const record = registry.get(msg.id);
          if (record) restoreRecord(record);
          sendResponse({ ok: !!record, detected: listDetected() });
          break;
        }
        case "RESTORE_ALL": {
          restoreAll();
          sendResponse({ ok: true, detected: listDetected() });
          break;
        }
        case "START_ELEMENT_SELECT": {
          startElementSelection();
          sendResponse({ ok: true });
          break;
        }
        case "CANCEL_ELEMENT_SELECT": {
          stopElementSelection();
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown message type" });
      }
    })();
    return true;
  });

  // =======================================================================
  // Init
  // =======================================================================

  (async function init() {
    await loadSettings();
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("click", handleDocumentCaptureClick, true);
    document.addEventListener(
      "click",
      (e) => {
        scheduleStoppedPropagationCheck(lastCaptureClick);
        handleDocumentBubbleClick(e);
      },
      false
    );

    if (settings.globallyEnabled && isDomainAllowed()) {
      scanPage();
      applyModeDefaults();
      startObserver();
    }
  })();
})();
