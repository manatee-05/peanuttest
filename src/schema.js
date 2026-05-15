export const CONFIG_KIND = "peanuttest.config";
export const LOCKED_CONFIG_KIND = "peanuttest.config.locked";
export const RESULT_KIND = "peanuttest.sessionResult";
export const SCHEMA_VERSION = 1;
export const CONFIG_LOCK_ALGORITHM = "PBKDF2-SHA256+A256GCM";

const CONFIG_KEY_ITERATIONS = 210000;
const CONFIG_SALT_BYTES = 16;
const CONFIG_IV_BYTES = 12;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const DEFAULT_SETTINGS = {
  closeOtherTabs: true,
  endOnPointerLeave: true,
  enforceFullscreenWindow: true,
  heartbeatIntervalMs: 2000,
  maxDurationMinutes: 0,
  allowedOrigins: []
};

export function normalizeConfig(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Config must be a JSON object.");
  }

  const testName = cleanString(input.testName || input.name || "Untitled Test");
  const testUrl = cleanString(input.testUrl || input.url);
  if (!testUrl) {
    throw new Error("Config must include a testUrl.");
  }

  const url = new URL(testUrl);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("testUrl must be an http or https URL.");
  }

  const settings = {
    ...DEFAULT_SETTINGS,
    ...(input.settings && typeof input.settings === "object" ? input.settings : {})
  };

  const allowedOrigins = normalizeOrigins(settings.allowedOrigins);
  if (!allowedOrigins.includes(url.origin)) {
    allowedOrigins.unshift(url.origin);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: CONFIG_KIND,
    testName,
    testUrl: url.href,
    settings: {
      closeOtherTabs: Boolean(settings.closeOtherTabs),
      endOnPointerLeave: Boolean(settings.endOnPointerLeave),
      enforceFullscreenWindow: Boolean(settings.enforceFullscreenWindow),
      heartbeatIntervalMs: clampNumber(settings.heartbeatIntervalMs, 1000, 10000, DEFAULT_SETTINGS.heartbeatIntervalMs),
      maxDurationMinutes: clampNumber(settings.maxDurationMinutes, 0, 1440, DEFAULT_SETTINGS.maxDurationMinutes),
      allowedOrigins
    }
  };
}

export function createConfig({ testName, testUrl, closeOtherTabs, endOnPointerLeave, enforceFullscreenWindow, maxDurationMinutes, allowedOrigins }) {
  return normalizeConfig({
    kind: CONFIG_KIND,
    schemaVersion: SCHEMA_VERSION,
    testName,
    testUrl,
    settings: {
      closeOtherTabs,
      endOnPointerLeave,
      enforceFullscreenWindow,
      maxDurationMinutes,
      allowedOrigins
    }
  });
}

export async function createLockedConfig(options, unlockCode) {
  const config = createConfig(options);
  const code = requireUnlockCode(unlockCode);
  const salt = crypto.getRandomValues(new Uint8Array(CONFIG_SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(CONFIG_IV_BYTES));
  const key = await deriveConfigKey(code, salt, CONFIG_KEY_ITERATIONS, ["encrypt"]);
  const encodedConfig = textEncoder.encode(JSON.stringify(config));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encodedConfig);

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: LOCKED_CONFIG_KIND,
    protection: {
      algorithm: CONFIG_LOCK_ALGORITHM,
      iterations: CONFIG_KEY_ITERATIONS,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv)
    },
    payload: bytesToBase64(new Uint8Array(ciphertext))
  };
}

export function validateLockedConfig(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Config must be a JSON object.");
  }
  if (input.kind !== LOCKED_CONFIG_KIND) {
    throw new Error("This file is not a protected PeanutTest config.");
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    throw new Error("Unsupported protected config version.");
  }
  if (!input.protection || typeof input.protection !== "object") {
    throw new Error("Protected config is missing lock metadata.");
  }
  if (input.protection.algorithm !== CONFIG_LOCK_ALGORITHM) {
    throw new Error("Unsupported protected config algorithm.");
  }
  if (!Number.isInteger(input.protection.iterations) || input.protection.iterations < 100000) {
    throw new Error("Protected config has invalid lock metadata.");
  }
  if (!input.protection.salt || !input.protection.iv || !input.payload) {
    throw new Error("Protected config is incomplete.");
  }
  return input;
}

export async function unlockConfig(input, unlockCode) {
  const lockedConfig = validateLockedConfig(input);
  const code = requireUnlockCode(unlockCode);
  const salt = base64ToBytes(lockedConfig.protection.salt);
  const iv = base64ToBytes(lockedConfig.protection.iv);
  const payload = base64ToBytes(lockedConfig.payload);
  const key = await deriveConfigKey(code, salt, lockedConfig.protection.iterations, ["decrypt"]);

  try {
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, payload);
    return normalizeConfig(JSON.parse(textDecoder.decode(plaintext)));
  } catch {
    throw new Error("Config could not be unlocked. Check the unlock code and make sure the file was not edited.");
  }
}

export function validateResult(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Session result must be a JSON object.");
  }
  if (input.kind !== RESULT_KIND) {
    throw new Error("This file is not a PeanutTest session result.");
  }
  if (!Array.isArray(input.infractions) || !Array.isArray(input.events)) {
    throw new Error("Session result is missing event history.");
  }
  return input;
}

export function scoreSession(infractions) {
  const weights = {
    low: 2,
    medium: 7,
    high: 18,
    critical: 35
  };
  const penalty = infractions.reduce((total, item) => {
    return total + (weights[item.severity] || weights.medium);
  }, 0);
  return Math.max(0, Math.min(100, 100 - penalty));
}

export function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export async function readJsonFile(file) {
  if (!file) {
    throw new Error("Select a JSON file first.");
  }
  const text = await file.text();
  return JSON.parse(text);
}

export function resultFilename(result) {
  const student = slugify(result.studentName || "student");
  const session = slugify(result.sessionId || "session");
  return `peanuttest-result-${student}-${session}.json`;
}

export function configFilename(config) {
  if (config?.kind === LOCKED_CONFIG_KIND) {
    return "peanuttest-config-protected.json";
  }
  return `peanuttest-config-${slugify(config.testName)}.json`;
}

export function summarizeConfig(config) {
  const url = new URL(config.testUrl);
  return {
    testName: config.testName,
    testUrl: config.testUrl,
    testOrigin: url.origin,
    settings: config.settings
  };
}

function normalizeOrigins(value) {
  const items = Array.isArray(value) ? value : String(value || "").split(/\s+/);
  const origins = [];
  for (const raw of items) {
    const item = cleanString(raw);
    if (!item) continue;
    try {
      const origin = new URL(item).origin;
      if (!origins.includes(origin)) origins.push(origin);
    } catch {
      throw new Error(`Invalid allowed origin: ${item}`);
    }
  }
  return origins;
}

function cleanString(value) {
  return String(value || "").trim();
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function slugify(value) {
  return String(value || "untitled")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "untitled";
}

function requireUnlockCode(value) {
  const code = cleanString(value);
  if (code.length < 8) {
    throw new Error("Config unlock code must be at least 8 characters.");
  }
  return code;
}

async function deriveConfigKey(unlockCode, salt, iterations, keyUsages) {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(unlockCode),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256"
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    keyUsages
  );
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  try {
    const binary = atob(String(value || ""));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    throw new Error("Protected config contains invalid encoded data.");
  }
}
