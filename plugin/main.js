// Panel controller: wires the UI to settings, the pipeline and Photoshop.

const ps = require("./src/photoshop");
const { PROVIDERS, getProvider, configureProvider } = require("./src/providers/index");
const { runGeneration, UserError } = require("./src/pipeline");
const settings = require("./src/settings");
const { toBase64 } = require("./src/bytes");
const { errorReport, reportBugUrl } = require("./src/report");
const { createRunGate, MAX_VARIATIONS, variationCount } = require("./src/run");
const { normalizeConfig } = require("./src/providers/custom");
const { filterItems, modelMenuItems } = require("./src/menu");
const { helpMenu } = require("./src/help");
const { latestRelease } = require("./src/update");
const releaseRepository = require("./src/release-config");
const references = require("./src/references");
const { encodePng } = require("./src/png");

const $ = (id) => document.getElementById(id);
let prefs = settings.loadPrefs();
configureProvider(prefs.custom);
const gate = createRunGate(); // one run at a time; Cancel; double clicks (src/run.js)
let lastRun = null;
let editingResult = false;

// ---------- chips ----------

/** The model in use: the provider's saved choice, or its default when that is no longer in the catalogue. */
function currentModel() {
  const provider = getProvider(prefs.provider);
  if (!provider.models.some((m) => m.id === prefs.models[provider.id])) prefs.models[provider.id] = provider.defaultModel;
  return prefs.models[provider.id];
}

/** Output controls supported by the selected model. */
function currentOffer() {
  const provider = getProvider(prefs.provider);
  const model = currentModel();
  const sizes = provider.outputSizes(model);
  const legacySize = prefs.outputSize === undefined ? prefs.custom.size : null;
  return {
    sizes: legacySize && !sizes.includes(legacySize) ? [...sizes, legacySize] : sizes,
    qualities: provider.qualityLevels(model),
  };
}

function currentOutputSize(sizes) {
  const size = prefs.outputSize ?? prefs.custom.size;
  return sizes.includes(size) ? size : "auto";
}

/** The model button: the provider's badge ("OR", "G", "OA": a model may come from several providers) and the model's name. */
function renderChips() {
  const provider = getProvider(prefs.provider);
  $("modelBadge").textContent = provider.badge;
  $("modelName").textContent = modelLabel(provider, currentModel()) || "Choose a model";
  renderOptions();
}

// ---------- render ----------

// The Generate tab shows the last run's progress, results or error below the prompt.

/** The message line of the run card; shows the card. */
function setStatus(text, kind) {
  const s = $("status");
  s.textContent = text || "";
  s.className = kind === "error" ? "status error" : "status";
  s.hidden = !text;
  showDetails("");
  if (text) showCard();
}

// The last error's report, for "Report a bug" (null once cleared, or with no error to report).
let lastErrorInfo = null;

/** The "Details" button under an error, with its text (folded); "" removes it, with `info`. */
function showDetails(text, info) {
  $("details").hidden = !text;
  $("detailsText").value = text || "";
  foldDetails();
  lastErrorInfo = (text && info) || null;
}

// Folded whenever a menu opens: the native text field would draw over the menu.
function foldDetails() {
  $("detailsText").hidden = true;
  $("detailsToggle").querySelector(".obtn-in").textContent = "Details";
}

function versions() {
  const v = { plugin: "", host: "" };
  try {
    const uxp = require("uxp");
    v.plugin = uxp.versions.plugin || "";
    // app.version came back empty in Photoshop (Beta) 28.0.1 (a report said "Photoshop ?", 2026-11-12).
    v.host = (uxp.host && uxp.host.version) || require("photoshop").app.version || "";
  } catch (_) {
    /* the report then says "dev" / "?" */
  }
  return v;
}

function showCard() {
  $("runCard").hidden = false;
}

/** Clear the card for a new run. */
function resetCard() {
  for (const id of ["resultActions", "results", "runProgress"]) $(id).hidden = true;
  setStatus("");
  showCard();
}

/** "Nano Banana 2.1": the catalogue name. */
function modelLabel(provider, id) {
  const m = provider.models.find((x) => x.id === id);
  return m ? m.label : id;
}

// Locked while a run is going: what was sent is what the card shows.
const LOCKED = ["prompt", "modelChip", "refsChip", "systemPrompt"];
const ROUTER_COOLDOWN_MS = 30_000;
let generateCooldownUntil = 0;
let generateCooldownTimer = null;

function renderGenerateButton() {
  const g = $("generate");
  const remaining = Math.ceil(Math.max(0, generateCooldownUntil - Date.now()) / 1000);
  g.textContent = gate.busy ? "Cancel" : remaining ? `Generate (${remaining}s)` : "Generate";
  g.setAttribute("variant", gate.busy ? "secondary" : "cta");
  if ((!gate.busy && remaining) || editingResult) g.setAttribute("disabled", "");
  else g.removeAttribute("disabled");
  $("runRetry").textContent = remaining ? `Retry (${remaining}s)` : "Retry";
  for (const id of ["runDiscard", "runRetry", "runDone"]) {
    const disabled = gate.busy || editingResult || (id === "runRetry" && (remaining || !lastRun?.retry));
    if (disabled) $(id).setAttribute("disabled", "");
    else $(id).removeAttribute("disabled");
  }
  if (!remaining && generateCooldownTimer !== null) {
    clearInterval(generateCooldownTimer);
    generateCooldownTimer = null;
  }
}

