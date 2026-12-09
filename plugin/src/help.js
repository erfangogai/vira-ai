// The panel's ≡ menu: where Photoshop and Adobe's own plugins put help. Each entry opens a page.

const REPO = "https://github.com/toorop/fulla";

/** @param {string} version  the plugin's version, shown in "About" */
function helpMenu(version, repo = REPO) {
  return [
    { id: "docs", label: "Documentation", url: `${repo}#readme` },
    { id: "bug", label: "Report a bug", url: `${repo}/issues/new?template=bug.yml` },
    { id: "model", label: "Request a model or provider", url: `${repo}/issues/new?template=model-request.yml` },
    { id: "about", label: version ? `About Vira Ai ${version}` : "About Vira Ai", url: repo },
  ];
}

module.exports = { helpMenu };
