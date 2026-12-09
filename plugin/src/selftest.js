// Developer self-test, run inside real Photoshop. Not shipped: scripts/package.js leaves this file out.
//
// Trigger: drop selftest.json into the plugin's data folder
//   (%APPDATA%\Adobe\UXP\PluginsStorage\<host>\<ver>\Developer|External\<id>\PluginData, see CLAUDE.md). The panel picks it up within
//   a few seconds, runs every scenario on throwaway documents, and writes selftest\result.json plus PNG
//   snapshots next to it. selftest.json may contain {"only": ["fill", ...]} or {"live": "openrouter"|"openai"|"gemini", "model": "<optional model id>"}.
//
// Scenarios use a stand-in AI provider that returns a position-encoded gradient (R = x, G = y), so every
// probe can check that the result landed exactly where it should, at any resolution or bit depth.

const { app, action, constants } = require("photoshop");
const uxp = require("uxp");
const ps = require("./photoshop");
const { runGeneration, layerName } = require("./pipeline");
const openai = require("./providers/openai");
const gemini = require("./providers/gemini");
const openrouter = require("./providers/openrouter");
const { PROVIDERS } = require("./providers/index");
const { estimateCost } = require("./cost");
const settings = require("./settings");
const { encodePng, imageSize, tagSrgb } = require("./png");
const { toRGB, resample } = require("./image");
const { fitTone, seamDiag, localTone } = require("./tone");
const { inputSize } = require("./geometry");

const lfs = uxp.storage.localFileSystem;
const formats = uxp.storage.formats;
const px = (v) => ({ _unit: "pixelsUnit", _value: v });
const SELECTION = { _ref: "channel", _property: "selection" };
const RED = [255, 0, 0];
const BLUE = [0, 0, 255];

// ---------- images from the stand-in provider ----------

function gradientPng(w, h) {
  const p = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      p[o] = Math.round((x * 255) / (w - 1));
      p[o + 1] = Math.round((y * 255) / (h - 1));
      p[o + 2] = 0;
    }
  }
  return encodePng(p, w, h, 3);
}

function solidPng(w, h, rgb) {
  const p = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) p.set(rgb, i * 3);
  return encodePng(p, w, h, 3);
}

/** Stand-in AI provider. Variation 1 is the gradient, others solid colours. */
function mockProvider({ base = openai, colors = [null, [0, 255, 0], [255, 255, 0], [0, 255, 255]], scale = 1, garbage = false } = {}) {
  const m = {
    name: "Mock",
    requests: [],
    fitSize: base.fitSize,
    autoMax: base.autoMax,
    async generate(req) {
      m.requests.push(req);
      // A PNG whose header is right (so it passes the pipeline's shape check) and whose data is not.
      if (garbage) {
        const good = gradientPng(req.target.width, req.target.height);
        return [{ bytes: Uint8Array.from([...good.subarray(0, 33), 1, 2, 3, 4, 5, 6, 7, 8]), mime: "image/png" }];
      }
      const W = Math.round(req.target.width * scale);
      const H = Math.round(req.target.height * scale);
      m.outSize = { W, H };
      return Array.from({ length: req.n }, (_, i) => ({ bytes: i === 0 ? gradientPng(W, H) : solidPng(W, H, colors[i]), mime: "image/png" }));
    },
  };
  return m;
}

/** Stand-in model that returns what it was sent, with each variation's colour cast added (tone matching). */
function echoProvider(casts) {
  return {
    name: "Echo",
    fitSize: openai.fitSize,
    autoMax: openai.autoMax,
    async generate(req) {
      const { width: W, height: H } = req.target;
      const img = resample(req.image.rgb, req.image.width, req.image.height, 3, W, H);
      return casts.slice(0, req.n).map((cast) => {
        const p = new Uint8Array(img.length);
        for (let i = 0; i < img.length; i++) p[i] = Math.max(0, Math.min(255, img[i] + cast[i % 3]));
        return { bytes: encodePng(p, W, H, 3), mime: "image/png" };
      });
    },
  };
}

/** Stand-in model that returns what it was sent with a brightness drift drift(x, y, W, H) added, one per variation (local tone correction). */
function driftProvider(drifts) {
  return {
    name: "Drift",
    fitSize: openai.fitSize,
    autoMax: openai.autoMax,
    async generate(req) {
      const { width: W, height: H } = req.target;
      const img = resample(req.image.rgb, req.image.width, req.image.height, 3, W, H);
      return drifts.slice(0, req.n).map((drift) => {
        const p = new Uint8Array(img.length);
        for (let i = 0; i < img.length; i++) {
          const j = Math.floor(i / 3);
          p[i] = Math.max(0, Math.min(255, Math.round(img[i] + drift(j % W, Math.floor(j / W), W, H))));
        }
        return { bytes: encodePng(p, W, H, 3), mime: "image/png" };
      });
    },
  };
}

// ---------- assertions ----------

function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

function near(actual, expected, tol, label) {
  for (let k = 0; k < 3; k++) {
    if (Math.abs(actual[k] - expected[k]) > tol) throw new Error(`${label}: got [${actual.slice(0, 3)}], expected [${expected.map(Math.round)}] (±${tol})`);
  }
}

function gradAt(x, y, crop, W, H) {
  const fx = ((x + 0.5 - crop.left) / (crop.right - crop.left)) * W - 0.5;
  const fy = ((y + 0.5 - crop.top) / (crop.bottom - crop.top)) * H - 0.5;
  const c = (v) => Math.max(0, Math.min(255, v));
  return [c((fx * 255) / (W - 1)), c((fy * 255) / (H - 1)), 0];
}

// ---------- Photoshop helpers (each in its own modal scope) ----------

const made = [];
let panelHooks = {};

/** Pattern image, left half red, right half blue, written as a PNG and opened like a user would. */
async function newDoc({ width = 1200, height = 800, resolution = 72, transparent = false, bits16 = false, opaque = null, profile = "sRGB IEC61966-2.1", colors = [RED, BLUE] } = {}) {
  const comps = transparent ? 4 : 3;
  const p = new Uint8Array(width * height * comps);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * comps;
      p.set(x < width / 2 ? colors[0] : colors[1], o);
      if (comps === 4) p[o + 3] = !opaque || (x >= opaque.left && x < opaque.right && y >= opaque.top && y < opaque.bottom) ? 255 : 0;
    }
  }
  const png = encodePng(p, width, height, comps, { ppi: resolution });
  // Unique name per document: rewriting a file Photoshop has open triggers its "disk copy changed" dialog.
  const file = await outFolder.createFile(`pattern-${width}x${height}-${resolution}${transparent ? "-alpha" : ""}${opaque ? "-island" : ""}-${Date.now()}-${made.length}.png`, { overwrite: true });
  await file.write(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), { format: formats.binary });
  return ps.modal("Fulla self-test: open", async () => {
    const d = await app.open(file);
    made.push(d);
    // The PNG carries no profile, so Photoshop tags it with the user's working RGB; reads convert to
    // sRGB and pure colours would shift. Tag it sRGB so the expected colours hold on any setup.
    // profile null: no profile at all ("Don't Color Manage"), as a generated picture often comes.
    await ps.bp([profile ? { _obj: "assignProfile", _target: [{ _ref: "document", _id: d.id }], profile } : { _obj: "assignProfile", _target: [{ _ref: "document", _id: d.id }], manage: false }]);
    if (bits16) d.bitsPerChannel = constants.BitsPerChannelType.SIXTEEN;
    return d;
  });
}

async function selectRect(r) {
  await ps.bp([{ _obj: "set", _target: [SELECTION], to: { _obj: "rectangle", top: px(r.top), left: px(r.left), bottom: px(r.bottom), right: px(r.right) } }]);
}

async function select(doc, shape, r) {
  return ps.modal("Fulla self-test: select", async () => {
    if (shape === "none") return ps.bp([{ _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } }]);
    if (shape === "ellipse") {
      return ps.bp([{ _obj: "set", _target: [SELECTION], to: { _obj: "ellipse", top: px(r.top), left: px(r.left), bottom: px(r.bottom), right: px(r.right) }, antiAlias: true }]);
    }
    return selectRect(r);
  });
}

// Photoshop 27.10 returns wrong pixels for tiny (1x1) imaging reads, so probes read the whole
// document at full resolution and look the pixel up.
async function readWhole(doc) {
  const w = Math.round(doc.width);
  const h = Math.round(doc.height);
  const r = await ps.modal("Fulla self-test: read", () => ps.readComposite(doc.id, { left: 0, top: 0, right: w, bottom: h }, { width: w, height: h }));
  expect(r.width === w && r.height === h, `full read came back ${r.width}x${r.height}, expected ${w}x${h}`);
  return r;
}

async function probe(doc, x, y) {
  const r = await readWhole(doc);
  const o = (y * r.width + x) * r.components;
  const a = r.components === 4 ? r.data[o + 3] / 255 : 1;
  return [Math.round(r.data[o] * a), Math.round(r.data[o + 1] * a), Math.round(r.data[o + 2] * a), Math.round(a * 255)];
}

const historyCount = (doc) => doc.historyStates.length;
const GREEN_SOLID = [40, 200, 60];
const YELLOW_SOLID = [230, 210, 40];

async function undoTo(doc, count) {
  await ps.modal("Fulla self-test: undo", async () => {
    doc.activeHistoryState = doc.historyStates[count - 1];
  });
}

/** The run's layer: at the top level (no group), with its mask. */
async function layerInfo(doc, layerId) {
  const layer = Array.from(doc.layers).find((l) => l.id === layerId);
  expect(layer, `layer ${layerId} not at the top level (inside a group?)`);
  const [m] = await ps.modal("Fulla self-test: inspect", () =>
    ps.bp([{ _obj: "get", _target: [{ _property: "hasUserMask" }, { _ref: "layer", _id: layerId }, { _ref: "document", _id: doc.id }] }])
  );
  return { name: layer.name, hasMask: !!(m && m.hasUserMask), feather: layer.layerMaskFeather, kind: String(layer.kind) };
}

let outFolder = null;

async function snapshot(doc, name) {
  const w = Math.round(doc.width);
  const h = Math.round(doc.height);
  const k = Math.min(1, 640 / Math.max(w, h));
  const size = { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
  const r = await ps.modal("Fulla self-test: snapshot", () => ps.readComposite(doc.id, { left: 0, top: 0, right: w, bottom: h }, size));
  await writeSnapshot(r, name);
}

async function writeSnapshot(r, name) {
  const rgb = toRGB(r.data, r.width, r.height, r.components, 200);
  const file = await outFolder.createFile(`${name}.png`, { overwrite: true });
  const png = encodePng(rgb, r.width, r.height, 3);
  await file.write(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), { format: formats.binary });
}

function run(provider, extra) {
  return runGeneration({ ps, provider, fetch: (u, i) => fetch(u, i), apiKey: "selftest", model: "selftest-model", resolution: "auto", n: 1, ...extra });
}

// ---------- scenarios ----------

/** Standard fill check on a painted doc: input sent, placement accuracy, mask, history, undo. */
async function fillScenario(name, docOpts, sel, { shape = "rect", base = openai, scale = 1, n = 1, prompt = `selftest ${name}` } = {}) {
  const doc = await newDoc(docOpts);
  await select(doc, shape, sel);
  const h0 = historyCount(doc);
  const prov = mockProvider({ base, scale });
  const trace = [];
  const out = await run(prov, { prompt, n, trace });
  await snapshot(doc, name);
  const req = prov.requests[0];
  const crop = out.crop;
  const notes = { crop, target: out.target, input: { w: req.image.width, h: req.image.height }, out: prov.outSize, trace };
  try {

  // What the provider received: the right pixels at the right place, and the right mask.
  const at = (x, y) => {
    const ix = Math.floor(((x - crop.left) * req.image.width) / (crop.right - crop.left));
    const iy = Math.floor(((y - crop.top) * req.image.height) / (crop.bottom - crop.top));
    const o = iy * req.image.width + ix;
    return { rgb: [req.image.rgb[o * 3], req.image.rgb[o * 3 + 1], req.image.rgb[o * 3 + 2]], mask: req.mask[o] };
  };
  const cx = Math.round((sel.left + sel.right) / 2);
  const cy = Math.round((sel.top + sel.bottom) / 2);
  expect(at(cx, cy).mask === 255, "mask sent to provider: selection centre not marked");
  const halfW = Math.round(docOpts.width || 1200) / 2;
  // The mask sent to the provider is grown ~1% of the upload (so the model can blend); stay outside that.
  const grownDoc = Math.ceil((Math.max(req.image.width, req.image.height) * 0.01 * (crop.right - crop.left)) / req.image.width) + 4;
  const gap = 40 + grownDoc;
  const outsideLeft = { x: Math.max(crop.left + 2, Math.min(sel.left - gap, halfW - 20)), y: cy };
  if (outsideLeft.x <= sel.left - gap && outsideLeft.x < halfW) {
    const s = at(outsideLeft.x, outsideLeft.y);
    near(s.rgb, RED, 12, "image sent to provider (left of selection)");
    expect(s.mask === 0, "mask sent to provider marks an unselected pixel");
  }
  if (!prompt) expect(/^Fill the area to change/.test(req.task), "an empty prompt did not send the fill instruction");

  // Result placed exactly over the crop, clipped to the selection.
  const W = prov.outSize.W;
  const H = prov.outSize.H;
  // Stay clear of the soft edge: the mask feather scales with the crop (same rule as the pipeline).
  const feather = Math.max(2, Math.min(24, Math.round(Math.max(crop.right - crop.left, crop.bottom - crop.top) * 0.004)));
  const inset = Math.max(30, 3 * feather + 10);
  const pts = shape === "ellipse"
    ? [[cx, cy], [cx - 40, cy + 30]]
    : [[sel.left + inset, sel.top + inset], [cx, cy], [sel.right - inset, sel.bottom - inset]];
  for (const [x, y] of pts) near(await probe(doc, x, y), gradAt(x, y, crop, W, H), 12, `result at (${x},${y})`);
  if (shape === "ellipse") {
    // inside the bounding box, outside the ellipse: must be untouched
    const x = sel.left + 15;
    const y = sel.top + 15;
    near(await probe(doc, x, y), x < halfW ? RED : BLUE, 12, `ellipse corner (${x},${y}) untouched`);
  }
  if (sel.left > inset + 20) near(await probe(doc, sel.left - inset, cy), sel.left - inset < halfW ? RED : BLUE, 12, "left of selection untouched");

  const g = await layerInfo(doc, out.placed.layerId);
  expect(g.hasMask, "the layer has no mask");
  expect(g.name === layerName(prompt), `layer name is "${g.name}"`);
  expect(historyCount(doc) === h0 + 1, `history grew by ${historyCount(doc) - h0}, expected exactly 1`);
  // Like Adobe's Generative Fill, the selection is still there for the next run.
  const after = await ps.getSelectionBounds(doc.id);
  expect(after && ["left", "top", "right", "bottom"].every((k) => Math.abs(after[k] - sel[k]) <= 2), `selection after the run: ${JSON.stringify(after)}, expected ${JSON.stringify(sel)}`);
  notes.feather = g.feather;
  notes.kind = g.kind;

  await undoTo(doc, h0);
  near(await probe(doc, cx, cy), cx < halfW ? RED : BLUE, 12, "undo restores the original");
  } catch (e) {
    e.message = `${e.message} || ${JSON.stringify(notes)}`;
    throw e;
  }
  return { doc, notes };
}


