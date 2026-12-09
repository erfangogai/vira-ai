const test = require("node:test");
const assert = require("node:assert/strict");
const { createProvider, normalizeConfig, normalizeBaseUrl, parsePayload } = require("../plugin/src/providers/custom");
const { encodePng, imageSize } = require("../plugin/src/png");
const { toBase64, fromBase64 } = require("../plugin/src/bytes");
const { createStageTimer } = require("../plugin/src/timing");

const png = encodePng(new Uint8Array(4 * 3).fill(120), 2, 2, 3);
const payload = { data: [{ b64_json: toBase64(png) }] };
const response = (json, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
const config = { name: "Local 9Router", baseUrl: "http://localhost:20128", models: ["my/edit-model"] };
const request = (fetch, extra = {}) => ({ fetch, apiKey: "", model: "my/edit-model", image: { rgb: new Uint8Array(12).fill(77), width: 2, height: 2 },
  mask: Uint8Array.of(0, 255, 255, 0), task: "Replace the selected area", target: { width: 1024, height: 1024 }, n: 1, ...extra });

test("custom URLs accept root, v1 and pasted endpoints; reject embedded secrets and malformed addresses", () => {
  for (const suffix of ["", "/", "/v1", "/v1/", "/v1/images/generations", "/v1/models/image"]) {
    assert.equal(normalizeBaseUrl(`http://localhost:20128${suffix}`), "http://localhost:20128/v1");
  }
  for (const url of ["file:///secret", "https://user:pass@api.test", "https://api.test?key=secret", "https://api.test/#token", "https://a b"]) {
    assert.throws(() => normalizeBaseUrl(url), /base URL/);
  }
  assert.throws(() => normalizeConfig({}, { validate: true }), /base URL and at least one/);
  assert.deepEqual(normalizeConfig({ ...config, models: "a\nb,a\n c " }).models, ["a", "b", "c"]);
});

test("9Router discovery calls only the image-model route and authentication is optional", async () => {
  const provider = createProvider(config);
  for (const apiKey of ["", "test-secret"]) {
    const ids = await provider.listModels({ apiKey, fetch: async (url, init) => {
      assert.equal(url, "http://localhost:20128/v1/models/image");
      assert.equal(init.method, "GET");
      assert.deepEqual(init.headers, apiKey ? { Authorization: "Bearer test-secret" } : {});
      assert.equal(init.redirect, "error");
      return response({ data: [{ id: "image/a" }, { id: "image/b" }] });
    } });
    assert.deepEqual(ids, ["image/a", "image/b"]);
  }
});

test("9Router edits preserve the source and separate mask, context and numbered references", async () => {
  const provider = createProvider(config);
  const image = { rgb: new Uint8Array(12), width: 2, height: 2 };
  const out = await provider.generate(request(async (url, init) => {
    assert.equal(url, "http://localhost:20128/v1/images/generations");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "my/edit-model");
    assert.equal(body.size, undefined, "Auto allows 9Router to choose native output controls");
    assert.equal(body.n, 1);
    assert.equal(body.images.length, 4);
    assert.equal("image" in body, false);
    assert.equal("mask" in body, false);
    const encoded = JSON.stringify(body);
    for (const input of new Set(body.images)) assert.equal(encoded.split(input).length - 1, body.images.filter((value) => value === input).length, "no repeated aliases outside the images array");
    assert.match(body.prompt, /7/);
    assert.match(body.prompt, /Replace the selected area/);
    assert.match(body.prompt, /For object removal,.*visible texture, folds, and edges.*Preserve neighboring objects/);
    const source = imageSize(fromBase64(body.images[0].split(",")[1]));
    const mask = imageSize(fromBase64(body.images[1].split(",")[1]));
    assert.deepEqual(source, { width: 2, height: 2, type: "png" }, "no montage or changed source proportions");
    assert.equal(mask.width, 2);
    return response(payload);
  }, { scene: image, refs: [{ ...image, number: 7 }] }));
  assert.equal(out[0].mime, "image/png");
  assert.deepEqual(out[0].bytes, png);
});

test("OpenAI JSON edits use the configured endpoint and an alpha mask instead of the 9Router route", async () => {
  const provider = createProvider({ ...config, protocol: "openai-json", size: "1536x1024" });
  assert.deepEqual(provider.fitSize("x", 400, 600), { width: 1536, height: 1024 });
  await provider.generate(request(async (url, init) => {
    assert.equal(url, "http://localhost:20128/v1/images/edits");
    const body = JSON.parse(init.body);
    assert.equal(body.size, "1536x1024");
    assert.doesNotMatch(body.prompt, /For object removal/);
    assert.match(body.images[0].image_url, /^data:image\/png;base64,/);
    const alpha = fromBase64(body.mask.image_url.split(",")[1]);
    assert.equal(alpha[25], 6, "PNG uses RGBA for the alpha mask");
    assert.equal(init.headers.Authorization, "Bearer test-key");
    return response(payload);
  }, { apiKey: "test-key" }));
});