function setBusy(b) {
  closeMenu();
  renderGenerateButton();
  $("generationOptions").setAttribute("aria-disabled", String(b));
  renderOptions();
  for (const id of LOCKED) {
    const e = $(id);
    if (e && b) e.setAttribute("disabled", "");
    else if (e) e.removeAttribute("disabled");
  }
}

let activeTab = "generate";
const GENERATION_TABS = ["generate", "options"];

function showTab(tab) {
  activeTab = tab;
  for (const id of GENERATION_TABS) {
    const control = $(`tab-${id}`);
    control.setAttribute("aria-selected", String(tab === id));
    control.setAttribute("tabindex", tab === id ? "0" : "-1");
  }
  showProvider(false);
}

function showProvider(open) {
  const providerPage = $("page-providers");
  closeMenu();
  $("generationTabs").hidden = open;
  $("page-generate").hidden = open || activeTab !== "generate";
  $("page-options").hidden = open || activeTab !== "options";
  providerPage.hidden = !open;
  if (open) {
    providerPage.scrollTop = 0;
    renderProviders();
  }
}

function persist() {
  settings.savePrefs(prefs);
}

// ---------- results ----------

function dataUrl(r) {
  return `data:${r.mime || "image/png"};base64,${toBase64(r.bytes)}`;
}

function renderThumbs(results) {
  const box = $("thumbs");
  box.innerHTML = "";
  $("results").hidden = results.length < 2;
  if (results.length < 2) return;
  results.forEach((r, i) => {
    const div = document.createElement("div");
    div.className = i === lastRun.active ? "thumb active" : "thumb";
    const img = document.createElement("img");
    img.src = dataUrl(r);
    const frame = el("div", { class: "result-frame" });
    frame.appendChild(img);
    div.appendChild(frame);
    div.addEventListener("click", () => chooseVariation(i));
    box.appendChild(div);
  });
}

async function chooseVariation(i) {
  if (!lastRun || gate.busy || editingResult || i === lastRun.active) return;
  editingResult = true;
  renderGenerateButton();
  try {
    await ps.showVariation(lastRun.placed, lastRun.results[i]);
    lastRun.active = i;
    document.querySelectorAll(".thumb").forEach((t, k) => (t.className = k === i ? "thumb active" : "thumb"));
  } catch (e) {
    setStatus(`Couldn't switch variation: ${e.message || e}`, "error");
  } finally {
    editingResult = false;
    renderGenerateButton();
  }
}

function finishRun(clearPrompt) {
  if (clearPrompt && $("prompt").value === lastRun.jobOptions.prompt) $("prompt").value = "";
  lastRun = null;
  $("runCard").hidden = true;
  $("thumbs").innerHTML = "";
}

async function discardRun() {
  if (!lastRun || gate.busy || editingResult) return;
  editingResult = true;
  renderGenerateButton();
  try {
    await ps.discardResult(lastRun.placed);
    finishRun(false);
  } catch (e) {
    setStatus(`Couldn't discard the result: ${e.message || e}`, "error");
  } finally {
    editingResult = false;
    renderGenerateButton();
  }
}

// ---------- generate ----------

// "Open a document first" / "Make a selection first" go away by themselves once the user has done
// it: the panel checks Photoshop every second while such a message shows (a cheap read).
let readyWatch = null;

function stopReadyWatch() {
  clearInterval(readyWatch);
  readyWatch = null;
}

function watchUntilReady(code) {
  stopReadyWatch();
  readyWatch = setInterval(async () => {
    if (gate.busy) return stopReadyWatch();
    try {
      const doc = await ps.getDocument();
      const ready = doc && (code === "noDocument" || (await ps.getSelectionBounds(doc.id)));
      if (!ready) return;
      stopReadyWatch();
      setStatus("");
      $("runCard").hidden = !lastRun;
    } catch (_) {
      /* try again next second */
    }
  }, 1000);
}
// The network used by generations; the self-test swaps it for a fake so its runs are free.
const generationNet = { fetch: (url, init) => fetch(url, init) };

