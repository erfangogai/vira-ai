const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");

const openai = require("../plugin/src/providers/openai");
const gemini = require("../plugin/src/providers/gemini");
const openrouter = require("../plugin/src/providers/openrouter");
const { estimateCost } = require("../plugin/src/cost");
const { encodePng } = require("../plugin/src/png");
const { toBase64, fromBase64 } = require("../plugin/src/bytes");
const { runGeneration, layerName, UserError } = require("../plugin/src/pipeline");
const { taskFor } = require("../plugin/src/prompts");

const tinyPng = (w = 4, h = 4) => encodePng(new Uint8Array(w * h * 3).fill(90), w, h, 3);
/** A small reply with the shape asked for (the pipeline refuses replies of the wrong shape). */
const tilePng = (t) => tinyPng(64, Math.max(1, Math.round((64 * t.height) / t.width)));

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const { status = 200, json, headers = {} } = await handler(url, init, calls.length);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => headers[k.toLowerCase()] },
      text: async () => (typeof json === "string" ? json : JSON.stringify(json)),
    };
  };
  fn.calls = calls;
  return fn;
}

function req(extra = {}) {
  const w = 64, h = 32;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = i % w > 20 && i % w < 40 ? 255 : 0;
  return {
    apiKey: "sk-test",
    image: { rgb: new Uint8Array(w * h * 3).fill(120), width: w, height: h },
    mask,
    task: taskFor("a red door"),
    n: 2,
    target: { width: 1536, height: 768 },
    ...extra,
  };
}

function pngAlphaAt(pngBytes) {
  // decode our own RGBA PNG and return alpha channel values
  const buf = Buffer.from(pngBytes);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  const idat = [];
  let o = 8;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    if (buf.toString("ascii", o + 4, o + 8) === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < stride; x++) {
    const left = x >= 4 ? px[y * stride + x - 4] : 0;
    px[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + left) & 255;
  }
  return { w, h, alpha: (x, y) => px[(y * w + x) * 4 + 3] };
}

// ---------------- OpenAI ----------------

test("openai fitSize obeys every documented rule across aspects and tiers", () => {
  for (const tier of ["1K", "2K", "4K"]) {
    for (let a = 0.1; a <= 10; a *= 1.07) {
      for (const base of [300, 1500, 7000]) {
        const w = Math.round(base * Math.sqrt(a)), h = Math.round(base / Math.sqrt(a));
        const s = openai._fitSize(w, h, tier);
        const tag = `${w}x${h} ${tier} -> ${s.width}x${s.height}`;
        assert.equal(s.width % 16, 0, tag);
        assert.equal(s.height % 16, 0, tag);
        assert.ok(s.width / s.height <= 3 + 1e-9 && s.height / s.width <= 3 + 1e-9, tag);
        assert.ok(s.width <= 3840 && s.height <= 3840, tag);
        assert.ok(s.width * s.height >= 655360, tag);
        const maxP = { "1K": 1048576, "2K": 3686400, "4K": 8294400 }[tier];
        assert.ok(s.width * s.height <= maxP, tag);
        // aspect stays close for in-range inputs
        if (a >= 1 / 3 && a <= 3) assert.ok(Math.abs(Math.log(s.width / s.height) - Math.log(w / h)) < 0.06, tag);
      }
    }
  }
});

test("openai sends a JSON edit with image, inverted alpha mask, size, n", async () => {
  const fetch = fakeFetch(() => ({ json: { data: [{ b64_json: toBase64(tinyPng()) }, { b64_json: toBase64(tinyPng()) }] } }));
  const out = await openai.generate(req({ fetch, model: "gpt-image-2.5-sunburst", quality: "high" }));
  assert.equal(out.length, 2);
  assert.equal(out[0].mime, "image/png");
  const { url, init, body } = fetch.calls[0];
  assert.equal(url, "https://api.openai.com/v1/images/edits");
  assert.equal(init.headers.Authorization, "Bearer sk-test");
  assert.equal(body.model, "gpt-image-2.5-sunburst");
  assert.equal(body.n, 2);
  assert.equal(body.size, "1536x768");
  assert.equal(body.quality, "high");
  assert.ok(body.prompt.includes("a red door"));
  assert.ok(body.images[0].image_url.startsWith("data:image/png;base64,"));
  const mask = pngAlphaAt(fromBase64(body.mask.image_url.split(",")[1]));
  assert.equal(mask.w, 64);
  assert.equal(mask.h, 32);
  assert.equal(mask.alpha(30, 10), 0, "selected pixel is transparent (edit)");
  assert.equal(mask.alpha(5, 10), 255, "unselected pixel is opaque (keep)");
  // At most 4 variations per request, like the other providers.
  const many = fakeFetch(() => ({ json: { data: [{ b64_json: toBase64(tinyPng()) }] } }));
  await openai.generate(req({ fetch: many, model: "gpt-image-2", n: 9 }));
  assert.equal(many.calls[0].body.n, 4);
});

test("openai maps errors to plain messages and retries transient ones", async () => {
  const cases = [
    [401, { error: { message: "Incorrect API key" } }, /rejected the API key/],
    [400, { error: { type: "image_generation_user_error", code: "moderation_blocked" } }, /safety filter/],
    // exact reply captured from OpenAI on 2026-10-12
    [429, { error: { code: "credit_balance_exhausted", type: "insufficient_quota", message: "You have no credits remaining." } }, /no credits left.*billing/],
    [429, { error: { code: "project_spend_limit_exceeded", type: "insufficient_quota" } }, /spend limit.*limits/],
    [403, { error: { message: "Your organization must be verified to use the model" } }, /verified/],
    [400, { error: { message: "Invalid size" } }, /OpenAI: Invalid size/],
  ];
  for (const [status, json, re] of cases) {
    const fetch = fakeFetch(() => ({ status, json }));
    await assert.rejects(openai.generate(req({ fetch, model: "gpt-image-2" })), re);
    assert.equal(fetch.calls.length, 1, `no retry for ${status}`);
  }
  // 503 then success
  const fetch = fakeFetch((u, i, n) => (n === 1 ? { status: 503, json: { error: { message: "busy" } }, headers: { "retry-after": "0.01" } } : { json: { data: [{ b64_json: toBase64(tinyPng()) }] } }));
  const out = await openai.generate(req({ fetch, model: "gpt-image-2" }));
  assert.equal(out.length, 1);
  assert.equal(fetch.calls.length, 2);
  await assert.rejects(openai.generate(req({ fetch, model: "x", apiKey: "" })), /Add your OpenAI API key/);
});

// ---------------- OpenRouter ----------------

const orOk = (count = 1) => ({
  json: { created: 1, data: Array.from({ length: count }, () => ({ b64_json: toBase64(tinyPng()), media_type: "image/png" })), usage: { prompt_tokens: 1300, completion_tokens: 1120, total_tokens: 2420, cost: 0.0371 } },
});

