const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createProvider } = require("../plugin/src/providers/custom");

async function panel(fetch = async () => { throw new Error("Unexpected network request"); }, pipeline = null, host = {}) {
  class Element {
    constructor() { this.attrs = {}; this.value = ""; this.textContent = ""; this.style = {}; this.events = {}; this.hidden = false; this.children = []; }
    setAttribute(k, v) { this.attrs[k] = v; }
    getAttribute(k) { return this.attrs[k] || null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(k, fn) { this.events[k] = fn; }
    querySelector() { return new Element(); }
    appendChild(child) { this.children.push(child); }
    set innerHTML(_) { this.children = []; }
  }
  const html = fs.readFileSync(path.join(__dirname, "../plugin/index.html"), "utf8");
  const nodes = {};
  for (const tag of html.matchAll(/<[^>]+\sid="([^"]+)"[^>]*>/g)) {
    nodes[tag[1]] = new Element();
    nodes[tag[1]].hidden = /\shidden(?:\s|>)/.test(tag[0]);
  }
  const keys = new Map();
  let saved;
  let nativeMenu;
  const settings = { loadPrefs: () => ({ provider: "custom", models: { custom: "" }, custom: { name: "Custom provider", baseUrl: "", protocol: "9router", models: [], size: "auto" }, quality: "auto", resolution: "auto", n: 1, systemPrompt: "Keep the original grain." }),
    savePrefs: p => { saved = JSON.parse(JSON.stringify(p)); }, getKey: async id => keys.get(id) || "", setKey: async (id, value) => { keys.set(id, value); } };
  const providers = { PROVIDERS: [createProvider({})], getProvider: () => providers.PROVIDERS[0], configureProvider: c => { providers.PROVIDERS[0] = createProvider(c); } };
  const localRequire = name => name === "./src/pipeline" && pipeline ? pipeline : name === "./src/settings" ? settings : name === "./src/photoshop" ? { getDocument: async () => null, ...host }
    : name === "./src/providers/index" ? providers : name === "uxp" ? { versions: { plugin: require("../package.json").version },
      shell: { openExternal: host.openExternal }, entrypoints: { setup(entries) { nativeMenu = entries.panels.fullaPanel; } } }
      : name === "photoshop" ? { app: { showAlert: host.showAlert } }
      : name === "./src/selftest" ? { watch() {} } : require(path.join(__dirname, "../plugin", name));
  const context = { require: localRequire, document: { getElementById: id => nodes[id] || null, addEventListener() {}, createElement: () => new Element() },
    console: { error() {} }, fetch, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {} };
  let now = 0;
  let timerId = 0;
  const intervals = new Map();
  context.Date = { now: () => now };
  context.setInterval = fn => { intervals.set(++timerId, fn); return timerId; };
  context.clearInterval = id => intervals.delete(id);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../plugin/main.js"), "utf8"), context);
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, keys, nativeMenu, saved: () => saved, click: id => nodes[id].events.click(), change: id => nodes[id].events.change(),
    advance(ms) { now += ms; for (const tick of intervals.values()) tick(); },
  };
}

