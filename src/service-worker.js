import {
  RESULT_KIND,
  SCHEMA_VERSION,
  scoreSession,
  summarizeConfig,
  unlockConfig
} from "./schema.js";

const ACTIVE_SESSION_KEY = "peanuttest.activeSessionId";
const LAST_RESULT_KEY = "peanuttest.lastResult";
const RESULT_HISTORY_KEY = "peanuttest.resultHistory";
const RESULT_HISTORY_LIMIT = 50;
const ACTIVE_COOKIE_NAME = "peanuttest_active";
const alarmName = (sessionId) => `peanuttest.deadline.${sessionId}`;
const sessionKey = (sessionId) => `peanuttest.session.${sessionId}`;
const STANDARD_WEB_DEPENDENCY_HOSTS = new Set([
  "ajax.googleapis.com",
  "cdn.jsdelivr.net",
  "cdnjs.cloudflare.com",
  "cdn.tailwindcss.com",
  "code.jquery.com",
  "esm.sh",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "ga.jspm.io",
  "jspm.dev",
  "kit.fontawesome.com",
  "maxcdn.bootstrapcdn.com",
  "stackpath.bootstrapcdn.com",
  "unpkg.com",
  "use.fontawesome.com"
]);

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("app.html") });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

chrome.tabs.onCreated.addListener((tab) => {
  withActiveSession((session) => handleUnexpectedTab(session, tab, "tab_created"));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (["loading", "complete"].includes(changeInfo.status) || changeInfo.url) {
    withActiveSession(async (session) => {
      const currentTab = tab || { id: tabId };
      if (currentTab.id === session.runnerTabId) {
        await handleRunnerTabUpdate(session, currentTab, changeInfo);
        return;
      }
      await handleUnexpectedTab(session, currentTab, "tab_updated");
    });
  }
});

