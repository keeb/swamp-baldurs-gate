/**
 * Area map rendering: decode an area's minimap (MOS), place markers in area
 * coordinates, write a PNG.
 *
 * Area coordinates are pixels of the full area (WED overlay size); the minimap is a
 * scaled-down picture of the same area, so markers are scaled by width ratio.
 *
 * @module
 */
import { inflateSync } from "node:zlib";
import * as PImage from "npm:pureimage@0.4.13";
import { createWriteStream } from "node:fs";

const latin1 = new TextDecoder("latin1");

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

export interface Picture {
  width: number;
  height: number;
  /** RGBA, row-major, top row first. */
  rgba: Uint8Array;
}

/**
 * Decode a MOS V1 / MOSC picture. The EET minimaps are stored bottom row first
 * (per tile and tile rows), so the result is flipped to top-first.
 */
export function decodeMos(raw: Uint8Array, flip = true): Picture | null {
  let b = raw;
  if (latin1.decode(b.subarray(0, 4)) === "MOSC") {
    b = new Uint8Array(inflateSync(b.subarray(12)));
  }
  if (latin1.decode(b.subarray(0, 8)) !== "MOS V1  ") return null;
  const v = view(b);
  const w = v.getUint16(8, true), h = v.getUint16(10, true);
  const cols = v.getUint16(12, true), rows = v.getUint16(14, true);
  const bs = v.getUint32(16, true), po = v.getUint32(20, true);
  const n = cols * rows;
  const offTable = po + n * 1024;
  const dataStart = offTable + n * 4;
  const rgba = new Uint8Array(w * h * 4);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const t = r * cols + c;
      const pal = po + t * 1024;
      const to = v.getUint32(offTable + t * 4, true);
      const tw = Math.min(bs, w - c * bs), th = Math.min(bs, h - r * bs);
      for (let y = 0; y < th; y++) {
        // flip: source row y of tile r lands on picture row (h - r*bs - th) + (th - 1 - y)
        const py = flip ? h - r * bs - th + (th - 1 - y) : r * bs + y;
        for (let x = 0; x < tw; x++) {
          const p = b[dataStart + to + y * tw + x];
          const o = (py * w + c * bs + x) * 4;
          rgba[o] = b[pal + p * 4 + 2];
          rgba[o + 1] = b[pal + p * 4 + 1];
          rgba[o + 2] = b[pal + p * 4];
          rgba[o + 3] = 255;
        }
      }
    }
  }
  return { width: w, height: h, rgba };
}

/** Full area size in pixels from the WED's first overlay (tiles are 64×64). */
export function wedSize(
  b: Uint8Array,
): { width: number; height: number } | null {
  if (latin1.decode(b.subarray(0, 8)) !== "WED V1.3") return null;
  const v = view(b);
  const o = v.getUint32(0x10, true);
  return {
    width: v.getUint16(o, true) * 64,
    height: v.getUint16(o + 2, true) * 64,
  };
}

export interface Marker {
  /** Area coordinates. */
  x: number;
  y: number;
  label: string;
  color: string;
}

const FONT = "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf";
let fontLoaded = false;

/** Render the picture scaled by `zoom`, draw markers (area coords → picture), write PNG. */
export async function renderMap(
  pic: Picture,
  area: { width: number; height: number },
  markers: Marker[],
  zoom: number,
  out: string,
): Promise<void> {
  const W = pic.width * zoom, H = pic.height * zoom;
  const img = PImage.make(W, H);
  const data = img.data as Uint8Array;
  for (let y = 0; y < H; y++) {
    const sy = Math.floor(y / zoom);
    for (let x = 0; x < W; x++) {
      const so = (sy * pic.width + Math.floor(x / zoom)) * 4;
      const o = (y * W + x) * 4;
      data[o] = pic.rgba[so];
      data[o + 1] = pic.rgba[so + 1];
      data[o + 2] = pic.rgba[so + 2];
      data[o + 3] = 255;
    }
  }
  const ctx = img.getContext("2d");
  if (!fontLoaded) {
    try {
      PImage.registerFont(FONT, "Map").loadSync();
      fontLoaded = true;
    } catch {
      // no font: markers only
    }
  }
  const sx = W / area.width, sy = H / area.height;
  ctx.font = "15px Map";
  // label boxes already drawn; a new label moves down until its box is clear
  const boxes: { x0: number; x1: number; y0: number; y1: number }[] = [];
  for (const m of markers) {
    const X = m.x * sx;
    const Y0 = m.y * sy;
    let Y = Y0;
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#000000";
    ctx.beginPath();
    ctx.arc(X, Y0, 8, 0, Math.PI * 1.999, false);
    ctx.stroke();
    ctx.strokeStyle = m.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(X, Y0, 7, 0, Math.PI * 1.999, false);
    ctx.stroke();
    if (!fontLoaded || !m.label) continue;
    const tw = ctx.measureText(m.label).width;
    const tx = X + 12 + tw < W ? X + 12 : X - 12 - tw;
    const hit = (y: number) =>
      boxes.some((b) =>
        tx - 3 < b.x1 && tx + tw + 3 > b.x0 && y - 13 < b.y1 && y + 6 > b.y0
      );
    while (hit(Y)) Y += 20;
    boxes.push({ x0: tx - 3, x1: tx + tw + 3, y0: Y - 13, y1: Y + 6 });
    if (Y !== Y0) {
      // leader line from the marker to its moved label
      ctx.strokeStyle = m.color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(X, Y0 + 8);
      ctx.lineTo(tx < X ? tx + tw : tx, Y - 4);
      ctx.stroke();
    }
    ctx.fillStyle = "rgba(0,0,0,0.65)";
    ctx.fillRect(tx - 3, Y - 13, tw + 6, 19);
    ctx.fillStyle = m.color;
    ctx.fillText(m.label, tx, Y + 1);
  }
  await Deno.mkdir(out.replace(/\/[^/]*$/, ""), { recursive: true });
  await PImage.encodePNGToStream(img, createWriteStream(out));
}

