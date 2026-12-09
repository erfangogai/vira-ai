// The main pipeline and each in-flight variation have separate timing lanes.
function createStageTimer(now = () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()) {
  const rows = [];
  const active = new Map();
  let ended = false;
  function close(lane, at, outcome) {
    const row = active.get(lane);
    if (!row) return;
    row.ms = Math.max(0, at - row.started);
    row.running = false;
    row.outcome = outcome;
    active.delete(lane);
  }
  return {
    start(id, label, lane = "main") {
      if (ended) return false; // A late network reply must not reopen a cancelled run.
      if (active.get(lane)?.id === id) return true;
      const at = now();
      if (lane !== "main") close("main", at);
      close(lane, at);
      const row = { id, label, started: at, ms: 0, running: true };
      active.set(lane, row);
      rows.push(row);
      return true;
    },
    end(lane, outcome) {
      if (!ended) close(lane, now(), outcome);
    },
    finish(outcome = "done") {
      if (ended) return;
      const at = now();
      for (const lane of active.keys()) close(lane, at, outcome);
      ended = true;
    },
    snapshot() {
      const at = now();
      return rows.map((row) => ({ id: row.id, label: row.label, started: row.started, ms: row.running ? Math.max(0, at - row.started) : row.ms, running: row.running, outcome: row.outcome || "" }));
    },
  };
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

function timingTotal(rows) {
  if (!rows.length) return "";
  const end = Math.max(...rows.map((row) => row.started + row.ms));
  return seconds(end - rows[0].started);
}

function timingText(rows, total = timingTotal(rows)) {
  if (!rows.length) return "";
  const lines = rows.map((row) => `${row.label}: ${seconds(row.ms)}${row.running ? " …" : row.outcome && row.outcome !== "done" ? ` (${row.outcome})` : ""}`);
  lines.push(`Total measured: ${total}`);
  return lines.join("\n");
}

module.exports = { createStageTimer, timingText, timingTotal };
