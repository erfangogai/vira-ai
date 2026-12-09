// API keys in UXP secure storage (encrypted by the OS), never in plain text; everything else in localStorage.

const { variationCount } = require("./run");
const PREFS_KEY = "fulla.prefs.v1";

const DEFAULTS = {
  provider: "custom",
  models: { custom: "" },
  custom: { name: "Custom provider", baseUrl: "", protocol: "9router", models: [], size: "auto" },
  n: 1,
  quality: "auto",
  systemPrompt: "",
  resolution: "auto", // or "1K" / "2K" / "4K" when the model offers it
};

function secure() {
  try {
    const s = require("uxp").storage.secureStorage;
    return s && typeof s.getItem === "function" ? s : null;
  } catch (_) {
    return null;
  }
}

function bytesToString(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  let s = "";
  for (let i = 0; i < v.length; i++) s += String.fromCharCode(v[i]);
  try {
    return decodeURIComponent(escape(s));
  } catch (_) {
    return s;
  }
}

/**
 * The saved key, or "". A plain-text copy left in localStorage by an early build is moved into
 * secure storage once, then erased.
 */
async function getKey(providerId) {
  const name = `fulla.key.${providerId}`;
  const s = secure();
  if (!s) return "";
  let v = "";
  try {
    v = bytesToString(await s.getItem(name)).trim();
  } catch (_) {
    /* a missing key may reject instead of resolving null */
  }
  const old = (localStorage.getItem(name) || "").trim();
  if (old) {
    if (!v) {
      await s.setItem(name, old);
      v = old;
    }
    localStorage.removeItem(name);
  }
  return v;
}

/** Save a key in secure storage, or remove it when `value` is empty. Never writes it in plain text. */
async function setKey(providerId, value) {
  const name = `fulla.key.${providerId}`;
  const v = (value || "").trim();
  const s = secure();
  if (!s) throw new Error("This Photoshop has no secure storage for keys. Update Photoshop and try again.");
  localStorage.removeItem(name); // any plain-text copy from an early build
  if (v) await s.setItem(name, v);
  else {
    try {
      await s.removeItem(name);
    } catch (_) {
      /* removing a key that was never stored may reject */
    }
  }
}

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    delete raw.editMode;
    const custom = require("./providers/custom").normalizeConfig(raw.custom || DEFAULTS.custom);
    return { ...DEFAULTS, ...raw, provider: "custom", custom,
      n: variationCount(raw.n),
      systemPrompt: typeof raw.systemPrompt === "string" ? raw.systemPrompt : "",
      models: { custom: (raw.models && raw.models.custom) || custom.models[0] || "" } };
  } catch (_) {
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {
    /* non-fatal */
  }
}

module.exports = { getKey, setKey, loadPrefs, savePrefs, DEFAULTS };