test("9Router forwards selectable quality and size for GPT Image while preserving Auto and legacy size behavior", async () => {
  const model = "cx/gpt-image-2.6-flare";
  const provider = createProvider({ ...config, models: [model, ...config.models], size: "1792x1024" });
  assert.deepEqual(provider.qualityLevels(model), ["auto", "low", "medium", "high"]);
  assert.deepEqual(provider.outputSizes(model), ["auto", "1024x1024", "1536x1024", "1024x1536"]);
  assert.deepEqual(provider.qualityLevels("my/edit-model"), ["auto"]);
  const cases = [
    { model, quality: "auto", outputSize: "auto", expectedQuality: "auto" },
    { model, quality: "high", outputSize: "1536x1024", expectedQuality: "high", expectedSize: "1536x1024" },
    { model: "my/edit-model", quality: "high", outputSize: "1536x1024" },
    { model: "my/edit-model", expectedSize: "1792x1024" },
  ];
  for (const { expectedQuality, expectedSize, ...options } of cases) {
    await provider.generate(request(async (_, init) => {
      const { quality, size, n } = JSON.parse(init.body);
      assert.equal(quality, expectedQuality);
      assert.equal(size, expectedSize);
      assert.equal(n, 1);
      return response(payload);
    }, options));
    const [width, height] = (expectedSize || "1024x1024").split("x").map(Number);
    assert.deepEqual(provider.fitSize(options.model, 100, 100, "1K", options), { width, height });
  }
});

test("9Router final SSE images are decoded; streamed errors and unfinished partial images are rejected", async () => {
  const text = `event: progress\r\ndata: {"stage":"running"}\r\n\r\nevent: done\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
  assert.deepEqual(parsePayload(text), payload);
  const out = await createProvider(config).generate(request(async () => ({ ...response({}), text: async () => text })));
  assert.equal(out.length, 1);
  assert.throws(() => parsePayload('event: error\ndata: {"message":"model refused"}\n\n'), /model refused/);
  assert.throws(() => parsePayload('event: partial_image\ndata: {"b64_json":"partial"}\n\n'), /no completed image/);
});

test("9Router caps legacy counts at two parallel requests with n: 1 and keeps request order", async () => {
  let clock = 0;
  const timer = createStageTimer(() => clock);
  const pending = [];
  const wait = () => new Promise(resolve => setImmediate(resolve));
  const images = [45, 80, 120].map(value => encodePng(new Uint8Array(12).fill(value), 2, 2, 3));
  const generate = createProvider(config).generate(request(async (_, init) => {
    assert.equal(JSON.parse(init.body).n, 1);
    const index = pending.length;
    return new Promise(resolve => pending.push(() => resolve(response({ data: [{ b64_json: toBase64(images[index]) }] }))));
  }, { n: 3, onStage: (id, label, lane) => timer.start(id, label, lane), onStageEnd: timer.end }));
  await wait();
  assert.equal(pending.length, 2);
  clock = 300;
  assert.deepEqual(timer.snapshot().filter(row => row.running).map(row => row.id), ["request-1", "request-2"]);
  pending[1]();
  await wait();
  assert.equal(pending.length, 2);
  await wait();
  clock = 1000;
  pending[0]();
  const results = await generate;
  timer.finish();
  assert.deepEqual(results.map(result => result.bytes), images.slice(0, 2));
  const rows = timer.snapshot();
  assert.deepEqual(rows.filter(row => row.id.startsWith("request")).map(row => row.ms), [1000, 300]);
  assert.equal(Math.max(...rows.map(row => row.started + row.ms)) - rows[0].started, 1000);
  assert.equal(rows.filter(row => row.id.startsWith("response")).length, 2);
});

test("a parallel 502 keeps an in-flight success and leaves additional work unsent", async () => {
  let release, calls = 0;
  const errors = [];
  const task = createProvider(config).generate(request(async () => {
    calls++;
    if (calls === 1) return new Promise(resolve => { release = () => resolve(response(payload)); });
    return response({ error: "Gateway busy" }, 502);
  }, { n: 4, onVariationError: error => errors.push(error.status) }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.deepEqual(errors, [502]);
  release();
  assert.equal((await task).length, 1);
  assert.equal(calls, 2);
});

test("image download uses no provider credential, determines MIME from bytes and rejects non-image content", async () => {
  const provider = createProvider(config);
  const out = await provider.generate(request(async (url, init) => {
    if (url.includes("/images/generations")) return response({ data: [{ url: "https://cdn.test/result" }] });
    assert.equal(url, "https://cdn.test/result");
    assert.equal(init.headers, undefined);
    return { ok: true, arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) };
  }, { apiKey: "private-key" }));
  assert.equal(out[0].mime, "image/png");
  await assert.rejects(provider.generate(request(async () => response({ data: [{ b64_json: "aGVsbG8=" }] }))), /invalid image data/);
});

test("variations stop before another request on Cancel and HTTP failures are never automatically repeated", async () => {
  let calls = 0;
  await assert.rejects(createProvider(config).generate(request(async () => { calls++; return response(payload); }, { n: 3, cancelled: () => calls > 0 })), /Cancelled/);
  assert.equal(calls, 2, "Cancel stops the third variation; two had already started");
  calls = 0;
  await assert.rejects(createProvider(config).generate(request(async () => { calls++; return response({ error: { message: "bad key" } }, 401); })), /rejected access/);
  assert.equal(calls, 1);
  await assert.rejects(createProvider(config).generate(request(async () => response({ data: [] }))), /no image/);
});

test("saved legacy preferences migrate to the custom provider without reusing a legacy key", () => {
  const before = global.localStorage;
  let saved;
  global.localStorage = { getItem: () => JSON.stringify({ provider: "openrouter", models: { openrouter: "legacy" }, n: 2 }), setItem: (key, value) => { saved = value; } };
  try {
    const settings = require("../plugin/src/settings");
    const prefs = settings.loadPrefs();
    assert.equal(prefs.provider, "custom");
    assert.deepEqual(prefs.models, { custom: "" });
    assert.equal(prefs.n, 2);
    settings.savePrefs(prefs);
    assert.equal(JSON.parse(saved).custom.baseUrl, "");
    assert.doesNotMatch(saved, /legacy|apiKey/);
  } finally { global.localStorage = before; }
});
