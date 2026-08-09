// popup.js
// UI glue: reads state from the content script running in the active tab
// and relays user actions back to it. No page data is read here directly —
// everything goes through chrome.tabs.sendMessage to content.js.

const domainLabel = document.getElementById("domainLabel");
const toggleEnabled = document.getElementById("toggleEnabled");
const toggleBlur = document.getElementById("toggleBlur");
const toggleClick = document.getElementById("toggleClick");
const toggleInspector = document.getElementById("toggleInspector");
const domainDisabledNote = document.getElementById("domainDisabledNote");
const listEl = document.getElementById("list");
const countEl = document.getElementById("count");
const scanBtn = document.getElementById("scanBtn");
const restoreAllBtn = document.getElementById("restoreAllBtn");
const optionsLink = document.getElementById("optionsLink");
const fixElementBtn = document.getElementById("fixElementBtn");

let activeTabId = null;

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function sendToContent(message) {
  return new Promise((resolve) => {
    if (!activeTabId) return resolve(null);
    chrome.tabs.sendMessage(activeTabId, message, (response) => {
      if (chrome.runtime.lastError) {
        resolve(null); // e.g. content script not injected on this page (chrome:// etc.)
      } else {
        resolve(response);
      }
    });
  });
}

function renderList(detected) {
  countEl.textContent = detected.length;
  listEl.innerHTML = "";
  if (detected.length === 0) {
    listEl.innerHTML = `<div class="empty-state">No obstruction candidates detected yet. Try "Scan page".</div>`;
    return;
  }
  for (const item of detected) {
    const div = document.createElement("div");
    div.className = "item";
    const isDisabledKind = item.kind === "disabled";
    const applyLabel = isDisabledKind ? "Enable interaction" : "Apply";
    div.innerHTML = `
      <div class="top">
        <span>&lt;${item.tag}&gt;</span>
        <span class="kind">${item.kind}${item.source === "hit-test" ? " · click" : ""}</span>
      </div>
      <div class="reason">${item.reason}</div>
      ${
        isDisabledKind && item.likelyServerGated
          ? `<div class="reason" style="color:#b45309;">⚠ Likely tied to a real form/server check — enabling this only removes the client-side disabled state, it cannot grant authorization.</div>`
          : ""
      }
      <div class="controls">
        ${
          item.applied
            ? `<button data-action="restore" data-id="${item.id}">Restore</button>`
            : `<button data-action="apply" data-id="${item.id}">${applyLabel}</button>`
        }
      </div>
    `;
    listEl.appendChild(div);
  }

  listEl.querySelectorAll("button[data-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const action = btn.getAttribute("data-action");
      const res = await sendToContent({
        type: action === "apply" ? "APPLY_ONE" : "RESTORE_ONE",
        id,
      });
      if (res) renderList(res.detected);
    });
  });
}

async function refreshState() {
  const res = await sendToContent({ type: "GET_STATE" });
  if (!res) {
    domainLabel.textContent = "Not available on this page";
    listEl.innerHTML = `<div class="empty-state">Clarity can't run on browser-internal pages.</div>`;
    return;
  }
  domainLabel.textContent = res.domain || "";
  toggleEnabled.checked = !!res.settings.globallyEnabled;
  toggleBlur.checked = !!res.settings.removeBlurMode;
  toggleClick.checked = !!res.settings.restoreClickabilityMode;
  toggleInspector.checked = !!res.settings.clickInspectorEnabled;
  domainDisabledNote.style.display = res.allowed ? "none" : "block";
  renderList(res.detected);
}

async function pushSettings(partial) {
  const res = await sendToContent({ type: "SET_SETTINGS", settings: partial });
  await refreshState();
}

toggleEnabled.addEventListener("change", () =>
  pushSettings({ globallyEnabled: toggleEnabled.checked })
);
toggleBlur.addEventListener("change", () =>
  pushSettings({ removeBlurMode: toggleBlur.checked })
);
toggleClick.addEventListener("change", () =>
  pushSettings({ restoreClickabilityMode: toggleClick.checked })
);
toggleInspector.addEventListener("change", () =>
  pushSettings({ clickInspectorEnabled: toggleInspector.checked })
);

fixElementBtn.addEventListener("click", async () => {
  await sendToContent({ type: "START_ELEMENT_SELECT" });
  window.close(); // let the user interact with the page directly
});

scanBtn.addEventListener("click", async () => {
  const res = await sendToContent({ type: "SCAN" });
  if (res) renderList(res.detected);
});

restoreAllBtn.addEventListener("click", async () => {
  const res = await sendToContent({ type: "RESTORE_ALL" });
  if (res) renderList(res.detected);
});

optionsLink.addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

(async function init() {
  const tab = await getActiveTab();
  activeTabId = tab && tab.id;
  await refreshState();
})();
