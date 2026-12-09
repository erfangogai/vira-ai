const test = require("node:test");
const assert = require("node:assert/strict");

const { filterItems } = require("../plugin/src/menu");

test("menu search keeps items matching every word, in label or group, any case, order kept", () => {
  const items = [
    { group: "OpenRouter", label: "Nano Banana 2.1" },
    { group: "OpenRouter", label: "Qwen Image 3" },
    { group: "Google", label: "Nano Banana Pro" },
  ];
  const labels = (q) => filterItems(items, q).map((it) => it.label);
  assert.deepEqual(labels(""), ["Nano Banana 2.1", "Qwen Image 3", "Nano Banana Pro"]);
  assert.deepEqual(labels("  BANANA "), ["Nano Banana 2.1", "Nano Banana Pro"]);
  assert.deepEqual(labels("banana openrouter"), ["Nano Banana 2.1"]);
  assert.deepEqual(labels("openrouter"), ["Nano Banana 2.1", "Qwen Image 3"], "a provider name keeps its whole group");
  assert.deepEqual(labels("flux"), []);
});

test("model menu exposes only the configured custom provider and its user model IDs", () => {
  const { modelMenuItems } = require("../plugin/src/menu");
  const { PROVIDERS, configureProvider } = require("../plugin/src/providers/index");
  configureProvider({ name: "My gateway", baseUrl: "http://localhost:20128", models: ["server/model-a", "server/model-b"] });
  assert.deepEqual(PROVIDERS.map(p => p.id), ["custom"]);
  const items = modelMenuItems(PROVIDERS, { custom: true }, { provider: "custom", model: "server/model-b" });
  assert.deepEqual(items.map(it => [it.group, it.modelId, it.checked]), [["My gateway", "server/model-a", false], ["My gateway", "server/model-b", true]]);
  assert.deepEqual(modelMenuItems(PROVIDERS, {}, { provider: "custom", model: "server/model-a" }), []);
  configureProvider({});
});

test("the panel menu links the docs, a bug report and a model request; each issue template exists", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { helpMenu } = require("../plugin/src/help");
  const items = helpMenu("0.1.0");
  assert.deepEqual(items.map((it) => it.label), ["Documentation", "Report a bug", "Request a model or provider", "About Vira Ai 0.1.0"]);
  for (const it of items) assert.match(it.url, /^https:\/\/github\.com\/toorop\/fulla/);
  for (const it of items) {
    const t = /template=([\w.-]+)/.exec(it.url);
    if (t) assert.ok(fs.existsSync(path.join(__dirname, "..", ".github", "ISSUE_TEMPLATE", t[1])), `${t[1]} missing`);
  }
});