async function generate(retryRun = null, trace) {
  if (editingResult || Date.now() < generateCooldownUntil) return;
  if (retryRun && (gate.busy || !retryRun.retry)) return;
  if (retryRun && (prefs.custom.baseUrl !== retryRun.baseUrl || prefs.custom.protocol !== retryRun.protocol)) {
    return setStatus("The provider address or API format changed. Select an area and click Generate to use the current provider.", "error");
  }
  const click = gate.click(); // busy at once: nothing is awaited before this
  if (click !== "start") return;
  let timer = null;
  try {
    const baseUrl = prefs.custom.baseUrl;
    const protocol = prefs.custom.protocol;
    const offer = currentOffer();
    const jobOptions = retryRun?.jobOptions || {
      provider: getProvider(prefs.provider),
      model: currentModel(),
      prompt: $("prompt").value || "",
      systemPrompt: $("systemPrompt").value || "",
      n: variationCount(prefs.n),
      quality: offer.qualities.includes(prefs.quality) ? prefs.quality : "auto",
      outputSize: prefs.outputSize === undefined ? undefined : currentOutputSize(offer.sizes),
    };
    const { provider, model, prompt, n } = jobOptions;
    const noteGatewayError = (error) => {
      if (protocol !== "9router" || error.name !== "ProviderError" || error.status !== 502 || gate.cancelled()) return;
      if (Date.now() < generateCooldownUntil) return;
      generateCooldownUntil = Date.now() + ROUTER_COOLDOWN_MS;
      if (generateCooldownTimer === null) generateCooldownTimer = setInterval(renderGenerateButton, 250);
    };
    resetCard();
    setBusy(true);
    const apiKey = await settings.getKey(provider.id);
    if (!prefs.custom.baseUrl || !model) {
      const msg = "Save your custom provider URL and image model first.";
      setStatus(msg, "error");
      showProvider(true);
      return providerMessage(provider, msg, "error");
    }
    if (prompt.length > 4000) return setStatus("Prompt is too long (4,000 characters max).", "error");
    if (gate.cancelled()) return setStatus("Cancelled. Nothing was changed.");

    stopReadyWatch();
    const started = Date.now();
    $("runProgress").hidden = false;
    const tick = () => {
      const elapsed = Date.now() - started;
      const label = `${Math.floor(elapsed / 1000)} s`;
      if ($("runTime").textContent !== label) $("runTime").textContent = label;
      const position = (1 - Math.cos((elapsed % 1900) / 1900 * 2 * Math.PI)) / 2;
      const width = $("runBar").clientWidth || 200;
      $("runBarFill").style.marginLeft = `${(width * position * 0.72).toFixed(2)}px`;
    };
    tick();
    timer = setInterval(tick, 24);
    try {
      const out = await runGeneration({
        ps,
        ...jobOptions,
        fetch: (url, init) => generationNet.fetch(url, init),
        apiKey,
        modelName: modelLabel(provider, model),
        retry: retryRun?.retry,
        replace: retryRun?.placed,
        trace,
        // The whole photo, reduced, goes along when the area is small (roadmap 3.3): cheap, never
        // seen to hurt, helps the model judge scale when the area has no landmark.
        sceneRef: true,
        cancelled: gate.cancelled,
        whenCancelled: gate.whenCancelled,
        onVariationError: noteGatewayError,
      });
      lastRun = { placed: out.placed, results: out.results, retry: out.retry, active: 0, jobOptions, baseUrl, protocol };
      const notes = [];
      if (out.results.length < n) notes.push(`${n - out.results.length} variation(s) were blocked or failed.`);
      const max = refLimit();
      if (refsState.list.length > max) notes.push(references.limitNote(refsState.list.length, max, modelLabel(provider, model)));
      if (out.softness > 1.6) notes.push(`Enlarged ${out.softness.toFixed(1)}×. Detail may look soft.`);
      setStatus(notes.join(" "));
    } catch (e) {
      console.error(e);
      // Once Cancel is clicked, whatever ends the run (often the dropped request) means "cancelled".
      if (gate.cancelled()) setStatus("Cancelled. Nothing was changed.");
      else {
        noteGatewayError(e);
        const known = e instanceof UserError || e.name === "ProviderError" || e instanceof ps.HostError;
        setStatus(known ? e.message : `Something went wrong: ${e.message || e}`, "error");
        if (e.code === "noSelection" || e.code === "noDocument") watchUntilReady(e.code);
        // A message for the user (no selection, wrong shape...) needs no details; anything else may.
        else if (!(e instanceof UserError)) {
          const v = versions();
          const info = { error: e, provider: provider.name, model, size: jobOptions.outputSize ?? prefs.custom.size, plugin: v.plugin, host: v.host };
          showDetails(errorReport(info), info);
        }
      }
    }
  } finally {
    if (timer) clearInterval(timer);
    $("runProgress").hidden = true;
    if (lastRun) {
      $("resultActions").hidden = false;
      renderThumbs(lastRun.results);
      $("page-generate").scrollTop = 0;
    }
    gate.finish();
    setBusy(false);
  }
}

// ---------- floating menu ----------
// Built on open and removed on close (UXP keeps a hidden element's height). It opens under the
// prompt box, over the last run, and never over the box: the box holds a text field, which UXP may
// draw over any page content. One menu at a time; a click elsewhere in the panel closes it.

let menuChip = null;

function closeMenu() {
  const m = $("menu");
  if (m) m.parentNode.removeChild(m);
  menuChip = null;
}

/**
 * @param {Element} chip   the chip that opened it (clicking it again closes the menu)
 * @param {Array<{label: string, group?: string, note?: string}>} items  in display order, grouped
 * @param {(item: object) => void} onPick
 * @param {string} searchHint
 */