chrome.system?.display?.onDisplayChanged?.addListener(() => {
  withActiveSession((session) => handleDisplayChanged(session));
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  withActiveSession(async (session) => {
    if (session.status !== "active" || activeInfo.tabId === session.runnerTabId) return;
    await compromiseAndFinish(session, "runner_tab_backgrounded", "The active test tab moved to the background.", {
      activeTabId: activeInfo.tabId,
      windowId: activeInfo.windowId
    });
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  withActiveSession(async (session) => {
    if (session.runnerTabId === tabId && session.status === "active") {
      await recordInfraction(session, {
        type: "runner_tab_closed",
        severity: "critical",
        message: "The active test runner tab was closed before the student ended the session."
      });
      await finishSession(session, "runner_tab_closed", { closeRunner: false });
    }
  });
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  withActiveSession(async (session) => {
    if (session.status !== "active") return;
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      await compromiseAndFinish(session, "browser_focus_lost", "Chrome lost focus during the active test session, which can indicate another app or OS surface became active.", {
        focusedWindowId: windowId
      });
      return;
    }
    if (session.runnerWindowId && windowId !== session.runnerWindowId) {
      await compromiseAndFinish(session, "runner_window_backgrounded", "Focus moved away from the test runner window.", {
        focusedWindowId: windowId
      });
    }
  });
});

chrome.windows.onBoundsChanged.addListener((changedWindow) => {
  withActiveSession(async (session) => {
    if (session.status !== "active") return;
    if (changedWindow.id !== session.runnerWindowId) return;
    await checkRunnerWindowState(session);
    await setSession(session);
  });
});

chrome.windows.onRemoved.addListener((windowId) => {
  withActiveSession(async (session) => {
    if (session.status === "active" && windowId === session.runnerWindowId) {
      await recordInfraction(session, {
        type: "runner_window_closed",
        severity: "critical",
        message: "The active test runner window was closed before the session ended."
      });
      await finishSession(session, "runner_window_closed", { closeRunner: false });
    }
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  const sessionId = alarm.name.startsWith("peanuttest.deadline.") ? alarm.name.replace("peanuttest.deadline.", "") : "";
  if (!sessionId) return;
  getSession(sessionId).then(async (session) => {
    if (!session || session.status !== "active") return;
    await recordInfraction(session, {
      type: "time_limit_reached",
      severity: "critical",
      message: "The configured PeanutTest time limit was reached."
    }, { save: false });
    await finishSession(session, "time_limit_reached", { closeRunner: true });
  }).catch(() => {});
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "START_SESSION":
      return startSession(message.payload || {}, sender);
    case "GET_ACTIVE_SESSION":
      return getActiveSessionResponse(sender);
    case "GET_SESSION":
      return getSessionResponse(message.payload?.sessionId);
    case "GET_LAST_RESULT":
      return getLastResultResponse();
    case "GET_RESULT_HISTORY":
      return getResultHistoryResponse();
    case "CLEAR_RESULT_HISTORY":
      return clearResultHistoryResponse();
    case "RUNNER_HEARTBEAT":
      return runnerHeartbeat(message.payload || {}, sender);
    case "RECORD_INFRACTION":
      return recordInfractionMessage(message.payload || {});
    case "END_SESSION":
      return endSessionMessage(message.payload || {});
    case "RUNNER_UNLOADING":
      return runnerUnloading(message.payload || {});
    case "REQUEST_FULLSCREEN_WINDOW":
      return requestFullscreenWindow(message.payload || {}, sender);
    case "CLOSE_RUNNER":
      return closeRunner(sender);
    default:
      return { ok: false, error: "Unknown message type." };
  }
}

async function startSession(payload, sender) {
  const config = await unlockConfig(payload.lockedConfig, payload.unlockCode);
  const studentName = String(payload.studentName || "").trim();
  if (!studentName) {
    throw new Error("Student name is required.");
  }
  if (payload.environmentConsent !== true) {
    throw new Error("Environment monitoring consent is required before a test session can start.");
  }

  const existing = await getActiveSession();
  if (existing?.status === "active") {
    throw new Error("A PeanutTest session is already active.");
  }

  const sessionId = crypto.randomUUID();
  const now = new Date().toISOString();
  const deadlineAt = config.settings.maxDurationMinutes
    ? new Date(Date.now() + config.settings.maxDurationMinutes * 60 * 1000).toISOString()
    : null;
  const cookieEvents = await setConfigCookies(config, true);
  let runnerWindow;
  try {
    runnerWindow = await chrome.windows.create({
      url: config.testUrl,
      type: "popup",
      focused: true,
      state: config.settings.enforceFullscreenWindow ? "fullscreen" : "maximized"
    });
  } catch (error) {
    await setConfigCookies(config, false);
    throw error;
  }

  const runnerTabs = runnerWindow.tabs?.length
    ? runnerWindow.tabs
    : await chrome.tabs.query({ windowId: runnerWindow.id });
  const runnerTabId = runnerTabs[0]?.id || null;
  const session = {
    sessionId,
    studentName,
    config,
    environmentSnapshot: await collectEnvironmentSnapshot(),
    status: "active",
    startedAt: now,
    deadlineAt,
    endedAt: null,
    runnerTabId,
    runnerWindowId: runnerWindow.id,
    launcherTabId: sender?.tab?.id || null,
    events: [
      event("session_started", "Session started.", {
        runnerTabId,
        runnerWindowId: runnerWindow.id,
        deadlineAt
      }),
      event("environment_snapshot_recorded", "Chrome environment snapshot was recorded with student consent.", {
        capabilities: environmentCapabilitySummary()
      }),
      ...cookieEvents
    ],
    infractions: []
  };

  await setSession(session);
  await chrome.storage.local.set({ [ACTIVE_SESSION_KEY]: sessionId });
  if (deadlineAt) {
    await chrome.alarms.create(alarmName(sessionId), { when: new Date(deadlineAt).getTime() });
  }
  await injectRunnerOverlay(session, "session_started");
  await forceRunnerFullscreen(session, "session_started");
  await enforceSession(session, "session_started");
  await setSession(session);
  return { ok: true, sessionId };
}

async function getActiveSessionResponse(sender) {
  const session = await getActiveSession();
  if (!session || session.status !== "active") return { ok: true, session: null };
  if (sender?.tab?.id !== session.runnerTabId) return { ok: true, session: null };
  return { ok: true, session: publicSession(session) };
}

async function getSessionResponse(sessionId) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error("Session not found.");
  }
  return { ok: true, session: publicSession(session) };
}

async function getLastResultResponse() {
  const data = await chrome.storage.local.get(LAST_RESULT_KEY);
  return { ok: true, result: data[LAST_RESULT_KEY] || null };
}

async function getResultHistoryResponse() {
  const data = await chrome.storage.local.get(RESULT_HISTORY_KEY);
  const results = Array.isArray(data[RESULT_HISTORY_KEY]) ? data[RESULT_HISTORY_KEY] : [];
  return { ok: true, results };
}

async function clearResultHistoryResponse() {
  const data = await chrome.storage.local.get(null);
  const completedSessionKeys = Object.entries(data)
    .filter(([key, value]) => key.startsWith("peanuttest.session.") && value?.status !== "active")
    .map(([key]) => key);

  await chrome.storage.local.remove([
    RESULT_HISTORY_KEY,
    LAST_RESULT_KEY,
    ...completedSessionKeys
  ]);
  return { ok: true };
}

async function runnerHeartbeat(payload, sender) {
  const session = await getSession(payload.sessionId);
  if (!session || session.status !== "active") return { ok: true };
  if (isPastDeadline(session)) {
    await recordInfraction(session, {
      type: "time_limit_reached",
      severity: "critical",
      message: "The configured PeanutTest time limit was reached."
    }, { save: false });
    await finishSession(session, "time_limit_reached", { closeRunner: true });
    return { ok: true };
  }

  const patch = {};
  if (sender?.tab?.id && sender.tab.id !== session.runnerTabId) {
    patch.runnerTabId = sender.tab.id;
  }
  if (sender?.tab?.windowId && sender.tab.windowId !== session.runnerWindowId) {
    patch.runnerWindowId = sender.tab.windowId;
  }
  if (Object.keys(patch).length) {
    Object.assign(session, patch);
  }

  session.events.push(event("runner_heartbeat", "Runner heartbeat received.", {
    reason: payload.reason,
    visibilityState: payload.visibilityState,
    fullscreen: payload.fullscreen,
    lastPointer: payload.lastPointer || null,
    url: scrubUrl(payload.url || "")
  }));
  await checkRunnerWindowState(session);
  await checkRunnerNavigation(session, payload.url);
  await enforceSession(session, payload.reason || "heartbeat");
  await setSession(session);
  return { ok: true };
}

async function recordInfractionMessage(payload) {
  const session = await getSession(payload.sessionId);
  if (!session || session.status !== "active") return { ok: true };
  if (payload.type === "runner_hidden") {
    const result = await compromiseAndFinish(session, "runner_tab_hidden", payload.message || "The active test tab became hidden.", payload.details || {});
    return { ok: true, result };
  }
  if (payload.type === "runner_pointer_left_window") {
    const result = await compromiseAndFinish(session, "runner_pointer_left_window", payload.message || "The pointer left the active test runner window.", payload.details || {});
    return { ok: true, result };
  }
  await recordInfraction(session, {
    type: payload.type || "runner_event",
    severity: payload.severity || "medium",
    message: payload.message || "Runner reported an event.",
    details: payload.details || {}
  });
  return { ok: true };
}

async function endSessionMessage(payload) {
  const session = await getSession(payload.sessionId);
  if (!session) {
    throw new Error("Session not found.");
  }
  const result = await finishSession(session, payload.reason || "student_disengaged", {
    closeRunner: Boolean(payload.closeRunner)
  });
  return { ok: true, result };
}

async function runnerUnloading(payload) {
  const session = await getSession(payload.sessionId);
  if (!session || session.status !== "active") return { ok: true };
  session.events.push(event("runner_unloading", "Runner page started unloading."));
  await setSession(session);
  return { ok: true };
}

async function requestFullscreenWindow(payload, sender) {
  const session = await getSession(payload.sessionId);
  if (!session || session.status !== "active") return { ok: true };
  const windowId = sender?.tab?.windowId || session.runnerWindowId;
  if (!windowId) return { ok: true };
  await chrome.windows.update(windowId, { state: "fullscreen", focused: true });
  session.events.push(event("fullscreen_requested", "Fullscreen window mode was requested from the overlay."));
  await setSession(session);
  return { ok: true };
}

async function closeRunner(sender) {
  if (sender?.tab?.id) {
    setTimeout(() => {
      chrome.tabs.remove(sender.tab.id).catch(() => {});
    }, 250);
  }
  return { ok: true };
}

async function handleUnexpectedTab(session, tab, reason) {
  if (!session || session.status !== "active" || !tab?.id) return;
  if (tab.id === session.runnerTabId) return;
  if (tab.id === session.launcherTabId && reason === "tab_updated") return;

  const url = tab.pendingUrl || tab.url || "";
  if (url.startsWith("chrome-extension://") && url.includes(chrome.runtime.id)) return;

  await recordInfraction(session, {
    type: "unauthorized_tab",
    severity: "high",
    message: "A non-runner tab was detected during the active test session.",
    details: { tabId: tab.id, reason, url: scrubUrl(url) }
  }, { save: false });

  if (session.config.settings.closeOtherTabs) {
    try {
      await chrome.tabs.remove(tab.id);
      session.events.push(event("tab_closed", "Closed a non-runner tab.", { tabId: tab.id, reason }));
    } catch (error) {
      await recordInfraction(session, {
        type: "tab_close_failed",
        severity: "medium",
        message: "The extension could not close a non-runner tab.",
        details: { tabId: tab.id, error: error.message }
      }, { save: false });
    }
  }
  await setSession(session);
}

async function handleRunnerTabUpdate(session, tab, changeInfo) {
  if (!session || session.status !== "active") return;
  const url = changeInfo.url || tab.pendingUrl || tab.url || "";
  if (url) {
    await checkRunnerNavigation(session, url);
  }
  if (changeInfo.status === "complete") {
    await injectRunnerOverlay(session, "runner_tab_complete");
  }
  await setSession(session);
}

async function enforceSession(session, reason) {
  if (!session || session.status !== "active") return;
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    await handleUnexpectedTab(session, tab, reason);
  }
}

