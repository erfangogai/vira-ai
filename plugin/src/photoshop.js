// Everything that touches Photoshop. The pipeline calls these; nothing else imports "photoshop".
// Targets Photoshop 25.0 and later (manifest minVersion). Network calls never happen inside a modal scope, so
// Photoshop stays usable while a provider is generating.

const { app, core, action, imaging, constants } = require("photoshop");
const uxp = require("uxp");
const { to8bit, placeInto, toRGB, toRGBA, resample, downsampleStrips, featherMask, maskBounds } = require("./image");
const { tagSrgb } = require("./png");
const { linearLightRows } = require("./tone");
const { analyzeRemoval, removalMask } = require("./removal-blend");
const refs = require("./references");

const lfs = uxp.storage.localFileSystem;
const formats = uxp.storage.formats;

const px = (v) => ({ _unit: "pixelsUnit", _value: v });
const num = (v) => (v && typeof v === "object" && "_value" in v ? v._value : v);
const TARGET = { _ref: "layer", _enum: "ordinal", _value: "targetEnum" };
const SELECTION = { _ref: "channel", _property: "selection" };
const SRGB = "sRGB IEC61966-2.1";

class HostError extends Error {
  constructor(message) {
    super(message);
    this.name = "HostError";
  }
}

/**
 * batchPlay that never shows Photoshop's own dialogs and turns refusals into errors.
 * (batchPlay does not throw when a command fails; it returns an {_obj: "error"} descriptor.)
 */
async function bp(descriptors) {
  const results = await action.batchPlay(descriptors, { dialogOptions: "silent" });
  (results || []).forEach((r, i) => {
    if (r && r._obj === "error") {
      throw new HostError(`Photoshop refused "${descriptors[i]._obj}": ${r.message || `error ${r.result}`}`);
    }
  });
  return results;
}

function ensureSupported() {
  const version = (uxp.host && uxp.host.version) || app.version;
  if (parseInt(version, 10) < 25) {
    throw new HostError("Fulla needs Photoshop 25.0 or later. Update Photoshop and try again.");
  }
  // Check every imaging operation used by generation before sending a paid request.
  const required = ["getPixels", "getSelection", "createImageDataFromBuffer", "putSelection", "putPixels"];
  const missing = required.filter((name) => !imaging || typeof imaging[name] !== "function");
  if (missing.length) {
    throw new HostError(`Fulla needs Photoshop 25.0 or later with the Imaging API. Missing: ${missing.join(", ")}. Update or repair Photoshop and try again.`);
  }
}

function findDoc(id) {
  const d = app.documents && Array.from(app.documents).find((x) => x.id === id);
  if (!d) throw new HostError("The document was closed before the result arrived.");
  return d;
}

/**
 * Run fn in a modal scope. With `historyDocId`, every edit inside becomes one named undo step and
 * is rolled back if fn throws.
 */
async function modal(name, fn, { historyDocId } = {}) {
  // Errors thrown inside executeAsModal lose their message on the way out, so the
  // outcome is carried out as a value and the original error is rethrown here.
  const outcome = await core.executeAsModal(
    async (ec) => {
      const hc = ec.hostControl;
      let suspension = null;
      if (historyDocId && hc && typeof hc.suspendHistory === "function") {
        suspension = await hc.suspendHistory({ documentID: historyDocId, name });
      }
      try {
        const value = await fn();
        if (suspension !== null) await hc.resumeHistory(suspension, true);
        return { ok: true, value };
      } catch (error) {
        if (suspension !== null) {
          try {
            await hc.resumeHistory(suspension, false);
          } catch (_) {
            /* keep the original error */
          }
        }
        return { ok: false, error };
      }
    },
    { commandName: name }
  );
  if (outcome && outcome.ok === false) throw outcome.error;
  return outcome ? outcome.value : undefined;
}

async function getDocument() {
  const d = app.activeDocument;
  if (!d) return null;
  return { id: d.id, width: Math.round(num(d.width)), height: Math.round(num(d.height)), resolution: num(d.resolution) };
}

async function getSelectionBounds(docId) {
  let r;
  try {
    [r] = await bp([{ _obj: "get", _target: [{ _property: "selection" }, { _ref: "document", _id: docId }] }]);
  } catch (_) {
    return null; // no selection can come back as a refusal
  }
  const s = r && r.selection;
  if (!s) return null;
  const b = { left: num(s.left), top: num(s.top), right: num(s.right), bottom: num(s.bottom) };
  return b.right > b.left && b.bottom > b.top ? b : null;
}