function openMenu(chip, items, onPick, searchHint, anchor = $("promptBox")) {
  closeMenu();
  foldDetails();
  const app = $("app").getBoundingClientRect();
  const box = anchor.getBoundingClientRect();
  const menu = el("div", { id: "menu", class: "menu" });
  menu.style.top = `${Math.round(box.bottom - app.top + 4)}px`;
  const search = el("sp-textfield", { id: "menuSearch", size: "s", placeholder: searchHint });
  const list = el("div", { id: "menuList", class: "menu-list" });
  let shown = [];
  const pick = (it) => {
    closeMenu();
    onPick(it);
  };
  const render = () => {
    list.innerHTML = "";
    shown = filterItems(items, search.value);
    let group = null;
    for (const it of shown) {
      if (it.group && it.group !== group) list.appendChild(el("div", { class: "menu-group" }, (group = it.group)));
      const row = el("div", { class: "menu-item" });
      row.appendChild(el("span", { class: "check" }, it.checked ? "✓" : ""));
      row.appendChild(el("span", { class: "grow" }, it.label));
      if (it.note) row.appendChild(el("span", { class: "note" }, it.note));
      row.addEventListener("click", () => pick(it));
      list.appendChild(row);
    }
    if (!shown.length) list.appendChild(el("div", { class: "menu-empty" }, "No match"));
  };
  search.addEventListener("input", render);
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenu();
    if (e.key === "Enter" && shown.length) pick(shown[0]);
  });
  menu.appendChild(search);
  menu.appendChild(list);
  render();
  // The list takes the height under the box that the search field leaves, down to 12 px above the
  // bottom of the panel. UXP lays the menu out only after this function returns, so the fit is
  // corrected once it has (a measurement taken here reads zero heights).
  list.style.maxHeight = `${Math.max(60, Math.round(app.bottom - box.bottom - 70))}px`;
  $("app").appendChild(menu);
  setTimeout(() => {
    if ($("menu") !== menu) return;
    const over = menu.getBoundingClientRect().bottom - (app.bottom - 12);
    if (over > 0) list.style.maxHeight = `${Math.max(60, Math.round(list.getBoundingClientRect().height - over))}px`;
  }, 50);
  menuChip = chip;
  try {
    search.focus();
  } catch (_) {
    /* focus is a convenience */
  }
}

// ---------- model and output settings ----------

/** The options tab shows the settings available for the selected model. */
function optionRows() {
  const { qualities, sizes } = currentOffer();
  const cap = (q) => q[0].toUpperCase() + q.slice(1);
  return [
    { id: "optVariations", title: "Variations", values: Array.from({ length: MAX_VARIATIONS }, (_, i) => ({ id: i + 1, label: String(i + 1) })),
      current: variationCount(prefs.n), set: (n) => (prefs.n = n), hint: "Each variation is billed." },
    { id: "optQuality", title: "Quality", values: qualities.map((q) => ({ id: q, label: cap(q) })),
      current: qualities.includes(prefs.quality) ? prefs.quality : "auto", set: (q) => (prefs.quality = q) },
    { id: "optSize", title: "Size", values: sizes.map((size) => ({ id: size, label: size === "auto" ? "Auto" : size.replace("x", " × ") })),
      current: currentOutputSize(sizes), set: (size) => (prefs.outputSize = size) },
  ];
}

function renderOptions() {
  const body = $("generationOptions");
  body.innerHTML = "";
  for (const r of optionRows()) {
    const row = el("div", { id: r.id, class: "opt" });
    row.appendChild(el("div", { class: "opt-title" }, r.title));
    const seg = el("div", { class: "seg" });
    for (const v of r.values) {
      const selected = v.id === r.current;
      const b = el("sp-button", { variant: "secondary", class: "opt-choice", "aria-pressed": String(selected), "data-value": String(v.id) }, v.label);
      if (gate.busy) b.setAttribute("disabled", "");
      b.addEventListener("click", () => {
        if (gate.busy || selected) return;
        r.set(v.id);
        persist();
        renderChips();
      });
      seg.appendChild(b);
    }
    row.appendChild(seg);
    if (r.hint) row.appendChild(el("div", { class: "hint" }, r.hint));
    body.appendChild(row);
  }
}

// ---------- reference images ----------
// The active document's own references (references.js): a hidden group, one layer each. The panel
// keeps no list of its own: it looks at the document every 1.5 s, so a reopened file, another
// document, Ctrl+Z or a layer deleted by hand all show by themselves. The button right of the model
// shows how many; it opens a popup like Adobe's "Reference image" one, in the floating spot.

