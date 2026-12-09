// The panel's markup (plugin/index.html): what main.js expects before it has run anything.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "plugin", "index.html"), "utf8");

test("Generate and Options have separate controls and the result action says Done", () => {
  const options = html.match(/<section id="page-options"[^>]*>([\s\S]*?)<\/section>/)[1];
  assert.match(options, /id="modelChip"/);
  assert.match(options, /id="generationOptions"/);
  assert.match(options, /<sp-textarea id="systemPrompt" dir="rtl"/);
  assert.match(html, /<div id="tab-generate" class="panel-tab" role="tab"[^>]*>Generate<\/div>/);
  assert.match(html, /<div id="tab-options" class="panel-tab" role="tab"[^>]*>Options<\/div>/);
  assert.match(html, /id="runDone"[^>]*>Done<\/sp-button>/);
  assert.doesNotMatch(html, /id="(?:optionsChip|panelMenu|panelMenuItems)"/);
});

test("the prompt is right-to-left, the idle guide is absent and the panel uses its standard size", () => {
  const styles = fs.readFileSync(path.join(__dirname, "..", "plugin", "styles.css"), "utf8");
  const panel = require("../plugin/manifest.json").entrypoints.find(entry => entry.type === "panel");
  assert.match(html, /<sp-textarea id="prompt" dir="rtl"/);
  assert.match(styles, /#prompt,\s*#systemPrompt\s*\{[^}]*text-align:\s*right/);
  assert.doesNotMatch(html, /id="idleHint"/);
  for (const key of ["minimumSize", "maximumSize", "preferredDockedSize", "preferredFloatingSize"]) {
    assert.deepEqual(panel[key], { width: 320, height: 415 });
  }
});

// A message shown before any run (e.g. "OpenRouter is connected" after the first connect) opens
// the run card; the parts that belong to a run must not show with it (seen 2026-11-12: a frozen
// progress bar and "You can keep working.").
test("the parts of the run card that belong to a run start hidden", () => {
  for (const id of ["runProgress", "resultActions", "results", "details"]) {
    const tag = new RegExp(`<[a-z]+ id="${id}"[^>]*>`).exec(html);
    assert.ok(tag, `#${id} missing from index.html`);
    assert.match(tag[0], /\shidden[\s>]/, `#${id} must start hidden`);
  }
});