function describeDoc(d) {
  const safe = (f) => {
    try {
      return f();
    } catch (e) {
      return `err: ${e.message}`;
    }
  };
  return {
    id: d.id,
    name: safe(() => d.name),
    mode: safe(() => String(d.mode)),
    bits: safe(() => String(d.bitsPerChannel)),
    activeDocId: safe(() => app.activeDocument && app.activeDocument.id),
    layers: safe(() => Array.from(d.layers).map((l) => l.name)),
    active: safe(() => d.activeLayers.map((l) => ({ name: l.name, kind: String(l.kind), isBackground: safe(() => l.isBackgroundLayer), allLocked: safe(() => l.allLocked) }))),
  };
}

async function diag() {
  const info = {};
  const raw = async (label, descs) => {
    try {
      info[label] = await action.batchPlay(descs, { dialogOptions: "silent" });
    } catch (e) {
      info[label] = `threw: ${e.message}`;
    }
  };
  const small = solidPng(64, 64, [0, 255, 0]);
  const f = await outFolder.createFile("diag-green.png", { overwrite: true });
  await f.write(small.buffer.slice(small.byteOffset, small.byteOffset + small.byteLength), { format: formats.binary });
  const token = lfs.createSessionToken(f);
  const place = {
    _obj: "placeEvent",
    null: { _path: token, _kind: "local" },
    freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
    offset: { _obj: "offset", horizontal: px(0), vertical: px(0) },
  };
  const fillRed = { _obj: "fill", using: { _enum: "fillContents", _value: "color" }, color: { _obj: "RGBColor", red: 255, grain: 0, blue: 0 }, opacity: { _unit: "percentUnit", _value: 100 }, mode: { _enum: "blendMode", _value: "normal" } };

  // A: blank document from documents.add
  await ps.modal("diag A", async () => {
    const DF = constants.DocumentFill || {};
    const d = await app.documents.add({ width: 400, height: 300, resolution: 72, mode: (constants.NewDocumentMode && constants.NewDocumentMode.RGB) || "RGBColorMode", fill: DF.WHITE || "white" });
    made.push(d);
    info.A_state = describeDoc(d);
    await raw("A_fill", [fillRed]);
    await raw("A_place", [place]);
    info.A_after = describeDoc(d);
  });
  // B: an opened PNG file
  const doc = await newDoc({ width: 400, height: 300 });
  await ps.modal("diag B", async () => {
    info.B_state = describeDoc(doc);
    await raw("B_place", [place]);
    info.B_after = describeDoc(doc);
  });
  // C: same, inside a history suspension (how commit runs)
  await ps.modal("diag C", async () => {
    await raw("C_place", [place]);
    info.C_after = describeDoc(doc);
  }, { historyDocId: doc.id });
  // D: plain DOM: new pixel layer, then place on top of it
  await ps.modal("diag D", async () => {
    try {
      await doc.createLayer({ name: "diag layer" });
      info.D_layer = "created";
    } catch (e) {
      info.D_layer = `err: ${e.message}`;
    }
    await raw("D_place", [place]);
    info.D_after = describeDoc(doc);
  });
  return info;
}

/** The localTone scenario in a document with that profile (null: none). */
async function localToneIn(profile) {
  const C1 = [150, 110, 90];
  const C2 = [90, 120, 170];
  const doc = await newDoc({ colors: [C1, C2], profile });
  await select(doc, "rect", { left: 300, top: 0, right: 900, bottom: 200 });
  const h0 = historyCount(doc);
  const trace = [];
  const lighter = (x, y, W, H) => (30 + (30 * x) / W) * Math.max(0, 1 - y / (0.8 * H));
  const darker = (x, y, W, H) => -40 * Math.max(0, 1 - y / (0.8 * H));
  // Read as everything else is (in a document with no profile, the values written are read through
  // the working RGB): just inside the band, after the run, against the photo just outside
  // it, before.
  const outside = [await probe(doc, 450, 215), await probe(doc, 750, 215), await probe(doc, 450, 400)];
  const out = await run(driftProvider([lighter, darker]), { prompt: "selftest local tone", n: 2, trace });
  const steps = () => JSON.stringify(trace.filter((t) => /tone/i.test(t.step)));
  expect(out.placed.fixId, `no tone fix layer: ${steps()}`);
  const inspect = async (id) => (await ps.modal("Fulla self-test: inspect", () => ps.bp([{ _obj: "get", _target: [{ _ref: "layer", _id: id }] }])))[0];
  const d = await inspect(out.placed.fixId);
  const mode = d.mode && d.mode._value;
  expect(d.name === "Fulla: tone fix" && mode === "linearLight" && d.group === true, `tone fix layer: name ${d.name}, mode ${mode}, clipped ${d.group}`);
  expect(doc.activeLayers[0].id === out.placed.layerId, "the result stays the active layer");
  expect(historyCount(doc) === h0 + 1, `history grew by ${historyCount(doc) - h0}, expected 1`);
  const atEdge = async (label) => {
    near(await probe(doc, 450, 190), outside[0], 8, `${label}: left of the band's edge`);
    near(await probe(doc, 750, 190), outside[1], 8, `${label}: right of the band's edge`);
    near(await probe(doc, 450, 400), outside[2], 2, `${label}: outside the band untouched`);
  };
  await atEdge("lighter");
  await snapshot(doc, "localTone");
  const first = out.placed.fixId;
  await ps.showVariation(out.placed, out.results[1]);
  const fixes = Array.from(doc.layers).filter((l) => l.name === "Fulla: tone fix").length;
  expect(out.placed.fixId && out.placed.fixId !== first && fixes === 1, `variation: tone fix ${out.placed.fixId} (was ${first}), ${fixes} in the document`);
  await atEdge("darker");
  return { tone: steps() };
}

