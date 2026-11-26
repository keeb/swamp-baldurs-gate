/**
 * Readers for Infinity Engine game data (Baldur's Gate Enhanced Edition / EET).
 *
 * Opens a game directory, resolves resources through `override/` first and
 * `chitin.key` + BIFF archives second (the same order the engine uses), and
 * decodes the file formats the lookup behaviors need: TLK, 2DA, IDS, ITM, SPL,
 * CRE, STO and ARE.
 *
 * @module
 */

/** Resource type codes used in chitin.key, by file extension. */
export const RES_TYPES: Record<string, number> = {
  bmp: 0x0001,
  bam: 0x03e8,
  wed: 0x03e9,
  tis: 0x03eb,
  mos: 0x03ec,
  itm: 0x03ed,
  spl: 0x03ee,
  bcs: 0x03ef,
  ids: 0x03f0,
  cre: 0x03f1,
  are: 0x03f2,
  dlg: 0x03f3,
  "2da": 0x03f4,
  gam: 0x03f5,
  sto: 0x03f6,
  wmp: 0x03f7,
  eff: 0x03f8,
};

const TYPE_EXT: Record<number, string> = Object.fromEntries(
  Object.entries(RES_TYPES).map(([k, v]) => [v, k]),
);

const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8");

/** Read a fixed-width, NUL-padded resource name. */
export function resref(b: Uint8Array, off: number, len = 8): string {
  let end = off;
  const max = Math.min(off + len, b.length);
  while (end < max && b[end] !== 0) end++;
  return latin1.decode(b.subarray(off, end)).trim();
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** A parsed 2DA table. */
export interface Table {
  /** Table name without extension, lowercase. */
  name: string;
  /** Default value from the second line. */
  defaultValue: string;
  /** Column headers. */
  columns: string[];
  /** Row name to cell values, in column order. */
  rows: Record<string, string[]>;
  /** Row names in file order. */
  rowOrder: string[];
}

/** Parse a 2DA text table. */
export function parse2da(name: string, bytes: Uint8Array): Table {
  const text = utf8.decode(bytes).replace(/\r/g, "");
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const defaultValue = (lines[1] ?? "").trim().split(/\s+/)[0] ?? "";
  const columns = (lines[2] ?? "").trim().split(/\s+/).filter((c) => c);
  const rows: Record<string, string[]> = {};
  const rowOrder: string[] = [];
  for (const line of lines.slice(3)) {
    const parts = line.trim().split(/\s+/);
    const key = parts.shift();
    if (!key) continue;
    rows[key] = parts;
    rowOrder.push(key);
  }
  return { name: name.toLowerCase(), defaultValue, columns, rows, rowOrder };
}

/** Look up a cell by row and column name, case-insensitively. */
export function cell(t: Table, row: string, col: string): string | null {
  const rk = t.rowOrder.find((r) => r.toLowerCase() === row.toLowerCase());
  const ci = t.columns.findIndex((c) => c.toLowerCase() === col.toLowerCase());
  if (rk === undefined || ci < 0) return null;
  return t.rows[rk][ci] ?? t.defaultValue;
}

/** Parse an IDS file into value → name. */
export function parseIds(bytes: Uint8Array): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of utf8.decode(bytes).replace(/\r/g, "").split("\n")) {
    const m = line.trim().match(/^(0x[0-9a-fA-F]+|-?\d+)\s+(\S+)/);
    if (!m) continue;
    const v = m[1].toLowerCase().startsWith("0x")
      ? parseInt(m[1], 16)
      : parseInt(m[1], 10);
    if (!out.has(v)) out.set(v, m[2]);
  }
  return out;
}

interface BifEntry {
  off: number;
  size: number;
}

interface Bif {
  path: string | null;
  file: Deno.FsFile | null;
  entries: Map<number, BifEntry> | null;
  broken: boolean;
}

/** An opened game directory. */
export class Game {
  /** Game root directory. */
  dir: string;
  private tlk: Uint8Array;
  private tlkCount: number;
  private tlkStrings: number;
  private overrideFiles = new Map<string, string>();
  private keyRes = new Map<string, { bif: number; idx: number }>();
  private bifs: Bif[] = [];
  private bifNames: string[] = [];
  /** Archives and override files that could not be read (each listed once, when first touched). */
  problems: string[] = [];

  private constructor(dir: string, tlk: Uint8Array) {
    this.dir = dir;
    this.tlk = tlk;
    const v = view(tlk);
    this.tlkCount = v.getUint32(10, true);
    this.tlkStrings = v.getUint32(14, true);
  }

