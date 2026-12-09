// Configurable image gateway. No service credentials or model catalogue is built in.
const { toBase64, fromBase64 } = require("../bytes");
const { encodePng, imageSize } = require("../png");
const { alphaEditMask, binarize } = require("../image");
const { alphaMaskPrompt, maskImagePrompt } = require("../prompts");
const { postJson, getJson, ProviderError } = require("./http");
const { variationCount } = require("../run");

const DEFAULT_CONFIG = { name: "Custom provider", baseUrl: "", protocol: "9router", models: [], size: "auto" };
const SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536", "1792x1024", "1024x1792"];
const GPT_IMAGE_SIZES = SIZES.slice(0, 4);
const IMAGE_QUALITIES = ["auto", "low", "medium", "high"];
const ROUTER_REMOVAL_CONTEXT = 0.35;

function normalizeBaseUrl(value) {
  const valueString = String(value || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(valueString)) {
    throw new ProviderError("Enter an HTTP or HTTPS base URL without a query, password or fragment.", { code: "configuration" });
  }
  // Accept a server root, a /v1 base, or a pasted endpoint without doubling /v1.
  const base = valueString.replace(/\/(?:images\/(?:generations|edits)|models(?:\/image)?)$/i, "");
  return /\/v1$/i.test(base) ? base : `${base}/v1`;
}

function normalizeConfig(raw = {}, { validate = false } = {}) {
  const models = Array.from(new Set((Array.isArray(raw.models) ? raw.models : String(raw.models || "").split(/[\n,]/))
    .map((m) => String(m).trim()).filter(Boolean)));
  const protocol = raw.protocol === "openai-json" ? "openai-json" : "9router";
  const baseUrl = raw.baseUrl ? normalizeBaseUrl(raw.baseUrl) : "";
  if (validate && (!baseUrl || !models.length)) throw new ProviderError("Enter a base URL and at least one image model ID.", { code: "configuration" });
  return { name: String(raw.name || "Custom provider").trim().slice(0, 80) || "Custom provider", baseUrl, protocol, models,
    size: SIZES.includes(raw.size) ? raw.size : "auto" };
}

function classify(status, json, text) {
  const detail = String((json && json.error && (json.error.message || json.error)) || text || `HTTP ${status}`).slice(0, 800);
  const message = status === 401 || status === 403 ? "The custom provider rejected access. Check its API key and permissions."
    : status === 404 ? "The endpoint or model was not found. Check the base URL, API format and model ID."
      : `Custom provider (${status}): ${detail}`;
  return new ProviderError(message, { status, code: String(status), detail });
}

function fitSize(size, w, h) {
  if (size !== "auto") {
    const [width, height] = size.split("x").map(Number);
    return { width, height };
  }
  return w / h > 1.2 ? { width: 1536, height: 1024 } : h / w > 1.2 ? { width: 1024, height: 1536 } : { width: 1024, height: 1024 };
}

const dataUrl = (bytes) => `data:image/png;base64,${toBase64(bytes)}`;
const imageUrl = (image) => dataUrl(encodePng(image.rgb, image.width, image.height, 3));

function parsePayload(text) {
  try { return JSON.parse(text); } catch (_) { /* 9Router Codex returns SSE, including a final done event. */ }
  let result = null;
  for (const block of text.replace(/\r\n/g, "\n").split("\n\n")) {
    const event = /^event:\s*(.*)$/m.exec(block);
    const value = block.split("\n").filter((l) => /^data:/.test(l)).map((l) => l.replace(/^data:\s?/, "")).join("\n");
    if (!value || value === "[DONE]") continue;
    let data;
    try { data = JSON.parse(value); } catch (_) { continue; }
    if ((event && event[1].trim() === "error") || data.error) throw classify(502, { error: data.error || data.message }, "Stream failed");
    if (Array.isArray(data.data) && (!event || /^(done|complete)$/.test(event[1].trim()))) result = data;
  }
  if (!result) throw new ProviderError("The provider returned no completed image response.", { code: "no_image" });
  return result;
}

// Adapt JSON or buffered SSE to the shared HTTP helper, retaining its timeout and cancellation.
function imageFetch(fetch, stage) {
  return async (url, init) => {
    const response = await fetch(url, { ...init, redirect: "error" });
    stage("response", "Read response (may include generation)");
    return { ok: response.ok, status: response.status, headers: response.headers, text: async () => {
      const text = await response.text();
      stage("decode", "Parse response and decode image");
      return response.ok ? JSON.stringify(parsePayload(text)) : text;
    } };
  };
}