test("the custom form starts without legacy controls, validates and saves; a changed address cannot inherit the saved key", async () => {
  const p = await panel();
  assert.equal(p.nodes["page-generate"].hidden, false);
  assert.equal(p.nodes["page-providers"].hidden, true);
  assert.equal(p.nodes["tab-providers"], undefined);
  assert.equal(p.nodes.panelMenu, undefined);
  assert.ok(p.nativeMenu.menuItems.some(item => item.id === "update"));
  assert.ok(p.nativeMenu.menuItems.some(item => item.id === "provider-settings" && item.label === "Provider settings"));
  p.click("tab-options");
  assert.equal(p.nodes["page-options"].hidden, false);
  assert.equal(p.nodes.systemPrompt.value, "Keep the original grain.");
  p.nodes.systemPrompt.value = "Keep the original depth of field.";
  p.nodes.systemPrompt.events.input();
  assert.equal(p.saved().systemPrompt, "Keep the original depth of field.");
  p.nativeMenu.invokeMenu("provider-settings");
  assert.equal(p.nodes["page-providers"].hidden, false);
  assert.equal(p.nodes["page-generate"].hidden, true);
  assert.equal(p.nodes.connectOpenRouter, undefined);
  assert.equal(p.nodes.providerList, undefined);
  await p.click("saveCustom");
  assert.match(p.nodes.providerStatus.textContent, /base URL and at least one/);
  assert.equal(p.saved().custom.baseUrl, "");
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "custom/image-a\ncustom/image-b";
  p.nodes.customKey.value = "secret-one";
  await p.click("saveCustom");
  assert.equal(p.saved().custom.baseUrl, "http://localhost:20128/v1");
  assert.equal(p.saved().models.custom, "custom/image-a");
  assert.equal(p.keys.get("custom"), "secret-one");
  assert.equal(p.nodes.customKey.value, "");
  assert.equal(p.nodes.noProvider.hidden, true);
  assert.doesNotMatch(JSON.stringify(p.saved()), /secret-one/);
  await p.click("saveCustom");
  assert.equal(p.keys.get("custom"), "secret-one", "blank retains the key at the same address");
  p.nodes.customUrl.value = "https://another-gateway.test/v1";
  await p.click("saveCustom");
  assert.equal(p.keys.get("custom"), "", "new server gets no credential from the old one");
  p.click("closeProvider");
  assert.equal(p.nodes["page-options"].hidden, false);
  p.click("tab-generate");
  assert.equal(p.nodes["page-generate"].hidden, false);
  assert.equal(p.nodes["page-options"].hidden, true);
});

test("the native update command shows Photoshop alerts without switching tabs", async () => {
  const calls = [];
  const alerts = [];
  const opened = [];
  let release = { status: 200, ok: true, json: async () => ({ tag_name: `v${require("../package.json").version}` }) };
  const p = await panel(async (url, init) => {
    calls.push({ url, init });
    return release;
  }, null, { showAlert: async message => alerts.push(message), openExternal: async url => { opened.push(url); } });
  await p.nativeMenu.invokeMenu("update");
  assert.equal(alerts[0], "Vira Ai is up to date.");
  assert.equal(calls[0].url, "https://api.github.com/repos/erfangogai/vira-ai/releases/latest");
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.deepEqual(opened, []);
  release = { status: 200, ok: true, json: async () => ({ tag_name: "v99.0.0" }) };
  await p.nativeMenu.invokeMenu("update");
  assert.match(alerts[1], /v99.0.0 is available/);
  assert.deepEqual(opened, ["https://github.com/erfangogai/vira-ai/releases/tag/v99.0.0"]);
  release = { status: 404 };
  await p.nativeMenu.invokeMenu("update");
  assert.match(alerts[2], /No public release/);
  assert.equal(p.nodes["page-generate"].hidden, false);
  assert.equal(p.nodes["page-options"].hidden, true);
});

test("Options saves the variation count, quality and size used by Generate", async () => {
  const { UserError } = require("../plugin/src/pipeline");
  let sent;
  const p = await panel(undefined, { UserError, runGeneration: async options => {
    sent = { n: options.n, quality: options.quality, size: options.outputSize };
    throw new UserError("Test complete");
  } });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "cx/gpt-image-2.6-flare";
  await p.click("saveCustom");
  p.click("tab-options");
  const choose = (id, value) => {
    const row = p.nodes.generationOptions.children.find(child => child.getAttribute("id") === id);
    row.children[1].children.find(button => button.getAttribute("data-value") === value).events.click();
  };
  choose("optVariations", "2");
  choose("optQuality", "high");
  choose("optSize", "1536x1024");
  assert.equal(p.saved().n, 2);
  p.click("tab-generate");
  await p.click("generate");
  assert.deepEqual(sent, { n: 2, quality: "high", size: "1536x1024" });
});