  /** Open a game directory. `lang` is the folder under `lang/`, e.g. en_US. */
  static open(dir: string, lang = "en_US"): Game {
    const root = dir.replace(/\/$/, "");
    const tlkPath = Game.resolveCase(root, `lang/${lang}/dialog.tlk`);
    if (!tlkPath) {
      throw new Error(`dialog.tlk not found under ${root}/lang/${lang}`);
    }
    const g = new Game(root, Deno.readFileSync(tlkPath));
    const ovr = Game.resolveCase(root, "override");
    if (ovr) {
      for (const e of Deno.readDirSync(ovr)) {
        if (e.isFile) {
          g.overrideFiles.set(e.name.toLowerCase(), `${ovr}/${e.name}`);
        }
      }
    }
    const keyPath = Game.resolveCase(root, "chitin.key");
    if (!keyPath) throw new Error(`chitin.key not found in ${root}`);
    const key = Deno.readFileSync(keyPath);
    const kv = view(key);
    const bifCount = kv.getUint32(8, true);
    const resCount = kv.getUint32(12, true);
    const bifOff = kv.getUint32(16, true);
    const resOff = kv.getUint32(20, true);
    for (let i = 0; i < bifCount; i++) {
      const e = bifOff + i * 12;
      const nameOff = kv.getUint32(e + 4, true);
      const nameLen = kv.getUint16(e + 8, true);
      const name = resref(key, nameOff, nameLen).replace(/\\/g, "/").replace(
        /^[:/]+/,
        "",
      ).replace(/:/g, "/");
      g.bifNames.push(name);
      g.bifs.push({ path: null, file: null, entries: null, broken: false });
    }
    for (let i = 0; i < resCount; i++) {
      const e = resOff + i * 14;
      const name = resref(key, e, 8).toLowerCase();
      const type = kv.getUint16(e + 8, true);
      const loc = kv.getUint32(e + 10, true);
      const ext = TYPE_EXT[type];
      if (!ext || !name) continue;
      g.keyRes.set(`${name}.${ext}`, { bif: loc >>> 20, idx: loc & 0x3fff });
    }
    return g;
  }

  /** Resolve a relative path under root, ignoring letter case. */
  static resolveCase(root: string, rel: string): string | null {
    let cur = root;
    for (const part of rel.split("/").filter((p) => p)) {
      const direct = `${cur}/${part}`;
      try {
        Deno.statSync(direct);
        cur = direct;
        continue;
      } catch {
        // fall through to a case-insensitive scan
      }
      let found: string | null = null;
      try {
        for (const e of Deno.readDirSync(cur)) {
          if (e.name.toLowerCase() === part.toLowerCase()) {
            found = e.name;
            break;
          }
        }
      } catch {
        return null;
      }
      if (!found) return null;
      cur = `${cur}/${found}`;
    }
    return cur;
  }

  /** Release open archive handles. */
  close(): void {
    for (const b of this.bifs) {
      try {
        b.file?.close();
      } catch {
        // already closed
      }
      b.file = null;
    }
  }

  /** Resolve a string reference from dialog.tlk. */
  str(ref: number): string {
    if (ref < 0 || ref >= this.tlkCount || ref === 0xffffffff) return "";
    const e = 18 + ref * 26;
    const v = view(this.tlk);
    const off = v.getUint32(e + 18, true);
    const len = v.getUint32(e + 22, true);
    if (len === 0) return "";
    const start = this.tlkStrings + off;
    return utf8.decode(this.tlk.subarray(start, start + len));
  }

  /** All resource names (lowercase, no extension) of one type. */
  list(ext: string): string[] {
    const suffix = `.${ext.toLowerCase()}`;
    const names = new Set<string>();
    for (const k of this.overrideFiles.keys()) {
      if (k.endsWith(suffix)) names.add(k.slice(0, -suffix.length));
    }
    for (const k of this.keyRes.keys()) {
      if (k.endsWith(suffix)) names.add(k.slice(0, -suffix.length));
    }
    return [...names].sort();
  }

  /** Read a resource: override first, then the archives. */
  read(name: string, ext: string): Uint8Array | null {
    const key = `${name.toLowerCase()}.${ext.toLowerCase()}`;
    const ovr = this.overrideFiles.get(key);
    if (ovr) {
      try {
        return Deno.readFileSync(ovr);
      } catch (e) {
        this.problems.push(`${ovr}: ${(e as Error).message}`);
        return null;
      }
    }
    const loc = this.keyRes.get(key);
    if (!loc) return null;
    return this.readBif(loc.bif, loc.idx);
  }