test("openrouter sends image + mask as references, sizes by ratio and tier, reports the billed cost", async () => {
  assert.deepEqual(openrouter.fitSize("google/gemini-nano-banana-2.1", 3000, 1700, "2K"), { width: 2736, height: 1536, aspectRatio: "16:9", imageSize: "2K" });
  assert.equal(openrouter.fitSize("qwen/qwen-image-3", 6000, 4000, "4K").imageSize, "2K", "Qwen tops out at 2K");
  assert.equal(openrouter.fitSize("google/gemini-3-pro-image", 8000, 1000, "1K").aspectRatio, "21:9", "Pro has no 8:1");

  // Nano Banana makes one image per request: variations go out in parallel.
  const usages = [];
  const fetch = fakeFetch(() => orOk(1));
  const target = openrouter.fitSize("google/gemini-nano-banana-2.1", 1280, 720, "2K");
  const out = await openrouter.generate(req({ fetch, model: "google/gemini-nano-banana-2.1", target, n: 2, onUsage: (u) => usages.push(u) }));
  assert.equal(out.length, 2);
  assert.equal(fetch.calls.length, 2);
  const { url, init, body } = fetch.calls[0];
  assert.equal(url, "https://openrouter.ai/api/v1/images");
  assert.equal(init.headers.Authorization, "Bearer sk-test");
  assert.equal(init.headers["X-Title"], "Fulla");
  assert.deepEqual([body.model, body.n, body.resolution, body.aspect_ratio], ["google/gemini-nano-banana-2.1", 1, "1K", "16:9"]);
  assert.ok(body.prompt.includes("a red door") && body.prompt.includes("white marks the area to change"));
  assert.equal(body.input_references.length, 2, "picture, then mask");
  for (const r of body.input_references) assert.ok(r.image_url.url.startsWith("data:image/png;base64,"));
  assert.equal(usages.length, 2);
  assert.equal(estimateCost(body.model, usages[0]), 0.0371, "the amount OpenRouter billed");

  // Qwen returns several images from one request.
  const q = fakeFetch(() => orOk(3));
  const qOut = await openrouter.generate(req({ fetch: q, model: "qwen/qwen-image-3", target: openrouter.fitSize("qwen/qwen-image-3", 1024, 1024, "2K"), n: 3 }));
  assert.equal(qOut.length, 3);
  assert.equal(q.calls.length, 1);
  assert.equal(q.calls[0].body.n, 3);
  assert.equal(q.calls[0].body.resolution, "2K", "Qwen always renders 2K (1K would only be a downscale)");

  // OpenAI models: no resolution field (the provider picks the pixels), PNG asked for.
  const o = fakeFetch(() => orOk(2));
  await openrouter.generate(req({ fetch: o, model: "openai/gpt-image-2.6-sunburst", target: openrouter.fitSize("openai/gpt-image-2.6-sunburst", 1500, 1000, "2K"), n: 2 }));
  assert.equal(o.calls.length, 1);
  assert.deepEqual([o.calls[0].body.aspect_ratio, o.calls[0].body.output_format, "resolution" in o.calls[0].body], ["3:2", "png", false]);
});

test("openrouter maps errors to plain messages; failed generations are retried", async () => {
  const target = openrouter.fitSize("google/gemini-nano-banana-2.1", 1024, 1024, "1K");
  const cases = [
    [401, { error: { code: 401, message: "No auth credentials found" } }, /rejected the API key/],
    [402, { error: { code: 402, message: "Insufficient credits" } }, /credits are used up.*openrouter\.ai\/settings\/credits/],
    [403, { error: { code: 403, message: "Input was flagged", metadata: { reasons: ["violence"] } } }, /safety filter/],
    [400, { error: { code: 400, message: "Invalid aspect_ratio" } }, /OpenRouter: Invalid aspect_ratio/],
  ];
  for (const [status, json, re] of cases) {
    const fetch = fakeFetch(() => ({ status, json }));
    await assert.rejects(openrouter.generate(req({ fetch, model: "google/gemini-nano-banana-2.1", target, n: 1 })), re);
    assert.equal(fetch.calls.length, 1, `no retry for ${status}`);
  }
  const flaky = fakeFetch((u, i, n) => (n === 1 ? { status: 502, json: { error: { code: 502, message: "Provider returned error" } }, headers: { "retry-after": "0.01" } } : orOk(1)));
  assert.equal((await openrouter.generate(req({ fetch: flaky, model: "google/gemini-nano-banana-2.1", target, n: 1 }))).length, 1);
  assert.equal(flaky.calls.length, 2);
  await assert.rejects(openrouter.generate(req({ fetch: flaky, model: "x", target, apiKey: "" })), /Add your OpenRouter API key/);
});

// ---------------- key checks (Providers tab) ----------------

