import {
  configFilename,
  createLockedConfig,
  downloadJson,
  readJsonFile,
  resultFilename,
  validateLockedConfig,
  validateResult
} from "./schema.js";

const state = {
  mode: "student",
  studentLockedConfig: null,
  loadedResult: null,
  lastResult: null,
  resultHistory: []
};

const els = {
  extensionStatus: document.querySelector("#extensionStatus"),
  modeTabs: document.querySelectorAll(".mode-tab"),
  studentPanel: document.querySelector("#studentPanel"),
  historyPanel: document.querySelector("#historyPanel"),
  proctorPanel: document.querySelector("#proctorPanel"),
  studentName: document.querySelector("#studentName"),
  studentUnlockCode: document.querySelector("#studentUnlockCode"),
  studentConfigFile: document.querySelector("#studentConfigFile"),
  studentConfigPreview: document.querySelector("#studentConfigPreview"),
  environmentConsent: document.querySelector("#environmentConsent"),
  startSessionButton: document.querySelector("#startSessionButton"),
  downloadLastResultButton: document.querySelector("#downloadLastResultButton"),
  refreshHistoryButton: document.querySelector("#refreshHistoryButton"),
  clearHistoryButton: document.querySelector("#clearHistoryButton"),
  resultHistoryList: document.querySelector("#resultHistoryList"),
  testName: document.querySelector("#testName"),
  testUrl: document.querySelector("#testUrl"),
  closeOtherTabs: document.querySelector("#closeOtherTabs"),
  endOnPointerLeave: document.querySelector("#endOnPointerLeave"),
  enforceFullscreen: document.querySelector("#enforceFullscreen"),
  maxDurationMinutes: document.querySelector("#maxDurationMinutes"),
  allowedOrigins: document.querySelector("#allowedOrigins"),
  configUnlockCode: document.querySelector("#configUnlockCode"),
  downloadConfigButton: document.querySelector("#downloadConfigButton"),
  resultFile: document.querySelector("#resultFile"),
  resultReview: document.querySelector("#resultReview")
};

init();

function init() {
  els.modeTabs.forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });
  els.studentConfigFile.addEventListener("change", loadStudentConfig);
  els.studentName.addEventListener("input", updateStudentStartState);
  els.studentUnlockCode.addEventListener("input", updateStudentStartState);
  els.environmentConsent.addEventListener("change", updateStudentStartState);
  els.startSessionButton.addEventListener("click", startSession);
  els.downloadLastResultButton.addEventListener("click", downloadLastResult);
  els.refreshHistoryButton.addEventListener("click", refreshResultHistory);
  els.clearHistoryButton.addEventListener("click", clearResultHistory);
  els.resultHistoryList.addEventListener("click", downloadHistoryResult);
  els.downloadConfigButton.addEventListener("click", downloadConfig);
  els.resultFile.addEventListener("change", loadSessionResult);
  window.addEventListener("focus", () => {
    refreshLastResult();
    refreshResultHistory();
  });
  renderConfigPreview();
  refreshLastResult();
  refreshResultHistory();
}

function setMode(mode) {
  state.mode = mode;
  els.modeTabs.forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
  });
  els.studentPanel.classList.toggle("hidden", mode !== "student");
  els.historyPanel.classList.toggle("hidden", mode !== "history");
  els.proctorPanel.classList.toggle("hidden", mode !== "proctor");
}

async function loadStudentConfig() {
  setStatus("Reading config...");
  try {
    state.studentLockedConfig = validateLockedConfig(await readJsonFile(els.studentConfigFile.files[0]));
    renderConfigPreview();
    setStatus("Protected config loaded");
  } catch (error) {
    state.studentLockedConfig = null;
    renderConfigPreview(error.message);
    setStatus("Config error");
  }
  updateStudentStartState();
}