  private readBif(bifIndex: number, fileIndex: number): Uint8Array | null {
    const bif = this.bifs[bifIndex];
    if (!bif || bif.broken) return null;
    if (!bif.entries) {
      const path = Game.resolveCase(this.dir, this.bifNames[bifIndex]);
      if (!path) {
        bif.broken = true;
        this.problems.push(`${this.bifNames[bifIndex]}: not found`);
        return null;
      }
      let file: Deno.FsFile | null = null;
      try {
        file = Deno.openSync(path, { read: true });
        const head = new Uint8Array(20);
        file.readSync(head);
        const sig = latin1.decode(head.subarray(0, 8));
        if (sig !== "BIFFV1  ") {
          // compressed archives (BIFC / "BIF V1.0") are not used by the EE games
          file.close();
          bif.broken = true;
          this.problems.push(`${path}: unsupported archive signature ${sig}`);
          return null;
        }
        const hv = view(head);
        const count = hv.getUint32(8, true);
        const tableOff = hv.getUint32(16, true);
        const table = new Uint8Array(count * 16);
        file.seekSync(tableOff, Deno.SeekMode.Start);
        let got = 0;
        while (got < table.length) {
          const n = file.readSync(table.subarray(got));
          if (n === null) break;
          got += n;
        }
        const tv = view(table);
        const entries = new Map<number, BifEntry>();
        for (let i = 0; i < count; i++) {
          const e = i * 16;
          const locator = tv.getUint32(e, true);
          entries.set(locator & 0x3fff, {
            off: tv.getUint32(e + 4, true),
            size: tv.getUint32(e + 8, true),
          });
        }
        bif.path = path;
        bif.file = file;
        bif.entries = entries;
      } catch (e) {
        try {
          file?.close();
        } catch {
          // already closed
        }
        bif.broken = true;
        this.problems.push(`${path}: ${(e as Error).message}`);
        return null;
      }
    }
    const entry = bif.entries.get(fileIndex);
    if (!entry || !bif.file) return null;
    const out = new Uint8Array(entry.size);
    bif.file.seekSync(entry.off, Deno.SeekMode.Start);
    let got = 0;
    while (got < out.length) {
      const n = bif.file.readSync(out.subarray(got));
      if (n === null) break;
      got += n;
    }
    return out;
  }

  /** Read and parse a 2DA table, or null when it does not exist. */
  table(name: string): Table | null {
    const b = this.read(name, "2da");
    return b ? parse2da(name, b) : null;
  }

  /** Read and parse an IDS file (value → name). */
  ids(name: string): Map<number, string> {
    const b = this.read(name, "ids");
    return b ? parseIds(b) : new Map();
  }
}

/** One effect from an item, spell or creature. */
export interface Effect {
  opcode: number;
  param1: number;
  param2: number;
  resource: string;
}

function readEffectsV1(b: Uint8Array, off: number, count: number): Effect[] {
  const out: Effect[] = [];
  const v = view(b);
  for (let i = 0; i < count; i++) {
    const e = off + i * 48;
    if (e + 48 > b.length) break;
    out.push({
      opcode: v.getUint16(e, true),
      param1: v.getInt32(e + 4, true),
      param2: v.getUint32(e + 8, true),
      resource: resref(b, e + 0x14),
    });
  }
  return out;
}

/** Weapon proficiency ids to names. */
export const PROFICIENCY: Record<number, string> = {
  89: "bastard-sword",
  90: "long-sword",
  91: "short-sword",
  92: "axe",
  93: "two-handed-sword",
  94: "katana",
  95: "scimitar",
  96: "dagger",
  97: "war-hammer",
  98: "spear",
  99: "halberd",
  100: "flail",
  101: "mace",
  102: "quarterstaff",
  103: "crossbow",
  104: "longbow",
  105: "shortbow",
  106: "dart",
  107: "sling",
  111: "two-handed-style",
  112: "sword-and-shield-style",
  113: "single-weapon-style",
  114: "two-weapon-style",
  115: "club",
};

/** Item type codes to names. */
export const ITEM_TYPE: Record<number, string> = {
  0: "misc",
  1: "amulet",
  2: "armor",
  3: "belt",
  4: "boots",
  5: "arrow",
  6: "gauntlets",
  7: "helm",
  8: "key",
  9: "potion",
  10: "ring",
  11: "scroll",
  12: "shield",
  13: "food",
  14: "bullet",
  15: "bow",
  16: "dagger",
  17: "mace",
  18: "sling",
  19: "short-sword",
  20: "large-sword",
  21: "war-hammer",
  22: "morning-star",
  23: "flail",
  24: "dart",
  25: "axe",
  26: "quarterstaff",
  27: "crossbow",
  28: "fist",
  29: "spear",
  30: "halberd",
  31: "bolt",
  32: "cloak",
  33: "gold",
  34: "gem",
  35: "wand",
  36: "container",
  37: "book",
  38: "familiar",
  39: "tattoo",
  40: "lenses",
  41: "buckler",
  42: "candle",
  44: "club",
  47: "large-shield",
  49: "medium-shield",
  53: "small-shield",
  55: "telescope",
  56: "bottle",
  57: "two-handed-sword",
  58: "bag",
  59: "pelt",
  60: "leather-armor",
  61: "studded-leather",
  62: "chain-mail",
  63: "splint-mail",
  64: "plate-mail",
  65: "full-plate",
  66: "hide-armor",
  67: "robe",
  69: "bastard-sword",
  70: "scarf",
  72: "hat",
  73: "gauntlet",
};