async function injectRunnerOverlay(session, reason) {
  if (!session?.runnerTabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId: session.runnerTabId },
      files: ["src/test-overlay.js"]
    });
    session.events.push(event("overlay_injected", "PeanutTest overlay was injected into the runner tab.", {
      reason,
      tabId: session.runnerTabId
    }));
  } catch (error) {
    session.events.push(event("overlay_injection_deferred", "PeanutTest overlay injection was deferred or blocked.", {
      reason,
      tabId: session.runnerTabId,
      error: error.message
    }));
  }
}

async function handleDisplayChanged(session) {
  if (!session || session.status !== "active") return;
  const currentDisplays = await collectDisplaySnapshot();
  const initialDisplays = session.environmentSnapshot?.hardware?.displays || [];
  session.events.push(event("display_state_checked", "Chrome reported a display configuration change.", {
    initialDisplayCount: initialDisplays.length,
    currentDisplayCount: currentDisplays.length
  }));
  if (currentDisplays.length !== initialDisplays.length) {
    await recordInfraction(session, {
      type: "display_count_changed",
      severity: "high",
      message: "Chrome reported that the device display count changed during the test session.",
      details: {
        initialDisplayCount: initialDisplays.length,
        currentDisplayCount: currentDisplays.length
      }
    }, { save: false });
  }
  await setSession(session);
}