const SCENARIOS = {
  diag,

  async customConnection(opts) {
    const { createProvider } = require("./providers/custom");
    expect(opts.baseUrl, "provide the user's gateway baseUrl for the connection check");
    const provider = createProvider({ baseUrl: opts.baseUrl });
    // Populate the form only when no address has been saved. No API key is read or sent.
    const url = document.getElementById("customUrl");
    if (url && !url.value) {
      url.value = opts.baseUrl;
      document.getElementById("customName").value = "9Router";
    }
    try {
      const models = await provider.listModels({ fetch: (u, i) => fetch(u, i), apiKey: "" });
      return { reachable: true, authenticationRequired: false, modelCount: models.length };
    } catch (e) {
      if (e.status === 401) return { reachable: true, authenticationRequired: true, status: 401 };
      throw e;
    }
  },

  async customTransport() {
    const { createProvider } = require("./providers/custom");
    const { createStageTimer } = require("./timing");
    const timings = createStageTimer();
    const doc = await newDoc();
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    const before = historyCount(doc);
    const provider = createProvider({ baseUrl: "http://localhost:20128", models: ["selftest/image"] });
    const calls = [];
    const out = await run(provider, { model: "selftest/image", n: 2, onStage: (id, label, lane) => timings.start(id, label, lane),
      onStageEnd: (lane, outcome) => timings.end(lane, outcome), fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, model: body.model, inputs: body.images.length, mask: !!body.images[1], duplicateAliases: "image" in body || "mask" in body, n: body.n });
      if (calls.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(calls.length === 2, "second variation did not start while the first was pending");
      }
      const { toBase64 } = require("./bytes");
      const result = { data: [{ b64_json: toBase64(gradientPng(1024, 1024)) }] };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => `event: done\ndata: ${JSON.stringify(result)}\n\n` };
    } });
    timings.finish();
    const measured = timings.snapshot();
    expect(["read", "prepare", "request-1", "response-1", "decode-1", "request-2", "mask", "tone", "restore"].every((id) => measured.some((r) => r.id === id)), `missing timing stages: ${JSON.stringify(measured)}`);
    expect(calls.length === 2 && calls.every((c) => /\/v1\/images\/generations$/.test(c.url) && c.mask && c.inputs >= 2 && !c.duplicateAliases), `wrong custom requests: ${JSON.stringify(calls)}`);
    expect(out.results.length === 2 && !!out.placed.layerId, "custom result not placed");
    expect(historyCount(doc) === before + 1, "custom run was not one undo step");
    await ps.showVariation(out.placed, out.results[1]);
    await snapshot(doc, "customTransport");
    return { calls, layer: out.placed.layerId, variations: out.results.length, timings: measured };
  },

  async customLivePanel(opts) {
    const $ = (id) => document.getElementById(id);
    const ready = () => /^(Generate|Remove)$/.test($("generate").textContent) && !$("generate").hasAttribute("disabled");
    expect(ready(), "Fulla is busy or cooling down");
    const prefs = settings.loadPrefs();
    expect(prefs.custom.baseUrl === opts.baseUrl, "saved provider URL differs from the requested test server");
    expect(await settings.getKey("custom"), "no custom provider key saved in Fulla");
    expect(opts.model, "a test model is required");
    let doc;
    if (opts.photoSelection) {
      const { imaging } = require("photoshop");
      const data = await lfs.getDataFolder();
      const source = await data.getEntry("live-edit-source.png");
      const mask = await data.getEntry("live-edit-mask.bin");
      const selection = new Uint8Array(await mask.read({ format: formats.binary }));
      doc = await ps.modal("Fulla self-test: open image", async () => {
        const opened = await app.open(source);
        made.push(opened);
        return opened;
      });
      const width = Math.round(doc.width), height = Math.round(doc.height);
      expect(selection.length === width * height, "selection dimensions do not match the photo");
      await writeSnapshot(await readWhole(doc), "customLivePanelInput");
      await ps.modal("Fulla self-test: select mask", async () => {
        const pixels = await imaging.createImageDataFromBuffer(selection, {
          width, height, components: 1, chunky: true, colorSpace: "Grayscale", colorProfile: "Gray Gamma 2.2",
        });
        try {
          await imaging.putSelection({ documentID: doc.id, imageData: pixels, replace: true });
        } finally {
          pixels.dispose();
        }
      });
    } else {
      doc = await newDoc({ width: 640, height: 480 });
      await select(doc, "rect", { left: 250, top: 170, right: 390, bottom: 310 });
    }
    expect(ready(), "Fulla started another run while preparing the test");
    const prompt = $("prompt").value;
    $("prompt").value = opts.prompt || "Place a small yellow circle in the selected area. Keep the red and blue background.";
    const history = historyCount(doc);
    const net = panelHooks.generationNet;
    const originalFetch = net.fetch;
    const inputs = [];
    if (opts.photoSelection) {
      const { fromBase64, toBase64 } = require("./bytes");
      let replay;
      if (opts.replayPhoto) {
        const file = await (await lfs.getDataFolder()).getEntry(opts.replayAsset || "live-edit-raw-result.png");
        replay = toBase64(new Uint8Array(await file.read({ format: formats.binary })));
      }
      net.fetch = async (url, init) => {
        const request = JSON.parse(init.body);
        if (opts.editMode === "remove") {
          expect(request.prompt.includes("Remove only the selected subject") && request.prompt.includes("the same board"), "dedicated removal prompt missing");
        }
        for (const image of request.images || []) {
          const bytes = fromBase64(image.slice(image.indexOf(",") + 1));
          const info = imageSize(bytes);
          inputs.push({ width: info.width, height: info.height });
        }
        if (replay) return { ok: true, status: 200, headers: { get: () => null },
          text: async () => JSON.stringify({ data: [{ b64_json: replay }] }),
        };
        return originalFetch(url, init);
      };
    }
    try {
      const trace = [];
      const out = await panelHooks.testGenerate(opts.model, { outputSize: opts.outputSize, trace });
      expect(out && out.placed.docId === doc.id && out.results.length === 1,
        `generation did not place a result: ${$("status").textContent}`);
      expect(historyCount(doc) === history + 1, "generation did not add one undo step");
      expect($("runProgress").hidden, "the loading row remained visible after generation");
      const removalBlend = trace.find((stage) => stage.step === "removalBlend");
      if (opts.expectRemovalBlend) expect(removalBlend, `removal blend was skipped: ${JSON.stringify(trace)}`);
      const toneSeam = trace.find((stage) => stage.step === "toneFix" && stage.seamCells > 0);
      if (opts.expectToneSeam) expect(toneSeam, `local seam matching was skipped: ${JSON.stringify(trace)}`);
      if (opts.photoSelection) await writeSnapshot(await readWhole(doc), opts.snapshotName || "customLivePanelPhoto");
      else await snapshot(doc, "customLivePanel");
      return { model: opts.model, layerId: out.placed.layerId,
        ...(opts.photoSelection ? { inputs, crop: out.placed.crop, replay: !!opts.replayPhoto, editMode: opts.editMode || "edit", removalBlend, toneSeam } : {}),
      };
    } finally {
      net.fetch = originalFetch;
      $("prompt").value = prompt;
    }
  },

  async customCooldown502() {
    expect(settings.loadPrefs().custom.protocol === "9router", "the panel must use the 9Router protocol");
    const net = panelHooks.generationNet;
    const originalFetch = net.fetch;
    const button = document.getElementById("generate");
    const doc = await newDoc({ width: 640, height: 480 });
    await select(doc, "rect", { left: 250, top: 170, right: 390, bottom: 310 });
    const history = historyCount(doc);
    let requests = 0;
    let rejectedAt;
    net.fetch = async (url) => {
      expect(/\/v1\/images\/generations$/.test(url), "unexpected test request");
      requests++;
      rejectedAt = Date.now();
      return { ok: false, status: 502, headers: { get: () => null }, text: async () => "error code: 502" };
    };
    try {
      await panelHooks.testGenerate("selftest/image");
      const readButton = () => ({
        elapsedMs: Date.now() - rejectedAt,
        label: button.textContent,
        disabled: button.hasAttribute("disabled"),
      });
      const samples = [readButton()];
      expect(requests === 1 && samples[0].disabled && /^(Generate|Remove) \(30s\)$/.test(samples[0].label),
        `wrong initial button state: ${JSON.stringify(samples[0])}`);
      button.dispatchEvent(new Event("click"));
      for (const second of [10, 20, 29]) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, rejectedAt + second * 1000 + 300 - Date.now())));
        const sample = readButton();
        samples.push(sample);
        const remaining = Number((/^(?:Generate|Remove) \((\d+)s\)$/.exec(sample.label) || [])[1]);
        expect(sample.disabled && remaining >= 1 && Math.abs(remaining - (30 - second)) <= 1,
          `wrong countdown: ${JSON.stringify(sample)}`);
      }
      while (button.hasAttribute("disabled") && Date.now() - rejectedAt < 32_000) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const final = readButton();
      samples.push(final);
      expect(!final.disabled && /^(Generate|Remove)$/.test(final.label) && final.elapsedMs >= 30_000 && final.elapsedMs < 32_000,
        `wrong unlock: ${JSON.stringify(final)}`);
      expect(requests === 1 && historyCount(doc) === history, "the failed run retried or modified the document");
      return { requests, samples };
    } finally {
      net.fetch = originalFetch;
    }
  },

  async customPanelLayout() {
    const $ = (id) => document.getElementById(id);
    const app = $("app");
    const previous = app.getAttribute("style");
    const oldTab = $("tab-options").getAttribute("aria-selected") === "true" ? "options" : "generate";
    const providerWasOpen = !$("page-providers").hidden;
    const tick = () => new Promise((r) => setTimeout(r, 180));
    const measurements = [];
    try {
      for (let i = 0; i < 45 && app.getBoundingClientRect().height <= 100; i++) await tick();
      for (const height of [415]) {
        app.style.width = "320px";
        app.style.height = `${height}px`;
        app.style.right = "auto";
        app.style.bottom = "auto";
        $("tab-generate").dispatchEvent(new Event("click"));
        panelHooks.panelMenu.invoke("provider-settings");
        await tick();
        const page = $("page-providers");
        expect(page.getBoundingClientRect().height > 100, "provider page has no usable height");
        page.scrollTop = page.scrollHeight;
        await tick();
        const viewport = page.getBoundingClientRect();
        const save = $("saveCustom").getBoundingClientRect();
        expect(save.height >= 24 && save.top >= viewport.top - 2 && save.bottom <= viewport.bottom + 2, `Save cannot be reached at ${height}px: ${JSON.stringify({ viewport, save, scroll: page.scrollTop })}`);
        page.scrollTop = 0;
        $("closeProvider").dispatchEvent(new Event("click"));
        await tick();
        const generatePage = $("page-generate");
        generatePage.scrollTop = 0;
        const button = $("generate").getBoundingClientRect();
        const bounds = generatePage.getBoundingClientRect();
        const prompt = $("prompt").getBoundingClientRect();
        expect(button.width >= 230 && button.height >= 24 && button.bottom <= bounds.bottom + 2 && button.right <= bounds.right + 2, `Generate is clipped at ${height}px`);
        expect(!$("mode-edit") && !$("mode-remove") && !$("tab-providers"), "legacy mode or tabs are visible");
        expect(prompt.height >= 47 && prompt.height <= 81, "prompt height is outside the compact range");
        expect($("page-options").hidden && !$("panelMenu") && $("runDone").textContent === "Done", "Generate shows obsolete controls");
        $("tab-options").dispatchEvent(new Event("click"));
        await tick();
        const options = $("page-options").getBoundingClientRect();
        const chip = $("modelChip").getBoundingClientRect();
        const variations = $("optVariations").getBoundingClientRect();
        expect($("page-generate").hidden && chip.width >= 230 && chip.right <= options.right + 2, "model picker is clipped");
        expect(variations.top >= chip.bottom && variations.bottom <= options.bottom + 2, "variation controls are clipped");
        measurements.push({ width: 320, height, saveReachable: true, promptHeight: prompt.height,
          generate: { width: button.width, height: button.height }, modelWidth: chip.width, variationsVisible: true });
      }
      expect(!$("connectOpenRouter") && !$("providerList"), "legacy provider UI remains");
      return measurements;
    } finally {
      if (previous) app.setAttribute("style", previous); else app.removeAttribute("style");
      $(`tab-${oldTab}`).dispatchEvent(new Event("click"));
      if (providerWasOpen) panelHooks.panelMenu.invoke("provider-settings");
      await tick();
    }
  },

  async emptyPromptField() {
    const $ = (id) => document.getElementById(id);
    const prompt = $("prompt");
    const label = $("promptLabel");
    const saved = prompt.value;
    const previousTab = $("tab-options").getAttribute("aria-selected") === "true" ? "options" : "generate";
    const providerWasOpen = !$("page-providers").hidden;
    const tick = () => new Promise(resolve => setTimeout(resolve, 120));
    try {
      expect(!$("generate").hasAttribute("disabled") && $("generate").textContent !== "Cancel", "wait for the current run to finish");
      $("tab-generate").dispatchEvent(new Event("click"));
      prompt.value = "Remove only the selected shoes";
      prompt.dispatchEvent(new Event("paste"));
      await tick();
      expect(prompt.value === "Remove only the selected shoes", "the pasted prompt changed");
      prompt.value = "";
      prompt.dispatchEvent(new Event("input"));
      await tick();
      expect(prompt.value === "" && !prompt.hasAttribute("placeholder"), "clearing populated the prompt");
      expect(prompt.getAttribute("dir") === "rtl", "prompt is missing its RTL direction");
      return { label: label.textContent, clearedValue: prompt.value, direction: prompt.getAttribute("dir") };
    } finally {
      prompt.value = saved;
      $(`tab-${previousTab}`).dispatchEvent(new Event("click"));
      if (providerWasOpen) panelHooks.panelMenu.invoke("provider-settings");
    }
  },

  async customResultActions() {
    const $ = (id) => document.getElementById(id);
    expect($("generate").textContent === "Generate" && !$("generate").hasAttribute("disabled"), "Fulla must be idle");
    const doc = await newDoc({ width: 640, height: 480 });
    const firstArea = { left: 250, top: 170, right: 390, bottom: 310 };
    const otherArea = { left: 35, top: 35, right: 145, bottom: 145 };
    await select(doc, "rect", firstArea);
    const originalLayers = Array.from(doc.layers, (layer) => layer.id);
    const from = $("prompt").value;
    const net = panelHooks.generationNet;
    const originalFetch = net.fetch;
    const requests = [];
    net.fetch = async (_, init) => {
      const request = JSON.parse(init.body);
      requests.push(request);
      const source = request.images[0].image_url || request.images[0];
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data: [{ b64_json: source.slice(source.indexOf(",") + 1) }] }) };
    };
    const click = (id) => $(id).dispatchEvent(new Event("click"));
    const waitFor = async (condition, message) => {
      const until = Date.now() + 20000;
      while (!condition() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 120));
      expect(condition(), message + ": " + $("status").textContent);
    };
    try {
      $("prompt").value = "Remove the selected patch";
      const first = await panelHooks.testGenerate("selftest/image", { n: 2 });
      expect(first?.placed && requests.length === 2 && first.results.length === 2 && !$("resultActions").hidden, "expected two images and their actions");
      const warning = $("status");
      warning.textContent = "Enlarged 2.1×. Detail may look soft.";
      warning.hidden = false;
      await new Promise(resolve => setTimeout(resolve, 180));
      const page = $("page-generate");
      page.scrollTop = 0;
      const area = page.getBoundingClientRect();
      const previews = [...$("thumbs").querySelectorAll(".thumb")].map(node => node.getBoundingClientRect());
      const buttons = ["runDone", "runDiscard", "runRetry"].map(id => $(id).getBoundingClientRect());
      const status = warning.getBoundingClientRect();
      const prompt = $("promptLabel").getBoundingClientRect();
      expect(previews.length === 2 && previews.every(r => r.height >= 50 && r.right <= area.right + 2)
        && Math.abs(previews[0].width - previews[1].width) <= 2
        && buttons.every(r => r.height >= 24 && Math.abs(r.width - buttons[0].width) <= 2 && r.bottom <= area.bottom + 2)
        && prompt.top >= area.top - 2 && status.bottom <= area.bottom + 2,
      `results or warning do not fit: ${JSON.stringify({ area, prompt, previews, buttons, status, scroll: page.scrollTop })}`);
      await select(doc, "rect", otherArea);
      $("prompt").value = "Different draft";
      click("runRetry");
      await waitFor(() => requests.length === 4 && $("generate").textContent === "Generate", "retry did not finish");
      expect(requests.every(request => request.n === 1 && JSON.stringify(requests[0]) === JSON.stringify(request)), "retry changed the prompt, source or mask");
      const nextLayers = Array.from(doc.layers, (layer) => layer.id);
      expect(!nextLayers.includes(first.placed.layerId) && originalLayers.every(id => nextLayers.includes(id)), "retry failed to replace just the original result");
      click("runDiscard");
      await waitFor(() => $("runCard").hidden, "discard did not clear the result");
      expect(JSON.stringify(Array.from(doc.layers, (layer) => layer.id)) === JSON.stringify(originalLayers), "discard changed layers outside the result or left result layers");
      expect($("prompt").value === "Different draft", "discard cleared the user's draft");
      return { identicalRequests: true, priorResultReplaced: true, onlyOriginalLayersRemain: true, previewsAndButtonsFit: true };
    } finally {
      net.fetch = originalFetch;
      $("prompt").value = from;
    }
  },

  // Tone matching (roadmap 3.2): a cast the model put on the whole tile is undone by a Curves smart
  // filter on the run's layer, fitted again for each variation; no filter when nothing needs it.
  async toneMatch() {
    const doc = await newDoc();
    const sel = { left: 450, top: 250, right: 750, bottom: 550 };
    await select(doc, "rect", sel);
    const h0 = historyCount(doc);
    const casts = [[0, 40, 0], [0, 0, -40]];
    const out = await run(echoProvider(casts), { prompt: "selftest tone", n: 2 });
    const curves = async () => {
      const [d] = await ps.modal("Fulla self-test: inspect", () => ps.bp([{ _obj: "get", _target: [{ _ref: "layer", _id: out.placed.layerId }] }]));
      return ((d.smartObject && d.smartObject.filterFX) || []).filter((f) => f.filter && f.filter._obj === "curves").length;
    };
    expect(out.placed.tone, "no correction for a +40 green cast");
    expect((await curves()) === 1, "one Curves smart filter");
    expect((await layerInfo(doc, out.placed.layerId)).hasMask, "the layer kept its mask");
    near(await probe(doc, 550, 400), RED, 6, "green cast undone (red half)");
    near(await probe(doc, 650, 400), BLUE, 6, "green cast undone (blue half)");
    near(await probe(doc, 400, 400), RED, 6, "outside the selection untouched");
    expect(historyCount(doc) === h0 + 1, `history grew by ${historyCount(doc) - h0}, expected 1`);
    await snapshot(doc, "toneMatch");
    const sameSelection = async (when) => {
      const b = await ps.getSelectionBounds(doc.id);
      expect(b && ["left", "top", "right", "bottom"].every((k) => Math.abs(b[k] - sel[k]) <= 2), `${when}: selection ${JSON.stringify(b)}, expected ${JSON.stringify(sel)}`);
      expect(!Array.from(doc.channels || []).some((c) => c.name === "Fulla: kept selection"), `${when}: the temporary channel was left behind`);
    };
    await sameSelection("after the run");
    const second = await ps.showVariation(out.placed, out.results[1]);
    expect(second, "no correction for a -40 blue cast");
    expect((await curves()) === 1, "variation: the correction is replaced, not stacked");
    await sameSelection("after a variation");
    const [ld] = await ps.modal("Fulla self-test: inspect", () => ps.bp([{ _obj: "get", _target: [{ _ref: "layer", _id: out.placed.layerId }] }]));
    const filterMask = { has: ld.hasFilterMask, enabled: ld.filterMaskEnable }; // for the record: Photoshop gives smart filters a white mask by default
    near(await probe(doc, 650, 400), BLUE, 6, "blue cast undone (variation 2)");
    return { first: out.placed.tone.channels, second: second.channels, filterMask };
  },

  // A model that drifts in one part of its picture (2026-11-12, a beach's sky came back 42 levels too
  // bright along a filled band, fading halfway down): one curve cannot follow it; the clipped
  // "Fulla: tone fix" layer brings the band back to the photo all along its edge, per variation.
  // Also in a document with no colour profile (his generated beach, 2026-11-12: the layer was refused).
  async localTone() {
    const tagged = await localToneIn("sRGB IEC61966-2.1");
    const untagged = await localToneIn(null);
    return { tagged, untagged };
  },

  async probeCheck() {
    // The reads Fulla depends on (regions at odd offsets, scaled) must hit exact pixels.
    const doc = await newDoc(); // red x<600, blue x>=600
    for (const [x, y, want] of [[100, 100, RED], [599, 400, RED], [600, 400, BLUE], [1199, 799, BLUE], [0, 0, RED]]) {
      near(await probe(doc, x, y), want, 2, `full-resolution read (${x},${y})`);
    }
    const region = async (b, size) => ps.modal("Fulla self-test: region", () => ps.readComposite(doc.id, b, size));
    const colAt = (r, x) => [r.data[x * r.components], r.data[x * r.components + 1], r.data[x * r.components + 2]];
    const cases = [
      { b: { left: 37, top: 53, right: 937, bottom: 653 }, size: { width: 900, height: 600 } }, // 1:1, odd offset
      { b: { left: 37, top: 53, right: 937, bottom: 653 }, size: { width: 450, height: 300 } }, // half size
      { b: { left: 344, top: 144, right: 856, bottom: 656 }, size: { width: 816, height: 816 } }, // upscaled, like a real fill
      { b: { left: 0, top: 0, right: 1200, bottom: 800 }, size: { width: 2048, height: 1365 } }, // whole document, upscaled
    ];
    const notes = [];
    for (const c of cases) {
      const r = await region(c.b, c.size);
      expect(r.width === c.size.width && r.height === c.size.height, `region read ${r.width}x${r.height}, expected ${c.size.width}x${c.size.height}`);
      const k = c.size.width / (c.b.right - c.b.left);
      const edge = (600 - c.b.left) * k; // where the red/blue split must land in the returned image
      const before = Math.floor(edge - 2 * Math.max(1, k));
      const after = Math.ceil(edge + 2 * Math.max(1, k));
      near(colAt(r, before), RED, 12, `region ${JSON.stringify(c.b)} at ${c.size.width}px: pixel ${before} (just left of the split)`);
      near(colAt(r, after), BLUE, 12, `region ${JSON.stringify(c.b)} at ${c.size.width}px: pixel ${after} (just right of the split)`);
      notes.push({ region: c.b, size: c.size, split: edge.toFixed(1) });
    }
    // Record (not assert) the tiny-read behaviour, for reference.
    const tiny = await region({ left: 600, top: 400, right: 601, bottom: 401 }, { width: 1, height: 1 });
    notes.push({ tinyReadAt600: Array.from(tiny.data.slice(0, 3)), expected: BLUE });
    return notes;
  },

  async fill() {
    return (await fillScenario("fill", {}, { left: 500, top: 300, right: 700, bottom: 500 })).notes;
  },

  // Reference images (2026-11-09): a file added as a reference lands in the hidden group at the top of
  // the stack, one undo step, leaving the picture, the selection and the active layer as they were; it
  // reads back whole although hidden; a big one is kept within the canvas; numbers stay fixed.
  async references() {
    const doc = await newDoc();
    const sel = { left: 100, top: 100, right: 300, bottom: 300 };
    await select(doc, "rect", sel);
    const activeBefore = Array.from(doc.activeLayers).map((l) => l.id).join(",");
    const write = async (name, w, h) => {
      const png = tagSrgb(gradientPng(w, h));
      const f = await outFolder.createFile(name, { overwrite: true });
      await f.write(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), { format: formats.binary });
      return f;
    };
    const add = (f) => ps.modal("Fulla: add reference", () => ps.addReference(doc.id, f), { historyDocId: doc.id });
    const remove = (id) => ps.modal("Fulla: remove reference", () => ps.removeReference(doc.id, id), { historyDocId: doc.id });
    const read = (id) => ps.modal("Fulla self-test: read reference", () => ps.readReference(doc.id, id));
    const numbers = () => ps.listReferences(doc.id).map((r) => r.number).join(",");

    const h0 = historyCount(doc);
    const a = await add(await write("ref-a.png", 600, 400));
    expect(historyCount(doc) === h0 + 1, `adding a reference grew history by ${historyCount(doc) - h0}, expected 1`);
    const group = doc.layers[0];
    expect(group.name === "Fulla references" && String(group.kind) === "group", `top layer is "${group.name}" (${group.kind}), expected the references group`);
    expect(!group.visible, "the references group is visible");
    expect(a.number === 1 && a.name === "ref 1 — ref-a.png", `first reference is ${JSON.stringify(a)}`);
    near(await probe(doc, 50, 400), RED, 6, "picture left of centre after adding");
    near(await probe(doc, 1150, 400), BLUE, 6, "picture right of centre after adding");
    const after = await ps.getSelectionBounds(doc.id);
    expect(after && ["left", "top", "right", "bottom"].every((k) => Math.abs(after[k] - sel[k]) <= 1), `selection after adding: ${JSON.stringify(after)}`);
    const activeAfter = Array.from(doc.activeLayers).map((l) => l.id).join(",");
    expect(activeAfter === activeBefore, `active layers ${activeAfter}, expected ${activeBefore}`);

    // The point of the approach: a layer in a hidden group reads back as it is.
    const ra = await read(a.id);
    expect(ra.width === 600 && ra.height === 400, `hidden reference read as ${ra.width}x${ra.height}, expected 600x400`);
    for (const [x, y] of [[10, 10], [300, 200], [590, 390]]) {
      const o = (y * ra.width + x) * 3;
      near([ra.rgb[o], ra.rgb[o + 1], ra.rgb[o + 2]], [(x * 255) / 599, (y * 255) / 399, 0], 6, `hidden reference at ${x},${y}`);
    }

    // Bigger than the canvas: kept inside it, read at the canvas size at most.
    const b = await add(await write("ref-big.png", 3000, 2000));
    const rb = await read(b.id);
    expect(b.number === 2 && rb.width <= 1200 && rb.height <= 800 && Math.abs(rb.width / rb.height - 1.5) < 0.02, `big reference ${b.number} read as ${rb.width}x${rb.height}`);

    // A generation reads them from the document, lowest numbers first, as many as the model takes.
    const mock = { ...mockProvider(), maxReferences: () => 1 };
    await run(mock, { prompt: "selftest references" });
    const sent = mock.requests[0].refs.map((r) => `${r.number}:${r.width}x${r.height}`).join(",");
    expect(sent === "1:600x400", `references sent: ${sent}, expected 1:600x400`);
    expect(doc.layers[0].name === "Fulla references", `the generation's layer went above the references group ("${doc.layers[0].name}" on top)`);
    // With a reference as the active layer, the result still lands outside the hidden group, visible.
    await ps.modal("Fulla self-test: select", () => ps.bp([{ _obj: "select", _target: [{ _ref: "layer", _id: b.id }], makeVisible: false }]));
    await select(doc, "rect", sel);
    const mock2 = mockProvider();
    const out2 = await run(mock2, { prompt: "selftest references 2" });
    expect(Array.from(doc.layers).some((l) => l.id === out2.placed.layerId), "the result went into the hidden references group");
    near(await probe(doc, 200, 200), gradAt(200, 200, out2.crop, mock2.outSize.W, mock2.outSize.H), 12, "result visible at the selection centre");

    // Fixed numbers: removing ref 1 leaves ref 2; the next one is ref 3; the empty group goes.
    await remove(a.id);
    expect(numbers() === "2", `after removing ref 1: ${numbers()}`);
    const c = await add(await write("ref-c.png", 200, 200));
    expect(c.number === 3 && numbers() === "2,3", `after adding again: ${numbers()}`);
    await remove(b.id);
    await remove(c.id);
    expect(!Array.from(doc.layers).some((l) => l.name === "Fulla references"), "the empty references group stayed");
    await undoTo(doc, h0 + 1);
    expect(numbers() === "1", `undo back to the first add: ${numbers()}`);
    return { history: historyCount(doc) - h0, big: [rb.width, rb.height] };
  },

  async variations() {
    const doc = await newDoc();
      const sel = { left: 450, top: 250, right: 750, bottom: 550 };
    await select(doc, "rect", sel);
    const h0 = historyCount(doc);
    const layers0 = Array.from(doc.layers).length;
    const prov = mockProvider();
    const out = await run(prov, { prompt: "selftest variations", n: 4 });
    await snapshot(doc, "variations-1");
    expect(out.results.length === 2, "a legacy variation count exceeded two");
    // Both variations share one layer and mask.
    expect(Array.from(doc.layers).length === layers0 + 1, `${Array.from(doc.layers).length - layers0} new top-level layers, expected 1`);
    const g = await layerInfo(doc, out.placed.layerId);
    expect(g.hasMask && g.name === "Fulla: selftest variations", `layer ${JSON.stringify(g)}`);
    near(await probe(doc, 600, 400), gradAt(600, 400, out.crop, prov.outSize.W, prov.outSize.H), 12, "variation 1 shown first");
    await ps.showVariation(out.placed, out.results[1]);
    near(await probe(doc, 600, 400), [0, 255, 0], 12, "variation 2 after switching");
    near(await probe(doc, 520, 320), [0, 255, 0], 12, "variation 2 near the selection corner (content still fitted)");
    await ps.showVariation(out.placed, out.results[0]);
    expect((await layerInfo(doc, out.placed.layerId)).hasMask, "switching lost the mask");
    near(await probe(doc, 400, 400), RED, 12, "outside selection untouched with variations");
    await snapshot(doc, "variations");
    expect(historyCount(doc) === h0 + 3, `history grew by ${historyCount(doc) - h0}, expected 3 (generate + 2 switches)`);
    return { crop: out.crop };
  },

  async ellipse() {
    return (await fillScenario("ellipse", {}, { left: 300, top: 200, right: 900, bottom: 600 }, { shape: "ellipse" })).notes;
  },

  async remove() {
    return (await fillScenario("remove", {}, { left: 520, top: 320, right: 680, bottom: 480 }, { prompt: "" })).notes;
  },

  async edge() {
    return (await fillScenario("edge", {}, { left: 0, top: 0, right: 160, bottom: 120 })).notes;
  },

  async selectAll() {
    return (await fillScenario("selectAll", {}, { left: 0, top: 0, right: 1200, bottom: 800 })).notes;
  },

  async bigPhotoDownscale() {
    // 24 MP document, 3000x2000 selection: the crop is far larger than the 2048px upload, so the
    // full strip-read + shrink path runs, and the result is enlarged back on placement.
    const t0 = Date.now();
    const r = await fillScenario("bigPhotoDownscale", { width: 6000, height: 4000 }, { left: 1500, top: 1000, right: 4500, bottom: 3000 });
    expect(r.notes.input.w <= 2048 && r.notes.input.h <= 2048, `upload ${r.notes.input.w}x${r.notes.input.h} exceeds 2048`);
    expect(r.notes.crop.right - r.notes.crop.left > 2048, "crop was not larger than the upload; shrink path not exercised");
    return { ...r.notes, trace: undefined, seconds: (Date.now() - t0) / 1000 };
  },

  async bigDiag() {
    // Where does each gradient pixel actually land? Sample a grid two ways and invert the gradient.
    const doc = await newDoc({ width: 6000, height: 4000 });
    const sel = { left: 1500, top: 1000, right: 4500, bottom: 3000 };
    await select(doc, "rect", sel);
    const prov = mockProvider();
    const trace = [];
    const out = await run(prov, { prompt: "selftest bigDiag", trace });
    const { W, H } = prov.outSize;
    const crop = out.crop;
    const whole = await readWhole(doc);
    const rows = [];
    for (const y of [1100, 2000, 2900]) {
      for (const x of [1600, 2500, 3500, 4400]) {
        const o = (y * whole.width + x) * 4;
        const a = [whole.data[o], whole.data[o + 1]];
        const small = await ps.modal("diag region", () => ps.readComposite(doc.id, { left: x - 16, top: y - 16, right: x + 16, bottom: y + 16 }, { width: 32, height: 32 }));
        const so = (16 * 32 + 16) * 4;
        const b = [small.data[so], small.data[so + 1]];
        const imply = (v) => ({ x: Math.round(crop.left + ((v[0] / 255) * (W - 1) + 0.5) * ((crop.right - crop.left) / W)), y: Math.round(crop.top + ((v[1] / 255) * (H - 1) + 0.5) * ((crop.bottom - crop.top) / H)) });
        rows.push({ at: [x, y], expect: gradAt(x, y, crop, W, H).slice(0, 2).map(Math.round), whole: a, region: b, impliedWhole: imply(a), impliedRegion: imply(b) });
      }
    }
    return { crop, W, H, trace, rows };
  },

  async panelPickers() {
    const $ = (id) => document.getElementById(id);
    const click = (id) => $(id).dispatchEvent(new Event("click"));
    const tick = () => new Promise(resolve => setTimeout(resolve, 180));
    const choice = (value) => $("optVariations").querySelector('[data-value="' + value + '"]');
    const original = $("optVariations").querySelector('[aria-pressed="true"]').getAttribute("data-value");
    const selected = $("modelName").textContent;
    const systemPrompt = $("systemPrompt");
    const savedRules = systemPrompt.value;
    let testedModel = false;
    try {
      click("tab-options");
      await tick();
      if (settings.loadPrefs().custom.baseUrl && selected !== "Choose a model") {
        click("modelChip");
        await tick();
        const menu = $("menu");
        const chip = $("modelChip").getBoundingClientRect();
        expect(menu && menu.getBoundingClientRect().top >= chip.bottom - 1, "the model menu did not open below the model");
        const search = $("menuSearch");
        search.value = selected;
        search.dispatchEvent(new Event("input"));
        const selectedRow = [...$("menuList").querySelectorAll(".menu-item")].find((row) => row.querySelector(".grow").textContent === selected);
        expect(selectedRow, "search did not find the saved model");
        selectedRow.dispatchEvent(new Event("click"));
        expect(!$("menu") && $("modelName").textContent === selected, "selecting the model did not close the menu");
        testedModel = true;
      }
      const next = original === "2" ? "1" : "2";
      choice(next).dispatchEvent(new Event("click"));
      expect(choice(next).getAttribute("aria-pressed") === "true" && settings.loadPrefs().n === Number(next), "the chosen variation count was not saved");
      const optionValues = (id) => [...$(id).querySelectorAll(".opt-choice")].map((button) => button.getAttribute("data-value"));
      const qualities = optionValues("optQuality");
      const sizes = optionValues("optSize");
      expect(qualities[0] === "auto" && sizes[0] === "auto", "Quality and Size should offer Auto");
      if (/^(?:cx|codex)\/gpt-image-2\.6-(?:flare|sunburst)$/.test(selected) && settings.loadPrefs().custom.protocol === "9router") {
        expect(qualities.includes("high") && sizes.includes("1536x1024"), "the Codex image model is missing manual output controls");
      }
      const sample = "Keep the original depth of field.\nMatch the local tone.";
      systemPrompt.value = sample;
      systemPrompt.dispatchEvent(new Event("input"));
      expect(settings.loadPrefs().systemPrompt === sample, "System prompt was not saved");
      click("tab-generate");
      click("tab-options");
      expect(systemPrompt.value === sample, "System prompt changed when switching tabs");
      return { modelMenuTested: testedModel, selectedModel: selected, variationCountTested: Number(next), qualities, sizes,
        systemPromptSaved: true };
    } finally {
      systemPrompt.value = savedRules;
      systemPrompt.dispatchEvent(new Event("input"));
      choice(original).dispatchEvent(new Event("click"));
      click("tab-generate");
    }
  },

  async panelMenu() {
    // The panel's ≡ menu is declared through uxp.entrypoints.setup; Photoshop draws it, so only the
    // declaration's outcome can be checked here.
    const m = panelHooks.panelMenu;
    expect(m, "main.js did not pass panelMenu to the self-test");
    let entry = {};
    try {
      const e = require("uxp").entrypoints;
      entry = { hasSetup: typeof (e && e.setup), keys: e ? Object.keys(e).join(",") : "none" };
    } catch (x) {
      entry = { error: String(x) };
    }
    expect(m.ok, `entrypoints.setup failed: ${m.error} | ${JSON.stringify(entry)}`);
    expect(m.items.some(({ id, label }) => id === "update" && label === "Check for updates"), "update command is missing from Photoshop's menu");
    expect(typeof app.showAlert === "function", "Photoshop's update message box API is unavailable");
    expect(m.items.some(({ id, label }) => id === "provider-settings" && label === "Provider settings"), "Provider settings is missing from Photoshop's menu");
    const $ = (id) => document.getElementById(id);
    $("tab-options").dispatchEvent(new Event("click"));
    m.invoke("provider-settings");
    expect(!$("page-providers").hidden && $("generationTabs").hidden, "the native menu action did not open Provider settings");
    $("closeProvider").dispatchEvent(new Event("click"));
    expect(!$("page-options").hidden && !$("generationTabs").hidden, "Back did not return to Options");
    $("tab-generate").dispatchEvent(new Event("click"));
    return { registered: m.ok, providerSettingsOpened: true, backRestoredTab: true };
  },

  // Reference images in the panel: the button shows how many the active document has, the popup
  // lists them numbered with thumbnails and says what the model takes, the cross removes one, and
  // another document shows its own (none).
  async panelRefs() {
    const $ = (id) => document.getElementById(id);
    const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
    expect(panelHooks.addRefFiles && panelHooks.refreshRefs, "main.js did not pass addRefFiles / refreshRefs to the self-test");
    $("closeProvider").dispatchEvent(new Event("click"));
    const doc = await newDoc();
    await panelHooks.refreshRefs(true);
    expect($("refsCount").hidden, "the button shows a count for a document without references");
    const files = [];
    for (const [name, w, h] of [["panel-ref-a.png", 300, 200], ["panel-ref-b.png", 200, 300]]) {
      const png = tagSrgb(gradientPng(w, h));
      const f = await outFolder.createFile(name, { overwrite: true });
      await f.write(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), { format: formats.binary });
      files.push(f);
    }
    const h0 = historyCount(doc);
    await panelHooks.addRefFiles(files);
    expect(historyCount(doc) === h0 + 2, `two references added in ${historyCount(doc) - h0} undo steps, expected 2`);
    expect(!$("refsCount").hidden && $("refsCount").textContent === "2", `button count "${$("refsCount").textContent}"`);
    $("refsChip").dispatchEvent(new Event("click"));
    await tick(300);
    expect($("menu") && $("refsGrid"), "the references popup did not open");
    const cells = () => Array.from(document.querySelectorAll("#refsGrid .ref"));
    expect(cells().length === 2 && cells().map((c) => c.querySelector(".ref-num").textContent).join(",") === "1,2", "popup: numbered thumbnails 1, 2");
    for (let i = 0; i < 20 && cells().some((c) => !c.querySelector("img").getAttribute("src")); i++) await tick(200);
    expect(cells().every((c) => /^data:image\/png/.test(c.querySelector("img").getAttribute("src") || "")), "thumbnails not loaded");
    const limit = $("refsLimit").textContent;
    expect(/takes (up to )?\d|takes no reference/.test(limit), `limit line "${limit}"`);
    cells()[0].querySelector(".ref-x").dispatchEvent(new Event("click"));
    for (let i = 0; i < 20 && cells().length !== 1; i++) await tick(200);
    expect(cells().length === 1 && cells()[0].querySelector(".ref-num").textContent === "2", "the cross removed ref 1, ref 2 kept its number");
    expect($("refsCount").textContent === "1", `button count after removing: "${$("refsCount").textContent}"`);
    $("refsChip").dispatchEvent(new Event("click"));
    await tick();
    expect(!$("menu"), "the button did not close its popup");
    const other = await newDoc({ width: 600, height: 400 });
    await panelHooks.refreshRefs();
    expect($("refsCount").hidden, "another document shows the first one's references");
    await ps.modal("Fulla self-test: switch", async () => (app.activeDocument = doc));
    await panelHooks.refreshRefs();
    expect($("refsCount").textContent === "1" && !$("refsCount").hidden, "back on the first document, its reference is shown again");
    return { limit, other: other.id };
  },

  async panelWidths() {
    // How wide the panel must be for the button row (model, references, settings, Generate) to stay on one line,
    // with each catalogue model's name on the model button. Measures, then puts the label back.
    const $ = (id) => document.getElementById(id);
    const tick = (ms = 120) => new Promise((r) => setTimeout(r, ms));
    const badge = $("modelBadge").textContent;
    const name = $("modelName").textContent;
    const app = $("app").getBoundingClientRect();
    const row = $("generate").parentNode.getBoundingClientRect();
    const sideGap = app.width - row.width; // panel padding around the row
    const widths = {};
    try {
      for (const p of PROVIDERS) {
        for (const m of p.models) {
          $("modelBadge").textContent = p.badge;
          $("modelName").textContent = m.label;
          await tick();
          const need = $("refsChip").getBoundingClientRect().width + $("generate").getBoundingClientRect().width + 6;
          widths[`${p.badge} ${m.label}`] = Math.ceil(need + sideGap);
        }
      }
    } finally {
      $("modelBadge").textContent = badge;
      $("modelName").textContent = name;
    }
    const max = Math.max(...Object.values(widths));
    return { panelWidthNeeded: max, widest: Object.keys(widths).find((k) => widths[k] === max), widths };
  },

  async panelLayout() {
    // The prompt box sits at the top of the Generate page and the area under it scrolls, without a
    // scroll bar when nothing overflows; the floating menu opens under the box, inside the panel, and
    // its list scrolls and filters. The handle under the prompt resizes it.
    const $ = (id) => document.getElementById(id);
    const tick = () => new Promise((r) => setTimeout(r, 150));
    const click = async (node, bubbles = false) => {
      node.dispatchEvent(new Event("click", { bubbles }));
      await tick();
    };
    const rect = (id) => $(id).getBoundingClientRect();
    const span = (b) => `${Math.round(b.top)}..${Math.round(b.bottom)}`;
    await click($("closeProvider"));
    await SCENARIOS.emptyPromptField();
    const app = rect("app");
    const pageTop = rect("page-generate").top;
    const pinned = () => Math.abs(rect("promptBox").top - pageTop) <= 2;
    const info = { panel: `${Math.round(app.width)}x${Math.round(app.height)}` };
    expect(pinned(), `prompt box at ${span(rect("promptBox"))}, page top ${Math.round(pageTop)}`);
    const scrollIdle = $("genScroll");
    expect(scrollIdle.scrollHeight <= scrollIdle.clientHeight + 1, `the area under the prompt overflows with nothing in it (${scrollIdle.scrollHeight}/${scrollIdle.clientHeight}): a needless scroll bar`);
    // The model button and the settings button sit on one row with Generate, even at the minimum
    // panel width (310 px) with the longest model name: the name is shortened instead.
    const oneRow = (label) => {
      const tops = [rect("refsChip"), rect("generate")].map((b) => Math.round(b.top));
      expect(Math.max(...tops) - Math.min(...tops) <= 8, `${label}: model, settings and Generate are not on one row (tops ${tops})`);
      expect(rect("generate").right <= rect("refsChip").left + 1 && rect("refsChip").right <= rect("promptBox").right + 1, `${label}: the row overflows`);
    };
    oneRow("panel as it is");
    const nameEl = $("modelName");
    const name0 = nameEl.textContent;
    const box = $("promptBox");
    try {
      nameEl.textContent = "GPT Image 2.6 Sunburst";
      box.style.width = `${310 - 24}px`; // the box's width in a 310 px panel
      await tick();
      oneRow("310 px panel, longest name");
    } finally {
      box.style.width = "";
      nameEl.textContent = name0;
      await tick();
    }

    // Overfill the scrolling area: the box must not move, and the area must scroll.
    const scroll = $("genScroll");
    const filler = document.createElement("div");
    filler.style.height = "3000px";
    scroll.appendChild(filler);
    await tick();
    try {
      expect(pinned(), `with tall content the prompt box moved to ${span(rect("promptBox"))} (page ${span(rect("page-generate"))}, was top ${Math.round(pageTop)}; area ${span(rect("genScroll"))}; app ${span(app)})`);
      expect(scroll.scrollHeight > scroll.clientHeight, `the area does not overflow (${scroll.scrollHeight}/${scroll.clientHeight})`);
      scroll.scrollTop = 200;
      await tick();
      expect(scroll.scrollTop > 0, "the area under the prompt box does not scroll");
    } finally {
      scroll.scrollTop = 0;
      scroll.removeChild(filler);
    }

    // A list longer than any panel, opened through main.js's own menu code, anchored to the model chip.
    const chip = $("modelChip");
    const long = [];
    for (let i = 1; i <= 40; i++) long.push({ group: i <= 20 ? "Banana group" : "Other group", label: i % 2 ? `Banana ${i}` : `Item ${i}` });
    const openLong = async () => {
      panelHooks.openMenu(chip, long, () => {}, "Search");
      await tick();
    };
    await openLong();
    expect($("menu"), "the menu did not open");
    try {
      const m = rect("menu");
      const box = rect("promptBox");
      info.menu = span(m);
      expect(m.top >= app.top - 1 && m.left >= app.left - 1 && m.right <= app.right + 1, `menu ${span(m)} leaves the panel`);
      expect(m.top >= box.bottom - 1, `menu ${span(m)} covers the prompt box ${span(box)}`);
      // The test list is longer than any panel: the menu should use the height under the box.
      expect(m.bottom >= app.bottom - 40 && m.bottom <= app.bottom + 1, `menu ${span(m)} does not fill the height under the box (panel bottom ${Math.round(app.bottom)})`);
      const list = $("menuList");
      const total = list.querySelectorAll(".menu-item").length;
      expect(list.scrollHeight > list.clientHeight, `menu list does not overflow (${list.scrollHeight}/${list.clientHeight})`);
      list.scrollTop = 100;
      await tick();
      expect(list.scrollTop > 0, "menu list does not scroll");
      $("menuSearch").value = "banana";
      $("menuSearch").dispatchEvent(new Event("input"));
      await tick();
      const found = list.querySelectorAll(".menu-item").length;
      expect(found > 0 && found < total, `search "banana" kept ${found} of ${total}`);
      await click(list.querySelector(".menu-item"));
      expect(!$("menu"), "picking an item did not close the menu");
      await openLong();
      await click(scroll, true);
      expect(!$("menu"), "a click elsewhere in the panel did not close the menu");
      // The chip's own menu needs a provider with a key (without one, the chip opens Providers).
      let keyed = false;
      for (const p of PROVIDERS) if (await settings.getKey(p.id)) keyed = true;
      if (keyed) {
        await click(chip);
        await tick(300);
        expect($("menu"), "the model chip did not open its menu");
        await click(chip);
        expect(!$("menu"), "clicking the chip again did not close the menu");
      }
    } finally {
      panelHooks.closeMenu();
    }

    // Drag the handle 40 px down: the prompt grows by about that much, and the height is remembered.
    // An open menu closes when the drag starts (it was placed under the old prompt height).
    const grip = $("promptGrip");
    await openLong();
    const h0 = rect("prompt").height;
    const fire = (type, target, y) => {
      const e = new Event(type, { bubbles: true });
      Object.defineProperty(e, "clientY", { value: y });
      Object.defineProperty(e, "pointerId", { value: 1 });
      target.dispatchEvent(e);
    };
    const g = rect("promptGrip");
    fire("pointerdown", grip, g.top);
    expect(!$("menu"), "the open menu stayed while the prompt was being resized");
    fire("pointermove", document, g.top + 40);
    fire("pointerup", document, g.top + 40);
    await tick();
    const h1 = rect("prompt").height;
    const saved = JSON.parse(localStorage.getItem("fulla.prefs.v1") || "{}").promptHeight;
    info.prompt = `${Math.round(h0)} -> ${Math.round(h1)} px`;
    try {
      expect(Math.abs(h1 - Math.min(80, h0 + 40)) <= 4 && Math.abs(saved - h1) <= 2, `dragging the handle: prompt ${Math.round(h0)} -> ${Math.round(h1)} px, saved ${saved}`);
    } finally {
      fire("pointerdown", grip, g.top + 40);
      fire("pointermove", document, g.top + 40 - (h1 - h0));
      fire("pointerup", document, g.top + 40 - (h1 - h0));
      await tick();
    }
    return info;
  },

  async panelRun() {
    // The run card, driven from the panel. Free: every request goes to a fake fetch. First one that
    // never answers, started by a double click (one run, the second click is not a Cancel): card,
    // stage, seconds and bar move, prompt and chip locked, then Cancel ends it at once, "Cancelled". Then one that answers with two images: one layer, two thumbnails, a click
    // swaps the variation, Done clears the card and the prompt. Then an error card (no selection).
    const $ = (id) => document.getElementById(id);
    const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
    const prefs = JSON.parse(localStorage.getItem("fulla.prefs.v1") || "{}");
    const current = prefs.provider || settings.DEFAULTS.provider;
    if (!(await settings.getKey(current))) return { skipped: `${current} has no key` };
    const net = panelHooks.generationNet;
    expect(net, "main.js did not pass generationNet to the self-test");
    $("closeProvider").dispatchEvent(new Event("click"));
    const doc = await newDoc();
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    const h0 = historyCount(doc);
    const realFetch = net.fetch;
    let calls = 0;
    let release;
    const gate = new Promise((r) => (release = r));
    net.fetch = async () => {
      calls++;
      await gate;
      throw new Error("selftest: request dropped");
    };
    const idle = async (seconds) => {
      for (let i = 0; i < seconds * 5 && $("generate").textContent !== "Generate"; i++) await tick(200);
      return $("generate").textContent === "Generate";
    };
    const info = {};
    const nNow = Math.max(1, JSON.parse(localStorage.getItem("fulla.prefs.v1") || "{}").n || 1);
    try {
      $("generate").dispatchEvent(new Event("click"));
      $("generate").dispatchEvent(new Event("click")); // a double click
      for (let i = 0; i < 50 && !calls; i++) await tick(200);
      expect(calls > 0, "the run never reached the provider");
      await tick(800);
      expect(calls <= nNow, `a double click sent ${calls} requests for ${nNow} variation(s): two runs`);
      expect(!$("runCard").hidden && !$("runProgress").hidden, "running: card or progress not shown");
      expect($("generate").textContent === "Cancel", `running: button "${$("generate").textContent}"`);
      expect($("prompt").hasAttribute("disabled") && $("modelChip").hasAttribute("disabled"), "running: prompt or model chip not locked");
      const bar = $("runBarFill").style.marginLeft;
      const time = $("runTime").textContent;
      // Panel timers slow down while Photoshop is busy or in the background: give them a few seconds.
      for (let i = 0; i < 20 && ($("runBarFill").style.marginLeft === bar || $("runTime").textContent === time); i++) await tick(200);
      expect($("runBarFill").style.marginLeft !== bar, "running: the bar does not move");
      expect($("runTime").textContent !== time, `running: seconds stuck at "${time}"`);
      info.running = $("runTime").textContent;
      $("generate").dispatchEvent(new Event("click"));
      await tick();
      // The request never answers: Cancel must not wait for it.
      expect(await idle(3), "still running 3 s after Cancel (it waited for the request)");
      expect($("status").textContent === "Cancelled. Nothing was changed." && !/error/.test($("status").className), `cancelled: "${$("status").textContent}"`);
      expect($("runProgress").hidden && !$("prompt").hasAttribute("disabled"), "cancelled: progress shown or prompt still locked");
      expect(historyCount(doc) === h0, "cancelled: the document changed");
    } finally {
      release();
      // Never hand the real network back while the run could still retry: that would be a paid request.
      if (await idle(30)) net.fetch = realFetch;
      else throw new Error("run still going after 60 s; fetch left faked, reload the plugin");
    }

    // A run that succeeds, with 2 variations (set through the settings popup like a user).
    const seg = (rowId, value) => $(rowId) && Array.from($(rowId).querySelectorAll(".opt-choice")).find((b) => b.getAttribute("data-value") === value);
    const n0 = String(JSON.parse(localStorage.getItem("fulla.prefs.v1") || "{}").n || 1);
    const setN = async (v) => {
      $("tab-options").dispatchEvent(new Event("click"));
      await tick();
      seg("optVariations", v).dispatchEvent(new Event("click"));
      await tick();
      $("tab-generate").dispatchEvent(new Event("click"));
      await tick();
    };
    await setN("2");
    const { toBase64 } = require("./bytes");
    const colours = [GREEN_SOLID, YELLOW_SOLID];
    let served = 0;
    const image = () => toBase64(encodePng(new Uint8Array(64 * 64 * 3).map((_, i) => colours[served % 2][i % 3]), 64, 64, 3));
    // One reply shape every provider reads: OpenRouter/OpenAI "data", Gemini "candidates".
    const answer = async (url, init) => {
      const body = JSON.parse(init.body || "{}");
      const count = Math.max(1, body.n || 1);
      const data = [];
      for (let i = 0; i < count; i++, served++) data.push({ b64_json: image(), media_type: "image/png" });
      const json = { data, candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: data[0].b64_json } }] }, finishReason: "STOP" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0 } };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(json) };
    };
    const real2 = net.fetch;
    net.fetch = answer;
    const h1 = historyCount(doc);
    const layers1 = Array.from(doc.layers).length;
    try {
      $("prompt").value = "selftest done";
      $("generate").dispatchEvent(new Event("click"));
      await tick(300);
      expect(await idle(30), "the answered run did not end");
      expect(!/error/.test($("status").className) || !$("status").textContent, `answered run failed: "${$("status").textContent}"`);
      const thumbs = $("thumbs").querySelectorAll(".thumb");
      expect(!$("results").hidden && thumbs.length === 2, `thumbnails: ${thumbs.length}, shown ${!$("results").hidden}`);
      expect(!$("resultActions").hidden, "result actions were not visible");
      expect(Array.from(doc.layers).length === layers1 + 1 && historyCount(doc) === h1 + 1, "the run should add one layer and one undo step");
      near(await probe(doc, 600, 400), GREEN_SOLID, 12, "variation 1 in the document");
      thumbs[1].dispatchEvent(new Event("click"));
      for (let i = 0; i < 20 && historyCount(doc) === h1 + 1; i++) await tick(200);
      near(await probe(doc, 600, 400), YELLOW_SOLID, 12, "variation 2 after a click on its thumbnail");
      for (let i = 0; i < 20 && thumbs[1].className !== "thumb active"; i++) await tick(200);
      expect(thumbs[1].className === "thumb active", "the clicked thumbnail is not marked");
      $("runDone").dispatchEvent(new Event("click"));
      await tick();
      expect($("runCard").hidden && $("prompt").value === "", `Done: card hidden ${$("runCard").hidden}, prompt "${$("prompt").value}"`);
      expect(Array.from(doc.layers).length === layers1 + 1, "Done changed the document");
      info.answered = `${thumbs.length} thumbnails, swap, Done`;
      // One variation: nothing to choose, so no thumbnails and no Done.
      await setN("1");
      $("prompt").value = "selftest single";
      $("generate").dispatchEvent(new Event("click"));
      await tick(300);
      expect(await idle(30), "the single run did not end");
      expect(!$("resultActions").hidden && $("results").hidden && !$("runCard").hidden, `one variation: Done shown ${!$("resultActions").hidden}, thumbnails shown ${!$("results").hidden}`);
      info.single = "no thumbnails, no Done";
    } finally {
      if (await idle(30)) net.fetch = real2;
      await setN(n0);
    }

    // A provider error: the message, and a Details button whose text (status, provider detail,
    // versions; never the key) unfolds on click and folds when a menu opens.
    const real3 = net.fetch;
    net.fetch = async () => ({ ok: false, status: 400, headers: { get: () => null }, text: async () => JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "selftest refusal" } }) });
    try {
      $("prompt").value = "selftest error";
      $("generate").dispatchEvent(new Event("click"));
      await tick(300);
      expect(await idle(30), "the refused run did not end");
    } finally {
      if (await idle(30)) net.fetch = real3;
    }
    expect(/error/.test($("status").className), `refused run: status "${$("status").textContent}"`);
    expect(!$("details").hidden && $("detailsText").hidden, "refused run: no folded Details button");
    const report = $("detailsText").value;
    const key = await settings.getKey(current);
    expect(/HTTP status: 400/.test(report) && /selftest refusal/.test(report) && /^Fulla /.test(report), `details: ${report}`);
    expect(!/Photoshop \?/.test(report), `details: no Photoshop version in ${report.split("\n")[0]}`);
    expect(!key || !report.includes(key), "the details contain the API key");
    $("detailsToggle").dispatchEvent(new Event("click"));
    await tick();
    expect(!$("detailsText").hidden, "Details did not unfold");
    $("modelChip").dispatchEvent(new Event("click"));
    await tick();
    expect($("detailsText").hidden, "the details stayed open under a menu");
    $("modelChip").dispatchEvent(new Event("click"));
    await tick();
    info.details = report.split(String.fromCharCode(10)).slice(1, 3).join(" | ");

    await select(doc, "none");
    $("generate").dispatchEvent(new Event("click"));
    for (let i = 0; i < 25 && !$("status").textContent; i++) await tick(200);
    expect(await idle(10), "no-selection run did not end");
    expect($("details").hidden, "a message for the user got a Details button");
    expect(/Make a selection first/.test($("status").textContent) && /error/.test($("status").className), `no selection: "${$("status").textContent}"`);
    info.error = $("status").textContent;
    // Once there is a selection, the message goes away by itself (the panel checks every second).
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    for (let i = 0; i < 15 && $("status").textContent; i++) await tick(200);
    expect(!$("status").textContent, "the no-selection message stayed after a selection was made");
    $("prompt").value = ""; // leave the panel as the user had it
    return info;
  },

  async panelProviders() {
    // The Providers tab with a provider that has no key: a refused key is not saved, Cancel closes
    // the form, a saved key shows as "Connected · ...last 4", Remove deletes it. Free: the only
    // network call is a key check that the provider refuses.
    const $ = (id) => document.getElementById(id);
    const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
    const click = async (elOrId) => {
      (typeof elOrId === "string" ? $(elOrId) : elOrId).dispatchEvent(new Event("click"));
      await tick();
    };
    const buttonIn = (id, label) => {
      const b = Array.from($(id).querySelectorAll(".obtn")).find((x) => x.textContent === label);
      expect(b, `no "${label}" button in ${id}`);
      return b;
    };
    // OpenRouter without a key offers its guided connect and a key form: check its buttons, then
    // test the form on another provider (a refused OpenRouter key check is not billed either).
    const openRouterButtons = () => Array.from($("pactions-openrouter").querySelectorAll(".obtn")).map((b) => b.textContent);
    let p = null;
    for (const x of PROVIDERS) if (!p && x.id !== "openrouter" && !(await settings.getKey(x.id))) p = x;
    if (!p) return { skipped: "every provider with a key form has a key" };
    const id = p.id;
    let firstRun = true;
    for (const x of PROVIDERS) if (await settings.getKey(x.id)) firstRun = false;
    try {
      panelHooks.panelMenu.invoke("provider-settings"); await tick();
      if (firstRun) {
        // No key anywhere: the welcome screen (its button connects OpenRouter), and Generate says so.
        expect(!$("welcome").hidden, "first run: the welcome screen should show");
        expect(!$("noProvider").hidden, "first run: the Generate tab should say a provider is needed");
        expect(openRouterButtons().join() === "Add a key", `first run: OpenRouter row buttons "${openRouterButtons()}", expected only Add a key`);
      }
      expect($(`pstate-${id}`).textContent === "No key", `state: "${$(`pstate-${id}`).textContent}"`);
      expect($(`padd-${id}`).children.length === 0, "key form open before Add");
      await click(buttonIn(`pactions-${id}`, "Add a key"));
      expect($(`padd-${id}`).children.length > 0 && $(`pactions-${id}`).hidden, "Add a key did not open the form");
      expect(!$(`key-${id}`).getAttribute("placeholder"), "the key field must have no placeholder (its masked length would show)");
      // The page where the key is created is one click away (not clicked: it would open the browser).
      buttonIn(`padd-${id}`, `Get a key on ${p.keyHelp.split("/")[0]}`);
      $(`key-${id}`).value = "fulla-selftest-invalid";
      await click(buttonIn(`padd-${id}`, "Save"));
      for (let i = 0; i < 50 && /Checking/.test($(`pmsg-${id}`).textContent); i++) await tick(200);
      const refused = $(`pmsg-${id}`).textContent;
      expect(/rejected/.test(refused), `invalid key message: "${refused}"`);
      expect(!(await settings.getKey(id)), "a refused key was saved");
      await click(buttonIn(`padd-${id}`, "Cancel"));
      expect($(`padd-${id}`).children.length === 0 && !$(`pactions-${id}`).hidden, "Cancel did not close the form");
      expect(!$(`key-${id}`), "Cancel left the key field in the page");
      await settings.setKey(id, "fulla-selftest-saved-1234");
      panelHooks.panelMenu.invoke("provider-settings"); await tick(); // re-renders the rows
      await tick();
      expect($(`pstate-${id}`).textContent === "Connected", `state with a key: "${$(`pstate-${id}`).textContent}"`);
      expect($("welcome").hidden && $("noProvider").hidden, "with a key, no welcome screen and no Generate notice");
      if (!(await settings.getKey("openrouter"))) {
        expect(openRouterButtons().join() === "Connect,Add a key", `OpenRouter row buttons "${openRouterButtons()}", expected Connect and Add a key`);
      }
      expect(/\.\.\.1234$/.test($(`pkey-${id}`).textContent), `key hint: "${$(`pkey-${id}`).textContent}"`);
      await click(buttonIn(`pactions-${id}`, "Remove"));
      await tick();
      expect(!(await settings.getKey(id)), "Remove left the key");
      expect($(`pstate-${id}`).textContent === "No key", `state after Remove: "${$(`pstate-${id}`).textContent}"`);
      if (firstRun) expect(!$("welcome").hidden, "removing the last key brings the welcome screen back");
      return { provider: id, firstRun, refused };
    } finally {
      await settings.setKey(id, "");
      await click("closeProvider");
    }
  },

  async panelOpenRouterKey() {
    // OpenRouter without a key: its row offers a key form (what Adobe's reviewers use, with a
    // capped key), next to the guided Connect unless the welcome screen already shows it. A saved
    // OpenRouter key is put aside for the test and restored, whatever happens. Free: no request.
    const $ = (id) => document.getElementById(id);
    const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
    const click = async (elOrId) => {
      (typeof elOrId === "string" ? $(elOrId) : elOrId).dispatchEvent(new Event("click"));
      await tick();
    };
    const buttons = (id) => Array.from($(id).querySelectorAll(".obtn"));
    const labels = (id) => buttons(id).map((b) => b.textContent).join();
    const saved = await settings.getKey("openrouter");
    try {
      if (saved) await settings.setKey("openrouter", "");
      let others = false;
      for (const x of PROVIDERS) if (await settings.getKey(x.id)) others = true;
      panelHooks.panelMenu.invoke("provider-settings"); await tick();
      await tick();
      const expected = others ? "Connect,Add a key" : "Add a key";
      expect(!$("prow-openrouter").hidden, "the OpenRouter row should show");
      expect(labels("pactions-openrouter") === expected, `OpenRouter row buttons "${labels("pactions-openrouter")}", expected "${expected}"`);
      await click(buttons("pactions-openrouter").find((b) => b.textContent === "Add a key"));
      expect($("key-openrouter") && $("pactions-openrouter").hidden, "Add a key did not open the OpenRouter form");
      expect(buttons("padd-openrouter").some((b) => b.textContent === "Get a key on openrouter.ai"), "no Get a key on openrouter.ai button");
      await click(buttons("padd-openrouter").find((b) => b.textContent === "Cancel"));
      expect(!$("key-openrouter"), "Cancel left the OpenRouter key field");
      return { others, buttons: expected };
    } finally {
      if (saved) await settings.setKey("openrouter", saved);
      panelHooks.panelMenu.invoke("provider-settings"); await tick();
      await click("closeProvider");
    }
  },

  async geminiRaw() {
    // Raw requests with the saved Gemini key, no retries, one per image model: records exactly what
    // Google answers. Responses never contain the key; refused requests are not billed.
    const apiKey = await settings.getKey("gemini");
    expect(apiKey, "no Gemini key saved");
    const w = 64, h = 64;
    const b64 = require("./bytes").toBase64(encodePng(new Uint8Array(w * h * 3).fill(128), w, h, 3));
    const models = ["gemini-nano-banana-2.1", "gemini-3.1-flash-lite-image", "gemini-3.1-flash-image", "gemini-3-pro-image", "gemini-2.5-flash-image"];
    const out = {};
    for (const model of models) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Return this image unchanged." }, { inline_data: { mime_type: "image/png", data: b64 } }] }], generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "1:1", imageSize: "1K" } } }),
      });
      const text = await res.text();
      let summary;
      try {
        const j = JSON.parse(text);
        summary = j.error ? `${j.error.status}: ${String(j.error.message).split(String.fromCharCode(10))[0].slice(0, 160)}${/limit: 0/.test(j.error.message) ? " [free tier limit 0]" : ""}` : `OK, ${(j.candidates || []).length} candidate(s), finish ${j.candidates && j.candidates[0] && j.candidates[0].finishReason}`;
      } catch (_) {
        summary = text.slice(0, 200);
      }
      out[model] = { status: res.status, summary };
    }
    return out;
  },

  async openaiRaw() {
    // One raw edit request with the saved OpenAI key, no retries: records exactly what OpenAI answers.
    const apiKey = await settings.getKey("openai");
    expect(apiKey, "no OpenAI key saved");
    const w = 64, h = 64;
    const b64 = require("./bytes").toBase64(encodePng(new Uint8Array(w * h * 3).fill(128), w, h, 3));
    const out = {};
    for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2"]) {
      const res = await fetch("https://api.openai.com/v1/images/edits", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, prompt: "Return this image unchanged.", images: [{ image_url: `data:image/png;base64,${b64}` }], n: 1, size: "1024x1024", quality: "low" }),
      });
      const text = await res.text();
      let summary;
      try {
        const j = JSON.parse(text);
        summary = j.error ? { type: j.error.type, code: j.error.code, message: j.error.message } : { ok: true, images: (j.data || []).length };
      } catch (_) {
        summary = text.slice(0, 300);
      }
      out[model] = { status: res.status, summary };
    }
    return out;
  },

  async transparentEmptyArea() {
    // Content only in the middle; fill a selection that sits in empty, transparent space.
    const doc = await newDoc({ transparent: true, opaque: { left: 400, top: 250, right: 800, bottom: 550 } });
    const sel = { left: 40, top: 40, right: 240, bottom: 200 };
    await select(doc, "rect", sel);
    const prov = mockProvider();
    const out = await run(prov, { prompt: "selftest transparent" });
    await snapshot(doc, "transparentEmptyArea");
    const req = prov.requests[0];
    // the empty area is sent as neutral grey
    near([req.image.rgb[0], req.image.rgb[1], req.image.rgb[2]], [128, 128, 128], 2, "transparent area sent as grey");
    near(await probe(doc, 140, 120), gradAt(140, 120, out.crop, prov.outSize.W, prov.outSize.H), 12, "fill inside transparent area");
    const outside = await probe(doc, 300, 120);
    expect(outside[3] === 0, `outside the selection stays transparent (alpha ${outside[3]})`);
    near(await probe(doc, 500, 400), RED, 12, "content island untouched");
    return { crop: out.crop };
  },

  // What is sent is the picture as shown, whatever layer is active: a visible layer above counts, a
  // hidden one doesn't (Stéphane's question, 2026-11-12, after a strip came back 1.5 times too bright).
  async compositeSent() {
    const doc = await newDoc();
    const bottom = doc.activeLayers[0];
    const fill = (rgb) => ({ _obj: "fill", using: { _enum: "fillContents", _value: "color" }, color: { _obj: "RGBColor", red: rgb[0], grain: rgb[1], blue: rgb[2] }, opacity: { _unit: "percentUnit", _value: 100 }, mode: { _enum: "blendMode", _value: "normal" } });
    const square = (r, rgb, visible) =>
      ps.modal("Fulla self-test: layer", async () => {
        await ps.bp([{ _obj: "make", _target: [{ _ref: "layer" }] }]);
        await selectRect(r);
        await ps.bp([fill(rgb), { _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } }]);
        doc.activeLayers[0].visible = visible;
      });
    await square({ left: 450, top: 250, right: 550, bottom: 350 }, GREEN_SOLID, true);
    await square({ left: 650, top: 250, right: 750, bottom: 350 }, YELLOW_SOLID, false);
    await ps.modal("Fulla self-test: activate", () => ps.bp([{ _obj: "select", _target: [{ _ref: "layer", _id: bottom.id }], makeVisible: false }]));
    await select(doc, "rect", { left: 400, top: 200, right: 800, bottom: 400 });
    const prov = mockProvider();
    const out = await run(prov, { prompt: "selftest composite" });
    const req = prov.requests[0];
    const at = (x, y) => {
      const ix = Math.floor(((x - out.crop.left) * req.image.width) / (out.crop.right - out.crop.left));
      const iy = Math.floor(((y - out.crop.top) * req.image.height) / (out.crop.bottom - out.crop.top));
      const o = (iy * req.image.width + ix) * 3;
      return [req.image.rgb[o], req.image.rgb[o + 1], req.image.rgb[o + 2]];
    };
    near(at(500, 300), GREEN_SOLID, 12, "a visible layer above the active one is sent");
    near(at(700, 300), BLUE, 12, "a hidden layer is not sent");
    near(at(420, 300), RED, 12, "the picture under them is sent");
    return { crop: out.crop };
  },

  // An extended canvas filled up to its edge (2026-11-12: Photoshop's mask feather faded the canvas
  // edge too, and a see-through strip showed there): the edge stays fully covered. The empty area is
  // selected as it is, not grown into the photo (same day: the soft edge left a light line along the
  // photo's edge): the empty pixels next to the photo are fully covered too. And the model gets a wide
  // margin of photo (same day: with 5 %, a strip with a sliver of photo, and the model drew its own scene).
  async extendEdge() {
    const doc = await newDoc({ transparent: true, opaque: { left: 0, top: 0, right: 900, bottom: 800 } });
    await select(doc, "rect", { left: 900, top: 0, right: 1200, bottom: 800 });
    const prov = mockProvider();
    const out = await run(prov, { prompt: "" });
    expect(out.crop.left <= 900 - 0.35 * 800, `margin of photo sent: crop ${JSON.stringify(out.crop)}`);
    await snapshot(doc, "extendEdge");
    const alpha = {};
    for (const [x, y] of [[1199, 400], [1199, 0], [1199, 799], [1050, 0], [1050, 799], [900, 400], [901, 400], [903, 400], [900, 0], [900, 799]]) alpha[`${x},${y}`] = (await probe(doc, x, y))[3];
    expect(Object.values(alpha).every((a) => a === 255), `canvas edge or photo edge not fully covered: alpha ${JSON.stringify(alpha)}`);
    near(await probe(doc, 400, 400), RED, 12, "the photo is untouched");
    return { alpha, crop: out.crop };
  },

  // A greyscale document (2026-11-12: Curves on red, green and blue was refused there, and the paid
  // result thrown away): one composite curve brings a brightness shift back.
  async grayscaleTone() {
    const doc = await newDoc();
    await ps.modal("Fulla self-test: greyscale", () => ps.bp([{ _obj: "convertMode", to: { _class: "grayscaleMode" } }]));
    expect(/gray/i.test(String(doc.mode)), `document mode is ${doc.mode}, expected greyscale`);
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    const before = await probe(doc, 550, 400);
    const trace = [];
    const out = await run(echoProvider([[40, 40, 40]]), { prompt: "selftest greyscale tone", n: 1, trace });
    const step = trace.find((t) => t.step === "tone" || t.step === "toneError" || t.step === "toneSkipped");
    expect(step && step.step === "tone", `tone matching: ${JSON.stringify(step || "not run")}`);
    const [d] = await ps.modal("Fulla self-test: inspect", () => ps.bp([{ _obj: "get", _target: [{ _ref: "layer", _id: out.placed.layerId }] }]));
    const curves = ((d.smartObject && d.smartObject.filterFX) || []).filter((f) => f.filter && f.filter._obj === "curves").length;
    if (out.placed.curveLayerId) {
      const [layer] = await ps.modal("Fulla self-test: inspect grayscale adjustment", () =>
        ps.bp([{ _obj: "get", _target: [{ _ref: "layer", _id: out.placed.curveLayerId }] }]));
      expect(curves === 0 && layer.group && layer.name === "Fulla: grayscale tone", "expected a clipped grayscale tone layer");
    } else {
      expect(curves === 1, `${curves} Curves smart filters, expected 1`);
    }
    const after = await probe(doc, 550, 400);
    near(after, before, 6, "brightness shift undone");
    await snapshot(doc, "grayscaleTone");
    return { mode: String(doc.mode), before, after };
  },

  async highRes300ppi() {
    return (await fillScenario("highRes300ppi", { width: 3000, height: 2000, resolution: 300 }, { left: 1300, top: 800, right: 1700, bottom: 1200 })).notes;
  },

  async bits16() {
    const r = await fillScenario("bits16", { bits16: true }, { left: 500, top: 300, right: 700, bottom: 500 });
    return { ...r.notes, bitsPerChannel: String(r.doc.bitsPerChannel) };
  },

  async geminiSizesOddOutput() {
    // fixed-ratio sizing, and a provider that returns a different size than asked
    return (await fillScenario("geminiSizesOddOutput", { width: 1600, height: 900 }, { left: 700, top: 300, right: 1000, bottom: 600 }, { base: gemini, scale: 0.75 })).notes;
  },

  async adobeRgb() {
    // Results come back as sRGB; in a document with another profile they must keep their colours.
    // These colours read about 20-30 levels apart if sRGB values are taken as Adobe RGB ones.
    const GREEN = [60, 160, 60];
    const BRICK = [180, 90, 60];
    const doc = await newDoc({ profile: "Adobe RGB (1998)" });
    const [p] = await ps.modal("Fulla self-test: profile", () => ps.bp([{ _obj: "get", _target: [{ _property: "profile" }, { _ref: "document", _id: doc.id }] }]));
    expect(/Adobe RGB/.test(p && p.profile), `document profile is ${p && p.profile}, expected Adobe RGB`);
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    const prov = mockProvider({ colors: [GREEN, BRICK] });
    const out = await run(prov, { prompt: "selftest adobeRgb", n: 2 });
    const got = { profile: p.profile };
    try {
      const [cs] = await ps.modal("Fulla self-test: colour settings", () => ps.bp([{ _obj: "get", _target: [{ _property: "colorSettings" }, { _ref: "application", _enum: "ordinal", _value: "targetEnum" }] }]));
      got.colorSettings = cs && cs.colorSettings;
    } catch (e) {
      got.colorSettings = `unreadable: ${e.message}`;
    }
    got.green = { got: (await probe(doc, 600, 400)).slice(0, 3), want: GREEN };
    await ps.showVariation(out.placed, out.results[1]);
    got.brick = { got: (await probe(doc, 600, 400)).slice(0, 3), want: BRICK };
    await snapshot(doc, "adobeRgb");
    const bad = [got.green, got.brick].filter((v) => v.got.some((c, k) => Math.abs(c - v.want[k]) > 6));
    expect(!bad.length, `colours shifted in an Adobe RGB document: ${JSON.stringify(got)}`);
    return got;
  },

  async adobeRgbJpeg() {
    // Same as adobeRgb with JPEG results (OpenRouter returns Nano Banana as JPEG): untagged sRGB
    // JPEGs, 64 x 64 solid colours made with Pillow (quality 95, no chroma subsampling).
    const GREEN = [60, 160, 60];
    const BRICK = [180, 90, 60];
    const JPEGS = [
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCABAAEADAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDm6/ns/lcKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoA//2Q==",
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCABAAEADAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDg6/Bz+vAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgAoAKACgD//2Q==",
    ];
    const { fromBase64 } = require("./bytes");
    const doc = await newDoc({ profile: "Adobe RGB (1998)" });
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    const prov = { name: "Mock", fitSize: openai.fitSize, autoMax: openai.autoMax, async generate() { return JPEGS.map((b) => ({ bytes: fromBase64(b), mime: "image/jpeg" })); } };
    const out = await run(prov, { prompt: "selftest adobeRgb jpeg", n: 2 });
    const got = { green: { got: (await probe(doc, 600, 400)).slice(0, 3), want: GREEN } };
    await ps.showVariation(out.placed, out.results[1]);
    got.brick = { got: (await probe(doc, 600, 400)).slice(0, 3), want: BRICK };
    const bad = [got.green, got.brick].filter((v) => v.got.some((c, k) => Math.abs(c - v.want[k]) > 6));
    expect(!bad.length, `JPEG colours shifted in an Adobe RGB document: ${JSON.stringify(got)}`);
    return got;
  },

  async rollbackOnBadImage() {
    const doc = await newDoc();
      const sel = { left: 500, top: 300, right: 700, bottom: 500 };
    await select(doc, "rect", sel);
    const h0 = historyCount(doc);
    const layers0 = Array.from(doc.layers).length;
    let failed = false;
    try {
      await run(mockProvider({ garbage: true }), { prompt: "x" });
    } catch (e) {
      failed = e.message;
    }
    expect(failed, "a broken image did not raise an error");
    expect(historyCount(doc) === h0, `history changed by ${historyCount(doc) - h0} after a failed run`);
    expect(Array.from(doc.layers).length === layers0, "layers left behind after a failed run");
    const b = await ps.getSelectionBounds(doc.id);
    expect(b && Math.round(b.left) === 500 && Math.round(b.right) === 700, `selection changed after a failed run: ${JSON.stringify(b)}`);
    return { error: failed };
  },

  async cancel() {
    const doc = await newDoc();
      await select(doc, "rect", { left: 500, top: 300, right: 700, bottom: 500 });
    const h0 = historyCount(doc);
    const prov = mockProvider();
    let msg = "";
    try {
      await run(prov, { prompt: "x", cancelled: () => prov.requests.length > 0 });
    } catch (e) {
      msg = e.message;
    }
    expect(/Cancelled/.test(msg), `expected a cancel, got "${msg}"`);
    expect(historyCount(doc) === h0, "cancel changed the document");
    return { message: msg };
  },

  async noSelection() {
    const doc = await newDoc();
    await select(doc, "none");
    let msg = "";
    try {
      await run(mockProvider(), { prompt: "x" });
    } catch (e) {
      msg = e.message;
    }
    expect(/Make a selection first/.test(msg), `got "${msg}"`);
    return { message: msg };
  },

  async networkOpenAI() {
    // Free: an invalid key is rejected before any image is generated.
    const w = 64, h = 64;
    try {
      await openai.generate({ fetch: (u, i) => fetch(u, i), apiKey: "sk-fulla-selftest-invalid", model: "gpt-image-2", image: { rgb: new Uint8Array(w * h * 3), width: w, height: h }, mask: new Uint8Array(w * h).fill(255), task: "test", n: 1, target: { width: 1024, height: 1024 } });
    } catch (e) {
      expect(e.status === 401 && /rejected the API key/.test(e.message), `unexpected: ${e.status} ${e.message} ${e.detail || ""}`);
      return { status: e.status, message: e.message };
    }
    throw new Error("OpenAI accepted an invalid key?");
  },

  async networkGemini() {
    const w = 64, h = 64;
    const target = gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K");
    try {
      await gemini.generate({ fetch: (u, i) => fetch(u, i), apiKey: "fulla-selftest-invalid", model: "gemini-nano-banana-2.1", image: { rgb: new Uint8Array(w * h * 3), width: w, height: h }, mask: new Uint8Array(w * h).fill(255), task: "test", n: 1, target });
    } catch (e) {
      expect(/rejected the Gemini API key/.test(e.message), `unexpected: ${e.status} ${e.message} ${e.detail || ""}`);
      return { status: e.status, message: e.message };
    }
    throw new Error("Gemini accepted an invalid key?");
  },

  async networkOpenRouter() {
    const w = 64, h = 64;
    const target = openrouter.fitSize(openrouter.defaultModel, 1024, 1024, "1K");
    try {
      await openrouter.generate({ fetch: (u, i) => fetch(u, i), apiKey: "sk-or-fulla-selftest-invalid", model: openrouter.defaultModel, image: { rgb: new Uint8Array(w * h * 3), width: w, height: h }, mask: new Uint8Array(w * h).fill(255), task: "test", n: 1, target });
    } catch (e) {
      expect(e.status === 401 && /rejected the API key/.test(e.message), `unexpected: ${e.status} ${e.message} ${e.detail || ""}`);
      return { status: e.status, message: e.message };
    }
    throw new Error("OpenRouter accepted an invalid key?");
  },
};