export interface AreaLayout {
  /** Travel regions: where they lead and their centre. */
  doors: { name: string; dest: string; x: number; y: number }[];
  containers: { name: string; x: number; y: number; items: string[] }[];
  actors: { name: string; cre: string; x: number; y: number }[];
}

/** Positions of doors (travel regions), containers and actors in an ARE. */
export function parseAreaLayout(b: Uint8Array): AreaLayout | null {
  if (b.length < 0x11c || latin1.decode(b.subarray(0, 8)) !== "AREAV1.0") {
    return null;
  }
  const v = view(b);
  const str = (o: number, n: number) =>
    latin1.decode(b.subarray(o, o + n)).split("\0")[0];
  const out: AreaLayout = { doors: [], containers: [], actors: [] };
  const aOff = v.getUint32(0x54, true), aCnt = v.getUint16(0x58, true);
  for (let i = 0; i < aCnt; i++) {
    const e = aOff + i * 0x110;
    if (e + 0x110 > b.length) break;
    out.actors.push({
      name: str(e, 32),
      cre: str(e + 0x80, 8).toLowerCase(),
      x: v.getUint16(e + 0x20, true),
      y: v.getUint16(e + 0x22, true),
    });
  }
  const rOff = v.getUint32(0x5c, true), rCnt = v.getUint16(0x5a, true);
  for (let i = 0; i < rCnt; i++) {
    const e = rOff + i * 0xc4;
    if (e + 0xc4 > b.length) break;
    if (v.getUint16(e + 0x20, true) !== 2) continue;
    const dest = str(e + 0x38, 8).toLowerCase();
    if (!dest) continue;
    const x = (v.getInt16(e + 0x22, true) + v.getInt16(e + 0x26, true)) / 2;
    const y = (v.getInt16(e + 0x24, true) + v.getInt16(e + 0x28, true)) / 2;
    out.doors.push({ name: str(e, 32), dest, x, y });
  }
  const cOff = v.getUint32(0x70, true), cCnt = v.getUint16(0x74, true);
  const iCnt = v.getUint16(0x76, true), iOff = v.getUint32(0x78, true);
  for (let i = 0; i < cCnt; i++) {
    const e = cOff + i * 0xc0;
    if (e + 0xc0 > b.length) break;
    const first = v.getUint32(e + 0x40, true), n = v.getUint32(e + 0x44, true);
    const items: string[] = [];
    for (let j = first; j < first + n && j < iCnt; j++) {
      items.push(str(iOff + j * 20, 8).toLowerCase());
    }
    out.containers.push({
      name: str(e, 32),
      x: v.getUint16(e + 0x20, true),
      y: v.getUint16(e + 0x22, true),
      items,
    });
  }
  return out;
}

/**
 * Creatures an area script spawns: `CreateCreature*("cre",[x.y],…)` in a compiled BCS.
 * `spawnIds` are the action ids of the CreateCreature family (from ACTION.IDS).
 */
export function scriptSpawns(
  bcs: Uint8Array,
  spawnIds: Set<number>,
): { cre: string; x: number; y: number }[] {
  const out: { cre: string; x: number; y: number }[] = [];
  for (const chunk of latin1.decode(bcs).split("AC\n").slice(1)) {
    const id = parseInt(chunk, 10);
    if (!spawnIds.has(id)) continue;
    const body = chunk.slice(
      0,
      Math.max(0, chunk.indexOf("AC")) || chunk.length,
    );
    // after the three objects: int1 x y int2 int3"str1" "str2"
    const m = body.match(
      /(-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+)"([^"]*)" "([^"]*)"\s*$/m,
    ) ??
      body.match(/(-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+)"([^"]*)"/);
    if (!m || !m[6]) continue;
    out.push({ cre: m[6].toLowerCase(), x: Number(m[2]), y: Number(m[3]) });
  }
  return out;
}

