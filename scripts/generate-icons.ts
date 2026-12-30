/**
 * Generates Windows multi-size icon (assets/icon.ico: 16, 24, 32, 48, 64, 128, 256)
 * directly from the master vector file assets/icon.svg.
 *
 * Uses exact signed-distance-field rendering with supersampled anti-aliasing and
 * zero external dependencies (Node.js built-ins only).
 *
 * Writes:
 *   - 32-bit BGRA DIB entries for 16, 24, 32, 48, 64, 128 (maximum Windows compatibility)
 *   - 32-bit RGBA PNG entry for 256 (standard Vista+ large icon format)
 *
 * Usage: npx tsx scripts/generate-icons.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 24, 32, 48, 64, 128, 256] as const;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: Rgb;
  halfWidth: number;
}

interface ParsedIcon {
  size: number;
  cornerRadius: number;
  bgColor: Rgb;
  segments: Segment[];
}

function parseHexColor(hex: string): Rgb {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Unsupported hex color in icon.svg: ${hex}`);
  }
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]+)"`).exec(tag);
  return match?.[1];
}

function parseMasterSvg(svg: string): ParsedIcon {
  const svgTag = /<svg\b[^>]*>/.exec(svg)?.[0];
  if (!svgTag) throw new Error('Missing <svg> root element in assets/icon.svg');
  const viewBox = attr(svgTag, 'viewBox')?.split(/\s+/).map(Number);
  const size = viewBox && viewBox.length === 4 ? viewBox[2] : Number(attr(svgTag, 'width') ?? 1024);

  const rectTag = /<rect\b[^>]*>/.exec(svg)?.[0];
  if (!rectTag) throw new Error('Missing background <rect> in assets/icon.svg');
  const cornerRadius = Number(attr(rectTag, 'rx') ?? 0);
  const bgColor = parseHexColor(attr(rectTag, 'fill') ?? '#5F605C');

  const gTag = /<g\b[^>]*>/.exec(svg)?.[0];
  const strokeWidth = Number((gTag && attr(gTag, 'stroke-width')) ?? 96);
  const halfWidth = strokeWidth / 2;

  const segments: Segment[] = [];

  for (const match of svg.matchAll(/<line\b[^>]*>/g)) {
    const tag = match[0];
    segments.push({
      x1: Number(attr(tag, 'x1')),
      y1: Number(attr(tag, 'y1')),
      x2: Number(attr(tag, 'x2')),
      y2: Number(attr(tag, 'y2')),
      color: parseHexColor(attr(tag, 'stroke') ?? '#FFFFFF'),
      halfWidth,
    });
  }

  for (const match of svg.matchAll(/<polyline\b[^>]*>/g)) {
    const tag = match[0];
    const color = parseHexColor(attr(tag, 'stroke') ?? '#FFFFFF');
    const pts = (attr(tag, 'points') ?? '')
      .trim()
      .split(/\s+/)
      .map((pair) => pair.split(',').map(Number) as [number, number]);
    for (let i = 0; i < pts.length - 1; i += 1) {
      segments.push({
        x1: pts[i][0],
        y1: pts[i][1],
        x2: pts[i + 1][0],
        y2: pts[i + 1][1],
        color,
        halfWidth,
      });
    }
  }

  if (segments.length === 0) {
    throw new Error('No vector segments found in assets/icon.svg');
  }

  return { size, cornerRadius, bgColor, segments };
}

function roundedRectSdf(px: number, py: number, halfSize: number, radius: number): number {
  const qx = Math.abs(px - halfSize) - (halfSize - radius);
  const qy = Math.abs(py - halfSize) - (halfSize - radius);
  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - radius;
}

function segmentDistance(px: number, py: number, s: Segment): number {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - s.x1, py - s.y1);
  const t = Math.max(0, Math.min(1, ((px - s.x1) * dx + (py - s.y1) * dy) / lenSq));
  return Math.hypot(px - (s.x1 + t * dx), py - (s.y1 + t * dy));
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

/**
 * Renders the parsed SVG icon to an RGBA buffer with supersampled anti-aliasing.
 * Uses 8x8 supersampling for tiny sizes (<= 32px) and 4x4 for larger sizes so
 * arrows stay sharp and legible even at 16x16.
 */
