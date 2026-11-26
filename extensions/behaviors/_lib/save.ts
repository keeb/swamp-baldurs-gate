/**
 * Readers for Infinity Engine save games (BALDUR.gam + BALDUR.SAV, GAM V2.0).
 *
 * BALDUR.gam holds the party (embedded CRE files), global variables and the journal.
 * BALDUR.SAV is a zlib archive of every visited area (.are) and changed bag/store (.sto)
 * as they were when the game was saved.
 *
 * @module
 */
import { inflateSync } from "node:zlib";
import { resref, worldmapFlags } from "./ie.ts";

const latin1 = new TextDecoder("latin1");

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** One item stack in an inventory, container or bag. */
export interface SaveItem {
  resref: string;
  charges: number;
  /** Creature items only: the slot holding the stack (`armor`, `weapon1`, `inventory3`, …). */
  slot?: string;
  /** Saved store items only: copies on sale now, -1 = never runs out. */
  stock?: number;
}

/** CRE V1.0 slot table order (first 38 entries). */
const SLOT_NAMES = [
  "helmet",
  "armor",
  "shield",
  "gloves",
  "ring-left",
  "ring-right",
  "amulet",
  "belt",
  "boots",
  "weapon1",
  "weapon2",
  "weapon3",
  "weapon4",
  "quiver1",
  "quiver2",
  "quiver3",
  "quiver4",
  "cloak",
  "quick1",
  "quick2",
  "quick3",
  ...Array.from({ length: 16 }, (_, i) => `inventory${i + 1}`),
  "magic-weapon",
];

/** A creature from a save: party member, non-party NPC or area actor. */
export interface SaveCreature {
  name: string;
  /** CRE long-name string reference (resolve with Game.str). */
  nameRef: number;
  scriptName: string;
  cre: string;
  area: string;
  xp: number;
  hp: number;
  items: SaveItem[];
  /** The embedded CRE file, for full decoding with parseCreature. */
  bytes: Uint8Array;
  /** Area actors only: current position. */
  x?: number;
  y?: number;
  /** Area actors only: appearance schedule, bit n = present during hour n. */
  schedule?: number;
}

/** A container in a saved area. `type` 4 is a ground pile. */
export interface SaveContainer {
  name: string;
  type: number;
  x: number;
  y: number;
  items: SaveItem[];
}

/** A visited area as saved. */
export interface SaveArea {
  resref: string;
  containers: SaveContainer[];
  actors: SaveCreature[];
}

/** A decoded save. */
export interface Save {
  gameTime: number;
  gold: number;
  /** Party reputation (GAM 0x54 / 10). */
  reputation: number;
  mainArea: string;
  party: SaveCreature[];
  others: SaveCreature[];
  globals: Record<string, number>;
  journal: { strref: number; time: number; chapter: number; section: number }[];
  areas: SaveArea[];
  /** Bags and stores saved with changed contents, by resref. */
  stores: { resref: string; items: SaveItem[] }[];
  /** The save's world map: area resref → flags (1 visible, 2 revealed from a linked area, 4 can travel, 8 visited). */
  worldmap: Record<string, number>;
}

function creItems(b: Uint8Array): SaveItem[] {
  if (b.length < 0x2d4 || latin1.decode(b.subarray(0, 8)) !== "CRE V1.0") {
    return [];
  }
  const v = view(b);
  const off = v.getUint32(0x2bc, true);
  const count = v.getUint32(0x2c0, true);
  const slotsOff = v.getUint32(0x2b8, true);
  const slotOf = new Map<number, string>();
  for (
    let s = 0;
    s < SLOT_NAMES.length && slotsOff + s * 2 + 2 <= b.length;
    s++
  ) {
    const idx = v.getInt16(slotsOff + s * 2, true);
    if (idx >= 0 && !slotOf.has(idx)) slotOf.set(idx, SLOT_NAMES[s]);
  }
  const items: SaveItem[] = [];
  for (let i = 0; i < count; i++) {
    const e = off + i * 20;
    if (e + 20 > b.length) break;
    const r = resref(b, e).toLowerCase();
    if (r) {
      items.push({
        resref: r,
        charges: v.getUint16(e + 0x0a, true),
        slot: slotOf.get(i),
      });
    }
  }
  return items;
}