function decodeImage(value) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/i.exec(value);
  const bytes = fromBase64(match ? match[2] : value);
  const size = imageSize(bytes);
  if (!size || !size.width || !size.height) throw new ProviderError("The provider returned invalid image data.", { code: "image_data" });
  return { bytes, mime: `image/${size.type}` };
}

async function downloadImage(fetch, url, req) {
  if (/^data:/i.test(url)) return decodeImage(url);
  if (!/^https?:\/\/[^\s@]+$/i.test(url)) throw new ProviderError("The provider returned an invalid image URL.", { code: "image_url" });
  let timer;
  const abort = typeof AbortController === "function" ? new AbortController() : null;
  try {
    return await Promise.race([
      (async () => {
        // No Authorization header: image URLs can point to a separate CDN.
        const response = await fetch(url, abort ? { signal: abort.signal } : {});
        if (!response.ok) throw new ProviderError(`Could not download the generated image (${response.status}).`, { code: "image_download" });
        const bytes = new Uint8Array(await response.arrayBuffer());
        const size = imageSize(bytes);
        if (!size) throw new ProviderError("The image URL returned invalid image data.", { code: "image_data" });
        return { bytes, mime: `image/${size.type}` };
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new ProviderError("Image download timed out.", { code: "timeout" })), 60000); }),
      ...(req.whenCancelled ? [req.whenCancelled.then(() => { throw new ProviderError("Cancelled. Nothing was changed.", { code: "cancelled" }); })] : []),
    ]);
  } finally { clearTimeout(timer); if (abort) abort.abort(); }
}