function renderConfigPreview(error) {
  if (error) {
    els.studentConfigPreview.innerHTML = `<p class="error">${escapeHtml(error)}</p>`;
    return;
  }
  if (!state.studentLockedConfig) {
    els.studentConfigPreview.innerHTML = `<p class="muted">No protected config loaded yet.</p>`;
    return;
  }
  els.studentConfigPreview.innerHTML = `
    <dl class="summary-list">
      <div><dt>Config</dt><dd>Protected PeanutTest config loaded</dd></div>
      <div><dt>Destination</dt><dd>Hidden from student view</dd></div>
    </dl>
  `;
}

function updateStudentStartState() {
  els.startSessionButton.disabled =
    !state.studentLockedConfig ||
    !els.studentName.value.trim() ||
    !els.studentUnlockCode.value.trim() ||
    !els.environmentConsent.checked;
}

async function startSession() {
  if (!state.studentLockedConfig || !els.studentName.value.trim() || !els.studentUnlockCode.value.trim() || !els.environmentConsent.checked) return;
  setStatus("Starting session...");
  els.startSessionButton.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_SESSION",
      payload: {
        lockedConfig: state.studentLockedConfig,
        unlockCode: els.studentUnlockCode.value,
        studentName: els.studentName.value.trim(),
        environmentConsent: els.environmentConsent.checked
      }
    });
    if (!response?.ok) {
      throw new Error(response?.error || "The session could not be started.");
    }
    setStatus("Session launched");
  } catch (error) {
    setStatus("Launch failed");
    alert(error.message);
    updateStudentStartState();
  }
}

async function refreshLastResult() {
  const response = await chrome.runtime.sendMessage({ type: "GET_LAST_RESULT" }).catch(() => null);
  state.lastResult = response?.ok ? response.result : null;
  els.downloadLastResultButton.disabled = !state.lastResult;
  renderResultHistory();
}

async function refreshResultHistory() {
  const response = await chrome.runtime.sendMessage({ type: "GET_RESULT_HISTORY" }).catch(() => null);
  state.resultHistory = response?.ok && Array.isArray(response.results) ? response.results : [];
  renderResultHistory();
}

async function clearResultHistory() {
  if (!hasSavedResultHistory()) return;
  if (!confirm("Clear all saved test history from this device?")) return;

  setStatus("Clearing history...");
  const response = await chrome.runtime.sendMessage({ type: "CLEAR_RESULT_HISTORY" }).catch(() => null);
  if (!response?.ok) {
    setStatus("History clear failed");
    alert(response?.error || "The history could not be cleared.");
    return;
  }
  state.resultHistory = [];
  state.lastResult = null;
  els.downloadLastResultButton.disabled = true;
  renderResultHistory();
  setStatus("History cleared");
}

async function downloadLastResult() {
  if (!state.lastResult) {
    await refreshLastResult();
  }
  if (!state.lastResult) return;
  downloadJson(resultFilename(state.lastResult), state.lastResult);
  setStatus("Result downloaded");
}

function downloadHistoryResult(event) {
  const button = event.target.closest("[data-download-result]");
  if (!button) return;
  const result = state.resultHistory.find((item) => item.sessionId === button.dataset.downloadResult);
  if (!result) return;
  downloadJson(resultFilename(result), result);
  setStatus("History result downloaded");
}

async function downloadConfig() {
  setStatus("Creating config...");
  try {
    const config = await createLockedConfig({
      testName: els.testName.value,
      testUrl: els.testUrl.value,
      closeOtherTabs: els.closeOtherTabs.checked,
      endOnPointerLeave: els.endOnPointerLeave.checked,
      enforceFullscreenWindow: els.enforceFullscreen.checked,
      maxDurationMinutes: els.maxDurationMinutes.value,
      allowedOrigins: els.allowedOrigins.value
    }, els.configUnlockCode.value);
    downloadJson(configFilename(config), config);
    setStatus("Protected config downloaded");
  } catch (error) {
    setStatus("Config error");
    alert(error.message);
  }
}

async function loadSessionResult() {
  setStatus("Reading result...");
  try {
    state.loadedResult = validateResult(await readJsonFile(els.resultFile.files[0]));
    renderResultReview(state.loadedResult);
    setStatus("Result loaded");
  } catch (error) {
    state.loadedResult = null;
    els.resultReview.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
    setStatus("Result error");
  }
}