// Imaging may trim the read to the area that has pixels and reports bounds relative to a pyramid level.
// Map whatever came back onto exactly `bounds` at exactly `size`.
function normalize(data, imageData, returned, level, bounds, size, comps) {
  const w = imageData.width;
  const h = imageData.height;
  const exact = !returned || (Math.abs(returned.left * 2 ** (level || 0) - bounds.left) < 1 && Math.abs(returned.top * 2 ** (level || 0) - bounds.top) < 1);
  if (exact && w === size.width && h === size.height) return { data, width: w, height: h, components: comps };
  let src = bounds;
  if (returned) {
    const k = 2 ** (level || 0);
    const scaled = { left: returned.left * k, top: returned.top * k, right: returned.right * k, bottom: returned.bottom * k };
    const inside = (r) => r.left >= bounds.left - k && r.top >= bounds.top - k && r.right <= bounds.right + k && r.bottom <= bounds.bottom + k;
    src = inside(scaled) ? scaled : inside(returned) ? returned : bounds;
  }
  const out = placeInto(data, w, h, comps, src, bounds, size.width, size.height);
  return out;
}

async function getPixelsAnyDepth(opts) {
  let lastErr;
  // 8-bit first; 16-bit documents can refuse an 8-bit read on some builds, so fall back.
  for (const componentSize of [8, 16, -1]) {
    try {
      return await imaging.getPixels({ ...opts, componentSize });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// Photoshop 27.10 returns misaligned data for single very large reads (seen at 24 MP), so no single
// read covers more than this many pixels; bigger areas are read as strips and assembled.
const MAX_READ_PIXELS = 4000000;

/** Read `b` at full resolution, mapped exactly onto b, in strips. RGBA (composite, or one layer) or 1-byte mask (selection). */
async function readExact(docId, b, gray, layerId) {
  const w = b.right - b.left;
  const h = b.bottom - b.top;
  const rows = Math.max(1, Math.floor(MAX_READ_PIXELS / w));
  if (rows >= h) return readOne(docId, b, gray, layerId);
  const comps = gray ? 1 : 4;
  const out = new Uint8Array(w * h * comps);
  for (let y = 0; y < h; y += rows) {
    const y1 = Math.min(h, y + rows);
    out.set(await readOne(docId, { left: b.left, right: b.right, top: b.top + y, bottom: b.top + y1 }, gray, layerId), y * w * comps);
  }
  return out;
}

/** One imaging call for `b` (callers keep it small). With a layer id, that layer's own pixels (its mask is not applied). */
async function readOne(docId, b, gray, layerId) {
  const w = b.right - b.left;
  const h = b.bottom - b.top;
  let res;
  try {
    res = gray
      ? await imaging.getSelection({ documentID: docId, sourceBounds: b })
      : await getPixelsAnyDepth({ documentID: docId, ...(layerId ? { layerID: layerId } : {}), sourceBounds: b, colorSpace: "RGB", colorProfile: SRGB });
  } catch (e) {
    const msg = String((e && e.message) || e);
    // Photoshop refuses reads of areas with nothing in them (no pixels / nothing selected).
    // Bounds here are always inside the document, so that means "empty", not a bug.
    if (/Invalid Source Bounds/i.test(msg)) return new Uint8Array(w * h * (gray ? 1 : 4));
    throw new HostError(`${msg} (reading ${gray ? "selection" : "pixels"} ${b.left},${b.top} to ${b.right},${b.bottom})`);
  }
  try {
    const data = to8bit(await res.imageData.getData({ chunky: true }));
    const n = normalize(data, res.imageData, res.sourceBounds, res.level, b, { width: w, height: h }, gray ? 1 : res.imageData.components);
    return gray ? n.data : toRGBA(n.data, w, h, n.components);
  } finally {
    res.imageData.dispose();
  }
}

/**
 * Read `bounds` at `size`. Photoshop's own scaled reads come back shifted by a few pixels when
 * shrinking (seen on 27.10), so pixels are always read at full resolution, in strips, and scaled here.
 */
async function readScaled(docId, bounds, size, gray, layerId) {
  const b = { left: Math.round(bounds.left), top: Math.round(bounds.top), right: Math.round(bounds.right), bottom: Math.round(bounds.bottom) };
  const W = b.right - b.left;
  const H = b.bottom - b.top;
  const comps = gray ? 1 : 4;
  const dw = Math.min(W, size.width);
  const dh = Math.min(H, size.height);
  let img;
  if (dw === W && dh === H) img = await readExact(docId, b, gray, layerId);
  else {
    const strip = (y0, y1) => readExact(docId, { left: b.left, right: b.right, top: b.top + y0, bottom: b.top + y1 }, gray, layerId);
    img = await downsampleStrips(strip, W, H, comps, dw, dh);
  }
  if (dw !== size.width || dh !== size.height) img = resample(img, dw, dh, comps, size.width, size.height);
  return { data: img, width: size.width, height: size.height, components: comps };
}

/** Composite pixels of `bounds` (document px) at `size`. 8-bit RGBA. */
async function readComposite(docId, bounds, size) {
  return readScaled(docId, bounds, size, false);
}

/** One layer's own pixels in `bounds`, at `size`, RGBA; its mask is not applied (self-test measures). */
async function readLayer(docId, layerId, bounds, size) {
  return readScaled(docId, bounds, size, false, layerId);
}

/**
 * Selection mask of `bounds`; at `size`, or full resolution when size is null. 1 byte per pixel.
 * Photoshop refuses selection reads that miss the selection, so only the selection's own bounding
 * box is read (once, full resolution); everything else is unselected. Shrinking happens in memory.
 */
async function readSelection(docId, bounds, size) {
  const b = { left: Math.round(bounds.left), top: Math.round(bounds.top), right: Math.round(bounds.right), bottom: Math.round(bounds.bottom) };
  const W = b.right - b.left;
  const H = b.bottom - b.top;
  const full = new Uint8Array(W * H);
  const sel = await getSelectionBounds(docId);
  if (sel) {
    const i = {
      left: Math.max(b.left, Math.floor(sel.left)),
      top: Math.max(b.top, Math.floor(sel.top)),
      right: Math.min(b.right, Math.ceil(sel.right)),
      bottom: Math.min(b.bottom, Math.ceil(sel.bottom)),
    };
    if (i.right > i.left && i.bottom > i.top) {
      const part = await readExact(docId, i, true);
      const iw = i.right - i.left;
      for (let y = 0; y < i.bottom - i.top; y++) {
        full.set(part.subarray(y * iw, (y + 1) * iw), (y + i.top - b.top) * W + (i.left - b.left));
      }
    }
  }
  if (!size || (size.width === W && size.height === H)) return { data: full, width: W, height: H };
  const dw = Math.min(W, size.width);
  const dh = Math.min(H, size.height);
  let img = dw === W && dh === H ? full : await downsampleStrips(async (y0, y1) => full.subarray(y0 * W, y1 * W), W, H, 1, dw, dh);
  if (dw !== size.width || dh !== size.height) img = resample(img, dw, dh, 1, size.width, size.height);
  return { data: img, width: size.width, height: size.height };
}

async function writeTemp(bytes, ext) {
  const folder = await lfs.getTemporaryFolder();
  const name = `fulla-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`;
  const file = await folder.createFile(name, { overwrite: true });
  await file.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), { format: formats.binary });
  return file;
}

function layerBounds(layer) {
  const b = layer.bounds;
  return { left: num(b.left), top: num(b.top), right: num(b.right), bottom: num(b.bottom) };
}

/** Place one image file as an embedded smart object and fit it exactly onto `crop`. Returns the layer. */
async function placeFitted(doc, file, crop, trace) {
  const t = (step, extra) => trace && trace.push({ step, ...extra });
  const token = lfs.createSessionToken(file);
  await bp([
    {
      _obj: "placeEvent",
      null: { _path: token, _kind: "local" },
      freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
      offset: { _obj: "offset", horizontal: px(0), vertical: px(0) },
    },
  ]);
  const layer = doc.activeLayers[0];
  let b = layerBounds(layer);
  t("placed", { id: layer.id, name: layer.name, kind: String(layer.kind), bounds: b, crop });
  const sx = ((crop.right - crop.left) / (b.right - b.left)) * 100;
  const sy = ((crop.bottom - crop.top) / (b.bottom - b.top)) * 100;
  if (Math.abs(sx - 100) > 0.01 || Math.abs(sy - 100) > 0.01) {
    await layer.scale(sx, sy, constants.AnchorPosition.TOPLEFT);
    b = layerBounds(layer);
    t("scaled", { sx, sy, bounds: b });
  }
  const dx = crop.left - b.left;
  const dy = crop.top - b.top;
  if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
    await layer.translate(dx, dy);
    t("moved", { dx, dy, bounds: layerBounds(layer) });
  }
  return layer;
}