async function checkRunnerNavigation(session, url) {
  if (!url) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return;
  if (session.config.settings.allowedOrigins.includes(parsed.origin)) return;
  if (isStandardWebDependencyOrigin(parsed)) {
    recordStandardDependencyOriginAccess(session, parsed, url);
    return;
  }
  if (session.infractions.some((item) => item.type === "runner_disallowed_origin" && item.details?.origin === parsed.origin)) return;
  await recordInfraction(session, {
    type: "runner_disallowed_origin",
    severity: "high",
    message: "The test window navigated to an origin outside the proctor config.",
    details: { origin: parsed.origin, url: scrubUrl(url) }
  }, { save: false });
}

function isStandardWebDependencyOrigin(url) {
  return STANDARD_WEB_DEPENDENCY_HOSTS.has(url.hostname.toLowerCase());
}

function recordStandardDependencyOriginAccess(session, parsedUrl, url) {
  if (session.events.some((item) => item.type === "standard_dependency_origin_allowed" && item.details?.origin === parsedUrl.origin)) return;
  session.events.push(event("standard_dependency_origin_allowed", "Common web dependency origin was allowed during the session.", {
    origin: parsedUrl.origin,
    url: scrubUrl(url)
  }));
}

async function checkRunnerWindowState(session) {
  if (!session.config.settings.enforceFullscreenWindow || !session.runnerWindowId) return;
  try {
    const runnerWindow = await chrome.windows.get(session.runnerWindowId);
    if (runnerWindow.state === "fullscreen") return;
    if (!session.infractions.some((item) => item.type === "runner_window_not_fullscreen")) {
      await recordInfraction(session, {
        type: "runner_window_not_fullscreen",
        severity: "medium",
        message: "The runner window was not in Chrome fullscreen state during the session.",
        details: { windowState: runnerWindow.state }
      }, { save: false });
    }
    await forceRunnerFullscreen(session, "window_state_check");
  } catch (error) {
    if (session.infractions.some((item) => item.type === "runner_window_check_failed")) return;
    await recordInfraction(session, {
      type: "runner_window_check_failed",
      severity: "medium",
      message: "The extension could not verify the runner window state.",
      details: { error: error.message }
    }, { save: false });
  }
}