test("the single prompt stays empty after clearing and sends a removal instruction verbatim", async () => {
  const { UserError } = require("../plugin/src/pipeline");
  const calls = [];
  const p = await panel(undefined, { UserError, runGeneration: async options => {
    calls.push(options.prompt);
    throw new UserError("Test complete");
  } });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "custom/image";
  await p.click("saveCustom");
  assert.equal(p.nodes.generate.textContent, "Generate");
  assert.equal(p.nodes["mode-remove"], undefined);
  assert.equal(p.nodes.promptLabel.textContent, "");
  assert.equal(p.nodes.prompt.getAttribute("placeholder"), null);
  assert.equal(p.nodes.prompt.value, "");
  p.nodes.prompt.value = "Remove the plaid shoes";
  await p.click("generate");
  p.nodes.prompt.value = "";
  await p.click("generate");
  assert.deepEqual(calls, ["Remove the plaid shoes", ""]);
});

test("Retry reuses the saved prompt and selection and Discard deletes only the current result", async () => {
  const { UserError } = require("../plugin/src/pipeline");
  const snapshot = { doc: { id: 1 }, job: { selection: { data: new Uint8Array([0, 128, 255]) } } };
  const original = { docId: 1, layerId: 10 };
  const replaced = { docId: 1, layerId: 11 };
  const calls = [];
  const discarded = [];
  const p = await panel(undefined, { UserError, runGeneration: async options => {
    calls.push(options);
    if (calls.length === 2) throw new UserError("Try again");
    return { retry: snapshot, placed: calls.length === 1 ? original : replaced, target: { width: 10, height: 10 }, results: [{}] };
  } }, { discardResult: async placed => discarded.push(placed) });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "custom/image";
  await p.click("saveCustom");
  p.nodes.prompt.value = "Remove the plaid shoes";
  p.nodes.systemPrompt.value = "Retain the surrounding blur.";
  p.nodes.systemPrompt.events.input();
  await p.click("generate");
  assert.equal(p.nodes.resultActions.hidden, false);
  p.nodes.prompt.value = "Unrelated draft";
  p.nodes.systemPrompt.value = "Use muted colors.";
  p.change("systemPrompt");
  assert.equal(p.saved().systemPrompt, "Use muted colors.");
  await p.click("runRetry");
  assert.equal(p.nodes.resultActions.hidden, false);
  assert.match(p.nodes.status.textContent, /Try again/);
  await p.click("runRetry");
  for (const call of calls.slice(1)) {
    assert.equal(call.prompt, calls[0].prompt);
    assert.equal(call.systemPrompt, "Retain the surrounding blur.");
    assert.equal(call.retry, snapshot);
    assert.equal(call.replace, original);
  }
  await p.click("runDiscard");
  assert.deepEqual(discarded, [replaced]);
  assert.equal(p.nodes.runCard.hidden, true);
  assert.equal(p.nodes.prompt.value, "Unrelated draft");
});

test("Load models uses the form's address and typed key without saving or starting a generation", async () => {
  const calls = [];
  const p = await panel(async (url, init) => {
    calls.push([url, init]);
    return { ok: true, status: 200, headers: {}, text: async () => JSON.stringify({ data: [{ id: "gateway/image-model" }] }) };
  });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customKey.value = "temporary-key";
  await p.click("testCustom");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "http://localhost:20128/v1/models/image");
  assert.equal(calls[0][1].headers.Authorization, "Bearer temporary-key");
  assert.equal(p.nodes.customModels.value, "gateway/image-model");
  assert.equal(p.saved(), undefined);
  assert.equal(p.keys.get("custom"), undefined);
  assert.match(p.nodes.providerStatus.textContent, /then click Save/);
});