/** Opt-in, paid: a real fill and a real remove (empty prompt) with the saved key (1K, lowest quality). */
async function live(providerId, model) {
  const provider = { gemini, openai, openrouter }[providerId];
  expect(provider, `unknown provider "${providerId}"`);
  const apiKey = await settings.getKey(provider.id);
  expect(apiKey, `no ${provider.name} key saved in the panel`);
  let usages = [];
  const base = { ps, provider, fetch: (u, i) => fetch(u, i), apiKey, model: model || provider.defaultModel, n: 1, quality: "low", resolution: "1K", onUsage: (u) => usages.push(u) };
  const report = { model: base.model };
  const step = async (name, fn) => {
    const t0 = Date.now();
    usages = [];
    try {
      const out = await fn();
      const usd = usages.map((u) => estimateCost(base.model, u)).reduce((a, c) => (a == null || c == null ? null : a + c), 0);
      report[name] = { ok: true, seconds: Math.round((Date.now() - t0) / 1000), usd, target: out.target, results: out.results.length, crop: out.crop };
    } catch (e) {
      report[name] = { ok: false, seconds: Math.round((Date.now() - t0) / 1000), error: String((e && e.message) || e), detail: e && e.detail };
    }
  };
  await step("fill", async () => {
    const doc = await newDoc();
    await select(doc, "rect", { left: 450, top: 250, right: 750, bottom: 550 });
    const h0 = historyCount(doc);
    const out = await runGeneration({ ...base, prompt: "a small green potted plant" });
    expect(historyCount(doc) === h0 + 1, "fill did not add exactly one undo step");
    await snapshot(doc, `live-${provider.id}-fill`);
    return out;
  });
  await step("remove", async () => {
    const doc = await newDoc();
    await select(doc, "rect", { left: 560, top: 300, right: 640, bottom: 500 });
    const out = await runGeneration({ ...base, prompt: "" });
    await snapshot(doc, `live-${provider.id}-remove`);
    return out;
  });
  const failed = Object.entries(report).filter(([k, v]) => k !== "model" && !v.ok);
  if (failed.length) throw new Error(`${failed.length} live step(s) failed: ${JSON.stringify(report)}`);
  return report;
}