/** Usability bits: a set bit means the class, race or alignment cannot use the item. */
export const UNUSABLE_BITS: Record<string, number> = {
  chaotic: 0,
  evil: 1,
  good: 2,
  "neutral-ge": 3,
  lawful: 4,
  "neutral-lc": 5,
  bard: 6,
  cleric: 7,
  "cleric-mage": 8,
  "cleric-thief": 9,
  "cleric-ranger": 10,
  fighter: 11,
  "fighter-druid": 12,
  "fighter-mage": 13,
  "fighter-cleric": 14,
  "fighter-mage-cleric": 15,
  "fighter-mage-thief": 16,
  "fighter-thief": 17,
  mage: 18,
  "mage-thief": 19,
  paladin: 20,
  ranger: 21,
  thief: 22,
  elf: 23,
  dwarf: 24,
  "half-elf": 25,
  halfling: 26,
  human: 27,
  gnome: 28,
  monk: 29,
  druid: 30,
  "half-orc": 31,
};

const DAMAGE_TYPE: Record<number, string> = {
  0: "none",
  1: "piercing",
  2: "crushing",
  3: "slashing",
  4: "missile",
  5: "fist",
  6: "piercing-or-crushing",
  7: "piercing-or-slashing",
  8: "crushing-or-slashing",
  9: "crushing-missile",
};

/** Opcodes worth surfacing as a readable "equipped effect". */
const EFFECT_LABEL: Record<number, string> = {
  0: "armor class",
  1: "attacks per round",
  6: "charisma",
  10: "constitution",
  15: "dexterity",
  19: "intelligence",
  44: "strength",
  49: "wisdom",
  16: "haste",
  27: "acid resistance",
  28: "cold resistance",
  29: "electricity resistance",
  30: "fire resistance",
  31: "magic damage resistance",
  33: "save vs death",
  34: "save vs wands",
  35: "save vs polymorph",
  36: "save vs breath",
  37: "save vs spells",
  54: "to-hit bonus",
  73: "damage bonus",
  84: "magical fire resistance",
  85: "magical cold resistance",
  86: "slashing resistance",
  87: "crushing resistance",
  88: "piercing resistance",
  89: "missile resistance",
  98: "regeneration",
  126: "movement rate",
  166: "magic resistance",
  173: "poison resistance",
  325: "all saves",
};

/** A decoded item. */
export interface Item {
  resref: string;
  name: string;
  unidentifiedName: string;
  type: string;
  proficiency: string | null;
  group: string;
  enchantment: number;
  price: number;
  weight: number;
  twoHanded: boolean;
  droppable: boolean;
  magical: boolean;
  cursed: boolean;
  unusableBits: number;
  /** Kit usability bits (bytes 0x29/0x2b/0x2d/0x2f as one mask); a kit can't use the item when its kitlist UNUSABLE mask overlaps. */
  kitUnusable: number;
  minStrength: number;
  attack: {
    kind: string;
    dice: string;
    average: number;
    thac0: number;
    speed: number;
    damageType: string;
    range: number;
  } | null;
  armorClass: number | null;
  equipped: string[];
  description: string;
}