// "*" first: on Windows, UXP's file picker opens on the first type's own filter rather than "All
// files", so with jpg first it always opened on JPEG (seen 2026-11-13). A file of another kind
// still fails cleanly: addRefFiles reports "Couldn't add <name>" from Photoshop refusing it.
const REF_TYPES = ["*", "jpg", "jpeg", "png", "webp", "tif", "tiff", "psd", "psb", "heic", "avif", "gif", "bmp"];
const REF_THUMB = 160; // px, long side of a thumbnail read from the document
let refsState = { docId: null, list: [], key: "" };
let refsMessage = { text: "", kind: "" }; // the popup's last message (an add that failed...)
const refThumbs = new Map(); // "doc:layer" -> data URL, read once per session

/** How many references the model in use takes (0 for a provider without the feature). */
function refLimit() {
  const provider = getProvider(prefs.provider);
  return provider.maxReferences ? provider.maxReferences(currentModel()) : 0;
}

/** Look at the active document's references; redraw the button (and the popup) when they changed. */
async function refreshRefs(force) {
  let doc = null;
  let list = [];
  try {
    doc = await ps.getDocument();
    if (doc) list = ps.listReferences(doc.id);
  } catch (_) {
    /* a document closing as we look: next time */
  }
  const key = `${doc ? doc.id : ""}|${list.map((r) => `${r.id}:${r.number}`).join(",")}`;
  if (key === refsState.key && !force) return;
  if (doc && refsState.docId !== doc.id) refsMessage = { text: "", kind: "" };
  refsState = { docId: doc ? doc.id : null, list, key };
  $("refsCount").textContent = String(list.length);
  $("refsCount").hidden = !list.length;
  if (menuChip === $("refsChip") && $("menu")) fillRefs($("menu"));
}

function refsSay(text, kind) {
  refsMessage = { text, kind };
  const m = document.getElementById("refsMsg");
  if (m) {
    m.textContent = text;
    m.className = kind === "error" ? "status error" : "status";
    m.hidden = !text;
    scrollIfNeeded(m.parentNode);
  }
}

function fillRefs(sheet) {
  const body = sheet.querySelector(".sheet-body");
  body.innerHTML = "";
  body.appendChild(el("div", { class: "opt-title" }, "Reference images"));
  const { docId, list } = refsState;
  if (!docId) {
    body.appendChild(el("div", { class: "hint" }, "Open a document first: its reference images are kept in it."));
    return;
  }
  const max = refLimit();
  if (!list.length) {
    const empty = el("div", { class: "refs-empty" });
    empty.appendChild(el("img", { src: "icons/image.svg", width: "48", height: "48" }));
    empty.appendChild(el("div", { class: "hint" }, "Add images to use as references: a face from another shot, a product to place... They are kept in the document, in a hidden layer group."));
    body.appendChild(empty);
  } else {
    const grid = el("div", { id: "refsGrid", class: "thumbs" });
    list.forEach((r, i) => {
      const cell = el("div", { id: `ref-${r.id}`, class: i < max ? "thumb ref" : "thumb ref off" });
      const img = el("img", { id: `refimg-${r.id}` });
      const cached = refThumbs.get(`${docId}:${r.id}`);
      if (cached) img.setAttribute("src", cached);
      cell.appendChild(img);
      cell.appendChild(el("span", { class: "ref-num" }, String(r.number)));
      const x = el("span", { class: "ref-x", title: "Remove" }, "×");
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        removeRef(r);
      });
      cell.appendChild(x);
      grid.appendChild(cell);
    });
    body.appendChild(grid);
    const names = list.length > 1 ? `ref ${list[0].number}, ref ${list[1].number}...` : `ref ${list[0].number} or "the reference"`;
    body.appendChild(el("div", { class: "hint" }, `Refer to them as ${names} in your prompt.`));
  }
  body.appendChild(el("div", { id: "refsLimit", class: "hint" }, references.limitNote(list.length, max, modelLabel(getProvider(prefs.provider), currentModel()))));
  const row = el("div", { class: "row refs-actions" });
  const choose = button("Choose images", addRefs, "plus");
  choose.id = "refsChoose";
  if (list.length >= references.MAX_REFERENCES) choose.setAttribute("disabled", "");
  row.appendChild(choose);
  body.appendChild(row);
  const msg = el("div", { id: "refsMsg", class: refsMessage.kind === "error" ? "status error" : "status" }, refsMessage.text);
  msg.hidden = !refsMessage.text;
  body.appendChild(msg);
  scrollIfNeeded(body);
  loadRefThumbs(docId, list);
}

/** Thumbnails come from the document (the layers' own pixels), one at a time, kept for the session. */
async function loadRefThumbs(docId, list) {
  for (const r of list) {
    const k = `${docId}:${r.id}`;
    if (!refThumbs.has(k)) {
      try {
        const px = await ps.modal("Fulla: reference thumbnail", () => ps.readReference(docId, r.id, REF_THUMB));
        refThumbs.set(k, `data:image/png;base64,${toBase64(encodePng(px.rgb, px.width, px.height, 3))}`);
      } catch (_) {
        continue; // Photoshop busy, or the layer just went: left blank
      }
    }
    const img = document.getElementById(`refimg-${r.id}`);
    if (img && refsState.docId === docId) img.setAttribute("src", refThumbs.get(k));
  }
}