test("checkKey: one free GET per provider with the key; refused keys and network failures give plain messages", async () => {
  // Refusal bodies captured from the real APIs with an invalid key (2026-11-07).
  const cases = [
    [openrouter, "https://openrouter.ai/api/v1/key", ["authorization", "Bearer k"], 401, { error: { message: "User not found.", code: 401 } }, /rejected the API key.*just created it, wait a minute/],
    [openai, "https://api.openai.com/v1/models", ["authorization", "Bearer k"], 401, { error: { message: "Incorrect API key provided: sk-f***", type: "invalid_request_error", code: "invalid_api_key" } }, /OpenAI rejected the API key.*Providers tab/],
    [gemini, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", ["x-goog-api-key", "k"], 400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }, /Google rejected the Gemini API key.*Providers tab/],
  ];
  for (const [provider, url, [header, value], status, json, re] of cases) {
    const ok = fakeFetch(() => ({ json: { data: { label: "sk-or-v1-abc...xyz", usage: 0, limit: null } } }));
    await provider.checkKey({ fetch: ok, apiKey: "k" });
    assert.equal(ok.calls.length, 1);
    assert.equal(ok.calls[0].url, url);
    assert.equal(ok.calls[0].init.method, "GET");
    const headers = Object.fromEntries(Object.entries(ok.calls[0].init.headers).map(([k, v]) => [k.toLowerCase(), v]));
    assert.equal(headers[header], value, `${provider.id} sends the key`);
    const refused = fakeFetch(() => ({ status, json }));
    await assert.rejects(provider.checkKey({ fetch: refused, apiKey: "k" }), re);
    assert.equal(refused.calls.length, 1, `${provider.id}: a key check is never retried`);
    const offline = async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    };
    await assert.rejects(provider.checkKey({ fetch: offline, apiKey: "k" }), (e) => e.code === "network" && /Can't reach/.test(e.message));
  }
});

test("only refusals that cost nothing are retried (429, 502, 503); a network failure, 408, 500 or 504 sends one request", async () => {
  const runs = [
    [openrouter, { model: "google/gemini-nano-banana-2.1", target: openrouter.fitSize("google/gemini-nano-banana-2.1", 1024, 1024, "1K") }, orOk(1), [408, 500, 504]],
    [openai, { model: "gpt-image-2" }, { json: { data: [{ b64_json: toBase64(tinyPng()) }] } }, [500, 504]],
    [gemini, { model: "gemini-nano-banana-2.1", target: gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K") }, geminiOk(4), [500, 504]],
  ];
  const fail = (status) => ({ status, json: { error: { code: status, message: "trouble" } }, headers: { "retry-after": "0.01" } });
  for (const [provider, opts, ok, once] of runs) {
    for (const status of once) {
      const fetch = fakeFetch(() => fail(status));
      await assert.rejects(provider.generate(req({ fetch, n: 1, ...opts })));
      assert.equal(fetch.calls.length, 1, `${provider.id}: ${status} may have been billed, not retried`);
    }
    for (const status of [502, 503]) {
      const fetch = fakeFetch((u, i, n) => (n === 1 ? fail(status) : ok));
      assert.equal((await provider.generate(req({ fetch, n: 1, ...opts }))).length, 1);
      assert.equal(fetch.calls.length, 2, `${provider.id}: ${status} retried`);
    }
    const dropped = fakeFetch(() => {
      throw new Error("socket hang up");
    });
    await assert.rejects(provider.generate(req({ fetch: dropped, n: 1, ...opts })), (e) => e.code === "network" && /Can't reach/.test(e.message));
    assert.equal(dropped.calls.length, 1, `${provider.id}: a network failure is not retried`);
  }
});

// ---------------- Gemini ----------------

test("gemini fitSize picks the closest ratio and smallest covering tier", () => {
  assert.deepEqual(gemini.fitSize("gemini-nano-banana-2.1", 1000, 1000, "2K"), { width: 1024, height: 1024, aspectRatio: "1:1", imageSize: "1K" });
  assert.deepEqual(gemini.fitSize("gemini-nano-banana-2.1", 3000, 1700, "2K"), { width: 2752, height: 1536, aspectRatio: "16:9", imageSize: "2K" });
  assert.deepEqual(gemini.fitSize("gemini-nano-banana-2.1", 6000, 3400, "4K"), { width: 5504, height: 3072, aspectRatio: "16:9", imageSize: "4K" });
  assert.equal(gemini.fitSize("gemini-nano-banana-2.1", 8000, 1000, "1K").aspectRatio, "8:1");
  assert.equal(gemini.fitSize("gemini-3-pro-image", 8000, 1000, "1K").aspectRatio, "21:9", "pro has no 8:1");
  assert.equal(gemini.fitSize("gemini-3.1-flash-lite-image", 6000, 4000, "4K").imageSize, "1K", "lite is 1K only");
});

const geminiOk = (n) => ({
  json: {
    candidates: [{ content: { parts: [{ text: "here" }, { inlineData: { mimeType: "image/png", data: toBase64(tinyPng(n, n)) } }] }, finishReason: "STOP" }],
  },
});

test("gemini sends image + mask, runs variations in parallel, reads inlineData", async () => {
  const fetch = fakeFetch(() => geminiOk(4));
  const target = gemini.fitSize("gemini-nano-banana-2.1", 1376, 768, "2K");
  const out = await gemini.generate(req({ fetch, model: "gemini-nano-banana-2.1", target, n: 3 }));
  assert.equal(out.length, 3);
  assert.equal(fetch.calls.length, 3);
  const { url, init, body } = fetch.calls[0];
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-2.1:generateContent");
  assert.equal(init.headers["x-goog-api-key"], "sk-test");
  const parts = body.contents[0].parts;
  assert.equal(parts.length, 3);
  assert.ok(parts[0].text.includes("a red door") && parts[0].text.includes("white marks the area to change"));
  assert.equal(parts[1].inline_data.mime_type, "image/png");
  assert.deepEqual(body.generationConfig.responseModalities, ["IMAGE"]);
  assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "1K" });
});

test("gemini falls back to responseFormat when imageConfig is rejected, and remembers", async () => {
  delete gemini._configStyle["m-fallback"];
  const fetch = fakeFetch((u, init) => {
    const b = JSON.parse(init.body);
    if (b.generationConfig.imageConfig) return { status: 400, json: { error: { code: 400, status: "INVALID_ARGUMENT", message: 'Invalid JSON payload received. Unknown name "imageConfig"' } } };
    return geminiOk(4);
  });
  const target = gemini.fitSize("m-fallback", 1024, 1024, "1K");
  await gemini.generate(req({ fetch, model: "m-fallback", target, n: 1 }));
  assert.equal(fetch.calls.length, 2);
  assert.ok(fetch.calls[1].body.generationConfig.responseFormat);
  await gemini.generate(req({ fetch, model: "m-fallback", target, n: 1 }));
  assert.equal(fetch.calls.length, 3, "second run goes straight to the accepted form");
});

test("gemini surfaces blocks, bad keys and partial variation failures", async () => {
  assert.throws(() => gemini._extractImage({ promptFeedback: { blockReason: "SAFETY" } }), /safety filter blocked this prompt \(SAFETY\)/);
  assert.throws(() => gemini._extractImage({ candidates: [{ content: { parts: [] }, finishReason: "IMAGE_SAFETY" }] }), /blocked the result/);
  assert.throws(() => gemini._extractImage({ candidates: [{ content: { parts: [{ text: "no" }] }, finishReason: "STOP" }] }), /didn't return an image/);
  // thought images are skipped
  const thought = { inlineData: { mimeType: "image/png", data: toBase64(tinyPng(2, 2)) }, thought: true };
  const final = { inlineData: { mimeType: "image/jpeg", data: toBase64(tinyPng(3, 3)) } };
  assert.equal(gemini._extractImage({ candidates: [{ content: { parts: [thought, final] } }] }).mime, "image/jpeg");

  const bad = fakeFetch(() => ({ status: 400, json: { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] } } }));
  const target = gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K");
  await assert.rejects(gemini.generate(req({ fetch: bad, model: "gemini-nano-banana-2.1", target, n: 1 })), /rejected the Gemini API key/);

  const flaky = fakeFetch((u, i, n) => (n === 2 ? { json: { promptFeedback: { blockReason: "OTHER" } } } : geminiOk(4)));
  const out = await gemini.generate(req({ fetch: flaky, model: "gemini-nano-banana-2.1", target, n: 3 }));
  assert.equal(out.length, 2, "one blocked variation is dropped, the rest return");
});

// ---------------- Pipeline ----------------

function fakePs({ doc = { id: 1, width: 4000, height: 3000, resolution: 300 }, selection = { left: 1000, top: 1000, right: 1400, bottom: 1300 }, alpha = 200 } = {}) {
  const log = [];
  return {
    log,
    async modal(name, fn, opts) { log.push(["modal", name, opts || {}]); return fn(); },
    async getDocument() { return doc; },
    async getSelectionBounds() { return selection; },
    // returns one pixel narrower than asked, to exercise the resample path
    async readComposite(id, bounds, size) { log.push(["read", bounds, size]); return { data: new Uint8Array((size.width - 1) * size.height * 4).map((_, i) => (i % 4 === 3 ? alpha : 200)), width: size.width - 1, height: size.height, components: 4 }; },
    async readSelection(id, bounds, size) {
      const w = size ? size.width : bounds.right - bounds.left;
      const h = size ? size.height : bounds.bottom - bounds.top;
      log.push(["readSelection", size ? "scaled" : "full", w, h]);
      const m = new Uint8Array(w * h); m.fill(255, 0, Math.min(m.length, 5000));
      return { data: m, width: w, height: h };
    },
    async commit(o) { log.push(["commit", o]); return { docId: o.docId, layerId: 9, crop: o.crop }; },
  };
}

const fakeProvider = (out = 2) => ({
  name: "Fake",
  fitSize: (m, w, h) => openai._fitSize(w, h, "2K"),
  async generate(r) { this.seen = r; return Array.from({ length: out }, () => ({ bytes: tilePng(r.target), mime: "image/png" })); },
});

test("pipeline: read in one modal, network outside, commit as one undo step", async () => {
  const ps = fakePs();
  const provider = fakeProvider(2);
  const stages = [];
  const rules = "Preserve the original depth of field.\nMatch the local grain.";
  const r = await runGeneration({ ps, provider, apiKey: "k", model: "m", modelName: "Model M", prompt: "a cat", systemPrompt: rules, n: 2, progress: (s) => stages.push(s) });
  const seen = provider.seen;
  assert.equal(seen.n, 2);
  assert.equal(seen.image.rgb.length, seen.image.width * seen.image.height * 3, "resampled to exact input size, RGB");
  assert.equal(seen.mask.length, seen.image.width * seen.image.height);
  assert.ok(seen.task.includes("a cat"));
  assert.ok(seen.task.endsWith(rules));
  assert.equal(seen.task.split(rules).length, 2);
  const modals = ps.log.filter((l) => l[0] === "modal");
  assert.equal(modals.length, 2);
  assert.equal(modals[0][2].historyDocId, undefined, "read scope makes no history");
  assert.equal(modals[1][1], "Fulla: a cat");
  assert.equal(modals[1][2].historyDocId, 1, "commit is one undo step on the right document");
  const commit = ps.log.find((l) => l[0] === "commit")[1];
  assert.equal(commit.results.length, 2);
  assert.equal(commit.selection.width, r.crop.right - r.crop.left, "full-resolution selection kept for the mask");
  assert.equal(commit.selection.left, r.crop.left);
  assert.ok(commit.feather >= 2);
  // Tone matching compares the placed layer with what was sent, at the same size; variations reuse it.
  assert.deepEqual(commit.matchTone.size, { width: seen.image.width, height: seen.image.height });
  assert.equal(r.placed.matchTone, commit.matchTone);
  assert.deepEqual(stages, ["Reading the image", "Generating with Model M", "Placing the result"]);
});

test("retry uses the captured image and precise mask and refuses a different document before sending", async () => {
  const ps = fakePs();
  const provider = fakeProvider(1);
  const options = { ps, provider, apiKey: "k", model: "m", prompt: "Remove the plaid shoes", sceneRef: true };
  const first = await runGeneration(options);
  const request = provider.seen;
  const firstCommit = ps.log.find(([step]) => step === "commit")[1];
  ps.getSelectionBounds = async () => { throw new Error("Retry should never read the live selection"); };
  ps.readComposite = async () => { throw new Error("Retry should never read the live composite"); };
  await runGeneration({ ...options, retry: first.retry, replace: first.placed });
  assert.equal(provider.seen.image.rgb, request.image.rgb);
  assert.deepEqual(provider.seen.mask, request.mask);
  assert.equal(provider.seen.task, request.task);
  const retryCommit = ps.log.at(-1)[1];
  assert.equal(retryCommit.selection, firstCommit.selection);
  assert.equal(retryCommit.replace, first.placed);
  ps.getDocument = async () => ({ ...first.retry.doc, id: 2 });
  provider.generate = async () => assert.fail("Wrong document must not send a request");
  await assert.rejects(runGeneration({ ...options, retry: first.retry, replace: first.placed }), /return to the original document/);
});

test("upload size: the area is sent at its own pixels, never upscaled; upload \"target\" (the old way) sends the output size", async () => {
  const sizes = async (upload) => {
    const ps = fakePs(); // a 400 x 300 selection in a 4000 x 3000 photo: a crop far smaller than the 2K output
    const provider = fakeProvider(1);
    const r = await runGeneration({ ps, provider, apiKey: "k", model: "m", upload });
    const crop = r.crop;
    return { sent: [provider.seen.image.width, provider.seen.image.height], crop: [crop.right - crop.left, crop.bottom - crop.top], target: r.target, mask: provider.seen.mask.length };
  };
  const big = await sizes("target");
  assert.deepEqual(big.sent, [big.target.width, big.target.height].map((v) => Math.min(v, 2048)), "upscaled to the output size");
  const small = await sizes();
  assert.deepEqual(small.sent, small.crop, "the crop's own pixels");
  assert.equal(small.mask, small.sent[0] * small.sent[1], "mask at the size sent");
  assert.ok(Math.abs(small.sent[0] / small.sent[1] - big.sent[0] / big.sent[1]) < 0.01, "same aspect");
});

test("context: a thin margin by default (5 %), so the area sent is mostly the selection; always containing it", async () => {
  const selection = { left: 1000, top: 1000, right: 1800, bottom: 1600 };
  const area = async (context) => {
    const r = await runGeneration({ ps: fakePs({ selection }), provider: fakeProvider(1), apiKey: "k", model: "m", context });
    const c = r.crop;
    assert.ok(c.left <= selection.left && c.top <= selection.top && c.right >= selection.right && c.bottom >= selection.bottom, "selection inside");
    return (c.right - c.left) * (c.bottom - c.top);
  };
  const wide = await area(0.35); // the old margin
  const tight = await area();
  assert.ok(tight < wide * 0.6, `default ${tight} vs 35 % ${wide}`);
});

test("9Router widens explicit and blank removals while additions and explicit crop overrides keep the usual crop", async () => {
  const { createProvider } = require("../plugin/src/providers/custom");
  const doc = { id: 1, width: 923, height: 887 };
  const selection = { left: 205, top: 387, right: 698, bottom: 731 };
  const area = async (prompt, context) => {
    const ps = fakePs({ doc, selection });
    const readSelection = ps.readSelection;
    ps.readSelection = async function (id, bounds, size) {
      if (size) return readSelection(id, bounds, size);
      const width = bounds.right - bounds.left, height = bounds.bottom - bounds.top;
      const data = new Uint8Array(width * height);
      for (let y = selection.top; y < selection.bottom; y++) {
        const row = (y - bounds.top) * width - bounds.left;
        data.fill(255, row + selection.left, row + selection.right);
      }
      return { data, width, height, left: bounds.left, top: bounds.top };
    };
    const provider = createProvider({ baseUrl: "https://gateway.test", models: ["m"] });
    let scene, task;
    provider.generate = async (request) => {
      scene = request.scene;
      task = request.task;
      return [{ bytes: tilePng(request.target), mime: "image/png" }];
    };
    const result = await runGeneration({ ps, provider, apiKey: "k", model: "m", prompt, context, sceneRef: true });
    const { selection: placed, removal } = ps.log.find(([step]) => step === "commit")[1];
    assert.equal(placed.data.reduce((count, pixel) => count + (pixel === 255), 0), 493 * 344);
    assert.equal(placed.data[0], 0);
    assert.equal(placed.data[(selection.top - placed.top) * placed.width + selection.left - placed.left], 255);
    return { crop: result.crop, scene, removal, task };
  };
  const usual = { left: 156, top: 362, right: 747, bottom: 756 };
  const wide = { left: 0, top: 214, right: 923, bottom: 887 };
  for (const prompt of ["Remove the plaid shoes", "پاپوش‌های چهارخانه رو حذف کن", ""]) {
    const result = await area(prompt);
    assert.deepEqual(result.crop, wide);
    assert.deepEqual([result.scene.width, result.scene.height], [922, 887]); // fakePs returns one pixel narrower
  }
  assert.deepEqual((await area("Add a flower")).crop, usual);
  assert.deepEqual((await area("Remove the plaid shoes", 0.05)).crop, usual);
  const explicit = await area("فقط جفت چهارخانه را حذف کن");
  assert.deepEqual(explicit.crop, wide);
  assert.ok(explicit.removal, "explicit removal also runs the adaptive blend");
  assert.match(explicit.task, /continue the grain, perspective and finish of the same board/);
});

test("minSide: a small selection's area stays small by default (an added object must fit it), grows when asked", async () => {
  const selection = { left: 1400, top: 700, right: 1630, bottom: 940 };
  const side = async (minSide) => {
    const c = (await runGeneration({ ps: fakePs({ selection }), provider: fakeProvider(1), apiKey: "k", model: "m", minSide })).crop;
    assert.ok(c.left <= selection.left && c.top <= selection.top && c.right >= selection.right && c.bottom >= selection.bottom, "selection inside");
    return Math.min(c.right - c.left, c.bottom - c.top);
  };
  assert.ok((await side()) < 300);
  assert.ok((await side(512)) >= 512);
});

test("pipeline errors are user-friendly and leave the document alone", async () => {
  const provider = fakeProvider(1);
  const none = fakePs({ selection: null });
  await assert.rejects(runGeneration({ ps: none, provider, apiKey: "k", model: "m" }), (e) => e instanceof UserError && /Make a selection first/.test(e.message) && e.code === "noSelection");
  const c = fakePs();
  await assert.rejects(runGeneration({ ps: c, provider, apiKey: "k", model: "m", cancelled: () => true }), /Cancelled/);
  assert.ok(!c.log.some((l) => l[0] === "commit"), "cancel never touches the document");
  const old = { ...fakePs(), ensureSupported() { throw new Error("needs 25.0"); } };
  await assert.rejects(runGeneration({ ps: old, provider, apiKey: "k", model: "m" }), (e) => e instanceof UserError && /25\.0/.test(e.message));
  const failing = { ...fakeProvider(1), async generate() { throw new Error("network down"); } };
  const f = fakePs();
  await assert.rejects(runGeneration({ ps: f, provider: failing, apiKey: "k", model: "m" }), /network down/);
  assert.ok(!f.log.some((l) => l[0] === "commit"));
});

test("pipeline: an extend (the selection mostly over empty canvas) gets a wide margin of photo; other edits a thin one", async () => {
  // 2026-11-12: with the thin margin, a band along one side went as a strip with a sliver of photo,
  // and the model drew a scene of its own there.
  const crop = async (alpha) => (await runGeneration({ ps: fakePs({ alpha }), provider: fakeProvider(1), apiKey: "k", model: "m" })).crop;
  const thin = await crop(255);
  const wide = await crop(0);
  // The selection is 1000..1400 x 1000..1300: 35 % of its longest side is 140 px.
  assert.ok(thin.left > 960 || thin.top > 960, `thin margin: ${JSON.stringify(thin)}`);
  assert.ok(wide.left <= 860 && wide.top <= 860 && wide.right >= 1540 && wide.bottom >= 1440, `wide margin: ${JSON.stringify(wide)}`);
});

test("pipeline: selected pixels with nothing under them in the document go to the commit, to stay fully covered", async () => {
  const cover = async (alpha) => {
    const ps = fakePs({ alpha });
    await runGeneration({ ps, provider: fakeProvider(1), apiKey: "k", model: "m" });
    const s = ps.log.find((l) => l[0] === "commit")[1].selection;
    return { s, cover: s.cover };
  };
  assert.equal((await cover(255)).cover, null, "an opaque picture: nothing to cover");
  const { s, cover: c } = await cover(0); // an empty canvas
  assert.equal(c.length, s.data.length);
  assert.ok(s.data.every((v, i) => (v > 0) === (c[i] === 255)), "exactly the selected pixels");
});

test("an empty prompt removes what is selected; a prompt is painted and names the layer", async () => {
  const provider = fakeProvider(1);
  const ps = fakePs();
  await runGeneration({ ps, provider, apiKey: "k", model: "m", prompt: "   " });
  // No prompt: fill the selection, removing what is there or extending the scene into an empty area.
  assert.match(provider.seen.task, /^Fill the area to change.*remove it.*extend the scene/);
  assert.equal(ps.log.find((l) => l[0] === "commit")[1].name, "Fulla: Fill");
  assert.match(taskFor("make him smile"), /Edit the area to change as asked: "make him smile"\./);
  assert.equal(layerName("  a   very long prompt that keeps going and going forever "), "Fulla: a very long prompt that keeps going and…");
});

test("the dedicated removal prompt protects neighboring details and continues the same surfaces", () => {
  const blank = taskFor("", 0, "remove");
  assert.match(blank, /Remove only the selected subject/);
  assert.match(blank, /grain, perspective and finish of the same board/);
  assert.match(blank, /continue each surface independently/);
  assert.match(taskFor("فقط پاپوش چهارخانه", 1, "remove"), /فقط پاپوش چهارخانه.*Use any supplied references/);
});

test("gemini quota refusals: free tier says so and never retries; long waits are reported; short waits retry", async () => {
  // Body shape captured from Google on 2026-10-12 (free-tier key, image model).
  const freeTier = {
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: [
        "You exceeded your current quota, please check your plan and billing details.",
        "* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-nano-banana-2.1",
        "Please retry in 2h52m14.9s.",
      ].join("\n"),
      details: [
        { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "10334s" },
      ],
    },
  };
  const target = gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K");
  const f1 = fakeFetch(() => ({ status: 429, json: freeTier }));
  await assert.rejects(gemini.generate(req({ fetch: f1, model: "gemini-nano-banana-2.1", target, n: 1 })), /free tier, which allows 0 image generations.*billing/);
  assert.equal(f1.calls.length, 1, "no retries on a free-tier refusal");

  const paidDaily = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for metric: generate_content_requests, limit: 250", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "5400s" }] } };
  const f2 = fakeFetch(() => ({ status: 429, json: paidDaily }));
  await assert.rejects(gemini.generate(req({ fetch: f2, model: "gemini-nano-banana-2.1", target, n: 1 })), /try again in 1h 30m/);
  assert.equal(f2.calls.length, 1);

  const brief = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Rate limited", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "0.01s" }] } };
  const f3 = fakeFetch((u, i, n) => (n === 1 ? { status: 429, json: brief } : geminiOk(4)));
  const out = await gemini.generate(req({ fetch: f3, model: "gemini-nano-banana-2.1", target, n: 1 }));
  assert.equal(out.length, 1);
  assert.equal(f3.calls.length, 2, "short wait retried once, then succeeded");
});