function renderRgba(icon: ParsedIcon, outSize: number): Buffer {
  const rgba = Buffer.alloc(outSize * outSize * 4);
  const samples = outSize <= 32 ? 8 : 4;
  const invSamples = 1 / samples;
  const invTotal = 1 / (samples * samples);
  const halfCanvas = icon.size / 2;
  const scale = icon.size / outSize;

  for (let y = 0; y < outSize; y += 1) {
    for (let x = 0; x < outSize; x += 1) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < samples; sy += 1) {
        const py = (y + (sy + 0.5) * invSamples) * scale;
        for (let sx = 0; sx < samples; sx += 1) {
          const px = (x + (sx + 0.5) * invSamples) * scale;
          const bgDist = roundedRectSdf(px, py, halfCanvas, icon.cornerRadius);
          if (bgDist > 0) continue;

          // Premultiplied source-over background
          let r = icon.bgColor.r;
          let g = icon.bgColor.g;
          let b = icon.bgColor.b;

          for (const seg of icon.segments) {
            if (segmentDistance(px, py, seg) <= seg.halfWidth) {
              r = seg.color.r;
              g = seg.color.g;
              b = seg.color.b;
            }
          }

          accR += r;
          accG += g;
          accB += b;
          accA += 255;
        }
      }

      const idx = (y * outSize + x) * 4;
      if (accA > 0) {
        // Un-premultiply back to straight RGBA
        const alpha = accA * invTotal;
        rgba[idx] = clampByte(accR / (accA / 255));
        rgba[idx + 1] = clampByte(accG / (accA / 255));
        rgba[idx + 2] = clampByte(accB / (accA / 255));
        rgba[idx + 3] = clampByte(alpha);
      }
    }
  }

  return rgba;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(rgba: Buffer, size: number): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Encodes a 32-bit BGRA bottom-up Windows ICO DIB entry (header + XOR + AND mask).
 */
function encodeBmpEntry(rgba: Buffer, size: number): Buffer {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowBytes = Math.ceil(size / 32) * 4;
  const andSize = andRowBytes * size;
  const out = Buffer.alloc(headerSize + xorSize + andSize);

  // BITMAPINFOHEADER
  out.writeUInt32LE(headerSize, 0);
  out.writeInt32LE(size, 4);
  out.writeInt32LE(size * 2, 8); // double height (XOR + AND)
  out.writeUInt16LE(1, 12); // planes
  out.writeUInt16LE(32, 14); // bpp
  out.writeUInt32LE(0, 16); // BI_RGB
  out.writeUInt32LE(xorSize + andSize, 20);

  // Bottom-up BGRA XOR bitmap + 1-bit transparency AND mask
  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y;
    const dstRow = headerSize + y * size * 4;
    const andRow = headerSize + xorSize + y * andRowBytes;
    for (let x = 0; x < size; x += 1) {
      const srcIdx = (srcY * size + x) * 4;
      const dstIdx = dstRow + x * 4;
      const a = rgba[srcIdx + 3];
      out[dstIdx] = rgba[srcIdx + 2]; // B
      out[dstIdx + 1] = rgba[srcIdx + 1]; // G
      out[dstIdx + 2] = rgba[srcIdx]; // R
      out[dstIdx + 3] = a; // A
      if (a === 0) {
        const byteIdx = andRow + (x >> 3);
        out[byteIdx] |= 0x80 >> (x & 7);
      }
    }
  }

  return out;
}

function buildIco(entries: Array<{ size: number; data: Buffer }>): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(16 * entries.length);
  let offset = header.length + dir.length;

  entries.forEach((entry, i) => {
    const base = i * 16;
    dir[base] = entry.size >= 256 ? 0 : entry.size;
    dir[base + 1] = entry.size >= 256 ? 0 : entry.size;
    dir[base + 2] = 0; // palette count
    dir[base + 3] = 0; // reserved
    dir.writeUInt16LE(1, base + 4); // planes
    dir.writeUInt16LE(32, base + 6); // bit count
    dir.writeUInt32LE(entry.data.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += entry.data.length;
  });

  return Buffer.concat([header, dir, ...entries.map((e) => e.data)]);
}

function main(): void {
  const svgPath = path.resolve('assets/icon.svg');
  const outIcoPath = path.resolve('assets/icon.ico');
  const svg = fs.readFileSync(svgPath, 'utf8');
  const icon = parseMasterSvg(svg);

  const entries = SIZES.map((size) => {
    const rgba = renderRgba(icon, size);
    const data = size >= 256 ? encodePng(rgba, size) : encodeBmpEntry(rgba, size);
    return { size, data };
  });

  const ico = buildIco(entries);
  fs.writeFileSync(outIcoPath, ico);
  console.log(`Generated ${outIcoPath} (${ico.length} bytes) with sizes: ${SIZES.join(', ')}`);
}

main();