/** Place image files as references in the active document, 8 at most in all; each is one undo step. */
async function addRefFiles(files) {
  await refreshRefs();
  const docId = refsState.docId;
  if (!docId) return refsSay("Open a document first.", "error");
  const room = Math.max(0, references.MAX_REFERENCES - refsState.list.length);
  refsSay("");
  for (const f of files.slice(0, room)) {
    try {
      await ps.modal("Fulla: add reference", () => ps.addReference(docId, f), { historyDocId: docId });
    } catch (e) {
      refsSay(`Couldn't add ${f.name}: ${e.message || e}`, "error");
      break;
    }
  }
  if (files.length > room) refsSay(`${references.MAX_REFERENCES} reference images at most: ${files.length - room} not added.`, "error");
  await refreshRefs(true);
}

async function addRefs() {
  if (gate.busy || refsState.list.length >= references.MAX_REFERENCES) return;
  let picked;
  try {
    picked = await require("uxp").storage.localFileSystem.getFileForOpening({ allowMultiple: true, types: REF_TYPES });
  } catch (e) {
    return refsSay(`Couldn't open the file picker: ${e.message || e}`, "error");
  }
  const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
  if (files.length) await addRefFiles(files);
}

async function removeRef(r) {
  const docId = refsState.docId;
  if (gate.busy || !docId) return;
  try {
    await ps.modal("Fulla: remove reference", () => ps.removeReference(docId, r.id), { historyDocId: docId });
    refThumbs.delete(`${docId}:${r.id}`);
  } catch (e) {
    refsSay(`Couldn't remove ref ${r.number}: ${e.message || e}`, "error");
  }
  await refreshRefs(true);
}

async function toggleRefs() {
  const chip = $("refsChip");
  if (gate.busy) return;
  if (menuChip === chip) return closeMenu();
  closeMenu();
  foldDetails();
  await refreshRefs();
  const app = $("app").getBoundingClientRect();
  const box = $("promptBox").getBoundingClientRect();
  const sheet = el("div", { id: "menu", class: "menu sheet" });
  sheet.style.top = `${Math.round(box.bottom - app.top + 4)}px`;
  const body = el("div", { class: "sheet-body" });
  body.style.maxHeight = `${Math.max(80, Math.round(app.bottom - box.bottom - 30))}px`;
  sheet.appendChild(body);
  fillRefs(sheet);
  $("app").appendChild(sheet);
  menuChip = chip;
}

/**
 * UXP draws the scroll bar of a box with overflow auto even when its content fits: scroll only when
 * it doesn't. Measured after layout (UXP updates sizes only once the handler returns).
 */
function scrollIfNeeded(body) {
  body.style.overflowY = "hidden";
  setTimeout(() => {
    const max = parseFloat(body.style.maxHeight) || Infinity;
    if (body.scrollHeight > Math.min(max, body.getBoundingClientRect().height) + 1) body.style.overflowY = "auto";
  }, 50);
}

// ---------- prompt height ----------
// Keep the prompt compact in short docked panels, including heights saved by older releases.

function bindGrip() {
  const grip = $("promptGrip");
  const area = $("prompt");
  const limitHeight = (height) => Math.max(48, Math.min(80, Math.round(height)));
  if (Number.isFinite(prefs.promptHeight)) area.style.height = `${limitHeight(prefs.promptHeight)}px`;
  let drag = null;
  // The height is kept from the drag itself: UXP updates an element's measured size only later.
  const move = (e) => {
    if (!drag) return;
    drag.now = limitHeight(drag.h + e.clientY - drag.y);
    area.style.height = `${drag.now}px`;
  };
  const end = () => {
    if (!drag) return;
    if (drag.now) {
      prefs.promptHeight = drag.now;
      persist();
    }
    drag = null;
  };
  grip.addEventListener("pointerdown", (e) => {
    closeMenu(); // an open menu or popup sits under the old prompt height
    drag = { y: e.clientY, h: area.getBoundingClientRect().height };
    try {
      grip.setPointerCapture(e.pointerId); // keeps the drag even over the text field
    } catch (_) {
      /* the document listeners below still follow the pointer */
    }
  });
  for (const t of [grip, document]) {
    t.addEventListener("pointermove", move);
    t.addEventListener("pointerup", end);
  }
}

/** The model chip: one menu for every model of every provider that has a key. */
async function toggleModelMenu() {
  const chip = $("modelChip");
  if (gate.busy) return;
  if (menuChip === chip) return closeMenu();
  const keyed = { custom: !!prefs.custom.baseUrl };
  const items = modelMenuItems(PROVIDERS, keyed, { provider: prefs.provider, model: currentModel() });
  if (!items.length) return showProvider(true);
  openMenu(chip, items, (it) => {
    prefs.provider = it.providerId;
    prefs.models[it.providerId] = it.modelId;
    persist();
    renderChips();
  }, "Search models", chip);
}

// ---------- events ----------