async function forceRunnerFullscreen(session, reason) {
  if (!session.config.settings.enforceFullscreenWindow || !session.runnerWindowId) return;
  try {
    await chrome.windows.update(session.runnerWindowId, { state: "fullscreen", focused: true });
    session.events.push(event("fullscreen_enforced", "Fullscreen window mode was enforced.", { reason }));
  } catch (error) {
    await recordInfraction(session, {
      type: "fullscreen_enforce_failed",
      severity: "medium",
      message: "The extension could not enforce fullscreen window mode.",
      details: { reason, error: error.message }
    }, { save: false });
  }
}

async function compromiseAndFinish(session, reason, message, details = {}) {
  if (!session || session.status !== "active") return null;
  session.environmentCompromised = true;
  await recordInfraction(session, {
    type: reason,
    severity: "critical",
    message,
    details
  }, { save: false });
  return finishSession(session, "environment_compromised", { closeRunner: true });
}

async function recordInfraction(session, infraction, options = {}) {
  const item = {
    time: new Date().toISOString(),
    type: String(infraction.type || "infraction"),
    severity: normalizeSeverity(infraction.severity),
    message: String(infraction.message || ""),
    details: infraction.details || {}
  };
  session.infractions.push(item);
  session.events.push(event("infraction_recorded", item.message, {
    type: item.type,
    severity: item.severity
  }));
  if (options.save !== false) {
    await setSession(session);
  }
  return item;
}

