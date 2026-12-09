const test = require("node:test");
const assert = require("node:assert/strict");
const { repositoryId, latestRelease } = require("../plugin/src/update");

test("update uses the configured GitHub project and compares numeric version components", async () => {
  assert.equal(repositoryId("https://github.com/example/vira-ai.git/"), "example/vira-ai");
  for (const invalid of ["https://example.test/a/b", "https://github.com/a/b?token=hidden", "example/.."]) {
    assert.equal(repositoryId(invalid), "");
  }
  const get = async (_, options) => {
    assert.equal(options.redirect, "error");
    return { ok: true, status: 200, json: async () => ({ tag_name: "v0.1.10", html_url: "https://example.test/" }) };
  };
  const first = await latestRelease(get, "example/vira-ai", "0.1.9");
  assert.deepEqual(first, { newer: true, tag: "v0.1.10", url: "https://github.com/example/vira-ai/releases/tag/v0.1.10" });
  assert.equal((await latestRelease(get, "example/vira-ai", "0.1.10")).newer, false);
  assert.equal((await latestRelease(get, "example/vira-ai", "0.2.0")).newer, false);
  await assert.rejects(latestRelease(async () => ({ status: 404 }), "example/vira-ai", "0.1.9"), /No public release/);
});
