const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeRemoval, removalMask } = require("../plugin/src/removal-blend");

test("removal alignment uses unchanged details and stays conservative when they are unavailable", () => {
  const width = 128, height = 120;
  const original = new Uint8Array(width * height * 3);
  const data = new Uint8Array(original.length);
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      original.fill((x * 29 + y * 71 + x * y) % 147, i * 3, i * 3 + 3);
      if (x >= 35 && x < 90 && y >= 35 && y < 85) mask[i] = 255;
    }
  }
  for (let y = 1; y < height; y++) {
    for (let x = 0; x < width - 1; x++) {
      const from = ((y - 1) * width + x + 1) * 3;
      data.set(original.subarray(from, from + 3), (y * width + x) * 3);
    }
  }
  const tile = { data, width, height, components: 3 };
  const result = analyzeRemoval(original, tile, mask, width, height);
  assert.deepEqual([result.dx, result.dy], [-1, 1]);
  assert.deepEqual(result.wide, { left: false, top: false, right: false, bottom: false });
  assert.equal(analyzeRemoval(new Uint8Array(original.length), tile, mask, width, height), null);
});

test("removal preserves the selected area and expands only farther on the measured sides", () => {
  const width = 120, height = 120;
  const selection = new Uint8Array(width * height);
  for (let y = 25; y < 95; y++) selection.fill(255, y * width + 25, y * width + 95);
  const data = removalMask(selection, width, height, { left: true, top: false, right: false, bottom: false }, 1);
  assert.ok(selection.every((value, i) => value === 0 || data[i] === 255));
  assert.ok(data[60 * width + 22] > data[60 * width + 97]);
  assert.equal(data[60 * width + 99], 0);
  assert.equal(data[21 * width + 60], 0);
  assert.equal(data[0], 0);
});

test("matching detail reduces the outer removal feather without weakening the selection or the nearby core", () => {
  const width = 300, height = 300;
  const selection = new Uint8Array(width * height);
  for (let y = 55; y < 245; y++) selection.fill(255, y * width + 50, y * width + 250);
  const wide = { left: true, top: true, right: true, bottom: true };
  const evidence = { data: new Uint8Array(width * height), width, height };
  const normal = removalMask(selection, width, height, wide, 1);
  const quiet = removalMask(selection, width, height, wide, 1, evidence);
  evidence.data.fill(255);
  const residual = removalMask(selection, width, height, wide, 1, evidence);
  assert.deepEqual(residual, normal);
  const at = x => 150 * width + x;
  assert.equal(quiet[at(50)], 255);
  assert.ok(quiet[at(48)] > normal[at(48)] * 0.8);
  assert.ok(quiet[at(42)] < normal[at(42)]);
  assert.equal(quiet[at(30)], 0);
});
