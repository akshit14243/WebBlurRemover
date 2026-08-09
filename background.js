// background.js
// Minimal service worker. Sets up default storage on install and does
// nothing else — all page inspection/modification happens in content.js,
// entirely within the tab the user already has open and loaded.

const DEFAULT_SETTINGS = {
  globallyEnabled: true,
  removeBlurMode: true,
  restoreClickabilityMode: true,
  clickInspectorEnabled: false,
  // domainMode: "blacklist" (default: run everywhere except listed domains)
  //           or "whitelist" (only run on listed domains)
  domainMode: "blacklist",
  domainList: [] // array of hostnames
};

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    const existing = await chrome.storage.sync.get(null);
    if (Object.keys(existing).length === 0) {
      await chrome.storage.sync.set(DEFAULT_SETTINGS);
    }
  }
});

// Simple passthrough relay is not needed — popup talks directly to the
// content script via chrome.tabs.sendMessage, and content.js reads/writes
// chrome.storage directly. This file intentionally stays minimal to keep
// the extension's footprint small and auditable.
