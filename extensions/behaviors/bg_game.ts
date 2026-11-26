/**
 * Indexes a Baldur's Gate (Enhanced Edition / EET) install and answers
 * engine-rule questions straight from the game's own files.
 *
 *   sync    — parse every item, spell, kit, joinable companion and store, work
 *             out where each item can be found, and store the lot as data.
 *   tables  — list the game's 2DA rule tables.
 *   table   — show one 2DA rule table.
 *   build   — compute THAC0, saves, attacks per round and bonuses for a
 *             class/kit/level/stat line from the installed rule tables.
 *
 * The lookup behaviors (`@keeb/bg-lookup`) read what `sync` wrote.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type Area,
  campaignOf,
  cell,
  type Creature,
  eetAreaNames,
  Game,
  type Item,
  parseArea,
  parseCreature,
  parseItem,
  parseSpell,
  parseStore,
  parseWorldmap,
  PROFICIENCY,
  slug,
  type Spell,
  type Table,
  worldmapEdges,
} from "./_lib/ie.ts";
import { knownSpells, readSave } from "./_lib/save.ts";
import {
  chooseOrientation,
  parseAreaLayout,
  renderMap,
  scriptSpawns,
  wedSize,
} from "./_lib/map.ts";

const GlobalArgsSchema = z.object({
  gameDir: z.string().default("/games/bg-eet/eet").describe(
    "Game directory (the one holding chitin.key)",
  ),
  lang: z.string().default("en_US").describe("Language folder under lang/"),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const LocationSchema = z.object({
  kind: z.enum(["store", "bag", "container", "creature", "dialogue", "script"]),
  name: z.string(),
  resref: z.string(),
  area: z.string().nullable(),
  areaName: z.string().nullable().optional(),
  campaign: z.string().nullable(),
  /** Creature sources: allegiance from EA.IDS (`enemy`, `neutral`, `ally`, …); taking the item means killing or pickpocketing. */
  allegiance: z.string().optional(),
  /** Creature sources: the creature is a joinable companion (the item is their own gear). */
  companion: z.boolean().optional(),
});

const AreasSchema = z.object({
  generatedAt: z.string(),
  count: z.number(),
  areas: z.array(z.object({
    resref: z.string(),
    /** eetName, else mapName. */
    name: z.string().nullable(),
    /** From EET's area dictionary. */
    eetName: z.string().nullable(),
    /** World-map caption of this area, or of the nearest world-map area it is entered from. */
    mapName: z.string().nullable(),
    /** The world-map area this one is reached from; equals resref for world-map areas. */
    parent: z.string().nullable(),
    campaign: z.string(),
    /** World-map areas only: world-map areas you can travel to directly. */
    links: z.array(z.string()).optional(),
    /** World-map areas only: the same links with the map edge you leave by. */
    edges: z.array(z.object({ to: z.string(), dir: z.string() })).optional(),
    /** Interiors behind an entrance the area script keeps switched off until a quest variable is set. */
    gatedBy: z.object({
      area: z.string().describe("Area holding the entrance"),
      region: z.string().describe(
        "Travel region switched by TriggerActivation",
      ),
      vars: z.array(z.string()).describe(
        "Variables the switch-on condition reads (scope + name, e.g. GLOBALL#CultistsQuest)",
      ),
      openedBy: z.array(
        z.object({
          kind: z.string(),
          name: z.string(),
          resref: z.string(),
          area: z.string().nullable(),
        }),
      ),
    }).optional(),
    /** Dialogue and scripts that put this area on the world map (RevealAreaOnMap). */
    revealedBy: z.array(
      z.object({
        kind: z.string(),
        name: z.string(),
        resref: z.string(),
        area: z.string().nullable(),
      }),
    ).optional(),
    /** Creatures placed in the area or spawned by its script that give kill XP. */
    creatures: z.array(z.object({
      cre: z.string(),
      name: z.string(),
      /** Kill XP from the CRE, before any install-wide XP scaling. */
      xp: z.number(),
      allegiance: z.string(),
      count: z.number(),
    })).optional(),
  })),
});

const ItemSchema = z.object({
  resref: z.string(),
  name: z.string(),
  unidentifiedName: z.string(),
  type: z.string(),
  /** Weapon proficiency, null for non-weapons. */
  proficiency: z.string().nullable(),
  group: z.string(),
  enchantment: z.number(),
  price: z.number(),
  weight: z.number(),
  twoHanded: z.boolean(),
  droppable: z.boolean(),
  magical: z.boolean(),
  cursed: z.boolean(),
  /** Class, race and alignment usability bits (UNUSABLE_BITS). */
  unusableBits: z.number(),
  /** Kit usability bits (bytes 0x29/0x2b/0x2d/0x2f as one mask). */
  kitUnusable: z.number(),
  minStrength: z.number(),
  attack: z.object({
    kind: z.string(),
    dice: z.string(),
    average: z.number(),
    thac0: z.number(),
    speed: z.number(),
    damageType: z.string(),
    range: z.number(),
  }).nullable(),
  armorClass: z.number().nullable(),
  /** Effects applied while equipped, as readable lines. */
  equipped: z.array(z.string()),
  description: z.string(),
  where: z.array(LocationSchema),
  /** Every area any source of this item is in (all sources, not just the first MAX_LOCATIONS). */
  areas: z.array(z.string()).optional(),
  whereCount: z.number(),
  /** Dialogues and scripts whose actions take or destroy the item. */
  takenBy: z.array(LocationSchema.extend({ action: z.string() })),
  takenByCount: z.number(),
  campaigns: z.array(z.string()),
});

const ItemGroupSchema = z.object({
  generatedAt: z.string(),
  group: z.string(),
  count: z.number(),
  items: z.array(ItemSchema),
});

const SpellGroupSchema = z.object({
  generatedAt: z.string(),
  type: z.string(),
  count: z.number(),
  spells: z.array(z.object({
    resref: z.string(),
    name: z.string(),
    type: z.string(),
    level: z.number(),
    school: z.string(),
    description: z.string(),
  })),
});

const KitSchema = z.object({
  name: z.string(),
  rowName: z.string(),
  className: z.string(),
  classId: z.number(),
  kitId: z.number(),
  isBaseClass: z.boolean(),
  description: z.string(),
  proficiencyCaps: z.record(z.string(), z.number()),
  alignments: z.array(z.string()),
  hitPointTable: z.string().nullable(),
  /** kitlist.2da UNUSABLE mask: items whose kitUnusable overlaps it are banned for the kit. */
  unusableMask: z.number().optional(),
  abilities: z.array(z.object({
    level: z.number(),
    kind: z.string(),
    resref: z.string(),
    name: z.string(),
  })),
});

const KitsSchema = z.object({
  generatedAt: z.string(),
  count: z.number(),
  kits: z.array(KitSchema),
});

const NpcSchema = z.object({
  scriptName: z.string(),
  name: z.string(),
  race: z.string(),
  gender: z.string(),
  className: z.string(),
  kit: z.string().nullable(),
  alignment: z.string(),
  stats: z.record(z.string(), z.number()),
  areas: z.array(z.string()),
  areaNames: z.array(z.string()),
  campaigns: z.array(z.string()),
  variants: z.array(z.object({
    resref: z.string(),
    kit: z.string().nullable(),
    gender: z.string(),
    levels: z.array(z.number()),
    xp: z.number(),
    maxHp: z.number(),
    proficiencies: z.record(z.string(), z.number()),
    thiefSkills: z.record(z.string(), z.number()),
    items: z.array(z.string()),
  })),
});

const NpcsSchema = z.object({
  generatedAt: z.string(),
  count: z.number(),
  npcs: z.array(NpcSchema),
});

const StoresSchema = z.object({
  generatedAt: z.string(),
  count: z.number(),
  stores: z.array(z.object({
    resref: z.string(),
    name: z.string(),
    /** Area of a creature whose dialogue opens this store (null if none is placed). */
    area: z.string().nullable().optional(),
    areaName: z.string().nullable().optional(),
    campaign: z.string().nullable().optional(),
    /** % of base price charged (multiply by repmodst at your reputation). */
    priceMarkup: z.number().optional(),
    /** % of base price paid when you sell. */
    buybackMarkup: z.number().optional(),
    items: z.array(
      z.object({
        resref: z.string(),
        name: z.string(),
        stock: z.number().optional(),
      }),
    ),
  })),
});

const MetaSchema = z.object({
  generatedAt: z.string(),
  gameDir: z.string(),
  seconds: z.number(),
  counts: z.record(z.string(), z.number()),
  itemGroups: z.record(z.string(), z.number()),
  spellTypes: z.record(z.string(), z.number()),
  tables: z.array(z.string()),
});

const TableSchema = z.object({
  generatedAt: z.string(),
  name: z.string(),
  columns: z.array(z.string()),
  rows: z.record(z.string(), z.array(z.string())),
});

const TableListSchema = z.object({
  generatedAt: z.string(),
  query: z.string().nullable(),
  count: z.number(),
  tables: z.array(z.string()),
});

const BuildSchema = z.object({
  generatedAt: z.string(),
  input: z.record(z.string(), z.unknown()),
  thac0: z.record(z.string(), z.unknown()),
  attacksPerRound: z.record(z.string(), z.unknown()),
  damageBonus: z.record(z.string(), z.unknown()),
  saves: z.record(z.string(), z.unknown()),
  hitPoints: z.record(z.string(), z.unknown()),
  proficiency: z.record(z.string(), z.unknown()),
  experience: z.record(z.string(), z.unknown()),
  notes: z.array(z.string()),
});

const MapSchema = z.object({
  generatedAt: z.string(),
  area: z.string(),
  areaName: z.string().nullable(),
  /** Full area size in pixels (marker coordinates use this space). */
  width: z.number(),
  height: z.number(),
  out: z.string(),
  markers: z.array(
    z.object({
      x: z.number(),
      y: z.number(),
      label: z.string(),
      color: z.string(),
      kind: z.string(),
    }),
  ),
  notFound: z.array(z.string()),
});