test("the loading indicator stops on error", async () => {
  const { UserError } = require("../plugin/src/pipeline");
  const p = await panel(undefined, { UserError, runGeneration: async () => {
    throw new UserError("Provider failed");
  } });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "custom/image";
  await p.click("saveCustom");
  await p.click("generate");
  assert.equal(p.nodes.runProgress.hidden, true);
  assert.match(p.nodes.status.textContent, /Provider failed/);
});

test("Generate displays an activity bar and elapsed seconds during a run", async () => {
  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const active = new Promise(resolve => { started = resolve; });
  const p = await panel(undefined, { runGeneration: async () => {
    started();
    await pending;
    return { target: { width: 10, height: 10 }, results: [{}], placed: {} };
  } });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "custom/image";
  await p.click("saveCustom");
  const finished = p.click("generate");
  await active;
  assert.equal(p.nodes.runProgress.hidden, false);
  assert.equal(p.nodes.runTime.textContent, "0 s");
  const bar = p.nodes.runBarFill.style.marginLeft;
  p.advance(1125);
  assert.equal(p.nodes.runTime.textContent, "1 s");
  assert.notEqual(p.nodes.runBarFill.style.marginLeft, bar);
  assert.equal(p.nodes.timingBox, undefined);
  release();
  await finished;
  assert.equal(p.nodes.runProgress.hidden, true);
  assert.equal(p.nodes.resultActions.hidden, false);
  p.advance(5000);
  assert.equal(p.nodes.runTime.textContent, "1 s");
  assert.equal(p.nodes.status.textContent, "");
  assert.equal(p.nodes.thumbs.children.length, 0);
});

test("a 9Router generation 502 locks Generate for 30 seconds; other errors and protocols do not", async () => {
  const { ProviderError } = require("../plugin/src/providers/http");
  const { UserError } = require("../plugin/src/pipeline");
  for (const [protocol, status, locks] of [["9router", 502, true], ["9router", 503, false], ["openai-json", 502, false]]) {
    let runs = 0;
    const p = await panel(undefined, { UserError, runGeneration: async () => {
      runs++;
      throw new ProviderError("Gateway error", { status });
    } });
    p.nodes.customUrl.value = "http://localhost:20128";
    p.nodes.customModels.value = "custom/image";
    p.nodes.customProtocol.value = protocol;
    await p.click("saveCustom");
    await p.click("generate");
    const button = p.nodes.generate;
    assert.equal(button.textContent, locks ? "Generate (30s)" : "Generate");
    assert.equal(Object.hasOwn(button.attrs, "disabled"), locks);
    if (locks) {
      p.advance(15_000);
      assert.equal(button.textContent, "Generate (15s)");
      p.advance(14_999);
      assert.equal(button.textContent, "Generate (1s)");
      await p.click("generate");
      assert.equal(runs, 1);
      p.advance(1);
      assert.equal(button.textContent, "Generate");
      assert.equal(Object.hasOwn(button.attrs, "disabled"), false);
      assert.equal(runs, 1, "expiration does not retry automatically");
    }
    await p.click("generate");
    assert.equal(runs, 2);
  }
});

test("the 502 cooldown remains active after the other variation succeeds", async () => {
  const { ProviderError } = require("../plugin/src/providers/http");
  const p = await panel(undefined, { runGeneration: async options => {
    options.onVariationError(new ProviderError("Gateway error", { status: 502 }));
    return { target: { width: 10, height: 10 }, results: [{}], placed: {} };
  } });
  p.nodes.customUrl.value = "http://localhost:20128";
  p.nodes.customModels.value = "custom/image";
  await p.click("saveCustom");
  await p.click("generate");
  assert.equal(p.nodes.resultActions.hidden, false);
  assert.equal(p.nodes.generate.textContent, "Generate (30s)");
  p.advance(30_000);
  assert.equal(p.nodes.generate.textContent, "Generate");
});
