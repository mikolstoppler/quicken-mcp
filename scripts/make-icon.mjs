// Draws assets/icon.png (512x512): a green rounded square with a white ring and a
// rising bar chart inside it. Pure Node, no image libraries. Run: node scripts/make-icon.mjs
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const N = 512;
const SS = 4; // supersampling per axis for smooth edges
const BG = [22, 128, 92];
const FG = [255, 255, 255];

function inRoundedSquare(x, y) {
  const r = 110, m = 0;
  const cx = Math.min(Math.max(x, m + r), N - m - r);
  const cy = Math.min(Math.max(y, m + r), N - m - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inMark(x, y) {
  // Ring
  const dx = x - 256, dy = y - 250;
  const d = Math.hypot(dx, dy);
  if (d >= 128 && d <= 160) return true;
  // Tail of the "Q"
  const t = ((x - 330) + (y - 330)) / 2;
  const off = Math.abs((x - 330) - (y - 330)) / Math.SQRT2;
  if (t >= -10 && t <= 70 && off <= 17) return true;
  // Bars inside the ring
  const bars = [
    [196, 226, 280],
    [241, 271, 240],
    [286, 316, 196],
  ];
  for (const [x0, x1, top] of bars) if (x >= x0 && x <= x1 && y >= top && y <= 318) return true;
  return false;
}

const raw = Buffer.alloc(N * (N * 4 + 1));
for (let y = 0; y < N; y++) {
  raw[y * (N * 4 + 1)] = 0;
  for (let x = 0; x < N; x++) {
    let bg = 0, fg = 0;
    for (let sy = 0; sy < SS; sy++)
      for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS, py = y + (sy + 0.5) / SS;
        if (!inRoundedSquare(px, py)) continue;
        if (inMark(px, py)) fg++;
        else bg++;
      }
    const cover = (bg + fg) / (SS * SS);
    const o = y * (N * 4 + 1) + 1 + x * 4;
    for (let c = 0; c < 3; c++) raw[o + c] = cover ? Math.round((BG[c] * bg + FG[c] * fg) / (bg + fg)) : 0;
    raw[o + 3] = Math.round(cover * 255);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0);
ihdr.writeUInt32BE(N, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
mkdirSync(new URL("../assets/", import.meta.url), { recursive: true });
writeFileSync(new URL("../assets/icon.png", import.meta.url), png);
console.log(`assets/icon.png written (${png.length} bytes)`);