/**
 * Dev-only A/B tests on a real photo (paid; run with {"abInput": {...}}): the same edit with each
 * variant of the pipeline's options, `runs` times (interleaved). Saves each reply and the generated
 * area with the selection outlined in red next to the report, and measures `spill`: the pixels the
 * result changed outside the area the model may change, counted in selection areas (0.1 = a tenth
 * of the selection's size changed outside it). Also records what each reply cost.
 * @param {{photo?: string, active?: boolean, selection?: {left,top,right,bottom}, models: string[], provider?: string,
 *   prompt?: string, variants?: object[], runs?: number}} o
 *   photo: a file in this plugin's data folder (default "ab-photo.png"), with `selection`; or
 *   active: true, the open document and its selection's bounds (the document is left as it was).
 *   variants: pipeline options per arm, e.g. [{context: 0.35}, {context: 0.1}] (default: review A1's
 *   upload "target" vs "crop"); `refs: false` in an arm leaves the document's reference images out.
 */
async function abInput(o) {
  const provider = { gemini, openai, openrouter }[o.provider || "openrouter"];
  expect(provider, `unknown provider "${o.provider}"`);
  const apiKey = await settings.getKey(provider.id);
  expect(apiKey, `no ${provider.name} key saved in the panel`);
  let doc;
  let selection = o.selection;
  if (o.active) {
    doc = app.activeDocument;
    expect(doc, "no open document");
    selection = selection || (await ps.getSelectionBounds(doc.id));
    expect(selection, "no selection in the open document");
  } else {
    const entry = await (await lfs.getDataFolder()).getEntry(o.photo || "ab-photo.png");
    doc = await ps.modal("Fulla self-test: open", () => app.open(entry));
    made.push(doc);
  }
  const variants = o.variants || [{ upload: "target" }, { upload: "crop" }];
  const label = (v) => Object.entries(v).map(([k, x]) => `${k}=${x}`).join(",");
  const report = { selection, runs: {}, summary: {} };
  for (const model of o.models) {
    for (let i = 1; i <= (o.runs || 1); i++) {
      for (const v of variants) {
        await select(doc, "rect", selection);
        const h0 = historyCount(doc);
        const usages = [];
        let req = null;
        const spy = { ...provider, generate: (r) => ((req = r), provider.generate(r)) };
        if (v.refs === false) spy.maxReferences = () => 0;
        const t0 = Date.now();
        const key = `${model} ${label(v)} #${i}`;
        const base = `ab-${model.replace(/[^a-z0-9.]+/gi, "_")}-${label(v).replace(/[^a-z0-9.]+/gi, "_")}-${i}`;
        const usd = () => usages.reduce((a, u) => a + (estimateCost(model, u) || 0), 0);
        try {
          const out = await runGeneration({ ps, provider: spy, fetch: (u, i) => fetch(u, i), apiKey, model, n: 1, resolution: "auto", prompt: o.prompt || "", sceneRef: true, ...v, onUsage: (u) => usages.push(u) });
          const bytes = out.results[0].bytes;
          const s = imageSize(bytes);
          const name = `${base}.${s && s.type === "jpeg" ? "jpg" : s && s.type === "webp" ? "webp" : "png"}`;
          const f = await outFolder.createFile(name, { overwrite: true });
          await f.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), { format: formats.binary });
          // What the layer holds (its mask ignored), at the size sent, against what was sent.
          const W = req.image.width;
          const H = req.image.height;
          const [layer, sel] = await ps.modal("Fulla self-test: measure", async () => [
            await ps.readLayer(doc.id, out.placed.layerId, out.crop, { width: W, height: H }),
            await ps.readSelection(doc.id, out.crop, { width: W, height: H }),
          ]);
          let inside = 0;
          let spilled = 0;
          const pic = new Uint8Array(W * H * 3);
          for (let p = 0; p < W * H; p++) {
            const l = p * 4;
            const r = p * 3;
            pic[r] = layer.data[l];
            pic[r + 1] = layer.data[l + 1];
            pic[r + 2] = layer.data[l + 2];
            if (sel.data[p] > 127) inside++;
            if (req.mask[p] > 127) continue;
            const d = Math.abs(layer.data[l] - req.image.rgb[r]) + Math.abs(layer.data[l + 1] - req.image.rgb[r + 1]) + Math.abs(layer.data[l + 2] - req.image.rgb[r + 2]);
            if (d > 60) spilled++;
          }
          // The selection's edge in red, 2 px.
          const on = (x, y) => x >= 0 && y >= 0 && x < W && y < H && sel.data[y * W + x] > 127;
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              if (!on(x, y)) continue;
              if (on(x - 2, y) && on(x + 2, y) && on(x, y - 2) && on(x, y + 2)) continue;
              pic.set(RED, (y * W + x) * 3);
            }
          }
          const outlined = `${base}-outlined.png`;
          const png = encodePng(pic, W, H, 3);
          const g = await outFolder.createFile(outlined, { overwrite: true });
          await g.write(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), { format: formats.binary });
          const spill = inside ? Math.round((spilled / inside) * 1000) / 1000 : null;
          report.runs[key] = {
            seconds: Math.round((Date.now() - t0) / 1000),
            sent: [W, H],
            crop: [out.crop.right - out.crop.left, out.crop.bottom - out.crop.top],
            selectionShare: Math.round((inside / (W * H)) * 100) / 100,
            target: out.target,
            returned: s && [s.width, s.height],
            refs: (req.refs || []).map((r) => r.number),
            spill,
            usd: usd(),
            file: name,
            outlined,
          };
          const sum = (report.summary[`${model} ${label(v)}`] = report.summary[`${model} ${label(v)}`] || { spills: [], usd: 0 });
          sum.spills.push(spill);
          sum.usd += usd();
        } catch (e) {
          report.runs[key] = { seconds: Math.round((Date.now() - t0) / 1000), sent: req && [req.image.width, req.image.height], error: String((e && e.message) || e), detail: e && e.detail, usd: usd() };
        }
        await undoTo(doc, h0);
      }
    }
  }
  if (o.active) await select(doc, "rect", selection);
  return report;
}