/** Decode an ITM file. Returns null when it is not an item. */
export function parseItem(g: Game, name: string, b: Uint8Array): Item | null {
  if (b.length < 0x72 || latin1.decode(b.subarray(0, 4)) !== "ITM ") {
    return null;
  }
  const v = view(b);
  const flags = v.getUint32(0x18, true);
  const typeCode = v.getUint16(0x1c, true);
  const profCode = b[0x31];
  const idName = g.str(v.getUint32(0x0c, true));
  const unidName = g.str(v.getUint32(0x08, true));
  const desc = g.str(v.getUint32(0x54, true)) || g.str(v.getUint32(0x50, true));
  const extOff = v.getUint32(0x64, true);
  const extCount = v.getUint16(0x68, true);
  const featOff = v.getUint32(0x6a, true);
  const equipIdx = v.getUint16(0x6e, true);
  const equipCount = v.getUint16(0x70, true);
  let attack: Item["attack"] = null;
  for (let i = 0; i < extCount; i++) {
    const e = extOff + i * 0x38;
    if (e + 0x38 > b.length) break;
    const kindCode = b[e];
    if (kindCode !== 1 && kindCode !== 2 && kindCode !== 4) continue;
    const sides = b[e + 0x16];
    const dice = b[e + 0x18];
    const bonus = v.getInt16(e + 0x1a, true);
    const text = dice > 0
      ? `${dice}d${sides}${
        bonus > 0 ? `+${bonus}` : bonus < 0 ? `${bonus}` : ""
      }`
      : bonus !== 0
      ? `${bonus}`
      : "-";
    attack = {
      kind: kindCode === 1 ? "melee" : kindCode === 2 ? "ranged" : "launcher",
      dice: text,
      average: dice * (sides + 1) / 2 + bonus,
      thac0: v.getInt16(e + 0x14, true),
      speed: b[e + 0x12],
      damageType: DAMAGE_TYPE[v.getUint16(e + 0x1c, true)] ?? "other",
      range: v.getUint16(e + 0x0e, true),
    };
    break;
  }
  const effects = readEffectsV1(b, featOff + equipIdx * 48, equipCount);
  let armorClass: number | null = null;
  const equipped: string[] = [];
  for (const fx of effects) {
    const label = EFFECT_LABEL[fx.opcode];
    if (!label) continue;
    if (fx.opcode === 0 && fx.param2 === 16) {
      armorClass = fx.param1;
      continue;
    }
    const stat = [6, 10, 15, 19, 44, 49].includes(fx.opcode);
    const mode =
      fx.param2 === 1 && (stat || fx.opcode === 1 || fx.opcode === 126)
        ? "set to "
        : fx.param1 >= 0
        ? "+"
        : "";
    equipped.push(`${label} ${mode}${fx.param1}`);
  }
  const proficiency = PROFICIENCY[profCode] ?? null;
  const type = ITEM_TYPE[typeCode] ?? `type-${typeCode}`;
  return {
    resref: name.toLowerCase(),
    name: idName || unidName,
    unidentifiedName: unidName,
    type,
    proficiency,
    group: attack && proficiency ? proficiency : type,
    enchantment: v.getUint32(0x60, true),
    price: v.getUint32(0x34, true),
    weight: v.getUint32(0x4c, true),
    twoHanded: (flags & 0x2) !== 0,
    droppable: (flags & 0x4) !== 0,
    magical: (flags & 0x40) !== 0,
    cursed: (flags & 0x10) !== 0,
    unusableBits: v.getUint32(0x1e, true),
    kitUnusable:
      ((b[0x29] << 24) | (b[0x2b] << 16) | (b[0x2d] << 8) | b[0x2f]) >>> 0,
    minStrength: v.getUint16(0x26, true),
    attack,
    armorClass,
    equipped,
    description: desc,
  };
}

const SPELL_TYPE: Record<number, string> = {
  0: "special",
  1: "wizard",
  2: "priest",
  3: "psionic",
  4: "innate",
  5: "bard-song",
};

const SCHOOL: Record<number, string> = {
  0: "none",
  1: "abjuration",
  2: "conjuration",
  3: "divination",
  4: "enchantment",
  5: "illusion",
  6: "invocation",
  7: "necromancy",
  8: "alteration",
  9: "generalist",
};

/** A decoded spell. */
export interface Spell {
  resref: string;
  name: string;
  type: string;
  level: number;
  school: string;
  description: string;
}

/** Decode a SPL file. */
export function parseSpell(g: Game, name: string, b: Uint8Array): Spell | null {
  if (b.length < 0x72 || latin1.decode(b.subarray(0, 4)) !== "SPL ") {
    return null;
  }
  const v = view(b);
  return {
    resref: name.toLowerCase(),
    name: g.str(v.getUint32(0x08, true)),
    type: SPELL_TYPE[v.getUint16(0x1c, true)] ?? "other",
    level: v.getUint32(0x34, true),
    school: SCHOOL[b[0x25]] ?? "other",
    description: g.str(v.getUint32(0x50, true)),
  };
}