async function putSelectionPixels(docId, s) {
  const imageData = await imaging.createImageDataFromBuffer(s.data, {
    width: s.width,
    height: s.height,
    components: 1,
    chunky: true,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });
  try {
    await imaging.putSelection({ documentID: docId, imageData, replace: true, targetBounds: { left: s.left, top: s.top } });
  } finally {
    imageData.dispose();
  }
}

/** A result as a temp file Photoshop can place, tagged sRGB (pixels were read and sent as sRGB). */
async function resultFile(r) {
  const ext = /jpe?g/.test(r.mime) ? "jpg" : /webp/.test(r.mime) ? "webp" : "png";
  // Say it's sRGB, so Photoshop converts it into the document's profile instead of reading it as if
  // it were already in it.
  return writeTemp(tagSrgb(r.bytes), ext);
}

async function removeTemp(file) {
  try {
    await file.delete();
  } catch (_) {
    /* the temp folder is cleared when the plugin unloads */
  }
}

function findLayer(layers, id) {
  for (const l of Array.from(layers || [])) {
    if (l.id === id) return l;
    const inner = findLayer(l.layers, id);
    if (inner) return inner;
  }
  return null;
}

// Curves channels in descriptor terms (Photoshop names green "grain" in colours, not in channels).
const CURVE_CHANNELS = ["red", "green", "blue"];
// The composite channel to select before Curves, by document mode: after the mask is made it is
// the target channel, and Curves must land on the picture ("gray": self-test grayscaleTone, 2026-11-12).
const COMPOSITE = { rgb: "RGB", gray: "gray" };

