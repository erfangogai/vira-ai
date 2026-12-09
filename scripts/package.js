// Build two release files (no dependencies, uses Node's zlib):
//   dist/fulla-<version>.ccx          zip of plugin/ with manifest.json at the root (Creative Cloud double-click)
//   dist/fulla-<version>-windows.zip  Fulla/ folder with the plugin, installer and "Install Fulla.bat"
//                                        for Photoshop without the Creative Cloud app
// plus the same two under names without the version (fulla.ccx, fulla-windows.zip), so the site's
// Download links can point to github.com/.../releases/latest/download/<name> and never go stale.
// When package.json has a "marketplaceId" (the plugin ID Adobe's Developer Distribution portal gives
// the listing), also dist-marketplace/fulla-<version>.ccx: the same plugin under that ID, for the
// Adobe Marketplace only. It stays out of dist/ so GitHub releases never ship the Marketplace ID.

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { repositoryId } = require("../plugin/src/update");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "plugin");
const DIST = path.join(ROOT, "dist");
const DIST_MARKETPLACE = path.join(ROOT, "dist-marketplace");

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}

function walk(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  // Fixed DOS timestamp so builds are reproducible: 2026-01-01 00:00
  const time = 0;
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cenBuf, end]);
}

/** Names of the release files: versioned, and the same files without the version (latest). */
function releaseNames(version) {
  return { ccx: `vira-ai-${version}.ccx`, zip: `vira-ai-${version}-windows.zip`, latestCcx: "fulla.ccx", latestZip: "fulla-windows.zip" };
}

function packageSource(version) {
  const projectFiles = [".gitattributes", ".gitignore", "LICENSE", "README.md", "SECURITY.md", "package.json"];
  const directories = [".github", "docs", "installer", "plugin", "scripts", "site", "test"];
  const excluded = /(?:^|\/)(?:\.git|\.env[^/]*|node_modules|dist|\.wrangler|\.astro|test-results|key\.txt|[^/]+\.(?:pem|pfx|key))(?:\/|$)/i;
  for (const dir of directories) {
    for (const filename of walk(path.join(ROOT, dir))) {
      const name = `${dir}/${filename}`;
      if (!excluded.test(name) && name !== "site/wrangler.jsonc") projectFiles.push(name);
    }
  }
  const output = path.join(DIST, `vira-ai-${version}-source.zip`);
  const files = projectFiles.map(name => ({
    name: `Vira-Ai/${name}`, data: fs.readFileSync(path.join(ROOT, name)),
  }));
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(output, zip(files));
  console.log(`Built ${path.relative(ROOT, output)}`);
}

/**
 * The plugin files for the Adobe Marketplace: the same files with the listing's ID in manifest.json.
 * Adobe's portal wants host.minVersion as "a.b" ("27.11", not "27.11.0").
 */
function marketplaceFiles(files, id) {
  return files.map((f) => {
    if (f.name !== "manifest.json") return f;
    const manifest = JSON.parse(f.data.toString("utf8"));
    if (!/^\d+\.\d+$/.test(manifest.host.minVersion)) {
      throw new Error(`host.minVersion must be "a.b" for the Adobe Marketplace, not "${manifest.host.minVersion}"`);
    }
    return { name: f.name, data: Buffer.from(JSON.stringify({ ...manifest, id }, null, 2) + "\n", "utf8") };
  });
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, "manifest.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch: manifest ${manifest.version} vs package.json ${pkg.version}`);
  }
  if (process.argv.includes("--source")) return packageSource(pkg.version);
  const requestedRepo = process.env.VIRA_GITHUB_REPO || "";
  const repo = repositoryId(requestedRepo);
  if (requestedRepo && !repo) throw new Error("VIRA_GITHUB_REPO must be a GitHub owner/repository.");
  // The in-Photoshop self-test is a developer tool; release builds leave it out.
  const DEV_ONLY = new Set(["src/selftest.js", "src/providers/openai.js", "src/providers/gemini.js", "src/providers/openrouter.js", "src/connect.js", "src/sha256.js"]);
  const files = walk(SRC)
    .filter((name) => !DEV_ONLY.has(name))
    .map((name) => ({
      name, data: repo && name === "src/release-config.js"
        ? Buffer.from(`module.exports = ${JSON.stringify(repo)};\n`) : fs.readFileSync(path.join(SRC, name)),
    }));
  if (!files.some((f) => f.name === "manifest.json")) throw new Error("manifest.json missing");
  const ccx = zip(files);

  const INST = path.join(ROOT, "installer");
  const manual = [
    ...files.map((f) => ({ name: `Vira-Ai/plugin/${f.name}`, data: f.data })),
    { name: "Vira-Ai/Install Vira Ai.bat", data: fs.readFileSync(path.join(INST, "Install Fulla.bat")) },
    { name: "Vira-Ai/Uninstall Vira Ai.bat", data: fs.readFileSync(path.join(INST, "Uninstall Fulla.bat")) },
    { name: "Vira-Ai/installer/install.ps1", data: fs.readFileSync(path.join(INST, "install.ps1")) },
    { name: "Vira-Ai/installer/uninstall.ps1", data: fs.readFileSync(path.join(INST, "uninstall.ps1")) },
    { name: "Vira-Ai/README.md", data: fs.readFileSync(path.join(ROOT, "README.md")) },
    { name: "Vira-Ai/docs/compatibility.md", data: fs.readFileSync(path.join(ROOT, "docs/compatibility.md")) },
    { name: "Vira-Ai/LICENSE", data: fs.readFileSync(path.join(ROOT, "LICENSE")) },
  ];
  const winZip = zip(manual);

  fs.mkdirSync(DIST, { recursive: true });
  for (const f of fs.readdirSync(DIST)) fs.rmSync(path.join(DIST, f));
  const names = releaseNames(manifest.version);
  for (const name of [names.ccx, names.latestCcx]) fs.writeFileSync(path.join(DIST, name), ccx);
  for (const name of [names.zip, names.latestZip]) fs.writeFileSync(path.join(DIST, name), winZip);
  console.log(`Built dist/${names.ccx} (${(ccx.length / 1024).toFixed(1)} KB) and dist/${names.zip} (${(winZip.length / 1024).toFixed(1)} KB), ${files.length} plugin files, and copies named ${names.latestCcx} and ${names.latestZip}`);

  fs.rmSync(DIST_MARKETPLACE, { recursive: true, force: true });
  if (!pkg.marketplaceId) {
    console.log("No marketplaceId in package.json: no Marketplace build");
    return;
  }
  fs.mkdirSync(DIST_MARKETPLACE);
  fs.writeFileSync(path.join(DIST_MARKETPLACE, names.ccx), zip(marketplaceFiles(files, pkg.marketplaceId)));
  console.log(`Built dist-marketplace/${names.ccx} with the Marketplace ID ${pkg.marketplaceId}`);
}

if (require.main === module) main();
module.exports = { zip, walk, releaseNames, marketplaceFiles };
