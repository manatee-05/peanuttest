(() => {
if (window.__peanuttestOverlayLoaded) return;
window.__peanuttestOverlayLoaded = true;

const OVERLAY_ID = "peanuttest-overlay-root";

const state = {
  session: null,
  heartbeatTimer: null,
  timer: null,
  ending: false,
  pointerLeftRecorded: false,
  lastPointer: null
};

init();

async function init(attempt = 0) {
  const response = await sendMessage({ type: "GET_ACTIVE_SESSION" });
  if (!response?.ok || !response.session) {
    if (attempt < 20) {
      setTimeout(() => init(attempt + 1), 250);
    }
    return;
  }

  state.session = response.session;
  installOverlay();
  bindPageEvents();
  sendHeartbeat("overlay_loaded");
  state.heartbeatTimer = setInterval(sendHeartbeat, state.session.config.settings.heartbeatIntervalMs, "overlay_heartbeat");
  state.timer = setInterval(updateTimer, 1000);
  updateTimer();
}

function installOverlay() {
  if (document.getElementById(OVERLAY_ID)) return;

  const host = document.createElement("div");
  host.id = OVERLAY_ID;
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        color-scheme: light;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }

      .bar {
        position: fixed;
        top: 12px;
        right: 12px;
        z-index: 2147483647;
        display: flex;
        align-items: center;
        gap: 8px;
        max-width: min(620px, calc(100vw - 24px));
        border: 1px solid rgba(15, 23, 42, 0.16);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 18px 44px rgba(15, 23, 42, 0.2);
        padding: 8px;
      }

      .meta {
        display: grid;
        gap: 2px;
        min-width: 168px;
        padding: 0 6px;
      }

      .label {
        color: #0d514c;
        font-size: 11px;
        font-weight: 800;
        letter-spacing: 0;
        text-transform: uppercase;
      }

      .title {
        overflow: hidden;
        color: #17202a;
        font-size: 13px;
        font-weight: 750;
        line-height: 1.2;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .timer {
        min-width: 76px;
        border: 1px solid #d7dee4;
        border-radius: 6px;
        color: #17202a;
        font-size: 13px;
        font-variant-numeric: tabular-nums;
        font-weight: 800;
        padding: 8px 9px;
        text-align: center;
      }

      button {
        min-height: 34px;
        border: 1px solid #d7dee4;
        border-radius: 6px;
        background: #fff;
        color: #17202a;
        cursor: pointer;
        font: inherit;
        font-size: 13px;
        font-weight: 700;
        padding: 0 10px;
        white-space: nowrap;
      }

      button:hover {
        background: #f5f7f8;
      }

      .danger {
        border-color: #a83b3b;
        background: #a83b3b;
        color: #fff;
      }

      .danger:hover {
        background: #8f3030;
      }

      @media (max-width: 560px) {
        .bar {
          left: 8px;
          right: 8px;
          top: 8px;
          flex-wrap: wrap;
        }

        .meta {
          flex: 1 1 100%;
        }
      }
    </style>
    <div class="bar" role="region" aria-label="PeanutTest controls">
      <div class="meta">
        <div class="label">PeanutTest Active</div>
        <div class="title" id="testTitle"></div>
      </div>
      <div class="timer" id="timer">--:--</div>
      <button id="fullscreenButton" type="button">Fullscreen</button>
      <button id="endButton" class="danger" type="button">End Test</button>
    </div>
  `;

  document.documentElement.append(host);
  shadow.querySelector("#testTitle").textContent = state.session.config.testName;
  shadow.querySelector("#fullscreenButton").addEventListener("click", requestFullscreen);
  shadow.querySelector("#endButton").addEventListener("click", endSession);
}

function bindPageEvents() {
  document.addEventListener("pointermove", (event) => {
    state.lastPointer = {
      x: Math.round(event.clientX),
      y: Math.round(event.clientY),
      at: new Date().toISOString()
    };
  }, { capture: true });

  window.addEventListener("pointerout", handlePointerOut, { capture: true });
  window.addEventListener("mouseout", handlePointerOut, { capture: true });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      recordInfraction("runner_hidden", "medium", "The test tab became hidden.");
    }
  });

  window.addEventListener("blur", () => {
    recordInfraction("runner_blur", "medium", "The test window lost focus.");
  });

  window.addEventListener("beforeunload", () => {
    chrome.runtime.sendMessage({ type: "RUNNER_UNLOADING", payload: { sessionId: state.session.sessionId } });
  });
}

function handlePointerOut(event) {
  if (!state.session?.config?.settings?.endOnPointerLeave || state.pointerLeftRecorded) return;
  if (event.relatedTarget) return;

  const outsideViewport =
    event.clientX <= 0 ||
    event.clientY <= 0 ||
    event.clientX >= window.innerWidth ||
    event.clientY >= window.innerHeight;

  if (!outsideViewport) return;
  state.pointerLeftRecorded = true;
  recordInfraction("runner_pointer_left_window", "critical", "The pointer left the active test runner window.", {
    pointer: {
      x: Math.round(event.clientX),
      y: Math.round(event.clientY)
    },
    lastPointer: state.lastPointer,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight
    }
  });
}

async function requestFullscreen() {
  await sendMessage({
    type: "REQUEST_FULLSCREEN_WINDOW",
    payload: { sessionId: state.session.sessionId }
  });
}

async function endSession() {
  if (state.ending) return;
  state.ending = true;
  await sendMessage({
    type: "END_SESSION",
    payload: {
      sessionId: state.session.sessionId,
      reason: "student_disengaged",
      closeRunner: true
    }
  });
}

async function sendHeartbeat(reason) {
  await sendMessage({
    type: "RUNNER_HEARTBEAT",
    payload: {
      sessionId: state.session.sessionId,
      reason,
      visibilityState: document.visibilityState,
      fullscreen: Boolean(document.fullscreenElement),
      lastPointer: state.lastPointer,
      url: location.href
    }
  });
}

async function recordInfraction(type, severity, message, details = {}) {
  await sendMessage({
    type: "RECORD_INFRACTION",
    payload: {
      sessionId: state.session.sessionId,
      type,
      severity,
      message,
      details: {
        url: location.origin + location.pathname,
        ...details
      }
    }
  });
}

function updateTimer() {
  const root = document.getElementById(OVERLAY_ID)?.shadowRoot;
  const timer = root?.querySelector("#timer");
  if (!timer) return;

  if (!state.session.deadlineAt) {
    timer.textContent = "No limit";
    return;
  }

  const remainingMs = Math.max(0, new Date(state.session.deadlineAt).getTime() - Date.now());
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  timer.textContent = `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function sendMessage(message) {
  return chrome.runtime.sendMessage(message).catch(() => null);
}
})();