/** Remove the Curves smart filters Fulla put on the layer (they were fitted to the previous content). */
async function removeToneFilters(layerId) {
  const [d] = await bp([{ _obj: "get", _target: [{ _ref: "layer", _id: layerId }] }]);
  const fx = (d && d.smartObject && d.smartObject.filterFX) || [];
  for (let i = fx.length; i >= 1; i--) {
    if (fx[i - 1] && fx[i - 1].filter && fx[i - 1].filter._obj === "curves") {
      await bp([{ _obj: "delete", _target: [{ _ref: "filterFX", _index: i }, { _ref: "layer", _id: layerId }] }]);
    }
  }
}

/**
 * Tone matching (tone.js): read the layer's own pixels over the crop, let `match.fit` compare them with
 * the original, and apply Curves; then let `match.local` measure what
 * is left next to the selection and add it as a clipped "Fulla: tone fix" layer (addToneFix). Nothing
 * when not needed. RGB documents get one curve per channel, greyscale ones a single curve; other modes
 * (CMYK, Lab...) get none yet. The correction is cosmetic: if Photoshop refuses it, the result stays
 * without it (the user paid for that image), and the reason goes to the trace.
 * @param {{size: {width, height}, fit: Function, local?: Function}} match
 * @returns {Promise<{fit: object|null, fixId: number|null, curveLayerId: number|null}>}
 */
async function matchTone(docId, layerId, crop, match, trace, blendMask) {
  const none = { fit: null, fixId: null, curveLayerId: null };
  if (!match) return none;
  const mode = String(findDoc(docId).mode || "RGB").toLowerCase();
  const kind = mode.includes("gray") ? "gray" : mode.includes("rgb") ? "rgb" : null;
  if (!kind) return none;
  let tile;
  let fit = null;
  let curveLayerId = null;
  const maskOn = (on) => bp([{ _obj: "set", _target: [{ _ref: "layer", _id: layerId }], to: { _obj: "layer", userMaskEnabled: on } }]);
  try {
    // The comparison is outside the selection, so read the layer without its mask (switched off for
    // the read: with the soft edge baked into the mask, reads went through it, 2026-11-12).
    await maskOn(false);
    try {
      tile = await readScaled(docId, crop, match.size, false, layerId);
    } finally {
      await maskOn(true);
    }
    const report = {};
    fit = match.fit(tile, report);
    if (!fit) {
      if (trace) trace.push({ step: "toneSkipped", mode, reason: report.reason, residuals: report.residuals, channels: report.channels, cells: report.cells });
    } else {
      const point = (p) => ({ _obj: "paint", horizontal: p.input, vertical: p.output });
      await bp([
        { _obj: "select", _target: [{ _ref: "layer", _id: layerId }], makeVisible: false },
        { _obj: "select", _target: [{ _ref: "channel", _enum: "channel", _value: COMPOSITE[kind] }] },
      ]);
      if (kind === "gray") {
        // PS 25.12 leaves the pixels unchanged with either a Gray smart filter or a Gray
        // Curves adjustment. Apply the same curve to a clipped copy of the generated pixels.
        await maskOn(false);
        try {
          curveLayerId = await addToneFix(findDoc(docId), layerId, crop, null, kind, fit.gray);
        } finally {
          await maskOn(true);
        }
      } else {
        const adjustment = fit.curves.map((pts, i) => ({ _obj: "curvesAdjustment", channel: { _ref: "channel", _enum: "channel", _value: CURVE_CHANNELS[i] }, curve: pts.map(point) }));
        await bp([{ _obj: "curves", presetKind: { _enum: "presetKindType", _value: "presetKindCustom" }, adjustment }]);
      }
      if (trace) trace.push({ step: "tone", mode, curveLayerId });
    }
  } catch (e) {
    if (trace) trace.push({ step: "toneError", mode, message: e.message || String(e) });
    if (!tile) return none;
    fit = null;
  }
  let fixId = null;
  if (match.local) {
    try {
      const report = {};
      const local = match.local(tile, fit, report, blendMask);
      if (trace) trace.push({ step: local ? "toneFix" : "toneFixSkipped", ...report.local });
      if (local) fixId = await addToneFix(findDoc(docId), curveLayerId || layerId, crop, local, kind);
    } catch (e) {
      if (trace) trace.push({ step: "toneFixError", mode, message: e.message || String(e) });
    }
  }
  if (curveLayerId) await bp([{ _obj: "select", _target: [{ _ref: "layer", _id: layerId }], makeVisible: false }]);
  return { fit, fixId, curveLayerId };
}