async function finishSession(session, reason, options = {}) {
  if (session.status !== "active") {
    return buildResult(session, reason);
  }

  session.status = reason || "ended";
  session.endedAt = new Date().toISOString();
  session.events.push(event("session_ended", "Session ended.", { reason }));
  await setSessionCookies(session, false);
  const result = buildResult(session, reason);
  session.result = result;
  await setSession(session);
  await chrome.storage.local.set({ [LAST_RESULT_KEY]: result });
  await appendResultHistory(result);
  await chrome.storage.local.remove(ACTIVE_SESSION_KEY);
  await chrome.alarms.clear(alarmName(session.sessionId));

  if (options.closeRunner && session.runnerTabId) {
    try {
      await chrome.tabs.remove(session.runnerTabId);
    } catch {
      // The tab may already be gone; the recorded session result is the source of truth.
    }
  }
  return result;
}

function buildResult(session, reason) {
  return {
    kind: RESULT_KIND,
    schemaVersion: SCHEMA_VERSION,
    sessionId: session.sessionId,
    studentName: session.studentName,
    configSummary: summarizeConfig(session.config),
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    status: session.status,
    endReason: reason,
    environmentCompromised: Boolean(session.environmentCompromised || reason === "environment_compromised"),
    environmentSnapshot: session.environmentSnapshot || null,
    durationMs: session.endedAt && session.startedAt
      ? new Date(session.endedAt).getTime() - new Date(session.startedAt).getTime()
      : null,
    integrityScore: scoreSession(session.infractions),
    infractions: session.infractions,
    events: session.events
  };
}

async function appendResultHistory(result) {
  const data = await chrome.storage.local.get(RESULT_HISTORY_KEY);
  const history = Array.isArray(data[RESULT_HISTORY_KEY]) ? data[RESULT_HISTORY_KEY] : [];
  const nextHistory = [
    result,
    ...history.filter((item) => item.sessionId !== result.sessionId)
  ].slice(0, RESULT_HISTORY_LIMIT);
  await chrome.storage.local.set({ [RESULT_HISTORY_KEY]: nextHistory });
}

async function withActiveSession(callback) {
  try {
    const session = await getActiveSession();
    if (session) await callback(session);
  } catch {
    // Event listeners should never throw back into Chrome's extension runtime.
  }
}

async function getActiveSession() {
  const data = await chrome.storage.local.get(ACTIVE_SESSION_KEY);
  const sessionId = data[ACTIVE_SESSION_KEY];
  return sessionId ? getSession(sessionId) : null;
}

async function getSession(sessionId) {
  if (!sessionId) return null;
  const data = await chrome.storage.local.get(sessionKey(sessionId));
  return data[sessionKey(sessionId)] || null;
}

async function setSession(session) {
  await chrome.storage.local.set({ [sessionKey(session.sessionId)]: session });
}

function publicSession(session) {
  return {
    sessionId: session.sessionId,
    studentName: session.studentName,
    config: {
      testName: session.config.testName,
      settings: {
        heartbeatIntervalMs: session.config.settings.heartbeatIntervalMs,
        endOnPointerLeave: session.config.settings.endOnPointerLeave
      }
    },
    status: session.status,
    startedAt: session.startedAt,
    deadlineAt: session.deadlineAt
  };
}

function event(type, message, details = {}) {
  return {
    time: new Date().toISOString(),
    type,
    message,
    details
  };
}

function normalizeSeverity(value) {
  return ["low", "medium", "high", "critical"].includes(value) ? value : "medium";
}

async function collectEnvironmentSnapshot() {
  const [platform, cpu, memory, displays] = await Promise.all([
    readChromeApi((done) => chrome.runtime.getPlatformInfo(done)),
    chrome.system?.cpu?.getInfo ? readChromeApi((done) => chrome.system.cpu.getInfo(done)) : null,
    chrome.system?.memory?.getInfo ? readChromeApi((done) => chrome.system.memory.getInfo(done)) : null,
    collectDisplaySnapshot()
  ]);

  return {
    capturedAt: new Date().toISOString(),
    platform: sanitizePlatformInfo(platform),
    browser: {
      userAgent: globalThis.navigator?.userAgent || "unknown",
      language: globalThis.navigator?.language || "unknown"
    },
    hardware: {
      cpu: sanitizeCpuInfo(cpu),
      memory: sanitizeMemoryInfo(memory),
      displays
    },
    privacyBoundary: {
      screenshotsCaptured: false,
      outsideAppNamesCaptured: false,
      globalProcessListCaptured: false
    }
  };
}