function createProvider(raw) {
  const config = normalizeConfig(raw);
  const headers = (apiKey) => apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const host = config.baseUrl.replace(/^https?:\/\//, "").split("/")[0];
  // The Codex adapter forwards these controls for the GPT Image models. Other
  // gateways and aliases use Auto unless a fixed size was previously configured.
  const supportsControls = (model) => config.protocol === "9router" &&
    /^(?:cx|codex)\/gpt-image-(?:1\.5|2|2\.5(?:-flare|-sunburst)?|2\.6-(?:flare|sunburst))$/.test(model);
  const qualityLevels = (model) => supportsControls(model) ? IMAGE_QUALITIES : ["auto"];
  const outputSizes = (model) => supportsControls(model) ? GPT_IMAGE_SIZES : ["auto"];
  const outputSize = (model, size) => {
    if (size === undefined) return config.size;
    return outputSizes(model).includes(size) ? size : "auto";
  };
  async function listModels({ fetch, apiKey }) {
    if (!config.baseUrl) throw new ProviderError("Enter and save a base URL first.", { code: "configuration" });
    const json = await getJson({ fetch: (u, init) => fetch(u, { ...init, redirect: "error" }), url: `${config.baseUrl}/models${config.protocol === "9router" ? "/image" : ""}`, headers: headers(apiKey), classify, host });
    if (!Array.isArray(json.data)) throw new ProviderError("The model list has an unexpected format.", { code: "models" });
    return json.data.filter((m) => m && typeof m.id === "string").map((m) => m.id);
  }
  async function generate(req) {
    normalizeConfig(config, { validate: true });
    const onStage = req.onStage || (() => {});
    onStage("prepare", "Prepare image and mask");
    const own = (req.refs || []).slice(0, 4);
    const extras = (req.scene ? [req.scene] : []).concat(own).map(imageUrl);
    const count = variationCount(req.n);
    const isRouter = config.protocol === "9router";
    const size = outputSize(req.model, req.outputSize);
    const quality = qualityLevels(req.model).length > 1 && qualityLevels(req.model).includes(req.quality) ? req.quality : undefined;
    const source = imageUrl(req.image);
    const mask = isRouter ? dataUrl(encodePng(binarize(req.mask), req.image.width, req.image.height, 1))
      : dataUrl(encodePng(alphaEditMask(req.mask), req.image.width, req.image.height, 4));
    const removalGuidance = " For object removal, remove the requested object and any shadow it casts inside the edit area. Reconstruct the exposed surfaces by continuing the visible texture, folds, and edges from the surrounding image. Preserve neighboring objects and their edges. Only continue structural details supported by the visible surroundings.";
    const prompt = isRouter
      ? maskImagePrompt(req.editMode === "remove" ? req.task : req.task + removalGuidance, !!req.scene, own.map((r) => r.number))
      : alphaMaskPrompt(req.task, !!req.scene, own.map((r) => r.number));
    // Use only the canonical images array. Gemini reads images[0] when image is absent;
    // Codex consumes the array directly. Duplicating image/mask aliases repeats large base64 data.
    const body = isRouter
      ? { model: req.model, prompt, images: [source, mask, ...extras], n: 1, response_format: "b64_json",
        ...(size !== "auto" ? { size } : {}), ...(quality ? { quality } : {}) }
      : { model: req.model, prompt, images: [source, ...extras].map((image_url) => ({ image_url })), mask: { image_url: mask }, n: 1, size, response_format: "b64_json" };
    const slots = new Array(count);
    const errors = new Array(count);
    let next = 0, ready = 0, stop = false;
    const cancelled = () => req.cancelled && req.cancelled();
    const cancelledError = () => new ProviderError("Cancelled. Nothing was changed.", { code: "cancelled" });

    async function requestVariation(index, lane) {
      const stage = (id, label) => {
        if (!cancelled() && !slots[index] && !errors[index]) onStage(`${id}-${index + 1}`, `${label}${count > 1 ? ` [${index + 1}/${count}]` : ""}`, lane);
      };
      stage("request", "Upload + wait for response headers");
      const json = await postJson({ fetch: imageFetch(req.fetch, stage), url: `${config.baseUrl}/images/${isRouter ? "generations" : "edits"}`, headers: headers(req.apiKey), body, classify, host, retries: 0, cancelled: req.cancelled, whenCancelled: req.whenCancelled });
      if (!Array.isArray(json.data) || !json.data.length) throw new ProviderError("The provider returned no image. Choose a model that supports image editing.", { code: "no_image" });
      const results = [];
      for (const item of json.data) {
        if (cancelled()) throw cancelledError();
        if (item.b64_json) results.push(decodeImage(item.b64_json));
        else if (item.url) {
          stage("download", "Download image from result URL");
          results.push(await downloadImage(req.fetch, item.url, req));
        }
      }
      if (!results.length) throw new ProviderError("The provider returned no usable image.", { code: "no_image" });
      return results;
    }

    async function worker() {
      while (!stop && !cancelled() && next < count && ready < count) {
        const index = next++;
        const lane = `variation-${index + 1}`;
        let outcome = "done";
        try {
          slots[index] = await requestVariation(index, lane);
          ready += slots[index].length;
        } catch (error) {
          errors[index] = error;
          outcome = error.code === "cancelled" ? "cancelled" : "failed";
          // In-flight requests can still succeed. Leave additional work queued on a gateway
          // cooldown, rate limit or auth failure.
          if (error.code === "cancelled" || [401, 403, 429, 502].includes(error.status)) stop = true;
          if (req.onVariationError && !cancelled()) req.onVariationError(error);
        } finally {
          if (req.onStageEnd) req.onStageEnd(lane, outcome);
        }
      }
    }

    // Ask for one image per request because some routes ignore n. Only 9Router has
    // a verified parallel path. Slots keep the display order independent of arrival order.
    await Promise.all(Array.from({ length: Math.min(count, isRouter ? 2 : 1) }, () => worker()));
    if (cancelled() || errors.some((error) => error.code === "cancelled")) throw cancelledError();
    const results = slots.flat().slice(0, count);
    if (!results.length) throw errors.find((error) => error?.status === 502) || errors.find(Boolean);
    return results;
  }
  return { id: "custom", name: config.name, badge: "API", host, models: config.models.map((id) => ({ id, label: id })), defaultModel: config.models[0] || "",
    removalContext: config.protocol === "9router" ? ROUTER_REMOVAL_CONTEXT : undefined,
    qualityLevels, outputSizes, reportsCost: true, resolutions: () => [], autoMax: "1K",
    fitSize: (model, w, h, _tier, options) => fitSize(outputSize(model, options?.outputSize), w, h), maxReferences: () => 4,
    generate, listModels, checkKey: listModels };
}

module.exports = { createProvider, normalizeConfig, normalizeBaseUrl, DEFAULT_CONFIG, SIZES, parsePayload };