const TONE_FIX = "Fulla: tone fix";

/**
 * The local tone correction as a pixel layer clipped to the run's layer (so it shows only where the
 * result does, through its mask), in Linear Light: mid-grey changes nothing, lighter lightens, darker
 * darkens. Written in strips; the run's layer stays the active one. Returns the new layer's id.
 */
async function addToneFix(doc, baseId, crop, local, kind, grayCurve) {
  await bp([
    { _obj: "select", _target: [{ _ref: "layer", _id: baseId }], makeVisible: false },
    { _obj: "make", _target: [{ _ref: "layer" }] },
  ]);
  const fix = doc.activeLayers[0];
  try {
    // Through the DOM: a batchPlay "set" with the name and the mode set the name only (28.0.1).
    fix.name = grayCurve ? "Fulla: grayscale tone" : TONE_FIX;
    if (!grayCurve) fix.blendMode = constants.BlendMode.LINEARLIGHT;
    const gray = kind === "gray";
    const max = /16/.test(String(doc.bitsPerChannel)) ? 32768 : 255;
    const w = crop.right - crop.left;
    const h = crop.bottom - crop.top;
    const rows = Math.max(1, Math.floor(MAX_READ_PIXELS / w));
    const levels = grayCurve && Uint16Array.from({ length: 256 }, (_, input) => {
      const [a, b] = grayCurve;
      const fraction = Math.max(0, Math.min(1, (input - a.input) / (b.input - a.input)));
      const corrected = (a.output + (b.output - a.output) * fraction) / 255;
      // The fit uses sRGB. Encode the same linear luminance in the written Gray Gamma 2.2 profile.
      const linear = corrected <= 0.04045 ? corrected / 12.92 : ((corrected + 0.055) / 1.055) ** 2.4;
      return Math.round(max * linear ** (1 / 2.2));
    });
    for (let y = 0; y < h; y += rows) {
      const y1 = Math.min(h, y + rows);
      let data;
      if (levels) {
        const rgba = await readOne(doc.id, { ...crop, top: crop.top + y, bottom: crop.top + y1 }, false, baseId);
        data = max === 255 ? new Uint8Array(rgba.length / 4) : new Uint16Array(rgba.length / 4);
        for (let i = 0; i < data.length; i++) data[i] = levels[rgba[i * 4]];
      } else {
        data = linearLightRows(local, w, h, y, y1, gray, max);
      }
      const imageData = await imaging.createImageDataFromBuffer(data, {
        width: w,
        height: y1 - y,
        components: gray ? 1 : 3,
        chunky: true,
        colorSpace: gray ? "Grayscale" : "RGB",
        // The document's own profile: no conversion, mid-grey stays mid-grey. A document with no
        // profile reports "None", which Photoshop then refuses ("Unknown color profile", 2026-11-12).
        colorProfile: grayCurve ? "Gray Gamma 2.2" : doc.colorProfileName && !/^none$/i.test(doc.colorProfileName) ? doc.colorProfileName : gray ? "Gray Gamma 2.2" : SRGB,
      });
      try {
        await imaging.putPixels({ documentID: doc.id, layerID: fix.id, imageData, replace: y === 0, targetBounds: { left: crop.left, top: crop.top + y } });
      } finally {
        imageData.dispose();
      }
    }
    await bp([
      { _obj: "groupEvent", _target: [TARGET] },
      { _obj: "select", _target: [{ _ref: "layer", _id: baseId }], makeVisible: false },
    ]);
    return fix.id;
  } catch (e) {
    try {
      await bp([{ _obj: "delete", _target: [{ _ref: "layer", _id: fix.id }] }, { _obj: "select", _target: [{ _ref: "layer", _id: baseId }], makeVisible: false }]);
    } catch (_) {
      /* keep the original error */
    }
    throw e;
  }
}

// An alpha channel that holds the user's selection while Fulla works without one.
const KEPT_SELECTION = "Fulla: kept selection";