/** A decoded creature. */
export interface Creature {
  resref: string;
  name: string;
  scriptName: string;
  dialog: string;
  raceId: number;
  classId: number;
  kitId: number;
  alignmentId: number;
  /** Items not flagged undroppable: the ones a kill can actually loot. */
  droppableItems: string[];
  /** EA.IDS allegiance (2 = PC, 128 = neutral, 255 = enemy). */
  allegiance: number;
  /** GENDER.IDS value (1 male, 2 female, …). */
  genderId: number;
  levels: number[];
  xp: number;
  /** Experience the party gets for killing it (CRE 0x14). */
  xpValue: number;
  maxHp: number;
  stats: {
    str: number;
    strExtra: number;
    dex: number;
    con: number;
    int: number;
    wis: number;
    cha: number;
  };
  thiefSkills: {
    openLocks: number;
    findTraps: number;
    pickPockets: number;
    moveSilently: number;
    hideInShadows: number;
    setTraps: number;
    detectIllusion: number;
  };
  proficiencies: Record<string, number>;
  items: string[];
}

/** Decode a CRE file (V1.0 only). */
export function parseCreature(
  g: Game,
  name: string,
  b: Uint8Array,
): Creature | null {
  if (b.length < 0x2d4 || latin1.decode(b.subarray(0, 8)) !== "CRE V1.0") {
    return null;
  }
  const v = view(b);
  const effV2 = b[0x33] === 1;
  const effOff = v.getUint32(0x2c4, true);
  const effCount = v.getUint32(0x2c8, true);
  const proficiencies: Record<string, number> = {};
  for (let i = 0; i < effCount; i++) {
    let opcode: number, p1: number, p2: number;
    if (effV2) {
      const e = effOff + i * 264;
      if (e + 264 > b.length) break;
      opcode = v.getUint32(e + 8, true);
      p1 = v.getInt32(e + 0x14, true);
      p2 = v.getUint32(e + 0x18, true);
    } else {
      const e = effOff + i * 48;
      if (e + 48 > b.length) break;
      opcode = v.getUint16(e, true);
      p1 = v.getInt32(e + 4, true);
      p2 = v.getUint32(e + 8, true);
    }
    if (opcode !== 233) continue;
    const prof = PROFICIENCY[p2 & 0xff];
    if (prof) proficiencies[prof] = p1 & 7;
  }
  const itemsOff = v.getUint32(0x2bc, true);
  const itemsCount = v.getUint32(0x2c0, true);
  const items: string[] = [];
  const droppableItems: string[] = [];
  for (let i = 0; i < itemsCount; i++) {
    const e = itemsOff + i * 20;
    if (e + 20 > b.length) break;
    const r = resref(b, e).toLowerCase();
    if (r) items.push(r);
    // CRE item flags: bit 1 unstealable, bit 3 undroppable (not left on the body)
    if (r && !(v.getUint32(e + 0x10, true) & 0x8)) droppableItems.push(r);
  }
  const kitRaw = v.getUint32(0x244, true);
  return {
    resref: name.toLowerCase(),
    name: g.str(v.getUint32(0x08, true)),
    scriptName: resref(b, 0x280, 32),
    dialog: resref(b, 0x2cc).toLowerCase(),
    raceId: b[0x272],
    classId: b[0x273],
    kitId: (kitRaw >>> 16) !== 0 ? kitRaw >>> 16 : kitRaw & 0xffff,
    alignmentId: b[0x27b],
    allegiance: b[0x270],
    genderId: b[0x275],
    levels: [b[0x234], b[0x235], b[0x236]],
    xp: v.getUint32(0x18, true),
    xpValue: v.getUint32(0x14, true),
    maxHp: v.getUint16(0x26, true),
    stats: {
      str: b[0x238],
      strExtra: b[0x239],
      int: b[0x23a],
      wis: b[0x23b],
      dex: b[0x23c],
      con: b[0x23d],
      cha: b[0x23e],
    },
    thiefSkills: {
      hideInShadows: b[0x45],
      detectIllusion: b[0x64],
      setTraps: b[0x65],
      openLocks: b[0x67],
      moveSilently: b[0x68],
      findTraps: b[0x69],
      pickPockets: b[0x6a],
    },
    proficiencies,
    items,
    droppableItems,
  };
}

/** A decoded store. */
export interface Store {
  resref: string;
  name: string;
  /** True for bags of holding and similar containers, which use the store format. */
  isBag: boolean;
  /** Copies in stock per item resref; -1 = infinite. */
  stock: Record<string, number>;
  /** % of an item's base price the store charges (before reputation/charisma). */
  priceMarkup: number;
  /** % of base price the store pays when you sell. */
  buybackMarkup: number;
  items: string[];
}