// ---------------- Usage (for the cost estimate) ----------------
// Reply shapes follow each provider's API reference; the counts are made up.

const geminiUsage = {
  promptTokenCount: 1300,
  candidatesTokenCount: 1120,
  thoughtsTokenCount: 200,
  totalTokenCount: 2620,
  promptTokensDetails: [{ modality: "TEXT", tokenCount: 100 }, { modality: "IMAGE", tokenCount: 1200 }],
  candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
};

test("gemini reads usageMetadata by modality, thinking counted as text output", () => {
  assert.deepEqual(gemini._usageFrom({ usageMetadata: geminiUsage }), { inputText: 100, inputImage: 1200, outputText: 200, outputImage: 1120, total: 2620 });
  // no per-modality detail: output is all image, input all text (same price at Google)
  assert.deepEqual(gemini._usageFrom({ usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 1120 } }), { inputText: 50, inputImage: 0, outputText: 0, outputImage: 1120, total: 1170 });
  assert.equal(gemini._usageFrom({ candidates: [] }), null);
});

test("gemini reports usage for every reply, blocked variations included", async () => {
  const ok = { json: { ...geminiOk(4).json, usageMetadata: geminiUsage } };
  const blocked = { json: { promptFeedback: { blockReason: "OTHER" }, usageMetadata: { promptTokenCount: 1300, totalTokenCount: 1300 } } };
  const fetch = fakeFetch((u, i, n) => (n === 2 ? blocked : ok));
  const seen = [];
  const target = gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K");
  const out = await gemini.generate(req({ fetch, model: "gemini-nano-banana-2.1", target, n: 3, onUsage: (u) => seen.push(u) }));
  assert.equal(out.length, 2);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((u) => u.total).sort(), [1300, 2620, 2620]);
  // replies without usageMetadata report nothing
  const quiet = [];
  await gemini.generate(req({ fetch: fakeFetch(() => geminiOk(4)), model: "gemini-nano-banana-2.1", target, n: 1, onUsage: (u) => quiet.push(u) }));
  assert.equal(quiet.length, 0);
});

