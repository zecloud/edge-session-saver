/**
 * Génère les icônes PNG de l'extension sans dépendance externe.
 *
 *   node scripts/generate-icons.mjs
 *
 * Dessine un carré aux coins arrondis bleu avec trois barres (les onglets
 * sauvegardés) et une flèche de restauration, puis encode un PNG RGBA via zlib.
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'icons');
const SIZES = [16, 32, 48, 128];

const BG = [0, 95, 184, 255];
const FG = [255, 255, 255, 255];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(size, pixels) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filtre "None"
    pixels.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // profondeur de bit
  ihdr[9] = 6; // type couleur RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function set(pixels, size, x, y, rgba) {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const i = (y * size + x) * 4;
  pixels[i] = rgba[0];
  pixels[i + 1] = rgba[1];
  pixels[i + 2] = rgba[2];
  pixels[i + 3] = rgba[3];
}

function draw(size) {
  const pixels = Buffer.alloc(size * size * 4); // transparent par défaut
  const radius = Math.max(2, Math.round(size * 0.18));

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.min(x, size - 1 - x);
      const dy = Math.min(y, size - 1 - y);
      if (dx < radius && dy < radius) {
        const cx = radius - dx;
        const cy = radius - dy;
        if (cx * cx + cy * cy > radius * radius) continue;
      }
      set(pixels, size, x, y, BG);
    }
  }

  const barH = Math.max(1, Math.round(size * 0.09));
  const barW = Math.round(size * 0.38);
  const left = Math.round(size * 0.14);
  for (let b = 0; b < 3; b++) {
    const top = Math.round(size * (0.24 + b * 0.19));
    for (let y = top; y < top + barH; y++) {
      for (let x = left; x < left + barW; x++) set(pixels, size, x, y, FG);
    }
  }

  // Chevron pointant vers la droite : la restauration.
  const cx = Math.round(size * 0.8);
  const cy = Math.round(size * 0.5);
  const arm = Math.max(2, Math.round(size * 0.16));
  const thick = Math.max(1, Math.round(size * 0.09));
  for (let i = 0; i < arm; i++) {
    for (let t = 0; t < thick; t++) {
      set(pixels, size, cx - i, cy - i - t, FG);
      set(pixels, size, cx - i, cy + i + t, FG);
    }
  }

  return pixels;
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = resolve(OUT_DIR, `icon-${size}.png`);
  writeFileSync(file, encodePng(size, draw(size)));
  console.log(`écrit ${file}`);
}