/** Decode a STO file. */
export function parseStore(g: Game, name: string, b: Uint8Array): Store | null {
  if (b.length < 0x9c || latin1.decode(b.subarray(0, 4)) !== "STOR") {
    return null;
  }
  const v = view(b);
  const off = v.getUint32(0x34, true);
  const count = v.getUint32(0x38, true);
  const items: string[] = [];
  const stock: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    const e = off + i * 28;
    if (e + 28 > b.length) break;
    const r = resref(b, e).toLowerCase();
    if (!r) continue;
    items.push(r);
    // 0x14 copies in stock, 0x18 non-zero = never runs out (-1)
    const n = v.getUint32(e + 0x18, true) ? -1 : v.getUint32(e + 0x14, true);
    stock[r] = stock[r] === -1 || n === -1 ? -1 : (stock[r] ?? 0) + n;
  }
  return {
    resref: name.toLowerCase(),
    name: g.str(v.getUint32(0x0c, true)),
    stock,
    isBag: v.getUint32(0x08, true) === 5,
    // STO 0x14: % of base price you pay; 0x10: % the store pays you (verified: Feldepost 150/67)
    priceMarkup: v.getUint32(0x14, true),
    buybackMarkup: v.getUint32(0x10, true),
    items,
  };
}

/** What an area holds: placed creatures and container contents. */
export interface Area {
  resref: string;
  actors: string[];
  containers: { name: string; items: string[] }[];
  /** Destination areas of travel regions (exits). */
  exits: string[];
  /** Travel regions by name and destination (a script can switch a region on or off by name). */
  regions: { name: string; dest: string }[];
}

/**
 * EET's area dictionary (`eet/other/cpmvars/eet_cpmvars.tpa`): area resref → readable
 * name, e.g. `Candlekeep_Inn_L1` → "Candlekeep — Inn — L1". Empty when not an EET install.
 */
export function eetAreaNames(gameDir: string): Map<string, string> {
  const names = new Map<string, string>();
  const path = Game.resolveCase(gameDir, "eet/other/cpmvars/eet_cpmvars.tpa");
  if (!path) return names;
  const text = Deno.readTextFileSync(path);
  for (
    const m of text.matchAll(
      /OUTER_SPRINT\s+"([^"]+)"\s+"((?:BG|BD|AR|OH)[0-9A-Z]{4})"/g,
    )
  ) {
    const r = m[2].toLowerCase();
    if (names.has(r)) continue;
    const pretty = m[1].split("_").map((part) =>
      part.replace(/([a-z])([A-Z])/g, "$1 $2").replace(
        /([A-Z]+)([A-Z][a-z])/g,
        "$1 $2",
      )
    ).join(" — ");
    names.set(r, pretty);
  }
  return names;
}

/** Decode a WMP file: area resref → display name (caption, else tooltip, else long name). */
export function parseWorldmap(g: Game, b: Uint8Array): Map<string, string> {
  const names = new Map<string, string>();
  if (b.length < 0x10 || latin1.decode(b.subarray(0, 8)) !== "WMAPV1.0") {
    return names;
  }
  const v = view(b);
  const mapCount = v.getUint32(0x08, true);
  const mapOff = v.getUint32(0x0c, true);
  for (let m = 0; m < mapCount; m++) {
    const me = mapOff + m * 0xb8;
    if (me + 0xb8 > b.length) break;
    const areaCount = v.getUint32(me + 0x20, true);
    const areaOff = v.getUint32(me + 0x24, true);
    for (let i = 0; i < areaCount; i++) {
      const e = areaOff + i * 0xf0;
      if (e + 0xf0 > b.length) break;
      const r = resref(b, e).toLowerCase();
      if (!r || names.get(r)) continue;
      const caption = v.getUint32(e + 0x40, true);
      const tooltip = v.getUint32(e + 0x44, true);
      // unnamed world-map areas are kept as "" so callers can tell them apart
      names.set(r, g.str(caption) || g.str(tooltip));
    }
  }
  return names;
}

/** World-map travel edge: from an area, leaving by one map edge, to another area. */
export interface WorldEdge {
  to: string;
  /** Edge of the source area you walk off: north, west, south, east. */
  dir: "north" | "west" | "south" | "east";
}