test("openai reads usage once per reply, even when output details come back zeroed", async () => {
  const usage = {
    input_tokens: 1250,
    input_tokens_details: { text_tokens: 50, image_tokens: 1200 },
    output_tokens: 4160,
    output_tokens_details: { image_tokens: 0, text_tokens: 0 },
    total_tokens: 5410,
  };
  assert.deepEqual(openai._usageFrom({ usage }), { inputText: 50, inputImage: 1200, outputText: 0, outputImage: 4160, total: 5410 });
  // no details: input counted at the dearer image rate
  assert.deepEqual(openai._usageFrom({ usage: { input_tokens: 300, output_tokens: 1000 } }), { inputText: 0, inputImage: 300, outputText: 0, outputImage: 1000, total: 1300 });
  assert.equal(openai._usageFrom({ data: [] }), null);

  const fetch = fakeFetch(() => ({ json: { data: [{ b64_json: toBase64(tinyPng()) }, { b64_json: toBase64(tinyPng()) }], usage } }));
  const seen = [];
  await openai.generate(req({ fetch, model: "gpt-image-2.5-sunburst", onUsage: (u) => seen.push(u) }));
  assert.equal(seen.length, 1, "one reply for all variations");
  assert.equal(seen[0].total, 5410);
  // billed reply without an image is still reported
  const empty = fakeFetch(() => ({ json: { data: [], usage } }));
  const seen2 = [];
  await assert.rejects(openai.generate(req({ fetch: empty, model: "gpt-image-2", onUsage: (u) => seen2.push(u) })), /no image/);
  assert.equal(seen2.length, 1);
});