function creature(
  b: Uint8Array,
  name: string,
  area: string,
  cre: string,
): SaveCreature {
  const ok = b.length >= 0x2d4 &&
    latin1.decode(b.subarray(0, 8)) === "CRE V1.0";
  const v = view(b);
  return {
    name,
    nameRef: ok ? v.getUint32(0x08, true) : 0xffffffff,
    scriptName: ok ? resref(b, 0x280, 32) : "",
    cre,
    area,
    xp: ok ? v.getUint32(0x18, true) : 0,
    hp: ok ? v.getInt16(0x24, true) : 0,
    items: creItems(b),
    bytes: b,
  };
}

function npcs(b: Uint8Array, off: number, count: number): SaveCreature[] {
  const v = view(b);
  const out: SaveCreature[] = [];
  for (let i = 0; i < count; i++) {
    const e = off + i * 0x160;
    if (e + 0x160 > b.length) break;
    const creOff = v.getUint32(e + 0x04, true);
    const creSize = v.getUint32(e + 0x08, true);
    const cre = creOff && creSize
      ? b.subarray(creOff, creOff + creSize)
      : new Uint8Array();
    out.push(
      creature(
        cre,
        resref(b, e + 0xc0, 32),
        resref(b, e + 0x18).toLowerCase(),
        resref(b, e + 0x0c).toLowerCase(),
      ),
    );
  }
  return out;
}

/** Decode BALDUR.gam (GAM V2.0). */
export function parseGam(
  b: Uint8Array,
): Omit<Save, "areas" | "stores" | "worldmap"> {
  const sig = latin1.decode(b.subarray(0, 8));
  if (sig !== "GAMEV2.0" && sig !== "GAMEV2.1") {
    throw new Error(`Not a GAM V2.0 file (${sig})`);
  }
  const v = view(b);
  const globals: Record<string, number> = {};
  const gOff = v.getUint32(0x38, true);
  const gCount = v.getUint32(0x3c, true);
  for (let i = 0; i < gCount; i++) {
    const e = gOff + i * 0x54;
    if (e + 0x54 > b.length) break;
    globals[resref(b, e, 32).toUpperCase()] = v.getInt32(e + 0x28, true);
  }
  const journal: Save["journal"] = [];
  const jCount = v.getUint32(0x4c, true);
  const jOff = v.getUint32(0x50, true);
  for (let i = 0; i < jCount; i++) {
    const e = jOff + i * 0x0c;
    if (e + 0x0c > b.length) break;
    journal.push({
      strref: v.getUint32(e, true),
      time: v.getUint32(e + 4, true),
      chapter: b[e + 8],
      section: b[e + 10],
    });
  }
  return {
    gameTime: v.getUint32(0x08, true),
    gold: v.getUint32(0x18, true),
    reputation: v.getUint32(0x54, true) / 10,
    mainArea: resref(b, 0x40).toLowerCase(),
    party: npcs(b, v.getUint32(0x20, true), v.getUint32(0x24, true)),
    others: npcs(b, v.getUint32(0x30, true), v.getUint32(0x34, true)),
    globals,
    journal,
  };
}

/** Unpack BALDUR.SAV into file name → bytes. */
export function parseSav(b: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  if (latin1.decode(b.subarray(0, 8)) !== "SAV V1.0") {
    throw new Error("Not a SAV V1.0 file");
  }
  const v = view(b);
  let p = 8;
  while (p + 4 <= b.length) {
    const nameLen = v.getUint32(p, true);
    const name = resref(b, p + 4, nameLen).toLowerCase();
    p += 4 + nameLen;
    const compressed = v.getUint32(p + 4, true);
    p += 8;
    files.set(name, new Uint8Array(inflateSync(b.subarray(p, p + compressed))));
    p += compressed;
  }
  return files;
}