/**
 * Dev-only, free ({"toneDiag": true}): why tone matching corrected or not the last Fulla run in the
 * open document. The Fulla layer must be the active layer, and the run's selection still active
 * (Fulla leaves it). Replays the comparison over the layer's area (the crop): the photo under the
 * layer, the layer's own pixels and the selection, at the size sent, and returns fitTone's report.
 * The layer is hidden for a moment, then shown again.
 */
async function toneDiag() {
  const doc = app.activeDocument;
  expect(doc, "no open document");
  // The active layer if it is Fulla's, else the topmost Fulla layer; what lies above it is hidden too while reading.
  const top = Array.from(doc.layers || []);
  const active = doc.activeLayers && doc.activeLayers[0];
  const isRun = (l) => /^Fulla/.test(l.name) && l.name !== "Fulla: tone fix";
  const layer = active && isRun(active) ? active : top.find(isRun);
  expect(layer, "no Fulla layer in the open document");
  const index = top.findIndex((l) => l.id === layer.id);
  const hide = (index >= 0 ? top.slice(0, index + 1) : [layer]).filter((l) => l.visible);
  const sel = await ps.getSelectionBounds(doc.id);
  expect(sel, "no selection: select the run's area again");
  const [d] = await ps.modal("Fulla self-test: inspect", () => ps.bp([{ _obj: "get", _target: [{ _ref: "layer", _id: layer.id }] }]));
  const v = (x) => (x && typeof x === "object" && "_value" in x ? x._value : x);
  const b = d.boundsNoMask || d.bounds;
  const crop = { left: v(b.left), top: v(b.top), right: v(b.right), bottom: v(b.bottom) };
  const cw = crop.right - crop.left;
  const size = inputSize({ width: cw, height: crop.bottom - crop.top });
  const maskOn = (on) => ps.bp([{ _obj: "set", _target: [{ _ref: "layer", _id: layer.id }], to: { _obj: "layer", userMaskEnabled: on } }]);
  const tile = await ps.modal("Fulla self-test: read", async () => {
    await maskOn(false); // the ring is outside the selection: read the layer as tone matching does
    try {
      return await ps.readLayer(doc.id, layer.id, crop, size);
    } finally {
      await maskOn(d.userMaskEnabled !== false); // as it was: the user may have switched it off
    }
  });
  let px;
  try {
    await ps.modal("Fulla self-test: hide", async () => hide.forEach((l) => (l.visible = false)));
    px = await ps.modal("Fulla self-test: read", () => ps.readComposite(doc.id, crop, size));
  } finally {
    await ps.modal("Fulla self-test: show", async () => hide.forEach((l) => (l.visible = true)));
  }
  const s = await ps.modal("Fulla self-test: read", () => ps.readSelection(doc.id, crop, size));
  const mask = s.width === size.width && s.height === size.height ? s.data : resample(s.data, s.width, s.height, 1, size.width, size.height);
  const margin = Math.max(16, Math.round(Math.max(sel.right - sel.left, sel.bottom - sel.top) * 0.05));
  const report = {};
  const fit = fitTone({ orig: toRGB(px.data, px.width, px.height, px.components), origComps: 3, tile: tile.data, tileComps: tile.components, mask, width: size.width, height: size.height, gap: (margin / 2) * (size.width / cw), report });
  const orig = toRGB(px.data, px.width, px.height, px.components);
  const seam = seamDiag({ orig, origComps: 3, tile: tile.data, tileComps: tile.components, mask, width: size.width, height: size.height });
  // What the local correction decides, as the run does (measured past the model's room to blend).
  let solid = null;
  if (px.components === 4) solid = Uint8Array.from({ length: px.width * px.height }, (_, i) => px.data[i * 4 + 3]);
  const room = Math.max(2, Math.round(Math.max(size.width, size.height) * 0.01));
  const localReport = {};
  localTone({ orig, origComps: 3, tile: tile.data, tileComps: tile.components, mask, width: size.width, height: size.height, gap: room + 1, solid, fit, report: localReport });
  // The two pictures compared, to look at: the photo under the layer, and the layer's own pixels.
  for (const [name, rgb] of [["tonediag-photo", orig], ["tonediag-layer", toRGB(tile.data, size.width, size.height, tile.components)]]) {
    const png = encodePng(rgb, size.width, size.height, 3);
    const file = await outFolder.createFile(`${name}.png`, { overwrite: true });
    await file.write(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), { format: formats.binary });
  }
  return { layer: layer.name, hidden: hide.map((l) => l.name), mode: String(doc.mode), bits: String(doc.bitsPerChannel), profile: doc.colorProfileName, crop, selection: sel, size, margin, fitted: !!fit, local: localReport.local, seam, files: ["tonediag-photo.png", "tonediag-layer.png"], ...report };
}

