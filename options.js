// options.js — manages domainMode and domainList in chrome.storage.sync

const domainInput = document.getElementById("domainInput");
const addDomainBtn = document.getElementById("addDomainBtn");
const domainListEl = document.getElementById("domainList");
const statusEl = document.getElementById("status");
const modeRadios = document.querySelectorAll("input[name=domainMode]");

function showStatus(msg) {
  statusEl.textContent = msg;
  setTimeout(() => (statusEl.textContent = ""), 1500);
}

function normalizeDomain(raw) {
  let d = raw.trim().toLowerCase();
  d = d.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return d;
}

async function loadState() {
  const { domainMode = "blacklist", domainList = [] } =
    await chrome.storage.sync.get(["domainMode", "domainList"]);
  modeRadios.forEach((r) => (r.checked = r.value === domainMode));
  renderList(domainList);
}

function renderList(domainList) {
  domainListEl.innerHTML = "";
  if (domainList.length === 0) {
    domainListEl.innerHTML = `<li style="border:none; color:#6b7280;">No domains added yet.</li>`;
    return;
  }
  for (const d of domainList) {
    const li = document.createElement("li");
    li.innerHTML = `<span>${d}</span><button data-domain="${d}">Remove</button>`;
    domainListEl.appendChild(li);
  }
  domainListEl.querySelectorAll("button[data-domain]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const { domainList = [] } = await chrome.storage.sync.get(["domainList"]);
      const updated = domainList.filter((d) => d !== btn.getAttribute("data-domain"));
      await chrome.storage.sync.set({ domainList: updated });
      renderList(updated);
      showStatus("Removed");
    });
  });
}

addDomainBtn.addEventListener("click", async () => {
  const d = normalizeDomain(domainInput.value);
  if (!d) return;
  const { domainList = [] } = await chrome.storage.sync.get(["domainList"]);
  if (!domainList.includes(d)) {
    domainList.push(d);
    await chrome.storage.sync.set({ domainList });
    renderList(domainList);
    domainInput.value = "";
    showStatus("Added");
  }
});

modeRadios.forEach((r) =>
  r.addEventListener("change", async () => {
    await chrome.storage.sync.set({ domainMode: r.value });
    showStatus("Saved");
  })
);

loadState();
