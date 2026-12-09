const test = require("node:test");
const assert = require("node:assert/strict");
const { createStageTimer, timingText } = require("../plugin/src/timing");

test("stage durations form one timeline, live time updates, and completed times stop changing", () => {
  let clock = 0;
  const timer = createStageTimer(() => clock);
  timer.start("read", "Read image");
  clock = 100;
  timer.start("prepare", "Prepare");
  clock = 150;
  timer.start("prepare", "Prepare"); // Provider continues the preparation started by the pipeline.
  clock = 300;
  assert.deepEqual(timer.snapshot().map(r => [r.id, r.ms, r.running]), [["read", 100, false], ["prepare", 200, true]]);
  timer.start("request-1", "Upload and wait");
  clock = 2300;
  timer.start("response-1", "Read response");
  clock = 3300;
  timer.finish();
  const final = timer.snapshot();
  assert.equal(final.reduce((sum, row) => sum + row.ms, 0), 3300);
  clock = 9900;
  assert.deepEqual(timer.snapshot(), final);
  assert.match(timingText(final), /Total measured: 3\.3 s/);
});

test("cancellation preserves the unfinished stage and ignores callbacks from a late response", () => {
  let clock = 10;
  const timer = createStageTimer(() => clock);
  timer.start("request-1", "Upload and wait");
  clock = 1210;
  timer.finish("cancelled");
  assert.match(timingText(timer.snapshot()), /1\.2 s \(cancelled\)/);
  const final = timer.snapshot();
  clock = 5000;
  assert.equal(timer.start("response-1", "Late response"), false);
  timer.finish();
  assert.deepEqual(timer.snapshot(), final);
});

test("concurrent rows show both durations while the total is elapsed wall time", () => {
  let clock = 0;
  const timer = createStageTimer(() => clock);
  timer.start("prepare", "Prepare");
  clock = 100;
  timer.start("request-1", "First", "variation-1");
  timer.start("request-2", "Second", "variation-2");
  clock = 700;
  timer.end("variation-2", "failed");
  clock = 1000;
  timer.end("variation-1", "done");
  const result = timingText(timer.snapshot());
  assert.match(result, /First: 0\.9 s/);
  assert.match(result, /Second: 0\.6 s \(failed\)/);
  assert.match(result, /Total measured: 1\.0 s/);
});