/** Decode a BMP (8-bit palettized or 24/32-bit) to grayscale, top row first. */
export function bmpGray(
  b: Uint8Array,
): { width: number; height: number; gray: Float32Array } | null {
  if (b[0] !== 0x42 || b[1] !== 0x4d) return null;
  const v = view(b);
  const dataOff = v.getUint32(10, true);
  const hdr = v.getUint32(14, true);
  const w = v.getInt32(18, true);
  let h = v.getInt32(22, true);
  const bpp = v.getUint16(28, true);
  const topDown = h < 0;
  h = Math.abs(h);
  const pal = 14 + hdr;
  const rowSize = Math.floor((bpp * w + 31) / 32) * 4;
  const gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const src = dataOff + (topDown ? y : h - 1 - y) * rowSize;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, bl = 0;
      if (bpp === 8) {
        const i = b[src + x];
        bl = b[pal + i * 4];
        g = b[pal + i * 4 + 1];
        r = b[pal + i * 4 + 2];
      } else if (bpp === 4) {
        const byte = b[src + (x >> 1)];
        const i = x & 1 ? byte & 15 : byte >> 4;
        bl = b[pal + i * 4];
        g = b[pal + i * 4 + 1];
        r = b[pal + i * 4 + 2];
      } else {
        const o = src + x * (bpp / 8);
        bl = b[o];
        g = b[o + 1];
        r = b[o + 2];
      }
      gray[y * w + x] = 0.3 * r + 0.59 * g + 0.11 * bl;
    }
  }
  return { width: w, height: h, gray };
}

function shrink(
  gray: (x: number, y: number) => number,
  w: number,
  h: number,
  W: number,
  H: number,
): Float32Array {
  const out = new Float32Array(W * H);
  for (let Y = 0; Y < H; Y++) {
    for (let X = 0; X < W; X++) {
      let sum = 0, n = 0;
      for (
        let y = Math.floor(Y * h / H);
        y < Math.floor((Y + 1) * h / H);
        y++
      ) {
        for (
          let x = Math.floor(X * w / W);
          x < Math.floor((X + 1) * w / W);
          x++
        ) {
          sum += gray(x, y);
          n++;
        }
      }
      out[Y * W + X] = n ? sum / n : 0;
    }
  }
  return out;
}

function corr(a: Float32Array, b: Float32Array): number {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

/**
 * Some EET minimaps are stored bottom-up, some top-down. Pick the orientation whose picture
 * correlates best with a reference bitmap of the same area. References are tried in order
 * (light map, search map, height map); the one with the strongest correlation wins, since some
 * light maps are a single flat colour (e.g. mod caves) and say nothing.
 */
export function chooseOrientation(
  mos: Uint8Array,
  refs: { name: string; bmp: Uint8Array | null }[],
): { pic: Picture; flipped: boolean; score: number; ref: string } | null {
  const a = decodeMos(mos, true), b = decodeMos(mos, false);
  if (!a || !b) return null;
  const W = 40, H = 30;
  const g = (p: Picture) =>
    shrink(
      (x, y) => {
        const o = (y * p.width + x) * 4;
        return 0.3 * p.rgba[o] + 0.59 * p.rgba[o + 1] + 0.11 * p.rgba[o + 2];
      },
      p.width,
      p.height,
      W,
      H,
    );
  const ga = g(a), gb = g(b);
  let best: {
    pic: Picture;
    flipped: boolean;
    score: number;
    ref: string;
    margin: number;
  } | null = null;
  for (const r of refs) {
    const m = r.bmp ? bmpGray(r.bmp) : null;
    if (!m) continue;
    const ms = shrink(
      (x, y) => m.gray[y * m.width + x],
      m.width,
      m.height,
      W,
      H,
    );
    const ca = corr(ga, ms), cb = corr(gb, ms);
    const pick = ca >= cb
      ? { pic: a, flipped: true, score: ca, ref: r.name, margin: ca - cb }
      : { pic: b, flipped: false, score: cb, ref: r.name, margin: cb - ca };
    if (!best || pick.score > best.score) best = pick;
  }
  if (!best) return { pic: a, flipped: true, score: 0, ref: "none" };
  return {
    pic: best.pic,
    flipped: best.flipped,
    score: best.score,
    ref: best.ref,
  };
}