async function collectDisplaySnapshot() {
  if (!chrome.system?.display?.getInfo) return [];
  const displays = await readChromeApi((done) => chrome.system.display.getInfo(done));
  if (!Array.isArray(displays)) return [];
  return displays.map((display) => ({
    isPrimary: Boolean(display.isPrimary),
    isInternal: Boolean(display.isInternal),
    isEnabled: display.isEnabled !== false,
    rotation: Number(display.rotation || 0),
    width: Number(display.bounds?.width || 0),
    height: Number(display.bounds?.height || 0),
    workAreaWidth: Number(display.workArea?.width || 0),
    workAreaHeight: Number(display.workArea?.height || 0)
  }));
}

async function readChromeApi(call) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(chrome.runtime?.lastError ? null : value || null);
    };

    try {
      const result = call(finish);
      if (result && typeof result.then === "function") {
        result.then(finish).catch(() => finish(null));
      }
    } catch {
      finish(null);
    }
  });
}

function sanitizePlatformInfo(info) {
  if (!info || typeof info !== "object") return null;
  return {
    os: info.os || "unknown",
    arch: info.arch || "unknown",
    naclArch: info.nacl_arch || "unknown"
  };
}

function sanitizeCpuInfo(info) {
  if (!info || typeof info !== "object") return null;
  return {
    archName: info.archName || "unknown",
    modelName: info.modelName || "unknown",
    numOfProcessors: Number(info.numOfProcessors || 0),
    features: Array.isArray(info.features) ? info.features.slice(0, 24) : []
  };
}

function sanitizeMemoryInfo(info) {
  if (!info || typeof info !== "object") return null;
  return {
    capacityGb: bytesToRoundedGb(info.capacity),
    availableCapacityGb: bytesToRoundedGb(info.availableCapacity)
  };
}

function environmentCapabilitySummary() {
  return {
    chromeTabAndWindowFocus: true,
    chromeDisplayChanges: Boolean(chrome.system?.display?.onDisplayChanged),
    chromeHardwareSnapshot: Boolean(chrome.system?.cpu && chrome.system?.memory && chrome.system?.display),
    screenshotsCaptured: false,
    outsideAppNamesCaptured: false
  };
}

function bytesToRoundedGb(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  return Math.round((bytes / 1024 ** 3) * 10) / 10;
}

function scrubUrl(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.slice(0, 120);
  }
}

async function setSessionCookies(session, active) {
  const cookieEvents = await setConfigCookies(session.config, active);
  session.events.push(...cookieEvents);
}

async function setConfigCookies(config, active) {
  const value = active ? "true" : "false";
  const events = [];
  const urls = config.settings.allowedOrigins.map((origin) => {
    try {
      return new URL("/", origin).href;
    } catch {
      return null;
    }
  }).filter(Boolean);

  if (!urls.includes(config.testUrl)) {
    urls.unshift(config.testUrl);
  }

  await Promise.all(urls.map((url) => chrome.cookies.set({
    url,
    name: ACTIVE_COOKIE_NAME,
    value,
    path: "/",
    sameSite: "lax",
    expirationDate: Math.floor(Date.now() / 1000) + (active ? 60 * 60 * 24 : 60 * 10)
  }).catch((error) => {
    events.push(event("active_cookie_failed", "Could not update active-session cookie.", {
      url: scrubUrl(url),
      active,
      error: error.message
    }));
  })));
  return events;
}

function isPastDeadline(session) {
  return Boolean(session.deadlineAt && Date.now() >= new Date(session.deadlineAt).getTime());
}