async function runAll(opts = {}) {
  const startedAt = new Date().toISOString();
  const original = app.activeDocument;
  const results = [];
  const names = opts.live || opts.abInput || opts.toneDiag ? [] : opts.only && opts.only.length ? opts.only : Object.keys(SCENARIOS).filter((name) => name !== "customLivePanel" && name !== "customCooldown502");
  const all = opts.live
    ? [[`live-${opts.live}`, () => live(opts.live, opts.model)]]
    : opts.abInput
      ? [["abInput", () => abInput(opts.abInput)]]
      : opts.toneDiag
        ? [["toneDiag", toneDiag]]
        : names.map((n) => [n, SCENARIOS[n]]);
  for (const [name, fn] of all) {
    const t0 = Date.now();
    try {
      const notes = await fn(opts);
      results.push({ name, ok: true, ms: Date.now() - t0, notes });
      console.log(`[Fulla self-test] PASS ${name}`);
    } catch (e) {
      results.push({ name, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e), stack: String((e && e.stack) || "").split("\n").slice(0, 6).join(" | ") });
      console.log(`[Fulla self-test] FAIL ${name}: ${e && e.message}`);
    }
    // Throwaway documents are closed after each scenario.
    while (made.length) {
      const d = made.pop();
      try {
        await ps.modal("Fulla self-test: close", async () => d.closeWithoutSaving());
      } catch (_) {
        /* already closed */
      }
    }
  }
  try {
    if (original) await ps.modal("Fulla self-test: restore", async () => (app.activeDocument = original));
  } catch (_) {
    /* original was closed by the user */
  }
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    host: { version: (uxp.host && uxp.host.version) || app.version || "unknown" },
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}