const SavesSchema = z.object({
  generatedAt: z.string(),
  saveDir: z.string(),
  item: z.string().nullable(),
  vars: z.string().nullable(),
  saves: z.array(z.object({
    name: z.string(),
    savedAt: z.string(),
    gameTime: z.number(),
    gold: z.number().optional(),
    reputation: z.number().optional(),
    mainArea: z.string(),
    party: z.array(z.object({
      name: z.string(),
      xp: z.number(),
      area: z.string(),
      className: z.string().optional(),
      /** kitlist.2da kit id (match game/kits kitId); 0 = no kit. */
      kitId: z.number().optional(),
      levels: z.array(z.number()).optional(),
      stats: z.record(z.string(), z.number()).optional(),
      proficiencies: z.record(z.string(), z.number()).optional(),
      race: z.string().optional(),
      alignment: z.string().optional(),
      thiefSkills: z.record(z.string(), z.number()).optional(),
      /** Spells in the character's book (wizard), granted list (priest) and innate abilities. */
      spells: z.array(
        z.object({
          resref: z.string(),
          name: z.string(),
          level: z.number(),
          type: z.string(),
        }),
      ).optional(),
      /** Everything carried, with the slot holding it (`armor`, `weapon1`, `inventory3`, …). */
      items: z.array(z.object({
        slot: z.string().nullable(),
        resref: z.string(),
        name: z.string(),
        charges: z.number(),
      })).optional(),
      /** Contents of bags this member carries (only bags whose contents the save records). */
      bags: z.array(z.object({
        resref: z.string(),
        name: z.string(),
        items: z.array(z.string()),
      })).optional(),
    })),
    /** Where the item is: party member, bag, ground pile/container, NPC or area actor. */
    found: z.array(z.object({
      kind: z.enum(["party", "bag", "container", "npc", "actor"]),
      item: z.string(),
      itemName: z.string(),
      holder: z.string(),
      area: z.string().nullable(),
      detail: z.string().nullable(),
    })),
    globals: z.record(z.string(), z.number()),
    journal: z.array(z.string()),
    /** With world=true, newest save only: per visited area, what containers and creatures still hold. */
    /** With world=true, newest save only: world-map flags by area (1 visible, 2 revealed from a linked area, 4 can travel, 8 visited). */
    worldmap: z.record(z.string(), z.number()).optional(),
    /** With world=true, newest save only: stores (and bags) whose contents the save holds — what is on sale now, by store resref; -1 = never runs out. */
    stores: z.record(
      z.string(),
      z.array(z.object({ resref: z.string(), stock: z.number() })),
    ).optional(),
    world: z.record(
      z.string(),
      z.object({
        containers: z.array(
          z.object({ name: z.string(), items: z.array(z.string()) }),
        ),
        actors: z.array(
          z.object({
            cre: z.string(),
            name: z.string(),
            hp: z.number(),
            x: z.number().optional(),
            y: z.number().optional(),
            items: z.array(z.string()),
          }),
        ),
      }),
    ).optional(),
    /** With here=true: everything in the area the party is in (mainArea). */
    here: z.object({
      area: z.string(),
      areaName: z.string().nullable(),
      containers: z.array(z.object({
        name: z.string(),
        kind: z.string(),
        x: z.number(),
        y: z.number(),
        items: z.array(z.string()),
      })),
      actors: z.array(z.object({
        name: z.string(),
        cre: z.string(),
        hp: z.number(),
        x: z.number(),
        y: z.number(),
        /** Hours of the day the actor is present (appearance schedule bits); 24 entries = always. */
        hours: z.array(z.number()),
        items: z.array(z.string()),
      })),
      /** In-game hour when saved (game time / 300 % 24). */
      hour: z.number(),
    }).nullable().optional(),
  })),
});

type Location = z.infer<typeof LocationSchema>;
type Handle = { name: string };
type WriteCtx = {
  globalArgs: GlobalArgs;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
};

/** Warn about every archive or override file the run could not read. */
function warnProblems(g: Game, context: WriteCtx): void {
  for (const p of g.problems) {
    context.logger.warning(
      "Unreadable game file, its resources are skipped: {problem}",
      {
        problem: p,
      },
    );
  }
}

const CLASS_NAMES: Record<number, string> = {
  1: "MAGE",
  2: "FIGHTER",
  3: "CLERIC",
  4: "THIEF",
  5: "BARD",
  6: "PALADIN",
  7: "FIGHTER_MAGE",
  8: "FIGHTER_CLERIC",
  9: "FIGHTER_THIEF",
  10: "FIGHTER_MAGE_THIEF",
  11: "DRUID",
  12: "RANGER",
  13: "MAGE_THIEF",
  14: "CLERIC_MAGE",
  15: "CLERIC_THIEF",
  16: "FIGHTER_DRUID",
  17: "FIGHTER_MAGE_CLERIC",
  18: "CLERIC_RANGER",
  19: "SORCERER",
  20: "MONK",
  21: "SHAMAN",
};

const ALIGN_COLUMNS: Record<string, string> = {
  L_G: "lawful good",
  L_N: "lawful neutral",
  L_E: "lawful evil",
  N_G: "neutral good",
  N_N: "true neutral",
  N_E: "neutral evil",
  C_G: "chaotic good",
  C_N: "chaotic neutral",
  C_E: "chaotic evil",
};

const MAX_LOCATIONS = 24;

function int(s: string | null | undefined, fallback = 0): number {
  if (s === null || s === undefined) return fallback;
  const n = s.toLowerCase().startsWith("0x")
    ? parseInt(s, 16)
    : parseInt(s, 10);
  return Number.isNaN(n) ? fallback : n;
}

/** Proficiency caps for one weapprof column (a class or a kit row name). */
function proficiencyCaps(
  weapprof: Table | null,
  column: string,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!weapprof) return out;
  const ci = weapprof.columns.findIndex((c) =>
    c.toLowerCase() === column.toLowerCase()
  );
  const idCol = weapprof.columns.findIndex((c) => c === "ID");
  if (ci < 0 || idCol < 0) return out;
  for (const row of weapprof.rowOrder) {
    const prof = PROFICIENCY[int(weapprof.rows[row][idCol], -1)];
    if (prof) out[prof] = int(weapprof.rows[row][ci]);
  }
  return out;
}

function alignmentsFor(alignmnt: Table | null, row: string): string[] {
  if (!alignmnt) return [];
  const key = alignmnt.rowOrder.find((r) =>
    r.toLowerCase() === row.toLowerCase()
  );
  if (!key) return [];
  const out: string[] = [];
  alignmnt.columns.forEach((c, i) => {
    if (ALIGN_COLUMNS[c] && alignmnt.rows[key][i] === "1") {
      out.push(ALIGN_COLUMNS[c]);
    }
  });
  return out;
}

function abilitiesFor(
  g: Game,
  clabName: string,
  spellNames: Map<string, string>,
) {
  const out: { level: number; kind: string; resref: string; name: string }[] =
    [];
  const t = clabName && clabName !== "*" ? g.table(clabName) : null;
  if (!t) return out;
  for (const row of t.rowOrder) {
    t.rows[row].forEach((value, i) => {
      const m = value.match(/^(AP|GA)_(.+)$/i);
      if (!m) return;
      const res = m[2].toLowerCase();
      let name = spellNames.get(res);
      if (name === undefined) {
        const b = g.read(res, "spl");
        const sp = b ? parseSpell(g, res, b) : null;
        name = sp?.name ?? "";
        spellNames.set(res, name);
      }
      out.push({
        level: int(t.columns[i], i + 1),
        kind: m[1].toUpperCase() === "AP" ? "passive" : "ability",
        resref: res,
        name: name || res,
      });
    });
  }
  out.sort((a, b) => a.level - b.level || a.name.localeCompare(b.name));
  return out;
}

/** Decode a wspatck.2da cell: n >= 0 means n+1 attacks, n < 0 means |n| + 1/2. */
function attacksFromCode(code: number): number {
  return code >= 0 ? code + 1 : Math.abs(code) + 0.5;
}

function levelCell(t: Table | null, row: string, level: number): string | null {
  if (!t) return null;
  const key = t.rowOrder.find((r) => r.toLowerCase() === row.toLowerCase());
  if (!key) return null;
  const values = t.rows[key];
  return values[Math.min(Math.max(level, 1), values.length) - 1] ?? null;
}

const SAVE_TABLE: Record<string, string> = {
  FIGHTER: "savewar",
  PALADIN: "savewar",
  RANGER: "savewar",
  CLERIC: "saveprs",
  DRUID: "saveprs",
  SHAMAN: "saveprs",
  MAGE: "savewiz",
  SORCERER: "savewiz",
  THIEF: "saverog",
  BARD: "saverog",
  MONK: "savemonk",
};

const WARRIORS = new Set(["FIGHTER", "PALADIN", "RANGER"]);

/** One map to draw: which area, what to mark, where to write it. */
const MapTargetSchema = z.object({
  kind: z.enum(["item", "creature", "dialog", "store"]).describe(
    "item: containers and creatures holding a droppable copy; creature: actors with this CRE; dialog: actors using this dialogue; store: actors whose dialogue opens this store",
  ),
  ref: z.string().describe("Resref of the item, creature, dialogue or store"),
  label: z.string(),
  color: z.string().optional(),
});
type MapTarget = z.infer<typeof MapTargetSchema>;
const MapRequestSchema = z.object({
  area: z.string(),
  items: z.array(z.string()).optional(),
  targets: z.array(MapTargetSchema).optional(),
  notes: z.array(
    z.object({
      x: z.number(),
      y: z.number(),
      label: z.string(),
      color: z.string().optional(),
    }),
  ).optional(),
  doors: z.boolean().optional(),
  zoom: z.number().optional(),
  out: z.string().optional(),
});
type MapRequest = z.infer<typeof MapRequestSchema>;

const storeDialogCache = new WeakMap<Game, Map<string, Set<string>>>();
/** Dialogues whose text opens a store (StartStore), by store resref. */
function storeDialogs(g: Game, store: string): Set<string> {
  let m = storeDialogCache.get(g);
  if (!m) {
    m = new Map();
    const text = new TextDecoder("latin1");
    for (const name of g.list("dlg")) {
      const b = g.read(name, "dlg");
      if (!b) continue;
      for (
        const x of text.decode(b).matchAll(/StartStore\(\s*"([^"]{1,8})"/gi)
      ) {
        const st = x[1].toLowerCase();
        if (!m.has(st)) m.set(st, new Set());
        m.get(st)!.add(name.toLowerCase());
      }
    }
    storeDialogCache.set(g, m);
  }
  return m.get(store.toLowerCase()) ?? new Set();
}

