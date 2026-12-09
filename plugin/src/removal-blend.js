// Align a generated removal to unchanged detail, then blend only in a bounded rim.
const { dilate, featherMask, maskBounds, resample } = require("./image");

function luminance(pixels, components) {
  const y = new Uint8Array(pixels.length / components);
  for (let i = 0, j = 0; i < y.length; i++, j += components) {
    y[i] = (54 * pixels[j] + 183 * pixels[j + 1] + 19 * pixels[j + 2]) >> 8;
  }
  return y;
}

function gradient(y, w) {
  const x = new Int16Array(y.length), vertical = new Int16Array(y.length);
  for (let i = w + 1; i < y.length - w - 1; i++) {
    x[i] = y[i + 1] - y[i - 1];
    vertical[i] = y[i + w] - y[i - w];
  }
  return { x, y: vertical };
}

function analyzeRemoval(original, tile, mask, width, height) {
  const bounds = maskBounds(mask, width, height);
  if (!bounds || tile.components < 3 || tile.width !== width || tile.height !== height) return null;
  const span = Math.max(bounds.right - bounds.left, bounds.bottom - bounds.top);
  if (span < 40) return null;
  const distance = Math.min(12, Math.max(2, Math.round(span * 0.025)));
  const inner = dilate(mask, width, height, Math.max(distance + 2, Math.round(span * 0.03)));
  const outer = dilate(mask, width, height, Math.min(56, Math.round(span * 0.11)));
  const source = gradient(luminance(original, 3), width);
  const candidate = gradient(luminance(tile.data, tile.components), width);
  const points = [];
  for (let y = distance + 1; y < height - distance - 1; y += 3) {
    for (let x = distance + 1; x < width - distance - 1; x += 3) {
      const i = y * width + x;
      if (outer[i] && !inner[i] && Math.abs(source.x[i]) + Math.abs(source.y[i]) >= 6) points.push(i);
    }
  }
  if (points.length < 50) return null;
  const score = (dx, dy) => {
    const offset = dy * width + dx;
    let error = 0;
    for (const i of points) {
      const j = i + offset;
      error += Math.min(32, Math.abs(source.x[i] - candidate.x[j]) + Math.abs(source.y[i] - candidate.y[j]));
    }
    return error / points.length;
  };
  const initial = score(0, 0);
  let dx = 0, dy = 0, best = initial;
  for (let y = -distance; y <= distance; y++) {
    for (let x = -distance; x <= distance; x++) {
      const error = score(x, y);
      if (error < best) {
        dx = x;
        dy = y;
        best = error;
      }
    }
  }
  if (best > 20 || Math.abs(dx) === distance || Math.abs(dy) === distance) return null;
  if (best >= initial * 0.98) dx = dy = 0;

  // Give a side more room only if the original and the aligned result show a substantial
  // residual there. Where the surroundings mostly agree, keep the transition narrow.
  const band = Math.max(4, Math.min(32, Math.round(span * 0.06)));
  const { left, top, right, bottom } = bounds;
  const rectangles = {
    left: [left - band, top, left, bottom], top: [left, top - band, right, top],
    right: [right, top, right + band, bottom], bottom: [left, bottom, right, bottom + band],
  };
  const wide = {};
  for (const [key, [l, t, r, b]] of Object.entries(rectangles)) {
    let changed = 0, total = 0;
    for (let y = Math.max(t, 0, -dy); y < Math.min(b, height, height - dy); y++) {
      for (let x = Math.max(l, 0, -dx); x < Math.min(r, width, width - dx); x++) {
        const i = (y * width + x) * 3;
        const j = ((y + dy) * width + x + dx) * tile.components;
        if (tile.components === 4 && tile.data[j + 3] < 250) continue;
        const diff = Math.max(Math.abs(original[i] - tile.data[j]),
          Math.abs(original[i + 1] - tile.data[j + 1]), Math.abs(original[i + 2] - tile.data[j + 2]));
        if (diff >= 48) changed++;
        total++;
      }
    }
    const share = total ? changed / total : 0;
    wide[key] = share >= 0.05 && share < 0.55;
  }
  // Avoid borrowing the model's pixels for details it already preserved. Compare the
  // surrounding gradients after alignment so a global colour shift does not look like
  // a removed edge. Keep these measurements separate from the selection itself.
  const support = new Uint8Array(mask.length);
  const offset = dy * width + dx;
  for (let y = Math.max(1, 1 - dy); y < Math.min(height - 1, height - 1 - dy); y++) {
    for (let x = Math.max(1, 1 - dx); x < Math.min(width - 1, width - 1 - dx); x++) {
      const i = y * width + x;
      if (!outer[i] || mask[i]) continue;
      const j = i + offset;
      if (tile.components === 4 && tile.data[j * 4 + 3] < 250) continue;
      const difference = Math.abs(source.x[i] - candidate.x[j]) + Math.abs(source.y[i] - candidate.y[j]);
      support[i] = Math.min(255, Math.max(0, (difference - 3) * 18));
    }
  }
  return { dx, dy, wide, support: featherMask(dilate(support, width, height, 2), width, height, 3) };
}

function removalMask(selection, width, height, wide, inputScale, evidence) {
  const bounds = maskBounds(selection, width, height);
  if (!bounds) return selection;
  const { left, top, right, bottom } = bounds;
  const span = Math.max(right - left, bottom - top);
  const core = Math.max(2, Math.min(24, Math.round(span * 0.03)));
  const pad = Math.max(4, Math.min(48, Math.round(span * 0.065)));
  const short = Math.max(2, Math.round(4 * inputScale));
  const fade = Math.max(3, Math.round(core / 2));
  const base = featherMask(dilate(selection, width, height, core), width, height, core);
  const coreMask = evidence && featherMask(dilate(selection, width, height, Math.max(2, Math.round(core * 0.8))),
    width, height, Math.max(3, Math.round(core * 0.75)));
  const support = evidence && resample(evidence.data, evidence.width, evidence.height, 1, width, height);
  const limits = {
    left: left - (wide.left ? pad : short), right: right + (wide.right ? pad : short),
    top: top - (wide.top ? pad : short), bottom: bottom + (wide.bottom ? pad : short),
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const distance = Math.min(x - limits.left, limits.right - 1 - x, y - limits.top, limits.bottom - 1 - y);
      const edge = Math.max(0, Math.min(1, distance / fade));
      const alpha = base[i] * edge;
      // The core covers antialiasing and partial shoe edges. Let the outer feather
      // borrow model pixels only where the surrounding detail warrants it.
      const weight = support ? 1 - (1 - coreMask[i] / 255) * (1 - support[i] / 255) : 1;
      base[i] = Math.max(selection[i], Math.round(alpha * weight));
    }
  }
  return base;
}

module.exports = { analyzeRemoval, removalMask };