/** Decode a saved ARE file: containers (with type and position) and actors with embedded CREs. */
export function parseSavedArea(name: string, b: Uint8Array): SaveArea | null {
  if (b.length < 0x11c || latin1.decode(b.subarray(0, 8)) !== "AREAV1.0") {
    return null;
  }
  const v = view(b);
  const actorsOff = v.getUint32(0x54, true);
  const actorsCount = v.getUint16(0x58, true);
  const contOff = v.getUint32(0x70, true);
  const contCount = v.getUint16(0x74, true);
  const itemsCount = v.getUint16(0x76, true);
  const itemsOff = v.getUint32(0x78, true);
  const area = name.replace(/\.are$/, "");
  const containers: SaveContainer[] = [];
  for (let i = 0; i < contCount; i++) {
    const e = contOff + i * 0xc0;
    if (e + 0xc0 > b.length) break;
    const first = v.getUint32(e + 0x40, true);
    const n = v.getUint32(e + 0x44, true);
    const items: SaveItem[] = [];
    for (let j = first; j < first + n && j < itemsCount; j++) {
      const ie = itemsOff + j * 20;
      if (ie + 20 > b.length) break;
      const r = resref(b, ie).toLowerCase();
      if (r) items.push({ resref: r, charges: v.getUint16(ie + 0x0a, true) });
    }
    containers.push({
      name: resref(b, e, 32),
      type: v.getUint16(e + 0x24, true),
      x: v.getUint16(e + 0x20, true),
      y: v.getUint16(e + 0x22, true),
      items,
    });
  }
  const actors: SaveCreature[] = [];
  for (let i = 0; i < actorsCount; i++) {
    const e = actorsOff + i * 0x110;
    if (e + 0x110 > b.length) break;
    const creOff = v.getUint32(e + 0x88, true);
    const creSize = v.getUint32(e + 0x8c, true);
    const cre = creOff && creSize
      ? b.subarray(creOff, creOff + creSize)
      : new Uint8Array();
    // The engine overwrites the first letter of the CRE resref with '*' and keeps it at 0x2e.
    let creName = resref(b, e + 0x80).toLowerCase();
    if (creName.startsWith("*") && b[e + 0x2e]) {
      creName = String.fromCharCode(b[e + 0x2e]).toLowerCase() +
        creName.slice(1);
    }
    const c = creature(cre, resref(b, e, 32), area, creName);
    c.x = v.getUint16(e + 0x20, true);
    c.y = v.getUint16(e + 0x22, true);
    c.schedule = v.getUint32(e + 0x40, true);
    actors.push(c);
  }
  return { resref: area, containers, actors };
}

/** Decode a saved STO file's item list. */
export function parseSavedStore(b: Uint8Array): SaveItem[] {
  if (b.length < 0x9c || latin1.decode(b.subarray(0, 4)) !== "STOR") return [];
  const v = view(b);
  const off = v.getUint32(0x34, true);
  const count = v.getUint32(0x38, true);
  const items: SaveItem[] = [];
  for (let i = 0; i < count; i++) {
    const e = off + i * 28;
    if (e + 28 > b.length) break;
    const r = resref(b, e).toLowerCase();
    // 0x14 copies in stock, 0x18 non-zero = never runs out
    if (r) {
      items.push({
        resref: r,
        charges: v.getUint16(e + 0x0a, true),
        stock: v.getUint32(e + 0x18, true) ? -1 : v.getUint32(e + 0x14, true),
      });
    }
  }
  return items;
}

/** Read a save directory. */
export function readSave(dir: string): Save {
  const gam = parseGam(Deno.readFileSync(`${dir}/BALDUR.gam`));
  const files = parseSav(Deno.readFileSync(`${dir}/BALDUR.SAV`));
  const areas: SaveArea[] = [];
  const stores: Save["stores"] = [];
  const worldmap: Record<string, number> = {};
  for (const [name, bytes] of files) {
    if (name.endsWith(".wmp")) {
      for (const [r, f] of worldmapFlags(bytes)) {
        if (!(r in worldmap)) worldmap[r] = f;
      }
    }
    if (name.endsWith(".are")) {
      const a = parseSavedArea(name, bytes);
      if (a) areas.push(a);
    } else if (name.endsWith(".sto")) {
      stores.push({
        resref: name.replace(/\.sto$/, ""),
        items: parseSavedStore(bytes),
      });
    }
  }
  return { ...gam, areas, stores, worldmap };
}

/** A spell a creature knows (CRE known-spells list). */
export interface KnownSpell {
  resref: string;
  /** 1-based spell level. */
  level: number;
  type: "priest" | "wizard" | "innate";
}

/** Known spells from an embedded CRE (offset 0x2a0, count 0x2a4, 12-byte entries). */
export function knownSpells(b: Uint8Array): KnownSpell[] {
  if (b.length < 0x2d4 || latin1.decode(b.subarray(0, 8)) !== "CRE V1.0") {
    return [];
  }
  const v = view(b);
  const off = v.getUint32(0x2a0, true);
  const count = v.getUint32(0x2a4, true);
  const out: KnownSpell[] = [];
  for (let i = 0; i < count; i++) {
    const e = off + i * 12;
    if (e + 12 > b.length) break;
    const r = resref(b, e).toLowerCase();
    const t = v.getUint16(e + 10, true);
    if (r) {
      out.push({
        resref: r,
        level: v.getUint16(e + 8, true) + 1,
        type: t === 0 ? "priest" : t === 1 ? "wizard" : "innate",
      });
    }
  }
  return out;
}