/**
 * Set the active selection aside (in a temporary channel) and deselect; returns a function that
 * puts it back and removes the channel. Nothing to do without a selection. Smart filters added
 * while a selection is active get it as their mask, so tone matching runs without one.
 */
async function setSelectionAside(docId) {
  if (!(await getSelectionBounds(docId))) return async () => {};
  await bp([
    { _obj: "duplicate", _target: [SELECTION], name: KEPT_SELECTION },
    { _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } },
  ]);
  return () =>
    bp([
      { _obj: "set", _target: [SELECTION], to: { _ref: "channel", _name: KEPT_SELECTION } },
      { _obj: "delete", _target: [{ _ref: "channel", _name: KEPT_SELECTION }] },
    ]);
}

/**
 * Apply a finished generation to the document, like Adobe's Generative Fill: one layer (the first
 * result as a smart object fitted to the crop), named after the prompt, with the selection as its
 * own mask. No group. The selection is put back at the end, as Adobe does, for the next run. Other variations are swapped in later with showVariation.
 * Call inside modal(..., { historyDocId }).
 * @param {object} o
 * @param {number} o.docId
 * @param {Array<{bytes, mime}>} o.results
 * @param {{left,top,right,bottom}} o.crop   where the result goes (document px)
 * @param {string} o.name                    layer name
 * @param {number} o.feather                 width of the mask's soft edge, in px
 * @param {object} o.selection               {data, width, height, left, top}: the selection read before generating
 * @returns {Promise<{docId, layerId, crop}>}
 */
async function commit(o) {
  const doc = findDoc(o.docId);
  if (app.activeDocument.id !== doc.id) app.activeDocument = doc;

  // Transforms with an active selection only move the selected pixels, so place with nothing selected.
  await bp([{ _obj: "set", _target: [SELECTION], to: { _enum: "ordinal", _value: "none" } }]);

  const file = await resultFile(o.results[0]);
  try {
    // Where the crop lies on the canvas edge, the result reaches 2 px beyond it: Photoshop smooths the
    // last pixel of a scaled layer, which showed as a faint see-through edge in an extended canvas.
    const W = num(doc.width);
    const H = num(doc.height);
    const c = o.crop;
    const over = { left: c.left <= 0 ? c.left - 2 : c.left, top: c.top <= 0 ? c.top - 2 : c.top, right: c.right >= W ? c.right + 2 : c.right, bottom: c.bottom >= H ? c.bottom + 2 : c.bottom };
    const s = o.selection;
    const selected = o.removal && maskBounds(s.data, s.width, s.height);
    const inset = selected && Math.min(selected.left, selected.top, s.width - selected.right, s.height - selected.bottom);
    const safeRemoval = inset >= 16 && s.data.length <= MAX_READ_PIXELS;
    const layer = await placeFitted(doc, file, safeRemoval ? c : over, o.trace);
    layer.name = o.name;
    // Placed above the active layer: when that is a reference, out of the hidden group, just below it.
    const group = referenceGroup(doc);
    if (group && layer.parent && layer.parent.id === group.id) await layer.move(group, constants.ElementPlacement.PLACEAFTER);
    // Recreate the selection with its soft edge, then turn it into the layer's mask. The soft edge is
    // computed here (featherMask), not with Photoshop's mask feather, which also fades the canvas edge;
    // selected pixels with nothing under them (s.cover) stay fully covered.
    if (o.onStage) o.onStage("mask", "Apply selection mask");
    const edges = { left: s.left <= 0, top: s.top <= 0, right: s.left + s.width >= W, bottom: s.top + s.height >= H };
    let data;
    if (safeRemoval) {
      const { orig, mask, width, height } = o.removal;
      try {
        const tile = await readScaled(doc.id, c, { width, height }, false, layer.id);
        const blend = analyzeRemoval(orig, tile, mask, width, height);
        if (blend) {
          const dx = blend.dx * s.width / width, dy = blend.dy * s.height / height;
          if (Math.max(Math.abs(dx), Math.abs(dy)) + 8 < inset) {
            data = removalMask(s.data, s.width, s.height, blend.wide, Math.max(s.width / width, s.height / height),
              { data: blend.support, width, height });
            if (dx || dy) await layer.translate(-dx, -dy);
            if (o.trace) o.trace.push({ step: "removalBlend", dx: blend.dx, dy: blend.dy, wide: blend.wide });
          }
        }
      } catch (e) {
        data = null;
        if (o.trace) o.trace.push({ step: "removalBlendSkipped", reason: e.message || String(e) });
      }
    }
    if (!data) {
      data = featherMask(s.data, s.width, s.height, o.feather, edges, s.cover);
      // Even if there was no good alignment in a removal, the feather should
      // never reintroduce selected pixels of the object.
      if (o.removal) for (let i = 0; i < data.length; i++) data[i] = Math.max(data[i], s.data[i]);
    }
    await putSelectionPixels(doc.id, { ...s, data });
    await bp([
      { _obj: "make", new: { _class: "channel" }, at: { _ref: "channel", _enum: "channel", _value: "mask" }, using: { _enum: "userMaskEnabled", _value: "revealSelection" } },
      // Nothing selected afterwards, as when the mask used up a hard selection: a smart filter added
      // while a selection is active takes it as its own mask.
      { _obj: "set", _target: [{ _ref: "channel", _property: "selection" }], to: { _enum: "ordinal", _value: "none" } },
    ]);
    // After the mask, as in the self-test's exploration: reads ignore the mask, Curves then lands on the picture.
    if (o.onStage) o.onStage("tone", "Match colors and brightness");
    const removalBlendMask = safeRemoval ? data : null;
    const { fit: tone, fixId, curveLayerId } = await matchTone(doc.id, layer.id, o.crop, o.matchTone, o.trace, removalBlendMask);
    // Like Adobe's Generative Fill, the selection stays for the next run (making the mask used it up).
    if (o.onStage) o.onStage("restore", "Restore selection and finish");
    await putSelectionPixels(doc.id, o.selection);
    if (o.replace) await removeResultLayers(doc, o.replace);
    if (o.trace) o.trace.push({ step: "done", layer: layer.id, bounds: layerBounds(layer), doc: [num(doc.width), num(doc.height)], tone });
    return { docId: doc.id, layerId: layer.id, crop: o.crop, tone, fixId, curveLayerId,
      ...(removalBlendMask ? { removalBlendMask } : {}) };
  } finally {
    await removeTemp(file);
  }
}