/** Render one area map with door labels and markers for the requested targets. */
async function drawArea(
  g: Game,
  req: MapRequest,
  logger: { info: (msg: string, props?: Record<string, unknown>) => void },
): Promise<z.infer<typeof MapSchema>> {
  const area = req.area.toLowerCase();
  const mos = g.read(area, "mos"),
    wed = g.read(area, "wed"),
    are = g.read(area, "are");
  const oriented = mos
    ? chooseOrientation(
      mos,
      ["lm", "sr", "ht"].map((s) => ({
        name: s,
        bmp: g.read(`${area}${s}`, "bmp"),
      })),
    )
    : null;
  const pic = oriented?.pic ?? null;
  if (oriented) {
    logger.info("{area}: minimap {o} ({r}-map correlation {c})", {
      area,
      o: oriented.flipped ? "flipped" : "as stored",
      r: oriented.ref,
      c: oriented.score.toFixed(2),
    });
  }
  const size = wed ? wedSize(wed) : null;
  const lay = are ? parseAreaLayout(are) : null;
  if (!pic || !size || !lay) {
    throw new Error(`Cannot read map/wed/are for ${area}`);
  }
  const names = eetAreaNames(g.dir);
  const nameOf = (r: string) => names.get(r) ?? r;
  const rootName = names.get(area) ?? null;
  const short = (r: string) => {
    const n = nameOf(r);
    return rootName && n.startsWith(rootName + " — ")
      ? n.slice(rootName.length + 3)
      : n;
  };
  // interiors reachable through each door without coming back to this area
  const worldAreas = new Set<string>();
  for (const w of g.list("wmp")) {
    const b = g.read(w, "wmp");
    if (b) { for (const [r] of parseWorldmap(g, b)) worldAreas.add(r); }
  }
  const spawnIds = new Set<number>();
  for (const [id, sig] of g.ids("action")) {
    if (/^CreateCreature\w*\(/i.test(sig)) spawnIds.add(id);
  }
  const layouts = new Map<string, ReturnType<typeof parseAreaLayout>>();
  const layoutOf = (r: string) => {
    if (!layouts.has(r)) {
      const b = g.read(r, "are");
      const l = b ? parseAreaLayout(b) : null;
      const bcs = g.read(r, "bcs");
      if (l && bcs) {
        for (const sp of scriptSpawns(bcs, spawnIds)) {
          l.actors.push({ name: "", cre: sp.cre, x: sp.x, y: sp.y });
        }
      }
      layouts.set(r, l);
    }
    return layouts.get(r);
  };
  {
    const bcs = g.read(area, "bcs");
    if (bcs) {
      for (const sp of scriptSpawns(bcs, spawnIds)) {
        lay.actors.push({ name: "", cre: sp.cre, x: sp.x, y: sp.y });
      }
    }
  }
  const doorInteriors = lay.doors.map((d) => {
    const seen = new Set<string>([area]);
    const q = [d.dest];
    while (q.length) {
      const cur = q.shift()!;
      if (seen.has(cur) || worldAreas.has(cur)) continue;
      seen.add(cur);
      for (const n of layoutOf(cur)?.doors ?? []) q.push(n.dest);
    }
    seen.delete(area);
    return { door: d, interiors: [...seen] };
  });
  const markers: z.infer<typeof MapSchema>["markers"] = [];
  if (req.doors !== false) {
    for (const { door, interiors } of doorInteriors) {
      if (!interiors.length) continue;
      markers.push({
        x: door.x,
        y: door.y,
        label: names.has(door.dest)
          ? short(door.dest)
          : (door.name || door.dest),
        color: "#d8d0c0",
        kind: "door",
      });
    }
  }
  const notFound: string[] = [];
  const itemName = (r: string) => {
    const b = g.read(r, "itm");
    return (b && parseItem(g, r, b)?.name) || r;
  };
  const holders = (
    lay2: NonNullable<ReturnType<typeof parseAreaLayout>>,
    r: string,
  ): string[] => {
    const out: string[] = [];
    for (const c of lay2.containers) {
      if (c.items.includes(r)) out.push(c.name || "container");
    }
    for (const a of lay2.actors) {
      const b = g.read(a.cre, "cre");
      const cre = b ? parseCreature(g, a.cre, b) : null;
      if (cre?.droppableItems.includes(r)) out.push(cre.name || a.name);
    }
    return out;
  };
  const COLORS = [
    "#7CFC00",
    "#ff5050",
    "#40c8ff",
    "#ffb020",
    "#ff60ff",
    "#ffff40",
    "#60ffd0",
  ];
  let ci = 0;
  const creCache = new Map<string, Creature | null>();
  const creOf = (r: string) => {
    if (!creCache.has(r)) {
      const b = g.read(r, "cre");
      creCache.set(r, b ? parseCreature(g, r, b) : null);
    }
    return creCache.get(r)!;
  };
  // actors matching a creature / dialogue / store target
  const actorMatch = (t: MapTarget, a: { cre: string }): boolean => {
    const cre = creOf(a.cre);
    if (t.kind === "creature") return a.cre.toLowerCase() === t.ref;
    if (t.kind === "dialog") return cre?.dialog === t.ref;
    if (t.kind === "store") {
      return !!cre?.dialog && storeDialogs(g, t.ref).has(cre.dialog);
    }
    return false;
  };
  for (const t of req.targets ?? []) {
    if (t.kind === "item") continue;
    const color = t.color ?? COLORS[ci++ % COLORS.length];
    let found = false;
    for (const a of lay.actors) {
      if (!actorMatch(t, a)) continue;
      markers.push({
        x: a.x,
        y: a.y,
        label: found ? "" : t.label,
        color,
        kind: t.kind,
      });
      found = true;
    }
    for (const { door, interiors } of doorInteriors) {
      const wheres = [
        ...new Set(
          interiors.filter((inner) =>
            (layoutOf(inner)?.actors ?? []).some((a) => actorMatch(t, a))
          )
            .map((inner) =>
              names.has(inner) ? short(inner) : `inside ${door.name || inner}`
            ),
        ),
      ];
      if (wheres.length) {
        markers.push({
          x: door.x,
          y: door.y,
          label: t.label ? `${t.label} — ${wheres.join(", ")}` : "",
          color,
          kind: t.kind,
        });
        found = true;
      }
    }
    if (!found && t.label) notFound.push(t.label);
  }
  const itemTargets: MapTarget[] = [
    ...(req.items ?? []).map((r) => ({
      kind: "item" as const,
      ref: r,
      label: itemName(r),
    })),
    ...(req.targets ?? []).filter((t) => t.kind === "item"),
  ];
  for (const t of itemTargets) {
    const r = t.ref;
    const nm = t.label;
    const color = t.color ?? COLORS[ci++ % COLORS.length];
    let found = false;
    for (const c of lay.containers) {
      if (c.items.includes(r)) {
        markers.push({
          x: c.x,
          y: c.y,
          label: `${nm} — ${c.name || "container"}`,
          color,
          kind: "item",
        });
        found = true;
      }
    }
    for (const a of lay.actors) {
      const b = g.read(a.cre, "cre");
      const cre = b ? parseCreature(g, a.cre, b) : null;
      if (cre?.droppableItems.includes(r)) {
        markers.push({
          x: a.x,
          y: a.y,
          label: `${nm} — ${cre.name || a.name}`,
          color,
          kind: "item",
        });
        found = true;
      }
    }
    for (const { door, interiors } of doorInteriors) {
      const parts: string[] = [];
      for (const inner of interiors) {
        const l2 = layoutOf(inner);
        const hs = l2 ? holders(l2, r) : [];
        if (hs.length) {
          parts.push(
            `${
              names.has(inner) ? short(inner) : `inside ${door.name || inner}`
            }: ${[...new Set(hs)].join(", ")}`,
          );
        }
      }
      if (parts.length) {
        markers.push({
          x: door.x,
          y: door.y,
          label: `${nm} — ${[...new Set(parts)].join("; ")}`,
          color,
          kind: "item",
        });
        found = true;
      }
    }
    if (!found) notFound.push(`${nm} [${r}]`);
  }
  for (const n of req.notes ?? []) {
    markers.push({
      x: Number(n.x),
      y: Number(n.y),
      label: String(n.label ?? ""),
      color: n.color ?? "#ffffff",
      kind: "note",
    });
  }
  // drop door labels where an item marker sits on the same door
  const shown = markers.filter((m) =>
    m.kind !== "door" ||
    !markers.some((o) =>
      o !== m && o.kind !== "door" && Math.hypot(o.x - m.x, o.y - m.y) < 90
    )
  ).sort((a, b) => (a.label ? 1 : 0) - (b.label ? 1 : 0)); // unlabelled circles under the labels
  const out = req.out ??
    `${Deno.env.get("HOME")}/.cache/bg-eet/maps/${area}.png`;
  await renderMap(pic, size, shown, req.zoom ?? 3, out);
  logger.info("{out}: {n} markers; not found: {nf}", {
    out,
    n: shown.length,
    nf: notFound.join(", ") || "none",
  });
  return {
    generatedAt: new Date().toISOString(),
    area,
    areaName: rootName,
    width: size.width,
    height: size.height,
    out,
    markers: shown,
    notFound,
  };
}

/** Behavior definition: index a game install and read its rule tables. */
export const behavior = {
  type: "@keeb/bg-game",
  version: "2026.11.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    itemGroup: {
      description:
        "Every item of one group (a weapon proficiency such as long-sword, or an item type such as belt), with where each can be found. Instance: items-<group>.",
      schema: ItemGroupSchema,
      lifetime: "infinite",
      garbageCollection: 2,
      display: false,
    },
    spellGroup: {
      description:
        "Every spell of one type (wizard, priest, innate). Instance: spells-<type>.",
      schema: SpellGroupSchema,
      lifetime: "infinite",
      garbageCollection: 2,
      display: false,
    },
    kits: {
      description:
        "Every class and kit: description, proficiency caps, allowed alignments, abilities by level.",
      schema: KitsSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    npcs: {
      description:
        "Every joinable companion: class, kit, stats, starting proficiencies, where placed.",
      schema: NpcsSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    stores: {
      description: "Every store and what it sells.",
      schema: StoresSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    areas: {
      description:
        "Every area: display name from the world map; interiors take the name of the world-map area they are entered from.",
      schema: AreasSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    meta: {
      description:
        "What the last sync indexed: counts, item groups, spell types, table names.",
      schema: MetaSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    table: {
      description: "One 2DA rule table. Instance: table-<name>.",
      schema: TableSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    tableList: {
      description: "Names of the game's 2DA rule tables matching a query.",
      schema: TableListSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    map: {
      description:
        "A rendered area map: markers placed (doors, item sources, notes) and the PNG path. Instance: map-<area>.",
      schema: MapSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    saves: {
      description:
        "Save games traced for one item and/or a set of variables: where the item is in each save, matching globals and journal entries. Instance: saves-<item>.",
      schema: SavesSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    build: {
      description: "Computed combat numbers for one class/kit/level/stat line.",
      schema: BuildSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    sync: {
      description:
        "Parse the whole game (items, spells, kits, companions, stores, areas) and store the index. Run once after the game changes.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: WriteCtx) => {
        const started = performance.now();
        const now = new Date().toISOString();
        context.logger.info("Indexing {dir}", {
          dir: context.globalArgs.gameDir,
        });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        const handles: Handle[] = [];
        try {
          // --- items
          const items = new Map<string, Item>();
          for (const name of g.list("itm")) {
            const b = g.read(name, "itm");
            const it = b ? parseItem(g, name, b) : null;
            if (it) items.set(it.resref, it);
          }
          const where = new Map<string, Location[]>();
          const whereCount = new Map<string, number>();
          // Every location, including those past MAX_LOCATIONS, so campaigns cover all
          // sources and unplaced stores/dialogues/creatures can be resolved to an area later.
          const allLocations = new Map<string, Location[]>();
          const pendingBy = {
            store: new Map<string, Location[]>(),
            dialogue: new Map<string, Location[]>(),
            creature: new Map<string, Location[]>(),
          };
          const addLocation = (res: string, loc: Location) => {
            if (!items.has(res)) return;
            const all = allLocations.get(res) ?? [];
            all.push(loc);
            allLocations.set(res, all);
            if (
              !loc.area &&
              (loc.kind === "store" || loc.kind === "dialogue" ||
                loc.kind === "creature")
            ) {
              const m = pendingBy[loc.kind];
              const l = m.get(loc.resref) ?? [];
              l.push(loc);
              m.set(loc.resref, l);
            }
            whereCount.set(res, (whereCount.get(res) ?? 0) + 1);
            const list = where.get(res) ?? [];
            if (list.length < MAX_LOCATIONS) list.push(loc);
            where.set(res, list);
          };
          type Taker = Location & { action: string };
          const takenBy = new Map<string, Taker[]>();
          const takenByCount = new Map<string, number>();
          const addTaker = (res: string, t: Taker) => {
            if (!items.has(res)) return;
            takenByCount.set(res, (takenByCount.get(res) ?? 0) + 1);
            const list = takenBy.get(res) ?? [];
            if (list.length < MAX_LOCATIONS) list.push(t);
            takenBy.set(res, list);
          };
          // TakePartyItem, TakePartyItemNum, TakeItemReplace, DestroyItem, DestroyPartyItem, …
          const takeAction = /^(Take\w*Item\w*|Destroy\w*Item\w*)\(/i;

          // --- stores
          const stores: z.infer<typeof StoresSchema>["stores"] = [];
          for (const name of g.list("sto")) {
            const b = g.read(name, "sto");
            const st = b ? parseStore(g, name, b) : null;
            if (!st) continue;
            const unique = [...new Set(st.items)];
            if (st.isBag) {
              for (const r of unique) {
                addLocation(r, {
                  kind: "bag",
                  name: st.name || st.resref,
                  resref: st.resref,
                  area: null,
                  campaign: null,
                });
              }
              continue;
            }
            stores.push({
              resref: st.resref,
              name: st.name,
              priceMarkup: st.priceMarkup,
              buybackMarkup: st.buybackMarkup,
              items: unique.map((r) => ({
                resref: r,
                name: items.get(r)?.name ?? r,
                stock: st.stock[r] ?? 1,
              })),
            });
            for (const r of unique) {
              addLocation(r, {
                kind: "store",
                name: st.name || st.resref,
                resref: st.resref,
                area: null,
                campaign: null,
              });
            }
          }

          // --- areas: containers, and which creatures stand where
          const creatureAreas = new Map<string, string[]>();
          const worldNames = new Map<string, string>();
          const worldLinks = new Map<string, Set<string>>();
          const worldEdges = new Map<string, { to: string; dir: string }[]>();
          for (const name of g.list("wmp")) {
            const b = g.read(name, "wmp");
            if (!b) continue;
            for (const [r, n] of parseWorldmap(g, b)) {
              if (!worldNames.get(r)) worldNames.set(r, n);
            }
            for (const [r, l] of worldmapEdges(b)) {
              const set = worldLinks.get(r) ?? new Set<string>();
              const edges = worldEdges.get(r) ?? [];
              for (const x of l) {
                set.add(x.to);
                if (!edges.some((y) => y.to === x.to && y.dir === x.dir)) {
                  edges.push(x);
                }
              }
              worldLinks.set(r, set);
              worldEdges.set(r, edges);
            }
          }
          const areaActors = new Map<string, string[]>();
          const areaRegions = new Map<
            string,
            { name: string; dest: string }[]
          >();
          const areaExits = new Map<string, string[]>();
          let areaCount = 0;
          for (const name of g.list("are")) {
            const b = g.read(name, "are");
            const area: Area | null = b ? parseArea(name, b) : null;
            if (!area) continue;
            areaCount++;
            areaExits.set(area.resref, area.exits);
            areaActors.set(area.resref, area.actors);
            areaRegions.set(area.resref, area.regions);
            for (const actor of area.actors) {
              const list = creatureAreas.get(actor) ?? [];
              if (!list.includes(area.resref)) list.push(area.resref);
              creatureAreas.set(actor, list);
            }
            for (const c of area.containers) {
              for (const r of new Set(c.items)) {
                addLocation(r, {
                  kind: "container",
                  name: c.name || "container",
                  resref: area.resref,
                  area: area.resref,
                  campaign: campaignOf(area.resref),
                });
              }
            }
          }

          // --- area names: world-map areas by name; others inherit the nearest
          // world-map area they are reachable from through exits
          const areaParent = new Map<string, string>();
          const queue: string[] = [];
          for (const r of worldNames.keys()) {
            areaParent.set(r, r);
            queue.push(r);
          }
          for (let i = 0; i < queue.length; i++) {
            const cur = queue[i];
            for (const dest of areaExits.get(cur) ?? []) {
              if (areaParent.has(dest)) continue;
              areaParent.set(dest, areaParent.get(cur)!);
              queue.push(dest);
            }
          }
          const eetNames = eetAreaNames(g.dir);
          const mapName = (r: string): string | null => {
            const p = areaParent.get(r);
            return p ? worldNames.get(p) || null : null;
          };
          const areaName = (r: string | null): string | null =>
            r ? eetNames.get(r) ?? mapName(r) : null;
          const areaRecords = [...areaExits.keys()].sort().map((r) => ({
            resref: r,
            name: areaName(r),
            eetName: eetNames.get(r) ?? null,
            mapName: mapName(r),
            parent: areaParent.get(r) ?? null,
            campaign: campaignOf(r),
            ...(worldLinks.has(r) &&
              {
                links: [...worldLinks.get(r)!].sort(),
                edges: worldEdges.get(r) ?? [],
              }),
          })) as z.infer<typeof AreasSchema>["areas"];

          // --- creatures: who carries what, and the joinable companions
          const pdialog = g.table("pdialog");
          const joinable = new Set(
            (pdialog?.rowOrder ?? []).map((r) => r.toLowerCase()),
          );
          const companions = new Map<string, Creature[]>();
          const dialogOwner = new Map<string, string>();
          const dialogCreatures = new Map<string, string[]>();
          const eaIds = g.ids("ea");
          const creatureInfo = new Map<
            string,
            { name: string; xp: number; allegiance: string }
          >();
          let creatureCount = 0;
          for (const name of g.list("cre")) {
            const b = g.read(name, "cre");
            const cre = b ? parseCreature(g, name, b) : null;
            if (!cre) continue;
            creatureCount++;
            const script = cre.scriptName.toLowerCase();
            if (script && joinable.has(script)) {
              const list = companions.get(script) ?? [];
              list.push(cre);
              companions.set(script, list);
            }
            if (cre.dialog && cre.name && !dialogOwner.has(cre.dialog)) {
              dialogOwner.set(cre.dialog, cre.name);
            }
            if (cre.dialog) {
              const l = dialogCreatures.get(cre.dialog) ?? [];
              l.push(cre.resref);
              dialogCreatures.set(cre.dialog, l);
            }
            if (!cre.name || cre.name.includes("<CHARNAME>")) continue;
            if (cre.xpValue > 0) {
              creatureInfo.set(cre.resref, {
                name: cre.name,
                xp: cre.xpValue,
                allegiance:
                  (eaIds.get(cre.allegiance) ?? `ea-${cre.allegiance}`)
                    .toLowerCase(),
              });
            }
            const areas = creatureAreas.get(cre.resref) ?? [];
            for (const r of new Set(cre.droppableItems)) {
              addLocation(r, {
                kind: "creature",
                name: cre.name,
                resref: cre.resref,
                area: areas[0] ?? null,
                campaign: areas[0] ? campaignOf(areas[0]) : null,
                allegiance:
                  (eaIds.get(cre.allegiance) ?? `ea-${cre.allegiance}`)
                    .toLowerCase(),
                companion: !!script && joinable.has(script),
              });
            }
          }

          // --- items handed out by dialogue or created by script
          const text = new TextDecoder("latin1");
          const giveInDialogue =
            /(?:GiveItemCreate|CreateItem|GiveItem|TakeItemReplace|DropItem)\(\s*"([^"]{1,8})"/gi;
          const takeInDialogue =
            /(Take\w*Item\w*|Destroy\w*Item\w*)\(([^)]*)\)/gi;
          // Item resrefs an action removes. TakeItemReplace(give, take, who) removes only the second.
          const takenItems = (action: string, args: string): string[] => {
            const refs = [...args.matchAll(/"([^"]{1,8})"/g)].map((m) =>
              m[1].toLowerCase()
            );
            return /^TakeItemReplace$/i.test(action) ? refs.slice(1, 2) : refs;
          };
          let dialogueCount = 0;
          const storeDialogs = new Map<string, string[]>();
          const reveals = new Map<
            string,
            {
              kind: string;
              name: string;
              resref: string;
              area: string | null;
            }[]
          >();
          const varSetters = new Map<string, string[]>(); // scope+name (lowercase) → dialogues that set it above 0
          const addReveal = (
            area: string,
            src: {
              kind: string;
              name: string;
              resref: string;
              area: string | null;
            },
          ) => {
            const l = reveals.get(area) ?? [];
            if (
              !l.some((x) => x.kind === src.kind && x.resref === src.resref)
            ) l.push(src);
            reveals.set(area, l);
          };
          for (const name of g.list("dlg")) {
            const b = g.read(name, "dlg");
            if (!b) continue;
            dialogueCount++;
            const seen = new Set<string>();
            for (
              const m of text.decode(b).matchAll(
                /StartStore\(\s*"([^"]{1,8})"/gi,
              )
            ) {
              const s = m[1].toLowerCase();
              const l = storeDialogs.get(s) ?? [];
              if (!l.includes(name)) l.push(name);
              storeDialogs.set(s, l);
            }
            for (
              const m of text.decode(b).matchAll(
                /(?:SetGlobal|IncrementGlobal)\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*(-?\d+)\s*\)/gi,
              )
            ) {
              if (+m[3] <= 0) continue;
              const key = (m[2] + m[1]).toLowerCase();
              const l = varSetters.get(key) ?? [];
              if (!l.includes(name)) l.push(name);
              varSetters.set(key, l);
            }
            for (
              const m of text.decode(b).matchAll(
                /RevealAreaOnMap\(\s*"([^"]{1,8})"/gi,
              )
            ) {
              addReveal(m[1].toLowerCase(), {
                kind: "dialogue",
                name: dialogOwner.get(name) ?? name,
                resref: name,
                area: null,
              });
            }
            for (const m of text.decode(b).matchAll(giveInDialogue)) {
              const r = m[1].toLowerCase();
              if (seen.has(r) || !items.has(r)) continue;
              seen.add(r);
              addLocation(r, {
                kind: "dialogue",
                name: dialogOwner.get(name) ?? name,
                resref: name,
                area: null,
                campaign: null,
              });
            }
            const taken = new Set<string>();
            for (const m of text.decode(b).matchAll(takeInDialogue)) {
              for (const r of takenItems(m[1], m[2])) {
                if (taken.has(r) || !items.has(r)) continue;
                taken.add(r);
                addTaker(r, {
                  kind: "dialogue",
                  name: dialogOwner.get(name) ?? name,
                  resref: name,
                  area: null,
                  campaign: null,
                  action: m[1],
                });
              }
            }
          }
          const actionIds = g.ids("action");
          const takeActions = new Map<number, string>();
          for (const [id, sig] of actionIds) {
            if (takeAction.test(sig)) {
              takeActions.set(id, sig.slice(0, sig.indexOf("(")));
            }
          }
          const itemActions = new Set<number>();
          for (const [id, sig] of actionIds) {
            if (
              /^(CreateItem|GiveItemCreate|GiveItem|TakeItemReplace|DropItem)\(/i
                .test(sig)
            ) {
              itemActions.add(id);
            }
          }
          const spawnActions = new Set<number>();
          for (const [id, sig] of actionIds) {
            if (/^CreateCreature\w*\(/i.test(sig)) spawnActions.add(id);
          }
          const revealActions = new Set<number>();
          for (const [id, sig] of actionIds) {
            if (/^RevealAreaOnMap\(/i.test(sig)) revealActions.add(id);
          }
          const areaNames = new Set(g.list("are"));
          let scriptCount = 0;
          for (const name of g.list("bcs")) {
            const b = g.read(name, "bcs");
            if (!b) continue;
            scriptCount++;
            const seen = new Set<string>();
            const chunks = text.decode(b).split("AC\n");
            const taken = new Set<string>();
            const isArea = areaNames.has(name);
            for (const chunk of chunks.slice(1)) {
              const id = parseInt(chunk, 10);
              if (revealActions.has(id)) {
                const end = chunk.indexOf("AC");
                const m = (end > 0 ? chunk.slice(0, end) : chunk).match(
                  /"([^"]{1,8})"/,
                );
                if (m) {
                  addReveal(m[1].toLowerCase(), {
                    kind: "script",
                    name,
                    resref: name,
                    area: isArea ? name : null,
                  });
                }
              }
              if (isArea && spawnActions.has(id)) {
                const end = chunk.indexOf("AC");
                const m = (end > 0 ? chunk.slice(0, end) : chunk).match(
                  /"([^"]{1,8})"/,
                );
                if (m) {
                  const cre = m[1].toLowerCase();
                  const l = creatureAreas.get(cre) ?? [];
                  if (!l.includes(name)) l.push(name);
                  creatureAreas.set(cre, l);
                  const a = areaActors.get(name);
                  if (a && !a.includes(cre)) a.push(cre);
                }
              }
              const take = takeActions.get(id);
              if (take) {
                const end = chunk.indexOf("AC");
                const body = end > 0 ? chunk.slice(0, end) : chunk;
                for (const r of takenItems(take, body)) {
                  if (taken.has(r) || !items.has(r)) continue;
                  taken.add(r);
                  addTaker(r, {
                    kind: "script",
                    name,
                    resref: name,
                    area: isArea ? name : null,
                    campaign: isArea ? campaignOf(name) : null,
                    action: take,
                  });
                }
              }
              if (!itemActions.has(id)) continue;
              const end = chunk.indexOf("AC");
              const body = end > 0 ? chunk.slice(0, end) : chunk;
              for (const m of body.matchAll(/"([^"]{1,8})"/g)) {
                const r = m[1].toLowerCase();
                if (seen.has(r) || !items.has(r)) continue;
                seen.add(r);
                addLocation(r, {
                  kind: "script",
                  name,
                  resref: name,
                  area: isArea ? name : null,
                  campaign: isArea ? campaignOf(name) : null,
                });
              }
            }
          }

          // --- place unplaced sources: script-spawned creatures, dialogue owners, store keepers
          const creatureArea = (cre: string): string | null =>
            creatureAreas.get(cre)?.[0] ?? null;
          const dialogArea = (dlg: string): string | null => {
            for (const c of dialogCreatures.get(dlg) ?? []) {
              const a = creatureArea(c);
              if (a) return a;
            }
            return null;
          };
          const storeArea = (st: string): string | null => {
            for (const d of storeDialogs.get(st) ?? []) {
              const a = dialogArea(d);
              if (a) return a;
            }
            return null;
          };
          const place = (
            m: Map<string, Location[]>,
            resolve: (r: string) => string | null,
          ) => {
            for (const [r, locs] of m) {
              const a = resolve(r);
              if (!a) continue;
              for (const l of locs) {
                l.area = a;
                l.campaign = campaignOf(a);
              }
            }
          };
          place(pendingBy.creature, creatureArea);

          // --- entrances an area script switches on only once a quest variable is set
          const gates = new Map<
            string,
            {
              area: string;
              region: string;
              vars: string[];
              openedBy: {
                kind: string;
                name: string;
                resref: string;
                area: string | null;
              }[];
            }
          >();
          {
            const trigAct = [...actionIds].find(([, sig]) =>
              /^TriggerActivation\(/i.test(sig)
            )?.[0];
            const setGlobal = new Set(
              [...actionIds].filter(([, sig]) =>
                /^(SetGlobal|IncrementGlobal)\(/i.test(sig)
              ).map(([id]) => id),
            );
            if (trigAct !== undefined) {
              for (const area of areaRegions.keys()) {
                const b = g.read(area, "bcs");
                if (!b) continue;
                const t = text.decode(b);
                if (!t.includes(`AC\n${trigAct}OB`)) continue;
                const blocks = t.split("CR\n").slice(1);
                const selfSet = new Set<string>();
                const parsed = blocks.map((blk) => {
                  const [cond, resp = ""] = blk.split("RS\n");
                  const condVars = [
                    ...cond.matchAll(
                      /"((?:GLOBAL|LOCALS|[A-Z]{2}[0-9A-Z]{4})[^"]+)"/g,
                    ),
                  ].map((m) => m[1].toLowerCase());
                  const switches: { region: string; on: boolean }[] = [];
                  for (const ch of resp.split("AC\n").slice(1)) {
                    const id = parseInt(ch, 10);
                    const strs = [...ch.matchAll(/"([^"]*)"/g)].map((m) => m[1])
                      .filter(Boolean);
                    const last = ch.match(
                      /\n(-?\d+) -?\d+ -?\d+ -?\d+ -?\d+"[^"]*" "[^"]*" ?$/m,
                    );
                    if (id === trigAct && strs[0]) {
                      switches.push({
                        region: strs[0].toLowerCase(),
                        on: !!last && +last[1] !== 0,
                      });
                    }
                    if (setGlobal.has(id) && strs[0]) {
                      selfSet.add(strs[0].toLowerCase());
                    }
                  }
                  return { condVars, switches };
                });
                for (const p of parsed) {
                  for (const sw of p.switches.filter((x) => x.on)) {
                    const vars = p.condVars.filter((v) => !selfSet.has(v));
                    if (!vars.length) continue;
                    const dest = areaRegions.get(area)?.find((r) =>
                      r.name === sw.region
                    )?.dest;
                    if (!dest) continue;
                    const openedBy = vars.flatMap((v) =>
                      (varSetters.get(v) ?? []).map((d) => ({
                        kind: "dialogue",
                        name: dialogOwner.get(d) ?? d,
                        resref: d,
                        area: dialogArea(d),
                      }))
                    );
                    // the interior and everything behind it that is not on the world map
                    const seen = new Set<string>([area]);
                    const q = [dest];
                    while (q.length) {
                      const cur = q.shift()!;
                      if (seen.has(cur) || worldNames.has(cur)) continue;
                      seen.add(cur);
                      if (!gates.has(cur)) {
                        gates.set(cur, {
                          area,
                          region: sw.region,
                          vars,
                          openedBy,
                        });
                      }
                      for (const n of areaExits.get(cur) ?? []) q.push(n);
                    }
                  }
                }
              }
            }
          }
          place(pendingBy.dialogue, dialogArea);
          place(pendingBy.store, storeArea);
          for (const st of stores) {
            const a = storeArea(st.resref);
            st.area = a;
            st.areaName = areaName(a);
            st.campaign = a ? campaignOf(a) : null;
          }

          // --- write items by group
          const groups = new Map<string, Record<string, unknown>[]>();
          for (const it of items.values()) {
            // Keep the most useful sources: placed before unplaced, then loot > script > dialogue > creature > store > bag.
            const KIND_RANK: Record<string, number> = {
              container: 0,
              script: 1,
              dialogue: 2,
              creature: 3,
              store: 4,
              bag: 5,
            };
            const locs = [...(allLocations.get(it.resref) ?? [])]
              .sort((a, b) =>
                (a.area ? 0 : 1) - (b.area ? 0 : 1) ||
                (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9)
              )
              .slice(0, MAX_LOCATIONS);
            for (const l of locs) l.areaName = areaName(l.area);
            const campaigns = [
              ...new Set(
                (allLocations.get(it.resref) ?? []).map((l) => l.campaign)
                  .filter((c): c is string => !!c),
              ),
            ];
            const allAreas = [
              ...new Set(
                (allLocations.get(it.resref) ?? []).map((l) => l.area).filter((
                  a,
                ): a is string => !!a),
              ),
            ];
            const rec = {
              ...it,
              where: locs,
              areas: allAreas,
              whereCount: whereCount.get(it.resref) ?? 0,
              takenBy: (takenBy.get(it.resref) ?? []).map((t) => ({
                ...t,
                areaName: areaName(t.area),
              })),
              takenByCount: takenByCount.get(it.resref) ?? 0,
              campaigns,
            };
            const list = groups.get(it.group) ?? [];
            list.push(rec);
            groups.set(it.group, list);
          }
          const itemGroups: Record<string, number> = {};
          for (const [group, list] of [...groups.entries()].sort()) {
            itemGroups[group] = list.length;
            handles.push(
              await context.writeResource("itemGroup", `items-${slug(group)}`, {
                generatedAt: now,
                group,
                count: list.length,
                items: list,
              }),
            );
          }

          // --- spells
          const spellNames = new Map<string, string>();
          const spellGroups = new Map<string, Spell[]>();
          for (const name of g.list("spl")) {
            const b = g.read(name, "spl");
            const sp = b ? parseSpell(g, name, b) : null;
            if (!sp) continue;
            spellNames.set(sp.resref, sp.name);
            if (!sp.name) continue;
            const list = spellGroups.get(sp.type) ?? [];
            list.push(sp);
            spellGroups.set(sp.type, list);
          }
          const spellTypes: Record<string, number> = {};
          for (const [type, list] of [...spellGroups.entries()].sort()) {
            spellTypes[type] = list.length;
            handles.push(
              await context.writeResource(
                "spellGroup",
                `spells-${slug(type)}`,
                {
                  generatedAt: now,
                  type,
                  count: list.length,
                  spells: list,
                },
              ),
            );
          }

          // --- kits and base classes
          const weapprof = g.table("weapprof");
          const alignmnt = g.table("alignmnt");
          const hpclass = g.table("hpclass");
          const clastext = g.table("clastext");
          const kitlist = g.table("kitlist");
          const kits: z.infer<typeof KitSchema>[] = [];
          const kitNameById = new Map<number, string>();
          const seenRows = new Set<string>();
          for (const row of kitlist?.rowOrder ?? []) {
            const v = kitlist!.rows[row];
            const rowName = v[0];
            if (!rowName || rowName === "RESERVE" || rowName === "*") continue;
            const classId = int(v[7]);
            const kitId = int(v[8]);
            // some kit mods append an id tag like "{K=1,C=2}" to the display name
            const name =
              g.str(int(v[2], -1)).replace(/\{[^}]*\}/g, "").trim() || rowName;
            if (kitId) kitNameById.set(kitId, name);
            if (seenRows.has(rowName)) continue;
            seenRows.add(rowName);
            kits.push({
              name,
              rowName,
              className: CLASS_NAMES[classId] ?? `CLASS_${classId}`,
              classId,
              kitId,
              isBaseClass: false,
              description: g.str(int(v[3], -1)),
              proficiencyCaps: proficiencyCaps(weapprof, rowName),
              alignments: alignmentsFor(alignmnt, rowName),
              hitPointTable: hpclass ? cell(hpclass, rowName, "TABLE") : null,
              unusableMask: Number(v[6]) || 0,
              abilities: abilitiesFor(g, v[4], spellNames),
            });
          }
          for (const [idText, className] of Object.entries(CLASS_NAMES)) {
            const classId = int(idText);
            const descRef = clastext
              ? int(cell(clastext, className, "DESCSTR"), -1)
              : -1;
            const nameRef = clastext
              ? int(cell(clastext, className, "MIXED"), -1)
              : -1;
            const rawName = g.str(nameRef).replace(/\{[^}]*\}/g, "").trim();
            const title = className.toLowerCase().split("_").map((w) =>
              w.charAt(0).toUpperCase() + w.slice(1)
            ).join("/");
            kits.push({
              name: rawName && !rawName.includes("<") ? rawName : title,
              rowName: className,
              className,
              classId,
              kitId: 0x4000,
              isBaseClass: true,
              description: g.str(descRef),
              proficiencyCaps: proficiencyCaps(weapprof, className),
              alignments: alignmentsFor(alignmnt, className),
              hitPointTable: hpclass ? cell(hpclass, className, "TABLE") : null,
              abilities: [],
            });
          }
          handles.push(
            await context.writeResource("kits", "kits", {
              generatedAt: now,
              count: kits.length,
              kits,
            }),
          );

          // --- companions
          const raceIds = g.ids("race");
          const alignIds = g.ids("alignmen");
          const genderIds = g.ids("gender");
          const genderOf = (id: number) =>
            (genderIds.get(id) ?? `gender-${id}`).toLowerCase();
          const npcs: z.infer<typeof NpcSchema>[] = [];
          for (const [script, list] of [...companions.entries()].sort()) {
            list.sort((a, b) =>
              a.xp - b.xp || a.resref.localeCompare(b.resref)
            );
            // class, kit and stats come from the creature named after the script
            // name when there is one; other variants can carry stale kit ids
            const first = list.find((c) => c.resref === script) ?? list[0];
            const areas = [
              ...new Set(
                list.flatMap((c) => creatureAreas.get(c.resref) ?? []),
              ),
            ];
            npcs.push({
              scriptName: script,
              name: list.find((c) => c.name)?.name ?? script,
              race: (raceIds.get(first.raceId) ?? `race-${first.raceId}`)
                .toLowerCase(),
              gender: genderOf(first.genderId),
              className: CLASS_NAMES[first.classId] ?? `CLASS_${first.classId}`,
              kit: kitNameById.get(first.kitId) ?? null,
              alignment:
                (alignIds.get(first.alignmentId) ?? `${first.alignmentId}`)
                  .toLowerCase().replace(/_/g, " "),
              stats: first.stats,
              areas,
              areaNames: areas.map((a) => areaName(a) ?? a),
              campaigns: [...new Set(areas.map(campaignOf))],
              variants: list.map((c) => ({
                resref: c.resref,
                kit: kitNameById.get(c.kitId) ?? null,
                gender: genderOf(c.genderId),
                levels: c.levels,
                xp: c.xp,
                maxHp: c.maxHp,
                proficiencies: c.proficiencies,
                thiefSkills: c.thiefSkills,
                items: c.items.map((r) => items.get(r)?.name || r),
              })),
            });
          }
          handles.push(
            await context.writeResource("npcs", "npcs", {
              generatedAt: now,
              count: npcs.length,
              npcs,
            }),
          );
          for (const rec of areaRecords) {
            const gate = gates.get(rec.resref);
            if (gate) rec.gatedBy = gate;
            const counts = new Map<string, number>();
            for (const c of areaActors.get(rec.resref) ?? []) {
              counts.set(c, (counts.get(c) ?? 0) + 1);
            }
            const creatures = [...counts].filter(([c]) => creatureInfo.has(c))
              .map(([c, count]) => ({
                cre: c,
                ...creatureInfo.get(c)!,
                count,
              }));
            if (creatures.length) rec.creatures = creatures;
            const rv = reveals.get(rec.resref);
            if (rv?.length) {
              rec.revealedBy = rv.map((x) => {
                // dialogue: where its speaker stands
                const area = x.area ??
                  (x.kind === "dialogue"
                    ? (dialogCreatures.get(x.resref) ?? []).map((c) =>
                      creatureAreas.get(c)?.[0]
                    ).find(Boolean) ?? null
                    : null);
                return { ...x, area };
              });
            }
          }
          handles.push(
            await context.writeResource("areas", "areas", {
              generatedAt: now,
              count: areaRecords.length,
              areas: areaRecords,
            }),
          );
          handles.push(
            await context.writeResource("stores", "stores", {
              generatedAt: now,
              count: stores.length,
              stores,
            }),
          );

          const seconds = Math.round((performance.now() - started) / 100) / 10;
          const counts = {
            items: items.size,
            spells: [...spellGroups.values()].reduce((n, l) => n + l.length, 0),
            kits: kits.length,
            companions: npcs.length,
            stores: stores.length,
            areas: areaCount,
            creatures: creatureCount,
            dialogues: dialogueCount,
            scripts: scriptCount,
          };
          handles.push(
            await context.writeResource("meta", "meta", {
              generatedAt: now,
              gameDir: g.dir,
              seconds,
              counts,
              itemGroups,
              spellTypes,
              tables: g.list("2da"),
            }),
          );
          context.logger.info(
            "Indexed {items} items in {groups} groups, {spells} spells, {kits} classes and kits, {companions} companions, {stores} stores, {areas} areas in {seconds}s",
            { ...counts, groups: groups.size, seconds },
          );
        } finally {
          warnProblems(g, context);
          g.close();
        }
        return { dataHandles: handles };
      },
    },
    saves: {
      description:
        "Read every save game and trace one item (party inventories, bags, ground piles and containers, NPCs, area actors) plus globals and journal entries matching a pattern.",
      arguments: z.object({
        item: z.string().optional().describe(
          "Item resref(s) to trace, comma-separated, e.g. scrl3i",
        ),
        group: z.string().optional().describe(
          "Trace every item of this group as sync names it (boots, ring, long-sword, …)",
        ),
        vars: z.string().optional().describe(
          "Case-insensitive regex for global variable names and journal text, e.g. mirian",
        ),
        saveDir: z.string().optional().describe(
          "Save folder; default ~/.local/share/Baldur's Gate - Enhanced Edition Trilogy/save",
        ),
        here: z.boolean().default(false).describe(
          "Also list every container, ground pile and creature (with items) in the area the party is in",
        ),
        world: z.boolean().default(false).describe(
          "Newest save only: what is left in every container and every creature (alive or dead, hp 0) in every visited area (for 'already looted' and 'already killed' checks)",
        ),
      }),
      execute: async (
        args: {
          item?: string;
          group?: string;
          vars?: string;
          saveDir?: string;
          here?: boolean;
          world?: boolean;
        },
        context: WriteCtx,
      ) => {
        const saveDir = args.saveDir ??
          `${
            Deno.env.get("HOME")
          }/.local/share/Baldur's Gate - Enhanced Edition Trilogy/save`;
        const item =
          [args.item, args.group && `group:${args.group}`].filter(Boolean).join(
            ",",
          )
            .toLowerCase() || null;
        let re: RegExp | null = null;
        if (args.vars) {
          try {
            re = new RegExp(args.vars, "i");
          } catch (e) {
            throw new Error(
              `vars is not a valid regular expression: ${(e as Error).message}`,
            );
          }
        }
        context.logger.info("Reading saves in {dir}", { dir: saveDir });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        try {
          // resref → display name for every traced item
          const targets = new Map<string, string>();
          const itemName = (r: string) => {
            const b = g.read(r, "itm");
            return (b && parseItem(g, r, b)?.name) || r;
          };
          for (
            const r of (args.item ?? "").split(",").map((x) =>
              x.trim().toLowerCase()
            )
          ) {
            if (r) targets.set(r, itemName(r));
          }
          if (args.group) {
            const want = args.group.toLowerCase();
            for (const r of g.list("itm")) {
              const b = g.read(r, "itm");
              const it = b ? parseItem(g, r, b) : null;
              if (it && it.group === want) targets.set(it.resref, it.name || r);
            }
            if (!targets.size) {
              throw new Error(`No items in group ${args.group}`);
            }
          }
          let entries: Deno.DirEntry[];
          try {
            entries = [...Deno.readDirSync(saveDir)];
          } catch (e) {
            throw new Error(
              `Cannot read save directory ${saveDir}: ${
                (e as Error).message
              }. Pass --input saveDir=<dir>.`,
            );
          }
          const dirs = entries.filter((e) => e.isDirectory)
            .flatMap((e) => {
              const path = `${saveDir}/${e.name}`;
              try {
                return [{
                  name: e.name,
                  path,
                  mtime: Deno.statSync(`${path}/BALDUR.gam`).mtime,
                }];
              } catch {
                context.logger.warning(
                  "Skipping {name}: no BALDUR.gam (not a save)",
                  { name: e.name },
                );
                return [];
              }
            })
            .sort((a, b) =>
              (a.mtime?.getTime() ?? 0) - (b.mtime?.getTime() ?? 0)
            );
          const raceIds = g.ids("race");
          const alignIds = g.ids("alignmen");
          const saves = [];
          const areaNames = eetAreaNames(g.dir);
          for (const d of dirs) {
            let s: ReturnType<typeof readSave>;
            try {
              s = readSave(d.path);
            } catch (e) {
              context.logger.warning(
                "Skipping unreadable save {name}: {error}",
                {
                  name: d.name,
                  error: (e as Error).message,
                },
              );
              continue;
            }
            for (
              const c of [
                ...s.party,
                ...s.others,
                ...s.areas.flatMap((a) => a.actors),
              ]
            ) {
              const real = c.nameRef !== 0xffffffff ? g.str(c.nameRef) : "";
              if (real && !c.name) c.name = real;
              else if (real && c.cre) c.name = real;
            }
            const found: z.infer<typeof SavesSchema>["saves"][number]["found"] =
              [];
            if (targets.size) {
              const has = (list: { resref: string }[]) =>
                list.some((i) => targets.has(i.resref));
              const push = (
                f: Omit<
                  z.infer<typeof SavesSchema>["saves"][number]["found"][number],
                  "item" | "itemName"
                >,
                list: { resref: string }[],
              ) => {
                for (
                  const i of new Set(
                    list.filter((x) => targets.has(x.resref)).map((x) =>
                      x.resref
                    ),
                  )
                ) {
                  found.push({ ...f, item: i, itemName: targets.get(i)! });
                }
              };
              for (const c of s.party) {
                if (has(c.items)) {
                  push({
                    kind: "party",
                    holder: c.name,
                    area: c.area,
                    detail: null,
                  }, c.items);
                }
              }
              for (const st of s.stores) {
                if (has(st.items)) {
                  const owner = s.party.find((c) =>
                    c.items.some((i) => i.resref === st.resref)
                  );
                  push({
                    kind: "bag",
                    holder: st.resref,
                    area: null,
                    detail: owner ? `carried by ${owner.name}` : null,
                  }, st.items);
                }
              }
              for (const c of s.others) {
                if (has(c.items)) {
                  push({
                    kind: "npc",
                    holder: c.name || c.cre,
                    area: c.area,
                    detail: c.cre,
                  }, c.items);
                }
              }
              for (const a of s.areas) {
                for (const c of a.containers) {
                  if (has(c.items)) {
                    push({
                      kind: "container",
                      holder: c.name,
                      area: a.resref,
                      detail: `${
                        c.type === 4
                          ? "ground pile"
                          : `container type ${c.type}`
                      } at ${c.x},${c.y}`,
                    }, c.items);
                  }
                }
                for (const c of a.actors) {
                  if (has(c.items)) {
                    push({
                      kind: "actor",
                      holder: c.name,
                      area: a.resref,
                      detail: `${c.cre}, hp ${c.hp}`,
                    }, c.items);
                  }
                }
              }
            }
            const globals = re
              ? Object.fromEntries(
                Object.entries(s.globals).filter(([k]) => re.test(k)),
              )
              : {};
            const journal = re
              ? s.journal.map((j) => g.str(j.strref)).filter((t) => re.test(t))
              : [];
            const cur = args.here
              ? s.areas.find((a) => a.resref === s.mainArea)
              : undefined;
            const label = (list: { resref: string; charges: number }[]) =>
              list.map((i) =>
                `${itemName(i.resref)} [${i.resref}]${
                  i.charges > 1 ? ` x${i.charges}` : ""
                }`
              );
            const CONTAINER_KIND: Record<number, string> = {
              1: "bag",
              2: "chest",
              3: "drawer",
              4: "ground pile",
              5: "table",
              6: "shelf",
              7: "altar",
              8: "non-visible",
              9: "spellbook",
              10: "body",
              11: "barrel",
              12: "crate",
            };
            const here = cur
              ? {
                area: cur.resref,
                areaName: areaNames.get(cur.resref) ?? null,
                containers: cur.containers.filter((c) => c.items.length).map((
                  c,
                ) => ({
                  name: c.name,
                  kind: CONTAINER_KIND[c.type] ?? `type ${c.type}`,
                  x: c.x,
                  y: c.y,
                  items: label(c.items),
                })),
                actors: cur.actors.filter((c) => c.items.length).map((c) => ({
                  name: c.name,
                  cre: c.cre,
                  hp: c.hp,
                  x: c.x ?? 0,
                  y: c.y ?? 0,
                  hours: [...Array(24).keys()].filter((h) =>
                    ((c.schedule ?? 0) >>> h) & 1
                  ),
                  items: label(c.items),
                })),
                hour: Math.floor(s.gameTime / 300) % 24,
              }
              : null;
            const isNewest = d === dirs[dirs.length - 1];
            const world = args.world && isNewest
              ? Object.fromEntries(s.areas.map((a) => [a.resref, {
                containers: a.containers.filter((c) => c.items.length).map((
                  c,
                ) => ({
                  name: c.name,
                  items: [...new Set(c.items.map((i) => i.resref))],
                })),
                actors: a.actors.map((c) => ({
                  cre: c.cre.replace(/^\*/, ""),
                  name: c.name,
                  hp: c.hp,
                  x: c.x ?? 0,
                  y: c.y ?? 0,
                  items: [...new Set(c.items.map((i) => i.resref))],
                })),
              }]))
              : undefined;
            saves.push({
              ...(world && {
                world,
                worldmap: s.worldmap,
                stores: Object.fromEntries(
                  s.stores.map((
                    st,
                  ) => [
                    st.resref.toLowerCase(),
                    st.items.map((i) => ({
                      resref: i.resref,
                      stock: i.stock ?? 1,
                    })),
                  ]),
                ),
              }),
              here,
              name: d.name,
              savedAt: d.mtime?.toISOString() ?? "",
              gameTime: s.gameTime,
              gold: s.gold,
              reputation: s.reputation,
              mainArea: s.mainArea,
              party: s.party.map((c) => {
                const p = parseCreature(g, c.cre || "party", c.bytes);
                return {
                  name: c.name,
                  xp: c.xp,
                  area: c.area,
                  ...(p && {
                    className: CLASS_NAMES[p.classId] ?? `CLASS_${p.classId}`,
                    kitId: p.kitId,
                    levels: p.levels,
                    stats: p.stats,
                    proficiencies: p.proficiencies,
                    race: (raceIds.get(p.raceId) ?? `race-${p.raceId}`)
                      .toLowerCase(),
                    alignment:
                      (alignIds.get(p.alignmentId) ?? `${p.alignmentId}`)
                        .toLowerCase().replace(/_/g, " "),
                    thiefSkills: p.thiefSkills,
                  }),
                  spells: knownSpells(c.bytes).map((sp) => {
                    const b = g.read(sp.resref, "spl");
                    return {
                      ...sp,
                      name: (b && parseSpell(g, sp.resref, b)?.name) ||
                        sp.resref,
                    };
                  }),
                  items: c.items.map((i) => ({
                    slot: i.slot ?? null,
                    resref: i.resref,
                    name: itemName(i.resref),
                    charges: i.charges,
                  })),
                  bags: s.stores.filter((st) =>
                    c.items.some((i) => i.resref === st.resref)
                  ).map((st) => ({
                    resref: st.resref,
                    name: itemName(st.resref),
                    items: label(st.items),
                  })),
                };
              }),
              found,
              globals,
              journal,
            });
            context.logger.info("{save}: {where}", {
              save: d.name,
              where: item
                ? (found.map((f) =>
                  `${f.item} ${f.kind} ${f.holder}${
                    f.area ? ` @${f.area}` : ""
                  }`
                ).join("; ") ||
                  "not found")
                : "",
            });
          }
          const handle = await context.writeResource(
            "saves",
            `saves-${slug(item ?? "all")}`,
            {
              generatedAt: new Date().toISOString(),
              saveDir,
              item,
              vars: args.vars ?? null,
              saves,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          warnProblems(g, context);
          g.close();
        }
      },
    },
    map: {
      description:
        "Render an area's minimap to PNG with markers: building entrances (labelled by interior name), where given items are (containers/creatures in the area or inside a building, marked at its door), and free-form notes.",
      arguments: z.object({
        area: z.string().describe("Area resref, e.g. bg3300 (Beregost)"),
        items: z.string().optional().describe(
          "Comma-separated item resrefs to locate in the area and its interiors",
        ),
        notes: z.string().optional().describe(
          'JSON array of extra markers in area coordinates: [{"x":2642,"y":2037,"label":"...","color":"#ff4040"}]',
        ),
        doors: z.boolean().default(true).describe(
          "Label building entrances with the interior's name",
        ),
        zoom: z.number().default(3).describe("Scale factor for the minimap"),
        out: z.string().optional().describe(
          "PNG path; default ~/.cache/bg-eet/maps/<area>.png",
        ),
      }),
      execute: async (
        args: {
          area: string;
          items?: string;
          notes?: string;
          doors?: boolean;
          zoom?: number;
          out?: string;
        },
        context: WriteCtx,
      ) => {
        const area = args.area.toLowerCase();
        context.logger.info("Rendering map of {area}", { area });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        try {
          const req: MapRequest = {
            area,
            items: (args.items ?? "").split(",").map((x) =>
              x.trim().toLowerCase()
            ).filter(Boolean),
            notes: args.notes ? JSON.parse(args.notes) : [],
            doors: args.doors,
            zoom: args.zoom,
            out: args.out,
          };
          const rec = await drawArea(g, req, context.logger);
          const handle = await context.writeResource("map", `map-${area}`, rec);
          return { dataHandles: [handle] };
        } finally {
          warnProblems(g, context);
          g.close();
        }
      },
    },
    maps: {
      description:
        "Render several area maps in one run (fan-out of map): each request names the area, what to mark (items, creatures, dialogue owners, store keepers, notes) and the PNG path.",
      arguments: z.object({
        requests: z.array(MapRequestSchema).describe("One entry per map"),
      }),
      execute: async (args: { requests: MapRequest[] }, context: WriteCtx) => {
        context.logger.info("Rendering {n} maps", { n: args.requests.length });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        const handles: Handle[] = [];
        try {
          for (const req of args.requests) {
            const rec = await drawArea(g, req, context.logger);
            handles.push(
              await context.writeResource("map", `map-${rec.area}`, rec),
            );
          }
        } finally {
          warnProblems(g, context);
          g.close();
        }
        return { dataHandles: handles };
      },
    },
    tables: {
      description:
        "List the game's 2DA rule tables, optionally filtered by a substring.",
      arguments: z.object({
        q: z.string().optional().describe("Substring of the table name"),
      }),
      execute: async (args: { q?: string }, context: WriteCtx) => {
        context.logger.info("Listing 2DA tables matching {q}", {
          q: args.q ?? "*",
        });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        try {
          const q = args.q?.toLowerCase();
          const names = g.list("2da").filter((n) => !q || n.includes(q));
          context.logger.info("{count} tables: {names}", {
            count: names.length,
            names: names.slice(0, 200).join(" "),
          });
          const handle = await context.writeResource("tableList", "tables", {
            generatedAt: new Date().toISOString(),
            query: args.q ?? null,
            count: names.length,
            tables: names,
          });
          return { dataHandles: [handle] };
        } finally {
          warnProblems(g, context);
          g.close();
        }
      },
    },
    table: {
      description: "Show one 2DA rule table, read live from the game.",
      arguments: z.object({
        name: z.string().min(1).describe(
          "Table name without .2da, e.g. wspatck",
        ),
        row: z.string().optional().describe("Only this row"),
      }),
      execute: async (
        args: { name: string; row?: string },
        context: WriteCtx,
      ) => {
        context.logger.info("Reading table {name}", { name: args.name });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        try {
          const t = g.table(args.name);
          if (!t) throw new Error(`No table named ${args.name}`);
          const rows = args.row
            ? t.rowOrder.filter((r) =>
              r.toLowerCase() === args.row!.toLowerCase()
            )
            : t.rowOrder;
          context.logger.info("{name}: {columns}", {
            name: t.name,
            columns: t.columns.join(" "),
          });
          for (const r of rows.slice(0, 120)) {
            context.logger.info("{row}: {values}", {
              row: r,
              values: t.rows[r].join(" "),
            });
          }
          const handle = await context.writeResource(
            "table",
            `table-${slug(t.name)}`,
            {
              generatedAt: new Date().toISOString(),
              name: t.name,
              columns: t.columns,
              rows: Object.fromEntries(rows.map((r) => [r, t.rows[r]])),
            },
          );
          return { dataHandles: [handle] };
        } finally {
          warnProblems(g, context);
          g.close();
        }
      },
    },
    build: {
      description:
        "Compute THAC0, attacks per round, damage bonus, saves and hit points for a single-class character from the installed rule tables.",
      arguments: z.object({
        className: z.string().default("FIGHTER").describe(
          "Base class as the tables name it: FIGHTER, PALADIN, RANGER, CLERIC, DRUID, MAGE, SORCERER, THIEF, BARD, MONK, SHAMAN",
        ),
        kit: z.string().optional().describe(
          "Kit row name from kitlist (e.g. BERSERKER), for its proficiency cap",
        ),
        level: z.number().int().min(1).max(40).default(1),
        weapon: z.string().default("long-sword").describe(
          "Weapon proficiency, e.g. two-handed-sword, longbow, axe",
        ),
        pips: z.number().int().min(0).max(5).default(2).describe(
          "Proficiency points in that weapon",
        ),
        str: z.number().int().min(1).max(25).default(18),
        strExtra: z.number().int().min(0).max(100).default(0).describe(
          "Exceptional strength percentile, 0-100 (only used at STR 18)",
        ),
        dex: z.number().int().min(1).max(25).default(10),
        con: z.number().int().min(1).max(25).default(10),
        label: z.string().default("latest").describe(
          "Data name for the result",
        ),
      }),
      execute: async (
        args: {
          className: string;
          kit?: string;
          level: number;
          weapon: string;
          pips: number;
          str: number;
          strExtra: number;
          dex: number;
          con: number;
          label: string;
        },
        context: WriteCtx,
      ) => {
        context.logger.info("Computing build {label}: {cls} level {level}", {
          label: args.label,
          cls: args.className,
          level: args.level,
        });
        const g = Game.open(
          context.globalArgs.gameDir,
          context.globalArgs.lang,
        );
        try {
          const cls = args.className.toUpperCase();
          const notes: string[] = [];
          const warrior = WARRIORS.has(cls);
          const isRanged = ["longbow", "shortbow", "crossbow", "sling", "dart"]
            .includes(
              args.weapon,
            );

          const base = int(levelCell(g.table("thac0"), cls, args.level), 20);
          const wspecial = g.table("wspecial");
          const profHit = int(
            wspecial ? cell(wspecial, `${args.pips}`, "HIT") : null,
          );
          const profDamage = int(
            wspecial ? cell(wspecial, `${args.pips}`, "DAMAGE") : null,
          );
          const profSpeed = int(
            wspecial ? cell(wspecial, `${args.pips}`, "SPEED") : null,
          );
          const strmod = g.table("strmod");
          const strmodex = g.table("strmodex");
          let strHit = int(
            strmod ? cell(strmod, `${args.str}`, "TO_HIT") : null,
          );
          let strDamage = int(
            strmod ? cell(strmod, `${args.str}`, "DAMAGE") : null,
          );
          if (args.str === 18 && warrior && args.strExtra > 0) {
            strHit += int(
              strmodex ? cell(strmodex, `${args.strExtra}`, "TO_HIT") : null,
            );
            strDamage += int(
              strmodex ? cell(strmodex, `${args.strExtra}`, "DAMAGE") : null,
            );
          }
          const dexmod = g.table("dexmod");
          const dexMissile = int(
            dexmod ? cell(dexmod, `${args.dex}`, "MISSILE") : null,
          );
          const dexAc = int(dexmod ? cell(dexmod, `${args.dex}`, "AC") : null);
          const statHit = isRanged ? dexMissile : strHit;
          if (isRanged) {
            notes.push(
              "Ranged: to-hit uses the Dexterity missile bonus; Strength damage applies only to thrown weapons and slings.",
            );
          }
          const thac0 = base - profHit - statHit;

          const aprCode = int(
            levelCell(g.table("wspatck"), `${args.pips}`, args.level),
          );
          const apr = warrior ? attacksFromCode(aprCode) : 1;
          if (!warrior) {
            notes.push(
              "Non-warriors do not use the warrior attacks-per-round table; shown as 1 before weapon and style bonuses.",
            );
          }
          if (isRanged) {
            notes.push(
              "Bows fire 2 arrows per round as a base, so add 1 to the attacks shown; darts add 2.",
            );
          }

          const saveName = SAVE_TABLE[cls] ?? "savewar";
          const saveTable = g.table(saveName);
          const saves: Record<string, number> = {};
          for (const row of saveTable?.rowOrder ?? []) {
            saves[row.toLowerCase()] = int(
              levelCell(saveTable, row, args.level),
            );
          }

          const hpclass = g.table("hpclass");
          const hpName =
            (hpclass ? cell(hpclass, args.kit ?? cls, "TABLE") : null) ??
              (hpclass ? cell(hpclass, cls, "TABLE") : null) ?? "hpwar";
          const hpTable = g.table(hpName);
          const hpconbon = g.table("hpconbon");
          const conBonus = int(
            hpconbon
              ? cell(hpconbon, `${args.con}`, warrior ? "WARRIOR" : "OTHER")
              : null,
          );
          let hpMax = 0;
          let hpAverage = 0;
          for (let lvl = 1; lvl <= args.level; lvl++) {
            const sides = int(
              hpTable ? cell(hpTable, `${lvl}`, "SIDES") : null,
            );
            const rolls = int(
              hpTable ? cell(hpTable, `${lvl}`, "ROLLS") : null,
            );
            const mod = int(
              hpTable ? cell(hpTable, `${lvl}`, "MODIFIER") : null,
            );
            hpMax += sides * rolls + mod + (rolls > 0 ? conBonus : 0);
            hpAverage += rolls * (sides + 1) / 2 + mod +
              (rolls > 0 ? conBonus : 0);
          }

          const weapprof = g.table("weapprof");
          const capColumn = args.kit ?? cls;
          const caps = proficiencyCaps(weapprof, capColumn);
          const cap = caps[args.weapon];
          if (cap !== undefined && args.pips > cap) {
            notes.push(
              `${capColumn} is capped at ${cap} points in ${args.weapon}; ${args.pips} is not reachable.`,
            );
          }
          const xplevel = g.table("xplevel");
          const xpNow = int(levelCell(xplevel, cls, args.level), -1);
          const xpNext = int(levelCell(xplevel, cls, args.level + 1), -1);

          const result = {
            generatedAt: new Date().toISOString(),
            input: { ...args, className: cls },
            thac0: {
              value: thac0,
              base,
              proficiencyBonus: profHit,
              statBonus: statHit,
              table: "thac0, wspecial, strmod/strmodex or dexmod",
            },
            attacksPerRound: {
              value: apr,
              code: aprCode,
              table: "wspatck",
              note: "Before dual-wield off-hand (+1), haste and weapon bonuses",
            },
            damageBonus: {
              proficiency: profDamage,
              strength: isRanged ? 0 : strDamage,
              total: profDamage + (isRanged ? 0 : strDamage),
              speedFactorBonus: profSpeed,
            },
            saves: { ...saves, table: saveName },
            hitPoints: {
              maximum: hpMax,
              average: Math.round(hpAverage),
              constitutionBonusPerDie: conBonus,
              table: hpName,
            },
            proficiency: {
              weapon: args.weapon,
              pips: args.pips,
              capFor: capColumn,
              cap: cap ?? null,
              dexterityArmorClass: dexAc,
            },
            experience: { forThisLevel: xpNow, forNextLevel: xpNext },
            notes,
          };
          context.logger.info(
            "{cls} {level}, {pips} pips {weapon}: THAC0 {thac0}, {apr} attacks/round, +{dmg} damage, HP max {hp} (avg {avg}), saves {saves}",
            {
              cls: args.kit ? `${args.kit} (${cls})` : cls,
              level: args.level,
              pips: args.pips,
              weapon: args.weapon,
              thac0,
              apr,
              dmg: result.damageBonus.total,
              hp: hpMax,
              avg: Math.round(hpAverage),
              saves: Object.entries(saves).map(([k, v]) => `${k} ${v}`).join(
                ", ",
              ),
            },
          );
          for (const n of notes) context.logger.info("note: {n}", { n });
          const handle = await context.writeResource(
            "build",
            `build-${slug(args.label)}`,
            result,
          );
          return { dataHandles: [handle] };
        } finally {
          warnProblems(g, context);
          g.close();
        }
      },
    },
  },
};