function renderResultReview(result) {
  const infractions = result.infractions || [];
  const events = result.events || [];
  els.resultReview.innerHTML = `
    <div class="score-row">
      <div class="score-number">${Number(result.integrityScore ?? 0)}</div>
      <div>
        <strong>${escapeHtml(result.studentName || "Unknown student")}</strong>
        <p class="muted">${escapeHtml(result.configSummary?.testName || "Untitled test")}</p>
      </div>
    </div>
    <dl class="summary-list">
      <div><dt>Status</dt><dd>${escapeHtml(result.status || "unknown")}</dd></div>
      <div><dt>Environment</dt><dd>${result.environmentCompromised ? "Compromised" : "Not compromised"}</dd></div>
      <div><dt>End reason</dt><dd>${escapeHtml(result.endReason || "Not recorded")}</dd></div>
      <div><dt>Started</dt><dd>${formatTime(result.startedAt)}</dd></div>
      <div><dt>Ended</dt><dd>${formatTime(result.endedAt)}</dd></div>
      <div><dt>Duration</dt><dd>${formatDuration(result.durationMs)}</dd></div>
      <div><dt>Infractions</dt><dd>${infractions.length}</dd></div>
      <div><dt>Events</dt><dd>${events.length}</dd></div>
      <div><dt>Platform</dt><dd>${escapeHtml(formatEnvironmentPlatform(result.environmentSnapshot))}</dd></div>
      <div><dt>Displays</dt><dd>${escapeHtml(formatDisplaySummary(result.environmentSnapshot))}</dd></div>
    </dl>
    <ol class="timeline">
      ${infractions.slice(0, 30).map(renderInfraction).join("") || `<li class="muted">No infractions recorded.</li>`}
    </ol>
  `;
}

function renderResultHistory() {
  els.clearHistoryButton.disabled = !hasSavedResultHistory();

  if (!state.resultHistory.length) {
    els.resultHistoryList.innerHTML = `<p class="muted">No completed tests recorded yet.</p>`;
    return;
  }

  els.resultHistoryList.innerHTML = state.resultHistory.map((result) => {
    const compromised = result.environmentCompromised ? "Compromised" : "Clean";
    return `
      <article class="history-item">
        <div>
          <strong>${escapeHtml(result.configSummary?.testName || "Untitled test")}</strong>
          <p class="muted">${escapeHtml(result.studentName || "Unknown student")} - ${formatTime(result.endedAt)}</p>
        </div>
        <div class="history-meta">
          <span class="score-badge">${Number(result.integrityScore ?? 0)}</span>
          <span class="status-text">${escapeHtml(compromised)}</span>
          <button type="button" data-download-result="${escapeHtml(result.sessionId)}">Download Report</button>
        </div>
      </article>
    `;
  }).join("");
}

function hasSavedResultHistory() {
  return Boolean(state.lastResult || state.resultHistory.length);
}

function renderInfraction(item) {
  return `
    <li>
      <span class="severity ${escapeHtml(item.severity)}">${escapeHtml(item.severity)}</span>
      <div>
        <strong>${escapeHtml(item.type)}</strong>
        <p>${escapeHtml(item.message || "")}</p>
        <time>${formatTime(item.time)}</time>
      </div>
    </li>
  `;
}

function setStatus(text) {
  els.extensionStatus.textContent = text;
}

function formatTime(value) {
  if (!value) return "Not recorded";
  return new Date(value).toLocaleString();
}

function formatDuration(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return "Not recorded";
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function formatEnvironmentPlatform(snapshot) {
  const platform = snapshot?.platform;
  if (!platform) return "Not recorded";
  return [platform.os, platform.arch].filter(Boolean).join(" / ") || "Not recorded";
}

function formatDisplaySummary(snapshot) {
  const displays = snapshot?.hardware?.displays;
  if (!Array.isArray(displays) || !displays.length) return "Not recorded";
  return `${displays.length} display${displays.length === 1 ? "" : "s"}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