function bind() {
  const systemPrompt = $("systemPrompt");
  systemPrompt.value = prefs.systemPrompt || "";
  const saveSystemPrompt = () => {
    if (gate.busy || prefs.systemPrompt === systemPrompt.value) return;
    prefs.systemPrompt = systemPrompt.value || "";
    persist();
  };
  systemPrompt.addEventListener("input", saveSystemPrompt);
  systemPrompt.addEventListener("change", saveSystemPrompt);
  $("modelChip").addEventListener("click", toggleModelMenu);
  $("refsChip").addEventListener("click", toggleRefs);
  $("runDone").addEventListener("click", () => {
    if (lastRun && !gate.busy && !editingResult) finishRun(true);
  });
  $("runDiscard").addEventListener("click", discardRun);
  $("runRetry").addEventListener("click", () => {
    if (lastRun) return generate(lastRun);
  });
  $("detailsToggle").addEventListener("click", () => {
    const show = $("detailsText").hidden;
    closeMenu();
    $("detailsText").hidden = !show;
    $("detailsToggle").querySelector(".obtn-in").textContent = show ? "Hide details" : "Details";
  });
  $("reportBug").addEventListener("click", () => {
    if (lastErrorInfo) openBrowser(reportBugUrl({ ...lastErrorInfo, repo: `https://github.com/${releaseRepository}` }),
      "Vira Ai opens GitHub with the error pre-filled.");
  });
  bindGrip();
  renderGenerateButton();
  // A click anywhere else in the panel closes the menu (the chip toggles it itself).
  $("app").addEventListener("click", (e) => {
    const m = $("menu");
    if (m && !m.contains(e.target) && !(menuChip && menuChip.contains(e.target))) closeMenu();
  });
  $("generate").addEventListener("click", () => generate());
  for (const tab of GENERATION_TABS) {
    const control = $(`tab-${tab}`);
    control.addEventListener("click", () => showTab(tab));
    control.addEventListener("keydown", (e) => {
      let next = tab;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") next = tab === "generate" ? "options" : "generate";
      else if (e.key === "Home") next = "generate";
      else if (e.key === "End") next = "options";
      else if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      showTab(next);
      $(`tab-${next}`).focus();
    });
  }
  $("closeProvider").addEventListener("click", () => showProvider(false));
  $("saveCustom").addEventListener("click", saveCustomProvider);
  $("testCustom").addEventListener("click", discoverModels);
  $("clearCustomKey").addEventListener("click", clearCustomKey);

}

// ---------- providers tab ----------
// One row per provider: its state as readable text, then Test / Remove, or Add a key. The key field
// only exists while adding a key and has no placeholder (UXP masks a password field's placeholder
// too, so its length would show); once saved, the key is never put back in the page.

function el(tag, attrs = {}, text) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

// Action buttons: Spectrum's regular-weight button (sp-button labels are bold).
/**
 * The outlined button of the Generate tab (class "obtn"), for one look across the panel.
 * `icon` (icons/<name>.svg) only where it tells something: external (opens the browser), check
 * (Test), trash (Remove), plus (add); form buttons (Save, Cancel...) stay text.
 */
function button(label, onClick, icon) {
  const b = el("div", { class: "obtn" });
  const inner = el("div", { class: "obtn-in" });
  if (icon) inner.appendChild(el("img", { class: "ico", src: `icons/${icon}.svg`, width: "12", height: "12" }));
  inner.appendChild(el("span", {}, label));
  b.appendChild(inner);
  b.addEventListener("click", onClick);
  return b;
}

function providerMessage(p, text, kind) {
  const m = $("providerStatus");
  m.textContent = text || "";
  m.className = kind === "error" ? "status error" : "status";
  m.hidden = !text;
}

function buildProviderRows() {
  const c = prefs.custom;
  $("customName").value = c.name;
  $("customUrl").value = c.baseUrl;
  $("customProtocol").value = c.protocol;
  $("customModels").value = c.models.join("\n");
}

async function renderProviders() {
  const ready = !!(prefs.custom.baseUrl && prefs.custom.models.length);
  $("noProvider").hidden = ready;
  const key = await settings.getKey("custom");
  $("customKeyState").textContent = key ? "An API key is saved. Leave the field empty to keep it for this address." : "No API key saved. Leave empty for a server without authentication.";
  $("clearCustomKey").hidden = !key;
  return ready;
}

function customForm(validate = true) {
  const config = normalizeConfig({ name: $("customName").value, baseUrl: $("customUrl").value,
    protocol: $("customProtocol").value, models: $("customModels").value }, { validate });
  if (config.baseUrl === prefs.custom.baseUrl && config.protocol === prefs.custom.protocol) config.size = prefs.custom.size;
  return config;
}

async function saveCustomProvider() {
  if (gate.busy) return providerMessage(null, "Wait for the current generation to finish before changing providers.", "error");
  try {
    const config = customForm();
    const newKey = String($("customKey").value || "").trim();
    // A saved credential is never reused for a different server.
    if (newKey || config.baseUrl !== prefs.custom.baseUrl) await settings.setKey("custom", newKey);
    prefs.custom = config;
    prefs.provider = "custom";
    if (!config.models.includes(prefs.models.custom)) prefs.models.custom = config.models[0];
    configureProvider(config);
    settings.savePrefs(prefs);
    $("customKey").value = "";
    buildProviderRows();
    renderChips();
    await renderProviders();
    providerMessage(null, "Saved. Use Back to return to the panel.");
  } catch (e) { providerMessage(null, e.message || String(e), "error"); }
}

