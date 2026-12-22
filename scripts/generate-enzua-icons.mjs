import { mkdir, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

// Raster companions for the Enzua SVG mark. These give iOS home-screen and
// installable PWA icons the same artwork as the browser favicon.
const view = 128;
const strokeRadius = 9;
const logoScale = 0.72;
const cubic = (p0, p1, p2, p3, steps = 18) => Array.from({ length: steps + 1 }, (_, i) => {
  const t = i / steps;
  const u = 1 - t;
  return [
    u ** 3 * p0[0] + 3 * u ** 2 * t * p1[0] + 3 * u * t ** 2 * p2[0] + t ** 3 * p3[0],
    u ** 3 * p0[1] + 3 * u ** 2 * t * p1[1] + 3 * u * t ** 2 * p2[1] + t ** 3 * p3[1],
  ];
});
const path = [
  [35, 24], [35, 69],
  ...cubic([35, 69], [35, 92], [46, 105], [64, 105]).slice(1),
  ...cubic([64, 105], [82, 105], [93, 92], [93, 69]).slice(1),
  [93, 24],
];
const leaf = [[89, 21], [110, 2], [111, 24], [102, 22], [91, 27]];
const dist2ToSegment = (x, y, a, b) => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length2 = dx * dx + dy * dy;
  const t = length2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length2)) : 0;
  const px = a[0] + t * dx - x;
  const py = a[1] + t * dy - y;
  return px * px + py * py;
};
const inPolygon = (x, y, points) => {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i], b = points[j];
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
};
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buffer) => {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (name, data) => {
  const type = Buffer.from(name);
  const body = Buffer.concat([type, data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};
function renderPng(size) {
  const samples = 2;
  const scale = view / size;
  const background = [244, 246, 250];
  const markColor = [229, 45, 69];
  const accentColor = [229, 45, 69];
  const rows = Buffer.alloc((size * 4 + 1) * size);
  const radius2 = (strokeRadius * logoScale) ** 2;
  for (let py = 0; py < size; py++) {
    const row = py * (size * 4 + 1);
    rows[row] = 0;
    for (let px = 0; px < size; px++) {
      let markHits = 0;
      let accentHits = 0;
      for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
        const x = (px + (sx + 0.5) / samples) * scale;
        const y = (py + (sy + 0.5) / samples) * scale;
        const logoX = view / 2 + (x - view / 2) / logoScale;
        const logoY = view / 2 + (y - view / 2) / logoScale;
        if (inPolygon(logoX, logoY, leaf)) accentHits++;
        else {
          for (let i = 1; i < path.length; i++) {
            if (dist2ToSegment(logoX, logoY, path[i - 1], path[i]) <= radius2) {
              markHits++;
              break;
            }
          }
        }
      }
      const markCoverage = markHits / (samples * samples);
      const accentCoverage = accentHits / (samples * samples);
      const totalCoverage = markCoverage + accentCoverage;
      const offset = row + 1 + px * 4;
      rows[offset] = Math.round((markColor[0] * markCoverage + accentColor[0] * accentCoverage + background[0] * (1 - totalCoverage)));
      rows[offset + 1] = Math.round((markColor[1] * markCoverage + accentColor[1] * accentCoverage + background[1] * (1 - totalCoverage)));
      rows[offset + 2] = Math.round((markColor[2] * markCoverage + accentColor[2] * accentCoverage + background[2] * (1 - totalCoverage)));
      rows[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
await mkdir(new URL("../public/", import.meta.url), { recursive: true });
await writeFile(new URL("../public/enzua-app-icon.png", import.meta.url), renderPng(512));
await writeFile(new URL("../public/enzua-touch-icon.png", import.meta.url), renderPng(180));