async function removeResultLayers(doc, placed) {
  if (doc.id !== placed.docId) throw new HostError("The Fulla result belongs to another document.");
  for (const id of [placed.fixId, placed.curveLayerId, placed.layerId]) {
    const layer = id && findLayer(doc.layers, id);
    if (layer) await layer.delete();
  }
}

async function discardResult(placed) {
  const doc = Array.from(app.documents || []).find((d) => d.id === placed.docId);
  if (!doc) return;
  await modal("Fulla: discard result", async () => {
    const active = app.activeDocument;
    try {
      if (active?.id !== doc.id) app.activeDocument = doc;
      await removeResultLayers(doc, placed);
    } finally {
      if (active && active.id !== doc.id) app.activeDocument = active;
    }
  }, { historyDocId: doc.id });
}

/**
 * Show another variation: replace the content of the run's smart object (its mask and place stay),
 * as one undo step, like a click on a variation in Adobe's Properties panel.
 * @param {{docId, layerId}} placed  what commit returned
 * @param {{bytes, mime}} result
 */
async function showVariation(placed, result) {
  const doc = Array.from(app.documents || []).find((d) => d.id === placed.docId);
  if (!doc) throw new HostError("That document is closed. Generate again.");
  if (!findLayer(doc.layers, placed.layerId)) throw new HostError("That Fulla layer was deleted. Generate again.");
  return modal(
    "Fulla: variation",
    async () => {
      if (app.activeDocument.id !== doc.id) app.activeDocument = doc;
      const file = await resultFile(result);
      try {
        await bp([
          { _obj: "select", _target: [{ _ref: "layer", _id: placed.layerId }], makeVisible: false },
          { _obj: "placedLayerReplaceContents", null: { _path: lfs.createSessionToken(file), _kind: "local" } },
        ]);
      } finally {
        await removeTemp(file);
      }
      // Each variation shifts tones its own way: drop the previous correction, fit this one,
      // with the user's selection set aside meanwhile (it would become the filter's mask).
      if (placed.matchTone) {
        const putBack = await setSelectionAside(placed.docId);
        try {
          await removeToneFilters(placed.layerId);
          if (placed.fixId && findLayer(doc.layers, placed.fixId)) await bp([{ _obj: "delete", _target: [{ _ref: "layer", _id: placed.fixId }] }]);
          if (placed.curveLayerId && findLayer(doc.layers, placed.curveLayerId)) await bp([{ _obj: "delete", _target: [{ _ref: "layer", _id: placed.curveLayerId }] }]);
          const { fit, fixId, curveLayerId } = await matchTone(placed.docId, placed.layerId, placed.crop, placed.matchTone, undefined, placed.removalBlendMask);
          placed.fixId = fixId;
          placed.curveLayerId = curveLayerId;
          return fit;
        } finally {
          await putBack();
        }
      }
      return null;
    },
    { historyDocId: placed.docId }
  );
}

// ---------- reference images (references.js): a hidden group, one embedded smart object each ----------

