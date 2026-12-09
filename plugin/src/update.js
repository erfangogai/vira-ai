function repositoryId(value) {
  const slug = String(value || "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, "");
  const valid = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d._-]{1,100}$/i.test(slug) && !slug.includes("..");
  return valid ? slug : "";
}

function isNewer(latest, installed) {
  const parts = (version) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version || ""));
  const candidate = parts(latest);
  const current = parts(installed);
  if (!candidate || !current) return null;
  for (let i = 1; i <= 3; i++) {
    const change = Number(candidate[i]) - Number(current[i]);
    if (change) return change > 0;
  }
  return false;
}

async function latestRelease(fetch, repo, installed) {
  const slug = repositoryId(repo);
  if (!slug) throw new Error("Enter a GitHub repository in the form owner/repository.");
  const base = `https://github.com/${slug}/releases`;
  const response = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" }, redirect: "error",
  });
  if (response.status === 404) throw new Error("No public release was found for this GitHub repository.");
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
  const release = await response.json();
  const tag = release.tag_name;
  const newer = isNewer(tag, installed);
  return { tag, newer, url: newer === null ? base : `${base}/tag/${encodeURIComponent(tag)}` };
}

module.exports = { repositoryId, latestRelease };