/** Decode a WMP file's travel links: area resref → edges (destination and the edge you leave by). */
export function worldmapEdges(b: Uint8Array): Map<string, WorldEdge[]> {
  const links = new Map<string, WorldEdge[]>();
  if (b.length < 0x10 || latin1.decode(b.subarray(0, 8)) !== "WMAPV1.0") {
    return links;
  }
  const v = view(b);
  const DIRS = ["north", "west", "south", "east"] as const;
  const mapCount = v.getUint32(0x08, true);
  const mapOff = v.getUint32(0x0c, true);
  for (let m = 0; m < mapCount; m++) {
    const me = mapOff + m * 0xb8;
    if (me + 0xb8 > b.length) break;
    const areaCount = v.getUint32(me + 0x20, true);
    const areaOff = v.getUint32(me + 0x24, true);
    const linkOff = v.getUint32(me + 0x28, true);
    const names: string[] = [];
    for (let i = 0; i < areaCount; i++) {
      names.push(resref(b, areaOff + i * 0xf0).toLowerCase());
    }
    for (let i = 0; i < areaCount; i++) {
      const e = areaOff + i * 0xf0;
      const out = links.get(names[i]) ?? [];
      for (let k = 0; k < 4; k++) {
        const first = v.getUint32(e + 0x50 + k * 8, true);
        const n = v.getUint32(e + 0x54 + k * 8, true);
        for (let j = 0; j < n; j++) {
          const l = linkOff + (first + j) * 0xd8;
          if (l + 4 > b.length) break;
          const dst = names[v.getUint32(l, true)];
          if (
            dst && dst !== names[i] &&
            !out.some((x) => x.to === dst && x.dir === DIRS[k])
          ) out.push({ to: dst, dir: DIRS[k] });
        }
      }
      if (names[i]) links.set(names[i], out);
    }
  }
  return links;
}

/** World-map area flags by resref (WMP area 0x30: 1 visible, 2 revealed from a linked area, 4 can travel, 8 visited). */
export function worldmapFlags(b: Uint8Array): Map<string, number> {
  const flags = new Map<string, number>();
  if (b.length < 0x10 || latin1.decode(b.subarray(0, 8)) !== "WMAPV1.0") {
    return flags;
  }
  const v = view(b);
  const mapCount = v.getUint32(0x08, true);
  const mapOff = v.getUint32(0x0c, true);
  for (let m = 0; m < mapCount; m++) {
    const me = mapOff + m * 0xb8;
    if (me + 0xb8 > b.length) break;
    const areaCount = v.getUint32(me + 0x20, true);
    const areaOff = v.getUint32(me + 0x24, true);
    for (let i = 0; i < areaCount; i++) {
      const e = areaOff + i * 0xf0;
      if (e + 0xf0 > b.length) break;
      const r = resref(b, e).toLowerCase();
      if (r && !flags.has(r)) flags.set(r, v.getUint32(e + 0x30, true));
    }
  }
  return flags;
}

/** Decode an ARE file. */
export function parseArea(name: string, b: Uint8Array): Area | null {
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
  const actors: string[] = [];
  for (let i = 0; i < actorsCount; i++) {
    const e = actorsOff + i * 0x110;
    if (e + 0x110 > b.length) break;
    const r = resref(b, e + 0x80).toLowerCase();
    if (r) actors.push(r);
  }
  const containers: Area["containers"] = [];
  for (let i = 0; i < contCount; i++) {
    const e = contOff + i * 0xc0;
    if (e + 0xc0 > b.length) break;
    const first = v.getUint32(e + 0x40, true);
    const n = v.getUint32(e + 0x44, true);
    const items: string[] = [];
    for (let j = first; j < first + n && j < itemsCount; j++) {
      const ie = itemsOff + j * 20;
      if (ie + 20 > b.length) break;
      const r = resref(b, ie).toLowerCase();
      if (r) items.push(r);
    }
    if (items.length) containers.push({ name: resref(b, e, 32), items });
  }
  const regionCount = v.getUint16(0x5a, true);
  const regionOff = v.getUint32(0x5c, true);
  const exits: string[] = [];
  const regions: { name: string; dest: string }[] = [];
  for (let i = 0; i < regionCount; i++) {
    const e = regionOff + i * 0xc4;
    if (e + 0xc4 > b.length) break;
    if (v.getUint16(e + 0x20, true) !== 2) continue; // travel region
    const dest = resref(b, e + 0x38).toLowerCase();
    if (dest && !exits.includes(dest)) exits.push(dest);
    if (dest) regions.push({ name: resref(b, e, 32).toLowerCase(), dest });
  }
  return { resref: name.toLowerCase(), actors, containers, exits, regions };
}

/** Which part of the saga an area belongs to, from its resource name. */
export function campaignOf(area: string): string {
  const a = area.toLowerCase();
  if (a.startsWith("bg")) return "bg1";
  if (a.startsWith("bd")) return "sod";
  if (a.startsWith("oh")) return "ee";
  const m = a.match(/^ar(\d{4})/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 5000 || n === 4000 || n === 4500) return "tob";
    if (n >= 3000 && n < 3030) return "watchers-keep";
    return "bg2";
  }
  return "mod";
}

/** Make a string safe as a data name: lowercase, hyphens. */
export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") ||
    "unnamed";
}