function referenceGroup(doc) {
  return Array.from(doc.layers || []).find((l) => l.name === refs.GROUP_NAME && l.kind === constants.LayerKind.GROUP) || null;
}

/** The active document's references, sorted by number: [{id, name, number}]. None without the group. */
function listReferences(docId) {
  const group = referenceGroup(findDoc(docId));
  return group ? refs.listFrom(Array.from(group.layers || []).map((l) => ({ id: l.id, name: l.name }))) : [];
}

/**
 * Place an image file in the document as the next reference: an embedded smart object (the original
 * stays in the PSD) inside the hidden references group, made at the top of the stack if needed, and
 * kept within the canvas so it can be read whole. The user's selection and active layers are put back.
 * Call inside modal(..., { historyDocId }) so it is one undo step.
 * @returns {Promise<{id: number, name: string, number: number}>}
 */
async function addReference(docId, file) {
  const doc = findDoc(docId);
  if (app.activeDocument.id !== doc.id) app.activeDocument = doc;
  const active = Array.from(doc.activeLayers || []).map((l) => l.id);
  const putBack = await setSelectionAside(docId);
  try {
    let group = referenceGroup(doc);
    if (!group) {
      group = await doc.createLayerGroup({ name: refs.GROUP_NAME });
      if (doc.layers[0].id !== group.id) await group.move(doc.layers[0], constants.ElementPlacement.PLACEBEFORE);
    }
    group.visible = false;
    const number = refs.nextNumber(refs.listFrom(Array.from(group.layers || []).map((l) => ({ id: l.id, name: l.name }))));
    await bp([{ _obj: "placeEvent", null: { _path: lfs.createSessionToken(file), _kind: "local" }, freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" } }]);
    const layer = doc.activeLayers[0];
    layer.name = refs.layerName(number, file.name);
    const W = num(doc.width);
    const H = num(doc.height);
    let b = layerBounds(layer);
    const k = Math.min(1, W / (b.right - b.left), H / (b.bottom - b.top));
    if (k < 0.9999) {
      await layer.scale(k * 100, k * 100, constants.AnchorPosition.MIDDLECENTER);
      b = layerBounds(layer);
    }
    const dx = Math.min(0, W - b.right) + Math.max(0, -b.left);
    const dy = Math.min(0, H - b.bottom) + Math.max(0, -b.top);
    if (dx || dy) await layer.translate(dx, dy);
    await layer.move(group, constants.ElementPlacement.PLACEINSIDE);
    group.visible = false;
    if (active.length) await bp(active.map((id, i) => ({ _obj: "select", _target: [{ _ref: "layer", _id: id }], makeVisible: false, ...(i ? { selectionModifier: { _enum: "selectionModifierType", _value: "addToSelection" } } : {}) })));
    return { id: layer.id, name: layer.name, number };
  } finally {
    await putBack();
  }
}

/** Delete one reference layer (one undo step inside modal), and the group once it is empty. */
async function removeReference(docId, layerId) {
  const doc = findDoc(docId);
  const group = referenceGroup(doc);
  const layer = group && findLayer(group.layers, layerId);
  if (!layer) return;
  await layer.delete();
  if (!group.layers || !group.layers.length) await group.delete();
}

/**
 * One reference's pixels as sent to the model: RGB, its long side at most `maxSide` (2048 by default;
 * smaller for the panel's thumbnails), read like the photo (sRGB, in strips). Transparent parts come
 * out neutral grey.
 */
async function readReference(docId, layerId, maxSide = refs.MAX_SIDE) {
  const doc = findDoc(docId);
  const group = referenceGroup(doc);
  const layer = group && findLayer(group.layers, layerId);
  if (!layer) throw new HostError("That reference image is no longer in the document.");
  const lb = layerBounds(layer);
  const b = { left: Math.max(0, Math.floor(lb.left)), top: Math.max(0, Math.floor(lb.top)), right: Math.min(num(doc.width), Math.ceil(lb.right)), bottom: Math.min(num(doc.height), Math.ceil(lb.bottom)) };
  if (b.right <= b.left || b.bottom <= b.top) throw new HostError(`"${layer.name}" is empty or outside the canvas.`);
  const size = refs.sendSize(b.right - b.left, b.bottom - b.top, maxSide);
  const r = await readScaled(docId, b, size, false, layerId);
  return { rgb: toRGB(r.data, r.width, r.height, r.components), width: r.width, height: r.height };
}

module.exports = {
  HostError,
  bp,
  ensureSupported,
  modal,
  getDocument,
  getSelectionBounds,
  readComposite,
  readLayer,
  readSelection,
  commit,
  showVariation,
  discardResult,
  listReferences,
  addReference,
  removeReference,
  readReference,
};