test("pipeline passes usage through, even when the run is then cancelled", async () => {
  const spending = { ...fakeProvider(1), async generate(r) { r.onUsage({ total: 7 }); return [{ bytes: tilePng(r.target), mime: "image/png" }]; } };
  let cancel = false;
  const seen = [];
  const run = (o) => runGeneration({ ps: fakePs(), provider: spending, apiKey: "k", model: "m", mode: "fill", onUsage: (u) => { seen.push(u); cancel = true; }, cancelled: () => cancel, ...o });
  await assert.rejects(run(), /Cancelled/);
  assert.deepEqual(seen, [{ total: 7 }]);
  // without a listener, nothing breaks
  const quiet = { ...fakeProvider(1), async generate(r) { if (r.onUsage) r.onUsage({ total: 1 }); return [{ bytes: tilePng(r.target), mime: "image/png" }]; } };
  await runGeneration({ ps: fakePs(), provider: quiet, apiKey: "k", model: "m", mode: "fill" });
});

test("after Cancel no new request is sent: a failed request is not retried (each one may be billed)", async () => {
  let cancel = false;
  const fetch = fakeFetch(() => {
    cancel = true; // the user clicks Cancel while the request is out; it then fails with a retryable error
    return { status: 503, json: { error: { message: "busy" } }, headers: { "retry-after": "0.01" } };
  });
  await assert.rejects(
    runGeneration({ ps: fakePs(), provider: openrouter, fetch, apiKey: "k", model: "qwen/qwen-image-3", prompt: "a red door", cancelled: () => cancel }),
    /Cancelled/
  );
  assert.equal(fetch.calls.length, 1);
});