async function discoverModels() {
  if (gate.busy) return;
  $("testCustom").setAttribute("disabled", "");
  providerMessage(null, "Loading image models...");
  try {
    const config = customForm(false);
    const provider = require("./src/providers/custom").createProvider(config);
    const typedKey = String($("customKey").value || "").trim();
    const apiKey = typedKey || (config.baseUrl === prefs.custom.baseUrl ? await settings.getKey("custom") : "");
    const models = await provider.listModels({ fetch: (u, i) => fetch(u, i), apiKey });
    if (!models.length) throw new Error("No image models were returned. Add one in 9Router or enter its ID manually.");
    $("customModels").value = models.join("\n");
    providerMessage(null, models.length + " model(s) loaded. Remove unwanted models, then click Save. This checks the connection, not image generation.");
  } catch (e) { providerMessage(null, e.message || String(e), "error"); }
  finally { $("testCustom").removeAttribute("disabled"); }
}

async function clearCustomKey() {
  if (gate.busy) return;
  try {
    await settings.setKey("custom", "");
    $("customKey").value = "";
    await renderProviders();
    providerMessage(null, "Saved API key removed.");
  } catch (e) { providerMessage(null, e.message || String(e), "error"); }
}

async function openBrowser(url, why) {
  try { const r = await require("uxp").shell.openExternal(url, why); return typeof r === "string" ? r : ""; }
  catch (e) { return String(e.message || e); }
}

let checkingUpdates = false;
async function checkForUpdates() {
  if (checkingUpdates) return;
  const { app } = require("photoshop");
  checkingUpdates = true;
  try {
    const release = await latestRelease(fetch, releaseRepository, versions().plugin);
    if (release.newer === false) return await app.showAlert("Vira Ai is up to date.");
    await app.showAlert(release.newer ? `Vira Ai ${release.tag} is available. Click OK to open the release on GitHub.`
      : "Click OK to open Vira Ai releases on GitHub.");
    const error = await openBrowser(release.url, "Open the Vira Ai release on GitHub.");
    if (error) await app.showAlert(error);
  } catch (e) {
    await app.showAlert(`Vira Ai update check\n${e.message || e}`);
  } finally {
    checkingUpdates = false;
  }
}

// The panel menu is registered with Photoshop, including the shortcut to Provider settings.
// Set up once, when the plugin loads. The outcome is kept for the self-test.
const panelMenu = { ok: false, error: "" };
function setupPanelMenu() {
  let version = "";
  try {
    version = require("uxp").versions.plugin || ""; // empty in development builds
  } catch (_) {
    /* the About entry then shows no version */
  }
  const items = [{ id: "provider-settings", label: "Provider settings" },
    { id: "update", label: "Check for updates" }, ...helpMenu(version, `https://github.com/${releaseRepository}`)];
  const invokeMenu = (id) => {
    if (id === "provider-settings") return showProvider(true);
    if (id === "update") return checkForUpdates();
    const it = items.find((x) => x.id === id);
    if (it) openBrowser(it.url, "Vira Ai opens its page on github.com.");
  };
  try {
    require("uxp").entrypoints.setup({
      panels: {
        fullaPanel: {
          // UXP refuses a panel entry without create or show (found 2026-11-07); the panel's page
          // is index.html itself, so there is nothing to do here.
          show() {},
          menuItems: items.map((it) => ({ id: it.id, label: it.label })),
          invokeMenu,
        },
      },
    });
    panelMenu.ok = true;
    panelMenu.invoke = invokeMenu;
    panelMenu.items = items;
  } catch (e) {
    panelMenu.error = String((e && e.message) || e);
    console.error("Fulla: panel menu not set up", e);
  }
}

setupPanelMenu();
renderChips();
buildProviderRows();
bind();
renderProviders();
refreshRefs();
setInterval(() => refreshRefs(), 1500);

// Developer self-test hook. selftest.js is left out of release builds, so this is a no-op for users.
try {
  require("./src/selftest").watch({ generationNet, openMenu, closeMenu, panelMenu, addRefFiles, refreshRefs,
    async testGenerate(model, { outputSize, trace, n = 1 } = {}) {
      const saved = prefs;
      prefs = { ...saved, n, models: { ...saved.models, custom: model },
        custom: { ...saved.custom, models: Array.from(new Set([model, ...saved.custom.models])) } };
      if (outputSize) prefs.outputSize = outputSize;
      configureProvider(prefs.custom);
      showTab("generate");
      try {
        await generate(null, trace);
        return lastRun;
      } finally {
        prefs = saved;
        configureProvider(saved.custom);
        renderChips();
        renderGenerateButton();
      }
    },
  });
} catch (_) {
  /* release build */
}