async function getOrCreateFolder(parent, name) {
  try {
    return await parent.getEntry(name);
  } catch (_) {
    return parent.createFolder(name);
  }
}

let running = false;

/** Poll the data folder for selftest.json; run once per file. */
/**
 * @param {object} [hooks] from main.js: `generationNet` ({ fetch }) carries the panel's generation
 *   requests; `openMenu` / `closeMenu` are the panel's floating menu.
 */
function watch(hooks = {}) {
  panelHooks = hooks;
  setInterval(async () => {
    if (running) return;
    try {
      const data = await lfs.getDataFolder();
      const entries = await data.getEntries();
      // The versioned flag is ignored by an older loaded copy; it safely queues the new checks
      // while Photoshop is open, to run once after the update is reloaded.
      const flag = entries.find((e) => e.name === "selftest.json" || e.name === "selftest-0.1.3.json" || e.name === "selftest-0.1.4.json" || e.name === "selftest-final.json" || e.name === "selftest-0.1.6.json" || e.name === "selftest-0.1.7.json" || e.name === "selftest-0.1.8.json" || e.name === "selftest-photo-0.1.9.json" || e.name === "selftest-photo-0.1.10.json" || e.name === "selftest-photo-0.1.11.json" || e.name === "selftest-0.1.12.json" || e.name === "selftest-0.1.13.json" || e.name === "selftest-0.1.14.json" || e.name === "selftest-0.1.15.json" || e.name === "selftest-0.1.16.json" || e.name === "selftest-0.1.17.json" || e.name === "selftest-0.1.18.json" || e.name === "selftest-0.1.19.json" || e.name === "selftest-0.1.20.json" || e.name === "selftest-0.1.21.json" || e.name === "selftest-0.1.22.json" || e.name === "selftest-0.1.23.json" || e.name === "selftest-0.1.24.json" || e.name === "selftest-0.1.25.json" || e.name === "selftest-0.1.26.json" || e.name === "selftest-0.1.27.json" || e.name === "selftest-0.1.28.json");
      if (!flag) return;
      running = true;
      let opts = {};
      try {
        opts = JSON.parse((await flag.read()) || "{}");
      } catch (_) {
        opts = {};
      }
      await flag.delete();
      outFolder = await getOrCreateFolder(data, "selftest");
      const status = await outFolder.createFile("status.txt", { overwrite: true });
      await status.write(`running since ${new Date().toISOString()}`);
      const report = await runAll(opts);
      const file = await outFolder.createFile("result.json", { overwrite: true });
      await file.write(JSON.stringify(report, null, 2));
      await status.write(`done ${report.finishedAt}: ${report.passed} passed, ${report.failed} failed`);
    } catch (e) {
      console.log(`[Fulla self-test] harness error: ${e && e.message}`);
      try {
        const data = await lfs.getDataFolder();
        const f = await data.createFile("selftest-harness-error.txt", { overwrite: true });
        await f.write(String((e && e.stack) || e));
      } catch (_) {
        /* nothing else to do */
      }
    } finally {
      running = false;
    }
  }, 3000);
}

module.exports = { watch, runAll };