test("Cancel drops the request in flight at once, also during a retry wait; a request past its deadline fails, never retried", async () => {
  const { postJson, getJson, TIMEOUT_MS } = require("../plugin/src/providers/http");
  const classify = (status) => new (require("../plugin/src/providers/http").ProviderError)("busy", { status, retryable: true });
  const hang = fakeFetch(() => new Promise(() => {})); // a connection that never answers
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  const quick = async (p, re) => {
    const t0 = Date.now();
    await assert.rejects(p, re);
    assert.ok(Date.now() - t0 < 1000, "should end at once");
  };

  // Cancel while the request is out: the run ends now, the request is aborted, nothing is retried.
  await quick(runGeneration({ ps: fakePs(), provider: openrouter, fetch: hang, apiKey: "k", model: "qwen/qwen-image-3", prompt: "a red door", whenCancelled: later(20) }), /Cancelled/);
  assert.equal(hang.calls.length, 1);
  assert.equal(hang.calls[0].init.signal.aborted, true, "the dropped request is aborted");

  // Cancel during the wait before a retry (Retry-After: 30 s): no second request.
  const busy = fakeFetch(() => ({ status: 503, json: { error: { message: "busy" } }, headers: { "retry-after": "30" } }));
  await quick(postJson({ fetch: busy, url: "https://x/y", headers: {}, body: {}, classify, host: "x", whenCancelled: later(20) }), (e) => e.code === "cancelled");
  assert.equal(busy.calls.length, 1);

  // Past the deadline: a plain message, one request only (it may still be billed).
  const slow = fakeFetch(() => new Promise(() => {}));
  await quick(postJson({ fetch: slow, url: "https://x/y", headers: {}, body: {}, classify, host: "openrouter.ai", timeoutMs: 30 }), (e) => e.code === "timeout" && /openrouter\.ai didn't answer within/.test(e.message));
  assert.equal(slow.calls.length, 1);
  await quick(getJson({ fetch: slow, url: "https://x/k", headers: {}, classify, host: "openrouter.ai", timeoutMs: 30 }), (e) => e.code === "timeout" && /Check your internet connection/.test(e.message));
  assert.deepEqual(TIMEOUT_MS, { POST: 300000, GET: 20000 });
});

test("sizes: Auto takes the smallest size that covers the area, at least about twice it (1K for a small one, else 2K), up to 4K (2K at OpenAI), a chosen size is used as is, and only real choices are offered", async () => {
  // What the options sheet offers: same-price sizes dropped, fixed-size models offer nothing to choose.
  assert.deepEqual(openrouter.resolutions("google/gemini-nano-banana-2.1"), ["1K", "2K", "4K"]);
  assert.deepEqual(openrouter.resolutions("google/gemini-3-pro-image"), ["2K", "4K"], "Pro bills 1K like 2K");
  assert.deepEqual(gemini.resolutions("gemini-3-pro-image"), ["2K", "4K"]);
  assert.deepEqual(openrouter.resolutions("qwen/qwen-image-3"), ["2K"], "Qwen always renders 2K");
  assert.deepEqual(openrouter.resolutions("openai/gpt-image-2.6-sunburst"), [], "OpenRouter picks GPT Image's size");
  assert.deepEqual(gemini.resolutions("gemini-3.1-flash-lite-image"), ["1K"]);
  // The pipeline turns the user's choice into the size asked for.
  const sizeFor = async (provider, model, resolution, w = 500, h = 500) => {
    let target = null;
    const spy = { ...provider, generate: async (r) => ((target = r.target), [{ bytes: tilePng(r.target), mime: "image/png" }]) };
    const ps = fakePs({ selection: { left: 1000, top: 1000, right: 1000 + w, bottom: 1000 + h } });
    await runGeneration({ ps, provider: spy, apiKey: "k", model, resolution });
    return target;
  };
  // A 500 px selection is a 550 px area: twice that is over 1K. A 240 px one is a 272 px area.
  assert.equal((await sizeFor(gemini, "gemini-nano-banana-2.1", "auto")).imageSize, "2K", "Auto asks about twice the area: 2K when 1K is less");
  assert.equal((await sizeFor(gemini, "gemini-nano-banana-2.1", "auto", 240, 240)).imageSize, "1K", "a small area gets 1K, still about twice its size");
  assert.equal((await sizeFor(openrouter, "google/gemini-nano-banana-2.1", "auto", 240, 240)).imageSize, "1K");
  assert.equal((await sizeFor(gemini, "gemini-3.1-flash-lite-image", "auto")).imageSize, "1K", "a 1K-only model keeps 1K");
  assert.equal((await sizeFor(gemini, "gemini-nano-banana-2.1", "1K")).imageSize, "1K", "1K can still be chosen");
  assert.equal((await sizeFor(gemini, "gemini-nano-banana-2.1", "auto", 650, 650)).imageSize, "2K", "Auto never enlarges the tile: an area just over 1K gets 2K");
  assert.equal((await sizeFor(gemini, "gemini-nano-banana-2.1", "auto", 2400, 2400)).imageSize, "4K", "Auto goes up to 4K for a large area");
  assert.equal((await sizeFor(openrouter, "google/gemini-3-pro-image", "auto", 2400, 2400)).imageSize, "4K");
  const os = await sizeFor(openai, "gpt-image-2", "auto");
  assert.ok(os.width * os.height > 1024 * 1024, `OpenAI's Auto also asks 2K when 1K is less than twice the area, got ${os.width}x${os.height}`);
  const ss = await sizeFor(openai, "gpt-image-2", "auto", 240, 240);
  assert.ok(ss.width * ss.height <= 1024 * 1024, `OpenAI's Auto asks 1K for a small area, got ${ss.width}x${ss.height}`);
  const oa = await sizeFor(openai, "gpt-image-2", "auto", 2400, 2400);
  assert.ok(oa.width * oa.height <= 2560 * 1440, `OpenAI's Auto stays within 2K (above is experimental), got ${oa.width}x${oa.height}`);
  assert.equal((await sizeFor(gemini, "gemini-nano-banana-2.1", "4K")).imageSize, "4K", "a chosen size is used even for a small selection");
  assert.equal((await sizeFor(gemini, "gemini-3-pro-image", "auto", 240, 240)).imageSize, "2K", "Pro never asks for 1K");
  const o = await sizeFor(openai, "gpt-image-2", "4K");
  assert.ok(o.width * o.height > 2560 * 1440, `OpenAI 4K asks for 4K pixels, got ${o.width}x${o.height}`);
});

test("scene reference: the whole photo, reduced, goes along as one more image, named in the instruction, at every provider", async () => {
  const scene = { rgb: new Uint8Array(8 * 6 * 3), width: 8, height: 6 };
  const or = fakeFetch(() => orOk(1));
  await openrouter.generate(req({ fetch: or, model: "google/gemini-nano-banana-2.1", target: openrouter.fitSize("google/gemini-nano-banana-2.1", 1024, 1024, "1K"), n: 1, scene }));
  assert.equal(or.calls[0].body.input_references.length, 3, "picture, mask, whole photo");
  assert.match(or.calls[0].body.prompt, /three images.*Image 3 is the whole photograph/);
  const g = fakeFetch(() => geminiOk(4));
  await gemini.generate(req({ fetch: g, model: "gemini-nano-banana-2.1", target: gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K"), n: 1, scene }));
  const parts = g.calls[0].body.contents[0].parts;
  assert.equal(parts.filter((p) => p.inline_data).length, 3);
  assert.match(parts[0].text, /Image 3 is the whole photograph/);
  const oa = fakeFetch(() => ({ json: { data: [{ b64_json: toBase64(tinyPng()) }] } }));
  await openai.generate(req({ fetch: oa, model: "gpt-image-2", n: 1, scene }));
  assert.equal(oa.calls[0].body.images.length, 2, "the mask applies to the first; the second is the whole photo");
  assert.match(oa.calls[0].body.prompt, /The second image is the whole photograph/);
  // Without a scene, requests stay as they were.
  const plain = fakeFetch(() => orOk(1));
  await openrouter.generate(req({ fetch: plain, model: "google/gemini-nano-banana-2.1", target: openrouter.fitSize("google/gemini-nano-banana-2.1", 1024, 1024, "1K"), n: 1 }));
  assert.equal(plain.calls[0].body.input_references.length, 2);
  assert.doesNotMatch(plain.calls[0].body.prompt, /whole photograph/);
});

test("reference images follow the picture, mask and whole photo, named ref N in one sentence; each model takes what it has room for", async () => {
  const scene = { rgb: new Uint8Array(8 * 6 * 3), width: 8, height: 6 };
  const ref = (number) => ({ number, rgb: new Uint8Array(5 * 4 * 3).fill(number), width: 5, height: 4 });
  const nb = "google/gemini-nano-banana-2.1";
  const or = fakeFetch(() => orOk(1));
  await openrouter.generate(req({ fetch: or, model: nb, target: openrouter.fitSize(nb, 1024, 1024, "1K"), n: 1, scene, refs: [ref(2), ref(3)] }));
  assert.equal(or.calls[0].body.input_references.length, 5, "picture, mask, whole photo, ref 2, ref 3");
  assert.match(or.calls[0].body.prompt, /You are given five images;.*Image 3 is the whole photograph.*Images 4 and 5 are reference images supplied by the user, called ref 2 and ref 3 in the request\. Edit the area/);
  // Qwen Image 3 takes 3 images: with a reference, the whole photo makes room for it.
  const qw = fakeFetch(() => orOk(1));
  await openrouter.generate(req({ fetch: qw, model: "qwen/qwen-image-3", target: openrouter.fitSize("qwen/qwen-image-3", 1024, 1024, "2K"), n: 1, scene, refs: [ref(1), ref(2)] }));
  assert.equal(qw.calls[0].body.input_references.length, 3);
  assert.match(qw.calls[0].body.prompt, /three images.*Image 3 is a reference image supplied by the user, called ref 1 or "the reference" in the request/);
  assert.doesNotMatch(qw.calls[0].body.prompt, /whole photograph/);
  assert.deepEqual(["google/gemini-nano-banana-2.1", "qwen/qwen-image-3", "qwen/qwen-image-2.1-pro", "openai/gpt-image-2.6-sunburst"].map(openrouter.maxReferences), [8, 1, 2, 8]);
  const g = fakeFetch(() => geminiOk(4));
  await gemini.generate(req({ fetch: g, model: "gemini-nano-banana-2.1", target: gemini.fitSize("gemini-nano-banana-2.1", 1024, 1024, "1K"), n: 1, scene, refs: [ref(1)] }));
  const parts = g.calls[0].body.contents[0].parts;
  assert.equal(parts.filter((p) => p.inline_data).length, 4);
  assert.match(parts[0].text, /Image 4 is a reference image supplied by the user, called ref 1/);
  const oa = fakeFetch(() => ({ json: { data: [{ b64_json: toBase64(tinyPng()) }] } }));
  await openai.generate(req({ fetch: oa, model: "gpt-image-2", n: 1, refs: [ref(1), ref(4), ref(5)] }));
  assert.equal(oa.calls[0].body.images.length, 4);
  assert.match(oa.calls[0].body.prompt, /The second, third and fourth images are reference images supplied by the user, called ref 1, ref 4 and ref 5 in the request/);
  // An empty prompt with references uses them, without saying how; without, it removes what is there.
  assert.equal(taskFor("", 2), "Edit the area to change using the reference images. Match the surrounding lighting, perspective, colour, grain and focus.");
  assert.match(taskFor("", 0), /^Fill the area to change/);
});

test("pipeline: the document's references are read, lowest numbers first, as many as the model takes", async () => {
  const ps = fakePs();
  ps.listReferences = async () => [1, 3, 4].map((number) => ({ id: 10 + number, number }));
  ps.readReference = async (doc, id) => (ps.log.push(["readReference", id]), { rgb: new Uint8Array(12), width: 2, height: 2 });
  const provider = { ...fakeProvider(1), maxReferences: () => 2 };
  await runGeneration({ ps, provider, apiKey: "k", model: "m" });
  assert.deepEqual(provider.seen.refs.map((r) => r.number), [1, 3]);
  assert.deepEqual(ps.log.filter((l) => l[0] === "readReference").map((l) => l[1]), [11, 13]);
  assert.match(provider.seen.task, /using the reference images/);
  const none = { ...fakeProvider(1) };
  await runGeneration({ ps, provider: none, apiKey: "k", model: "m" });
  assert.deepEqual(none.seen.refs, [], "none for a model that takes none");
});

test("pipeline: the scene goes along only when asked and when the area is a small part of the photo; a reply of the wrong shape is never pasted", async () => {
  const provider = fakeProvider(1);
  await runGeneration({ ps: fakePs(), provider, apiKey: "k", model: "m", sceneRef: true });
  const sc = provider.seen.scene;
  assert.ok(sc && Math.max(sc.width, sc.height) <= 1024 && sc.rgb.length === sc.width * sc.height * 3, "whole photo, 1024 px at most, RGB");
  await runGeneration({ ps: fakePs(), provider, apiKey: "k", model: "m" });
  assert.equal(provider.seen.scene, null, "off unless asked");
  await runGeneration({ ps: fakePs({ selection: { left: 300, top: 300, right: 3700, bottom: 2700 } }), provider, apiKey: "k", model: "m", sceneRef: true });
  assert.equal(provider.seen.scene, null, "not when the area already covers most of the photo");
  // A 4:1 reply for a near-square area is not the area: dropped, or the run fails with nothing changed.
  const mixed = { ...fakeProvider(2), async generate(r) { return [{ bytes: tinyPng(64, 16), mime: "image/png" }, { bytes: tilePng(r.target), mime: "image/png" }]; } };
  assert.equal((await runGeneration({ ps: fakePs(), provider: mixed, apiKey: "k", model: "m", n: 2 })).results.length, 1);
  const wrong = { ...fakeProvider(1), async generate() { return [{ bytes: tinyPng(64, 16), mime: "image/png" }]; } };
  const ps = fakePs();
  await assert.rejects(runGeneration({ ps, provider: wrong, apiKey: "k", model: "m" }), /wrong shape/);
  assert.ok(!ps.log.some((l) => l[0] === "commit"), "nothing pasted");
  // Bytes that aren't an image Fulla can read (an error page, a truncated reply) are never pasted either.
  const junk = { ...fakeProvider(1), async generate() { return [{ bytes: Uint8Array.from([60, 104, 116, 109, 108, 62, 1, 2, 3]), mime: "image/png" }]; } };
  const ps2 = fakePs();
  await assert.rejects(runGeneration({ ps: ps2, provider: junk, apiKey: "k", model: "m" }), /isn't an image Fulla can read/);
  assert.ok(!ps2.log.some((l) => l[0] === "commit"), "nothing pasted");
});
