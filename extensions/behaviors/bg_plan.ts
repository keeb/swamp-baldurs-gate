/**
 * Party planner over the game index (`@keeb/bg-game sync`) and the newest save
 * (`@keeb/bg-game saves --input world=true`).
 *
 *   gear  — per game stage, the best usable item per slot for every party member,
 *           starting from what they wear now; picks carried over from the last
 *           plan are marked done once the save shows the character carrying them.
 *   next  — score every area reachable in the current chapter on gear (upgrades
 *           there), XP (hostiles still alive) and progress (main-quest objective,
 *           unexplored), and rank them.
 *   page  — write gear.html: what to do next, the scorecard, and a checklist per
 *           chapter (save-verified ticks plus manual ticks kept in localStorage).
 *
 * @module
 */
import { z } from "npm:zod@4";
import { dirname, relative } from "node:path";
import { slug } from "./_lib/ie.ts";

// ---------------------------------------------------------------- arguments
const MemberSchema = z.object({
  key: z.string().describe("Short id used in the plan, e.g. PC"),
  saveName: z.string().describe("Name of the character in the save"),
  label: z.string().describe("Display name"),
  h2: z.string().optional().describe(
    "Heading of this character's table in the levels file (omit to use the save's proficiencies only)",
  ),
  kit: z.number().int().default(0).describe(
    "kitlist UNUSABLE mask of the character's kit",
  ),
  tags: z.array(z.string()).describe(
    "Race, class and alignment words checked against item usability",
  ),
  armor: z.boolean().default(true).describe(
    "May wear body armor other than robes",
  ),
  shield: z.boolean().default(false),
  offhand: z.string().nullable().default(null).describe(
    "'weapon' when the character dual-wields",
  ),
  caster: z.boolean().default(false),
  nomelee: z.boolean().default(false).describe("Ranged only"),
  prefer: z.record(z.string(), z.number()).default({}).describe(
    "Weapon group → score factor; other groups get 0.6",
  ),
  stage0: z.string().default("ch1").describe(
    "First stage the character is in the party",
  ),
  last: z.string().optional().describe(
    "Last stage the character is in the party",
  ),
});
type Member = z.infer<typeof MemberSchema>;

const ObjectiveSchema = z.object({
  chapter: z.number().int(),
  area: z.string().describe("Area resref where the main-quest step happens"),
  task: z.string(),
});

const GlobalArgsSchema = z.object({
  game: z.string().default("game").describe(
    "Name of the @keeb/bg-game instance whose index and saves to read",
  ),
  levels: z.string().optional().describe(
    "Optional HTML file (relative to the repo) planning future proficiency pips: per character an <h2> matching the member's h2, then a <table> whose rows have the XP in cell 2 and 'Long Sword → 3' entries in cell 4. Without it, the save's current proficiencies are used.",
  ),
  recipes: z.string().optional().describe(
    "Thalantyr Item Upgrade dialogue source (thalan/dlg_bg1/thalan.d in the install tree); omit to plan without crafting",
  ),
  out: z.string().default("gear.html").describe(
    "Page written by page (relative to the repo)",
  ),
  mapsDir: z.string().default("maps").describe(
    "Directory (relative to the repo) for the per-area maps `next` requests: <mapsDir>/<area>/next.png",
  ),
  baselineSave: z.string().default("chapter {chapter} start").describe(
    "Text (case-insensitive) in the name of the save gear marks progress against when `since` is not given; {chapter} is replaced by the current chapter",
  ),
  xpScale: z.number().default(1).describe(
    "Install-wide kill XP factor (e.g. 0.5 when a tweak halves kill XP)",
  ),
  neutralWeight: z.number().default(0.5).describe(
    "Weight of kill XP from creatures neutral at spawn (many turn hostile by quest)",
  ),
  excludePrefixes: z.array(z.string()).default([]).describe(
    "Resref prefixes of areas and sources ruled out (e.g. h_ for Gorgon's Eye)",
  ),
  gatedStores: z.array(z.string()).default([]).describe(
    "Store resrefs no party member can open",
  ),
  party: z.array(MemberSchema).describe(
    "Party members, in allocation priority order",
  ),
  objectives: z.array(ObjectiveSchema).default([]).describe(
    "Main-quest step per chapter",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// ---------------------------------------------------------------- resources
const Loose = z.record(z.string(), z.unknown());
const PickSchema = z.object({
  key: z.string(),
  stage: z.string(),
  who: z.string(),
  label: z.string(),
  slot: z.string(),
  resref: z.string(),
  item: z.string(),
  replaces: z.string().nullable(),
  how: z.string(),
  tag: z.string(),
  tagClass: z.string(),
  where: z.string(),
  area: z.string().nullable(),
  score: z.number(),
  gain: z.number(),
  note: z.string().nullable(),
  done: z.boolean(),
  /** Where the item comes from, for the map: item (container/creature/script), store, dialog. */
  srcKind: z.string().optional(),
  srcRef: z.string().optional(),
  /** Where-kind and resref of the source (container area, creature, store, dialogue, script). */
  srcWk: z.string().optional(),
  srcWr: z.string().optional(),
  /**
   * Evidence the source still has it, from the newest save. confirmed: seen there in the save (or the party has
   * everything a craft needs); expected: placed there by the game files and nothing in the save says otherwise
   * (area or store not visited yet); unconfirmed: depends on quest or script conditions not checked; missing: the
   * save contradicts it (holder not there). Only confirmed and expected picks send you anywhere.
   */
  check: z.object({
    level: z.enum(["confirmed", "expected", "unconfirmed", "missing"]),
    why: z.string(),
  }).optional(),
});
const GearSchema = z.object({
  generatedAt: z.string(),
  save: z.string(),
  /** Older save whose plan the done marks are measured against. */
  baseline: z.string().nullable(),
  chapter: z.number(),
  area: z.string(),
  reputation: z.number(),
  stage: z.string(),
  stages: z.array(z.object({
    id: z.string(),
    label: z.string(),
    areas: z.array(z.string()),
    picks: z.array(PickSchema),
    loadouts: z.array(z.object({
      who: z.string(),
      label: z.string(),
      slots: z.array(
        z.object({
          slot: z.string(),
          item: z.string(),
          how: z.string(),
          tag: z.string(),
          tagClass: z.string(),
          isNew: z.boolean(),
          replaces: z.string().nullable(),
        }),
      ),
    })),
  })),
});
const NextSchema = z.object({
  generatedAt: z.string(),
  save: z.string(),
  chapter: z.number(),
  from: z.string(),
  fromName: z.string(),
  weights: z.object({ gear: z.number(), xp: z.number(), progress: z.number() }),
  xpScale: z.number(),
  equipNow: z.array(PickSchema),
  options: z.array(z.object({
    rank: z.number(),
    area: z.string(),
    areaName: z.string(),
    hops: z.number().nullable(),
    total: z.number(),
    gear: z.object({
      score: z.number(),
      raw: z.number(),
      picks: z.array(PickSchema),
    }),
    xp: z.object({
      score: z.number(),
      raw: z.number(),
      /** Of raw: neutral-at-spawn creatures (bandits, quest targets), counted at neutralWeight. */
      neutral: z.number(),
      top: z.array(
        z.object({
          name: z.string(),
          count: z.number(),
          xp: z.number(),
          neutral: z.boolean(),
          cres: z.array(z.string()),
        }),
      ),
      /** Creatures the save shows dead here (hp 0). */
      killed: z.array(z.object({ name: z.string(), count: z.number() })),
    }),
    progress: z.object({
      score: z.number(),
      objective: z.string().nullable(),
      unexplored: z.boolean(),
    }),
    /** Not yet on your world map (or not travelable): how to reveal it. Empty when you can travel there. */
    discover: z.array(z.string()),
    /** Map of the area with this option's targets, relative to the repo. */
    map: z.string().nullable(),
  })),
  /** Requests for @keeb/bg-game maps (absolute PNG paths). */
  mapRequests: z.array(Loose),
});
const PageSchema = z.object({
  generatedAt: z.string(),
  out: z.string(),
  save: z.string(),
  checks: z.number(),
  done: z.number(),
});

type Rec = Record<string, unknown>;
type Handle = { name: string };
type Ctx = {
  globalArgs: GlobalArgs;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (spec: string, name: string, data: Rec) => Promise<Handle>;
  queryData: (predicate: string) => Promise<unknown[]>;
  readResource: (instance: string) => Promise<Rec | null>;
  definition: { name: string };
  repoDir: string;
};

const GAME_TYPE = "@keeb/bg-game";

/** Latest `name` written by behavior `model` of `type`, or null. Works on remote workers. */
async function loadData(
  ctx: Ctx,
  type: string,
  model: string,
  name: string,
): Promise<Rec | null> {
  const rows = await ctx.queryData(
    `modelName == ${JSON.stringify(model)} && modelType == ${
      JSON.stringify(type)
    } && name == ${JSON.stringify(name)}`,
  ) as { attributes?: Rec }[];
  return rows[0]?.attributes ?? null;
}
async function need(ctx: Ctx, name: string, hint: string): Promise<Rec> {
  const d = await loadData(ctx, GAME_TYPE, ctx.globalArgs.game, name);
  if (!d) throw new Error(`No ${ctx.globalArgs.game}/${name}. Run: ${hint}`);
  return d;
}
function selfName(ctx: Ctx): string {
  return ctx.definition.name;
}

// ---------------------------------------------------------------- stages
const STAGES: [string, string, number][] = [
  [
    "ch1",
    "Chapter 1 — Lion's Way, Friendly Arm Inn, Coast Way, Beregost, South Beregost Road, North Nashkel Road, Lonely Peaks",
    6_000,
  ],
  [
    "ch2",
    "Chapter 2 — Nashkel, Carnival, Nashkel Mines and the southern wilderness",
    20_000,
  ],
  [
    "ch3",
    "Chapter 3 — Larswood, Peldvale, Spider Wood, Fishing Village, Bandit Camp",
    40_000,
  ],
  ["ch4", "Chapter 4 — Cloakwood and the Cloakwood Mines", 65_000],
  ["ch5", "Chapter 5 — Baldur's Gate", 95_000],
  [
    "totsc",
    "Tales of the Sword Coast — Durlag's Tower, Ulgoth's Beard, Isle of Balduran",
    125_000,
  ],
  ["ch6", "Chapter 6 — Candlekeep", 145_000],
  ["ch7", "Chapter 7 — Undercity and the end of BG1", 161_000],
  ["sod", "Siege of Dragonspear", 500_000],
  ["bg2-dungeon", "BG2 — Irenicus' dungeon", 520_000],
  ["bg2-athkatla", "BG2 — Athkatla and surrounds (chapters 2–3)", 1_300_000],
  ["bg2-late", "BG2 — Spellhold, Underdark, Suldanessellar", 2_500_000],
  ["tob", "Throne of Bhaal", 8_000_000],
];
const STAGE_IDX: Record<string, number> = Object.fromEntries(
  STAGES.map((s, i) => [s[0], i]),
);
const CH1 = new Set([
  "bg2700",
  "bg2300",
  "bg2800",
  "bg3300",
  "bg3800",
  "bg4300",
  "bg4400",
]);
const BANDIT = new Set(["bg1900", "bg2400", "bg2900", "bg3000", "bg1400"]);
const CLOAK = new Set(["bg1600", "bg1700", "bg1800", "bg2100", "bg2200"]);
const CITY = new Set([
  "bg0100",
  "bg0200",
  "bg0300",
  "bg0600",
  "bg0700",
  "bg0800",
  "bg0900",
  "bg1100",
  "bg1200",
  "bg1300",
  "bg0400",
  "bs1000",
  "tu0015",
]);
const TOTSC = new Set(["bg0500", "bg1000", "bg2000", "bg1008"]);
const CK = new Set(["bg2626"]);
const REPMOD = [
  1000,
  1000,
  200,
  150,
  140,
  130,
  120,
  120,
  110,
  100,
  100,
  100,
  100,
  100,
  95,
  90,
  85,
  80,
  75,
  70,
];
const SLOTS = [
  "weapon",
  "shield",
  "ranged",
  "ammo",
  "armor",
  "helm",
  "cloak",
  "amulet",
  "ring",
  "belt",
  "boots",
  "gloves",
];
const CAP: Record<string, number> = { ring: 2 };
const SAVE_SLOT: Record<string, string> = {
  helmet: "helm",
  armor: "armor",
  gloves: "gloves",
  "ring-left": "ring",
  "ring-right": "ring",
  amulet: "amulet",
  belt: "belt",
  boots: "boots",
  cloak: "cloak",
  quiver1: "ammo",
};
const BITS: [number, string][] = [
  [1, "chaotic"],
  [2, "evil"],
  [4, "good"],
  [8, "neutral-ge"],
  [16, "lawful"],
  [32, "neutral-lc"],
  [0x40, "bard"],
  [0x80, "cleric"],
  [0x800, "fighter"],
  [0x40000, "mage"],
  [0x80000, "mage-thief"],
  [0x100000, "paladin"],
  [0x200000, "ranger"],
  [0x400000, "thief"],
  [0x800000, "elf"],
  [0x1000000, "dwarf"],
  [0x2000000, "half-elf"],
  [0x4000000, "halfling"],
  [0x8000000, "human"],
  [0x10000000, "gnome"],
  [0x20000000, "monk"],
  [0x40000000, "druid"],
  [0x80000000, "half-orc"],
];
const PROF_GROUPS: Record<string, string[]> = {
  "Long Sword": ["long-sword"],
  "War Hammer": ["war-hammer"],
  Axe: ["axe"],
  Longbow: ["longbow"],
  Dart: ["dart"],
  Scimitar: ["scimitar"],
  Flail: ["flail", "morning-star"],
  Mace: ["mace"],
  Sling: ["sling"],
  Club: ["club"],
  Quarterstaff: ["quarterstaff"],
  Shortbow: ["shortbow"],
  Dagger: ["dagger"],
  "Short Sword": ["short-sword"],
};
const PROF_FLAT = new Set(Object.values(PROF_GROUPS).flat());
const AMMO: Record<string, string> = {
  longbow: "arrow",
  shortbow: "arrow",
  sling: "bullet",
};
const SLOT_OF: Record<string, string> = {
  helm: "helm",
  hat: "helm",
  cloak: "cloak",
  amulet: "amulet",
  ring: "ring",
  belt: "belt",
  boots: "boots",
  gauntlets: "gloves",
  shield: "shield",
  armor: "armor",
};

// ---------------------------------------------------------------- shapes
type W = {
  k: string;
  n: string;
  r: string;
  a: string | null;
  an: string | null;
  ea: string;
  comp: boolean;
};
type It = {
  r: string;
  n: string;
  g: string;
  e: number;
  p: number;
  u: number;
  ku: number;
  two: boolean;
  cursed: boolean;
  str: number;
  a: Rec | null;
  ac: number | null;
  eq: string[];
  areas: string[];
  w: W[];
};
type St = {
  r: string;
  n: string;
  a: string | null;
  an: string | null;
  mk: number;
  items: string[];
  stock: number[];
};
type Ar = {
  r: string;
  n: string | null;
  p: string | null;
  c: string;
  mapName: string | null;
  eetName: string | null;
  links?: string[];
  edges?: { to: string; dir: string }[];
  revealedBy?: {
    kind: string;
    name: string;
    resref: string;
    area: string | null;
  }[];
  gatedBy?: {
    area: string;
    region: string;
    vars: string[];
    openedBy: {
      kind: string;
      name: string;
      resref: string;
      area: string | null;
    }[];
  };
  creatures?: {
    cre: string;
    name: string;
    xp: number;
    allegiance: string;
    count: number;
  }[];
};
type WorldArea = {
  containers: { name: string; items: string[] }[];
  actors: {
    cre: string;
    name: string;
    hp: number;
    x?: number;
    y?: number;
    items: string[];
  }[];
};
type SaveRec = {
  name: string;
  savedAt: string;
  gold: number;
  reputation: number;
  mainArea: string;
  globals: Record<string, number>;
  world?: Record<string, WorldArea>;
  worldmap?: Record<string, number>;
  stores?: Record<string, { resref: string; stock: number }[]>;
  party: {
    name: string;
    xp: number;
    proficiencies?: Record<string, number>;
    stats?: { str: number };
    items: { slot: string | null; resref: string; name: string }[];
    bags: { items: string[] }[];
  }[];
};
type Src = {
  si: number;
  rank: number;
  label: string;
  store: boolean;
  area: string | null;
  kind: string;
  ref: string;
  n?: number;
  ings?: string[];
  wk?: string;
  wr?: string;
};
type Entry = {
  r: string;
  n: string;
  sc: number;
  src: string;
  area: string | null;
  kind?: string;
  ref?: string;
  ings?: string[];
  wk?: string;
  wr?: string;
  since?: string;
  rank?: number;
  copies?: number;
  srcs?: {
    label: string;
    sc: number;
    area: string | null;
    kind: string;
    ref: string;
    ings?: string[];
    wk?: string;
    wr?: string;
  }[];
  held?: boolean;
  upgrade_of?: string | null;
  upgrade_sc?: number;
  got?: string;
  note?: string;
};
type Pick = z.infer<typeof PickSchema>;

const r1 = (x: number) => Math.round(x * 10) / 10;
const cmp = (a: (number | string)[], b: (number | string)[]) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
};
function unescape(s: string): string {
  return s.replace(
    /&#x([0-9a-f]+);/gi,
    (_, h) => String.fromCodePoint(parseInt(h, 16)),
  )
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&mdash;/g, "—").replace(/&ndash;/g, "–").replace(/&rarr;/g, "→")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(
    />/g,
    "&gt;",
  ).replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

function tagOf(src: string): [string, string] {
  const s = src.toLowerCase();
  if (s.includes("not hostile")) return ["warn", "murder/pickpocket"];
  if (s.startsWith("craft")) return ["craft", "craft"];
  if (s.startsWith("forge")) return ["craft", "forge"];
  if (s.startsWith("buy")) return ["buy", "buy"];
  if (s.startsWith("kill")) return ["kill", "kill"];
  if (s.startsWith("quest")) return ["quest", "quest"];
  if (s.startsWith("found in")) return ["check", "unverified"];
  if (s.startsWith("already in your party")) return ["have", "equip"];
  if (s.startsWith("hand down")) return ["have", "hand down"];
  return ["loot", "loot"];
}

// ---------------------------------------------------------------- world model shared by the methods
class World {
  areas = new Map<string, Ar>();
  rootByName = new Map<string, string>();
  constructor(
    public args: GlobalArgs,
    areas: Ar[],
    public world: Record<string, WorldArea>,
    public flags: Record<string, number> = {},
  ) {
    for (const a of areas) this.areas.set(a.r, a);
    for (const a of areas) {
      if (a.p === a.r && a.n) this.rootByName.set(a.n, a.r);
    }
  }
  excludedRef(s: string | null | undefined): boolean {
    const l = (s ?? "").toLowerCase();
    return this.args.excludePrefixes.some((p) => l.startsWith(p));
  }
  rootOf(area: string): string {
    const a = this.areas.get(area);
    if (a?.p) return a.p;
    if (a?.n) {
      const pre = a.n.split(" — ")[0];
      if (this.rootByName.has(pre)) return this.rootByName.get(pre)!;
    }
    return area;
  }
  vanilla(r: string): string | null {
    const seen = new Set([r]);
    const q = [r];
    while (q.length) {
      const cur = q.shift()!;
      for (const n of this.areas.get(cur)?.links ?? []) {
        if (seen.has(n)) continue;
        if (["bg", "ar", "bd", "oh"].includes(n.slice(0, 2))) return n;
        seen.add(n);
        q.push(n);
      }
    }
    return null;
  }
  /** Quest-locked entrance in front of this area that the save has not been through yet. */
  lock(area: string): Ar["gatedBy"] | null {
    const g = this.areas.get(area)?.gatedBy;
    if (!g) return null;
    // been inside any area behind the same entrance: it is open
    for (const [r, a] of this.areas) {
      if (
        a.gatedBy?.area === g.area && a.gatedBy.region === g.region &&
        this.world[r]
      ) return null;
    }
    return g;
  }
  private stageMemo = new Map<string, string | null>();
  stageOf(area: string | null | undefined): string | null {
    if (!area) return null;
    const a = area.toLowerCase();
    if (this.stageMemo.has(a)) return this.stageMemo.get(a)!;
    this.stageMemo.set(a, null); // guards cycles through quest-givers
    let st = this.baseStage(a);
    const g = this.lock(a);
    if (st && g?.openedBy.length) {
      const opens = g.openedBy.map((o) => this.stageOf(o.area)).filter((
        x,
      ): x is string => !!x).map((x) => STAGE_IDX[x]);
      if (opens.length) {
        st = STAGES[Math.max(STAGE_IDX[st], Math.min(...opens))][0];
      }
    }
    this.stageMemo.set(a, st);
    return st;
  }
  baseStage(a: string): string | null {
    const nm = this.areas.get(a)?.n ?? "";
    if (
      /^bg26(1[5-9]|2[0-9])$/.test(a) || a === "bg5506" || a === "bg2626" ||
      nm.includes(" Ch6")
    ) return "ch6";
    if (a.startsWith("ar06")) return "bg2-dungeon";
    let r = this.rootOf(a);
    if (
      !["bg", "ar", "bd", "oh"].includes(r.slice(0, 2)) &&
      this.areas.get(r)?.links
    ) r = this.vanilla(r) ?? r;
    const camp = (this.areas.get(a) ?? this.areas.get(r))?.c;
    if (r.startsWith("bd") || camp === "sod") return "sod";
    if (CITY.has(r)) return /Undercity|Thieves Maze/.test(nm) ? "ch7" : "ch5";
    if (TOTSC.has(r)) return "totsc";
    if (CLOAK.has(r)) return "ch4";
    if (BANDIT.has(r)) return "ch3";
    if (CK.has(r)) return "ch6";
    if (r === "bg2600") return null; // prologue Candlekeep: gone once you leave
    if (CH1.has(r)) return "ch1";
    if (
      r.startsWith("bg") ||
      (r.startsWith("oh") && parseInt(r.slice(2, 6) || "0", 10) < 4000)
    ) return "ch2";
    if (camp === "tob" || /^ar(4|5|6)\d\d\d$/.test(r)) return "tob";
    if (camp === "watchers-keep" || r.startsWith("ar30")) return "bg2-athkatla";
    if (/^ar(15|16|21|22|23|24|25|26|27|28|29)\d\d$/.test(r)) return "bg2-late";
    if (r.startsWith("ar") || r.startsWith("oh")) return "bg2-athkatla";
    return null;
  }
  /** Name as the world map shows it: the root's caption, then the interior part of EET's name. */
  name(area: string | null): string {
    if (!area) return "";
    const root = this.rootOf(area);
    const ra = this.areas.get(root);
    const rootName = ra?.mapName || ra?.n || root;
    if (root === area) return rootName;
    const a = this.areas.get(area);
    const rest = (a?.eetName ?? "").split(" — ").slice(1).join(" — ");
    return rest ? `${rootName} — ${rest}` : rootName;
  }
  /** On your world map and travelable. */
  known(root: string): boolean {
    const f = this.flags[root];
    return f === undefined ? true : (f & 5) === 5;
  }
}

function newestSave(saves: Rec): SaveRec {
  const list = ((saves.saves ?? []) as SaveRec[]).slice().sort((a, b) =>
    a.savedAt.localeCompare(b.savedAt)
  );
  const s = list[list.length - 1];
  if (!s) throw new Error("No saves found");
  return s;
}

// ---------------------------------------------------------------- gear planner
class Gear {
  items: It[] = [];
  byRef = new Map<string, It>();
  stores = new Map<string, St>();
  storeHas = new Map<string, St[]>();
  stock = new Map<string, number>();
  recipes = new Map<string, [number, string[]][]>();
  excl: Set<string>;
  owned = new Set<string>();
  ownedTotal = new Map<string, number>();
  savePips = new Map<string, Record<string, number>>();
  /** Base Strength from the save; items needing more can't be used. */
  strength = new Map<string, number>();
  /** Launcher groups each character carries in weapon slots in the save. */
  launchers = new Map<string, Set<string>>();
  pips = new Map<string, [number, string, number][]>();
  chars = new Map<string, Member>();
  keyOf = new Map<string, string>();
  priority: string[];
  curStage: string;
  rep: number;
  earliest = new Map<string, number | null>();
  srcCache = new Map<string, Src[]>();

  constructor(
    public args: GlobalArgs,
    public wm: World,
    items: It[],
    stores: St[],
    excl: string[],
    public save: SaveRec,
    levelsHtml: string,
    recipesText: string,
  ) {
    for (const m of args.party) {
      this.chars.set(m.key, m);
      this.keyOf.set(m.saveName, m.key);
    }
    this.priority = args.party.map((m) => m.key);
    this.items = items;
    for (const it of items) this.byRef.set(it.r, it);
    // a store you have visited is saved with what is on sale now (bought, sold, restocked)
    const saved = save.stores ?? {};
    stores = stores.map((st) => {
      const now = saved[st.r];
      if (!now) return st;
      const live = now.filter((i) => i.stock !== 0);
      return {
        ...st,
        items: live.map((i) => i.resref),
        stock: live.map((i) => i.stock),
      };
    });
    for (const st of stores) {
      this.stores.set(st.r, st);
      st.items.forEach((r, i) => {
        const l = this.storeHas.get(r) ?? [];
        l.push(st);
        this.storeHas.set(r, l);
        const n = st.stock[i] ?? 1;
        this.stock.set(`${st.r}|${r}`, n === -1 ? 99 : n);
      });
    }
    this.excl = new Set(excl);
    for (const m of recipesText.matchAll(/DO ~([\s\S]*?)~/g)) {
      const body = m[1];
      const res = body.match(/GiveItemCreate\("([^"]+)"/);
      if (!res) continue;
      const gold = body.match(/TakePartyGold\((\d+)\)/);
      const ings: string[] = [];
      for (const t of body.matchAll(/TakePartyItemNum\("([^"]+)",(\d+)\)/g)) {
        for (let i = 0; i < +t[2]; i++) ings.push(t[1].toLowerCase());
      }
      const k = res[1].toLowerCase();
      const l = this.recipes.get(k) ?? [];
      l.push([gold ? +gold[1] : 0, ings]);
      this.recipes.set(k, l);
    }
    for (const p of save.party) {
      for (const i of p.items) {
        this.owned.add(i.resref);
        this.ownedTotal.set(i.resref, (this.ownedTotal.get(i.resref) ?? 0) + 1);
      }
      for (const b of p.bags ?? []) {
        for (const x of b.items) {
          this.owned.add(x.split("[").pop()!.replace(/\].*$/, ""));
        }
      }
      this.savePips.set(
        this.keyOf.get(p.name) ?? p.name,
        p.proficiencies ?? {},
      );
      if (p.stats?.str) {
        this.strength.set(this.keyOf.get(p.name) ?? p.name, p.stats.str);
      }
      // launchers in weapon slots (kept alongside whatever the plan puts in "ranged")
      const ls = p.items.filter((i) => (i.slot ?? "").startsWith("weapon")).map(
        (i) => this.byRef.get(i.resref)?.g ?? "",
      ).filter((g) => AMMO[g]);
      this.launchers.set(this.keyOf.get(p.name) ?? p.name, new Set(ls));
    }
    const ch = save.globals.CHAPTER ?? save.globals.chapter ?? 1;
    this.curStage = STAGE_IDX[`ch${ch}`] !== undefined ? `ch${ch}` : "ch1";
    this.rep = Math.max(1, Math.min(20, Math.round(save.reputation || 10)));
    // levels.html: proficiency pips by XP
    for (
      const m of levelsHtml.matchAll(
        /<h2>([^<]+)<\/h2>\s*<table>([\s\S]*?)<\/table>/g,
      )
    ) {
      const who = unescape(m[1]);
      const key = args.party.find((c) => c.h2 && c.h2 === who)?.key;
      if (!key) continue;
      const list = this.pips.get(key) ?? [];
      for (const row of m[2].matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
        const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((
          c,
        ) => unescape(c[1].replace(/<[^>]+>/g, " ")).trim());
        if (cells.length < 4) continue;
        const xp = parseInt(cells[1].replace(/[^0-9]/g, "") || "0", 10);
        for (const p of cells[3].matchAll(/([A-Z][A-Za-z\- ]+?) → (\d)/g)) {
          for (const g of PROF_GROUPS[p[1].trim()] ?? []) {
            list.push([xp, g, +p[2]]);
          }
        }
      }
      this.pips.set(key, list);
    }
  }

  excluded(w: W): boolean {
    if (
      w.k === "store" &&
      this.args.gatedStores.includes((w.r ?? "").toLowerCase())
    ) return true;
    return this.wm.excludedRef(w.r) || this.wm.excludedRef(w.a);
  }
  storeOk(st: St): boolean {
    return !this.args.gatedStores.includes(st.r) && !this.wm.excludedRef(st.a);
  }
  sourceStage(w: W): string | null {
    if (w.k === "store") {
      const st = this.stores.get(w.r);
      if (st && !this.storeOk(st)) return null;
      return this.wm.stageOf(st?.a);
    }
    if (w.k === "bag") return null;
    return this.wm.stageOf(w.a);
  }
  sourceClass(w: W): [number, string] | null {
    if (this.excluded(w)) return null;
    switch (w.k) {
      case "container":
        return [0, "loot"];
      case "script":
        return [0, "appears"];
      case "store":
        return [1, "buy"];
      case "creature":
        if (
          w.comp ||
          ["pc", "familiar", "ally", "controlled", "charmed"].includes(w.ea)
        ) return null;
        if (w.ea === "enemy") return [1, "kill"];
        return [3, "kill/pickpocket (not hostile)"];
      case "dialogue":
        return w.r === "thalan"
          ? [2, "craft (Thalantyr)"]
          : [2, "quest/dialogue"];
    }
    return null;
  }
  stillThere(area: string, resref: string): boolean {
    const wa = this.wm.world[area];
    return !wa || wa.containers.some((c) => c.items.includes(resref)) ||
      wa.actors.some((x) => x.items.includes(resref));
  }
  gone(w: W, resref: string): boolean {
    // a visited store sells only what its saved stock holds
    if (w.k === "store") {
      return this.stores.has(w.r) &&
        !(this.storeHas.get(resref) ?? []).some((st) => st.r === w.r);
    }
    const a = (w.a ?? "").toLowerCase();
    const wa = this.wm.world[a];
    if (!wa) return false;
    if (w.k === "container") {
      return !wa.containers.some((c) => c.items.includes(resref));
    }
    if (w.k === "creature") {
      const cre = (w.r ?? "").toLowerCase().slice(1);
      const actors = wa.actors.filter((x) => x.cre.toLowerCase() === cre);
      // not in a visited area: a hostile was killed; anyone else is not there now (not spawned yet, moved, or gone)
      if (!actors.length) return true;
      return !actors.some((x) => x.items.includes(resref));
    }
    return false;
  }
  price(base: number, st: St | undefined): number {
    const mk = st?.mk || 100;
    return Math.floor(base * mk / 100 * REPMOD[this.rep - 1] / 100);
  }
  earliestStage(resref: string): number | null {
    if (this.earliest.has(resref)) return this.earliest.get(resref)!;
    const it = this.byRef.get(resref);
    let best: number | null = null;
    const take = (v: number) => (best = best === null ? v : Math.min(best, v));
    if (it) {
      for (const w of it.w) {
        if (w.k === "dialogue" && w.r === "thalan") continue;
        if (this.gone(w, resref) || this.excluded(w)) continue;
        const st = this.sourceStage(w), sc = this.sourceClass(w);
        if (st && sc && sc[0] <= 2) take(STAGE_IDX[st]);
      }
      for (const a of it.areas) {
        const al = a.toLowerCase();
        if (this.wm.excludedRef(al) || !this.stillThere(al, resref)) continue;
        const sg = this.wm.stageOf(a);
        if (sg) take(STAGE_IDX[sg]);
      }
    }
    for (const st of this.storeHas.get(resref) ?? []) {
      const sg = this.wm.stageOf(st.a);
      if (sg) take(STAGE_IDX[sg]);
    }
    this.earliest.set(resref, best);
    return best;
  }
  craftInfo(resref: string): [number, number, string[]] | null {
    let best: [number, number, string[]] | null = null;
    for (const [gold, ings] of this.recipes.get(resref) ?? []) {
      const stages = ings.map((i) => this.earliestStage(i));
      if (stages.some((x) => x === null)) continue;
      const st = Math.max(0, ...(stages as number[]));
      if (st > STAGE_IDX.ch7) continue; // Thalantyr only works in BG1
      if (!best || st < best[0]) {
        best = [
          st,
          gold,
          ings.map((i) => this.byRef.get(i)?.n ?? i),
        ];
      }
    }
    return best;
  }
  thalantyrArea(it: It): string | null {
    return it.w.find((w) => w.k === "dialogue" && w.r === "thalan")?.a ?? null;
  }
  copies(it: It, si: number): number {
    let n = 0;
    for (const w of it.w) {
      if (w.k === "store" || this.gone(w, it.r) || !this.sourceClass(w)) {
        continue;
      }
      if (w.k === "dialogue" && w.r === "thalan") continue;
      const st = this.sourceStage(w);
      if (st && STAGE_IDX[st] <= si) n++;
    }
    for (const st of this.storeHas.get(it.r) ?? []) {
      if (!this.storeOk(st)) continue;
      const sg = this.wm.stageOf(st.a);
      if (sg && STAGE_IDX[sg] <= si) {
        n += this.stock.get(`${st.r}|${it.r}`) ?? 1;
      }
    }
    const ci = this.recipes.has(it.r) ? this.craftInfo(it.r) : null;
    if (ci && ci[0] <= si) n++;
    return Math.max(n, 1);
  }
  sources(it: It): Src[] {
    const cached = this.srcCache.get(it.r);
    if (cached) return cached;
    const out: Src[] = [];
    if (this.owned.has(it.r)) {
      out.push({
        si: 0,
        rank: -1,
        label: "already in your party",
        store: false,
        area: null,
        kind: "party",
        ref: it.r,
        wk: "party",
        wr: it.r,
      });
    }
    for (const w of it.w) {
      if (this.gone(w, it.r)) continue;
      if (w.k === "dialogue" && w.r === "thalan") continue;
      const s = this.sourceStage(w);
      let sc = this.sourceClass(w);
      if (!s || !sc) continue;
      let area = w.a;
      if (w.k === "store") area = this.stores.get(w.r)?.a ?? null;
      const an = area ? this.wm.name(area) : w.an;
      if (w.k === "script" && ["botsmith", "ar0334"].includes(w.r)) {
        sc = [2, "forge (Cromwell, Docks)"];
      }
      let label = w.k !== "container" && w.k !== "script"
        ? `${sc[1]}: ${w.n}`
        : sc[1];
      if (w.k === "store") {
        label = `buy ${
          this.price(it.p, this.stores.get(w.r)).toLocaleString("en-US")
        } gp: ${w.n}`;
      }
      if (an) label += " — " + an;
      out.push({
        si: STAGE_IDX[s],
        rank: sc[0],
        label,
        store: w.k === "store",
        area,
        kind: w.k === "store"
          ? "store"
          : w.k === "dialogue"
          ? "dialog"
          : "item",
        ref: w.k === "store" || w.k === "dialogue" ? w.r : it.r,
        n: w.k === "store" ? this.stock.get(`${w.r}|${it.r}`) ?? 1 : 1,
        wk: sc[1].startsWith("forge") ? "forge" : w.k,
        wr: w.r,
      });
    }
    const seenSt = new Set(it.w.filter((w) => w.k === "store").map((w) => w.r));
    for (const st of this.storeHas.get(it.r) ?? []) {
      if (seenSt.has(st.r) || !this.storeOk(st)) continue;
      const sg = this.wm.stageOf(st.a);
      if (sg) {
        out.push({
          si: STAGE_IDX[sg],
          rank: 1,
          label: `buy ${
            this.price(it.p, st).toLocaleString("en-US")
          } gp: ${st.n} — ${st.a ? this.wm.name(st.a) : st.an}`,
          store: true,
          area: st.a,
          kind: "store",
          ref: st.r,
          n: this.stock.get(`${st.r}|${it.r}`) ?? 1,
          wk: "store",
          wr: st.r,
        });
      }
    }
    if (this.recipes.has(it.r)) {
      const ci = this.craftInfo(it.r);
      if (ci) {
        const worn = [
          ...new Set(
            ci[2].filter((n) =>
              this.save.party.some((p) => p.items.some((i) => i.name === n))
            ),
          ),
        ].sort();
        const note = worn.length ? ` — uses up your ${worn.join(", ")}` : "";
        out.push({
          si: ci[0],
          rank: 2,
          label: `craft at Thalantyr (High Hedge): ${
            ci[1].toLocaleString("en-US")
          } gp + ${ci[2].join(", ")}${note}`,
          store: false,
          area: this.thalantyrArea(it),
          kind: "dialog",
          ref: "thalan",
          ings: ci[2],
          wk: "craft",
          wr: "thalan",
        });
      }
    }
    const covered = new Set(out.map((x) => x.si));
    const listed = new Set(it.w.map((w) => w.a));
    if (this.recipes.has(it.r)) {
      for (const a of it.areas) if (a.startsWith("bg32")) listed.add(a);
    }
    for (const a of it.areas) {
      const sg = this.wm.stageOf(a);
      if (!this.stillThere(a.toLowerCase(), it.r)) continue;
      if (
        listed.has(a) || this.wm.excludedRef(a) || !sg ||
        covered.has(STAGE_IDX[sg])
      ) continue;
      covered.add(STAGE_IDX[sg]);
      out.push({
        si: STAGE_IDX[sg],
        rank: 2,
        label: `found in ${this.wm.name(a)} (source not listed — check)`,
        store: false,
        area: a,
        kind: "item",
        ref: it.r,
        wk: "found",
        wr: a,
      });
    }
    out.sort((x, y) =>
      cmp([x.si, x.rank, x.label, x.store ? 1 : 0], [
        y.si,
        y.rank,
        y.label,
        y.store ? 1 : 0,
      ])
    );
    this.srcCache.set(it.r, out);
    return out;
  }
  /** What the newest save says about getting this item from this source now. */
  evidence(
    x: {
      r: string;
      n: string;
      area: string | null;
      wk?: string;
      wr?: string;
      ings?: string[];
    },
  ): {
    level: "confirmed" | "expected" | "unconfirmed" | "missing";
    why: string;
  } {
    const area = (x.area ?? "").toLowerCase();
    const wa = area ? this.wm.world[area] : undefined;
    // an interior is named as such, so "not visited" never reads as the outdoor area you are standing in
    const root = area ? this.wm.rootOf(area) : "";
    const where = !area
      ? ""
      : area === root || this.wm.areas.get(area)?.eetName
      ? this.wm.name(area)
      : `an inner area of ${this.wm.name(area)} (${area.toUpperCase()})`;
    const lock = area ? this.wm.lock(area) : null;
    if (lock) {
      const who = lock.openedBy.filter((o) => o.area).map((o) =>
        `${o.name} (${this.wm.name(o.area)})`
      );
      return {
        level: "unconfirmed",
        why: `behind an entrance that opens after a quest${
          who.length ? `: talk to ${[...new Set(who)].join(" or ")}` : ""
        }`,
      };
    }
    switch (x.wk) {
      case "party":
        return { level: "confirmed", why: "in your party now" };
      case "handdown":
        return { level: "expected", why: "after the upgrade that replaces it" };
      case "container":
        if (!wa) return { level: "expected", why: `${where} not visited yet` };
        return wa.containers.some((c) => c.items.includes(x.r))
          ? {
            level: "confirmed",
            why: `still in a container in ${where} in your save`,
          }
          : {
            level: "missing",
            why: `no container in ${where} holds it in your save`,
          };
      case "creature": {
        if (!wa) return { level: "expected", why: `${where} not visited yet` };
        const cre = (x.wr ?? "").toLowerCase().slice(1);
        const acts = wa.actors.filter((a) => a.cre.toLowerCase() === cre);
        if (!acts.length) {
          return {
            level: "missing",
            why:
              `the carrier is not in ${where} in your save (not spawned yet, moved, or gone)`,
          };
        }
        if (!acts.some((a) => a.items.includes(x.r))) {
          return {
            level: "missing",
            why: `the carrier in ${where} no longer has it`,
          };
        }
        return acts.some((a) => a.hp > 0)
          ? {
            level: "confirmed",
            why: `carried by ${
              acts[0].name || "them"
            } in ${where} in your save`,
          }
          : { level: "confirmed", why: `on the body in ${where}` };
      }
      case "store": {
        const now = this.save.stores?.[(x.wr ?? "").toLowerCase()];
        if (!now) {
          return {
            level: "expected",
            why: "store not visited yet: starting stock",
          };
        }
        return now.some((i) => i.resref === x.r && i.stock !== 0)
          ? { level: "confirmed", why: "in the store's stock in your save" }
          : { level: "missing", why: "not in the store's stock in your save" };
      }
      case "craft": {
        const have = new Set(
          this.save.party.flatMap((p) => [
            ...p.items.map((i) => i.name),
            ...(p.bags ?? []).flatMap((b) =>
              b.items.map((s) => s.replace(/ \[.*$/, ""))
            ),
          ]),
        );
        const need = (x.ings ?? []).filter((n) => !have.has(n));
        return need.length
          ? {
            level: "expected",
            why: `still need: ${[...new Set(need)].join(", ")}`,
          }
          : { level: "confirmed", why: "the party has every ingredient" };
      }
      case "script":
        return {
          level: "unconfirmed",
          why: "created by a script; its conditions are not checked",
        };
      case "dialogue":
        return {
          level: "unconfirmed",
          why: "quest or dialogue reward; its conditions are not checked",
        };
      case "forge":
        return {
          level: "unconfirmed",
          why: "forged on request; conditions not checked",
        };
      case "found":
        return { level: "unconfirmed", why: "the exact source is not known" };
    }
    return { level: "unconfirmed", why: "source not checked" };
  }

  pipsAt(who: string, group: string, xp: number): number {
    let best = this.savePips.get(who)?.[group] ?? 0;
    for (const [x, g, n] of this.pips.get(who) ?? []) {
      if (g === group && x <= xp) best = Math.max(best, n);
    }
    return best;
  }
  usable(it: It, who: string): boolean {
    const c = this.chars.get(who)!;
    if ((it.ku ?? 0) & (c.kit ?? 0)) return false;
    if (it.str && it.str > (this.strength.get(who) ?? 25)) return false;
    return !BITS.some(([b, n]) => (it.u & b) !== 0 && c.tags.includes(n));
  }
  scoreItem(
    it: It,
    who: string,
    xp: number,
  ): [string, number, string[]] | null {
    const g = it.g;
    const c = this.chars.get(who)!;
    if (it.cursed) return null;
    if (PROF_FLAT.has(g)) {
      const p = this.pipsAt(who, g, xp);
      if (p === 0) return null;
      const a = (it.a ?? {}) as Record<string, number>;
      if (AMMO[g]) {
        const sc = 2 * (a.thac0 || 0) + 1.5 * it.e + (a.average || 0);
        const [es, notes] = effectScore(it.eq);
        return ["ranged", sc + es + p, notes];
      }
      if (!it.a) return null;
      if (c.nomelee) return null;
      let sc = (a.average || 0) + (a.thac0 || 0) + 0.3 * it.e -
        0.2 * (a.speed || 0);
      const [es, notes] = effectScore(it.eq);
      if (it.two && (c.shield || c.offhand)) sc -= 3;
      const pref = Object.keys(c.prefer).length ? (c.prefer[g] ?? 0.6) : 1.0;
      return ["weapon", (sc + es) * pref, notes];
    }
    if (g === "arrow" || g === "bullet") {
      if (it.n.toLowerCase().includes("rock")) return null;
      if (
        !Object.entries(AMMO).some(([l, am]) =>
          am === g && this.pipsAt(who, l, xp) > 0
        )
      ) return null;
      const a = (it.a ?? {}) as Record<string, number>;
      let avg = a.average || 0;
      if (avg > 60) avg = 0;
      let th = a.thac0 || 0;
      if (Math.abs(th) > 20) th = 0;
      return ["ammo", avg + th + it.e, []];
    }
    const slot = SLOT_OF[g];
    if (!slot) return null;
    if (slot === "shield" && !c.shield) return null;
    let [es, notes] = effectScore(it.eq, slot !== "armor");
    if (slot === "armor") {
      if (it.ac === null || it.ac === undefined) return null;
      if (
        !c.armor && !it.n.toLowerCase().includes("robe") &&
        !this.owned.has(it.r)
      ) return null;
      // armor's own AC effects are per damage type (slashing, piercing, missile, crushing): count their average
      const typeMods = (it.eq ?? []).filter((e) => e.startsWith("armor class"))
        .reduce(
          (n, e) => n + (parseInt(e.match(/([+-]?\d+)/)?.[1] ?? "0", 10)),
          0,
        );
      return [slot, (10 - it.ac) * 2 + es + 2 * typeMods / 4, [
        `AC ${it.ac}`,
        ...notes,
      ]];
    }
    if (
      slot === "gloves" && it.ac !== null && it.ac !== undefined && !c.armor
    ) {
      return [slot, (10 - it.ac) * 2 + es, [`bracers AC ${it.ac}`, ...notes]];
    }
    if (slot === "shield") return [slot, es + 2 + it.e * 2, notes];
    if (c.caster && /Wizardry|Spell Slot|Arcane|Memoriz/i.test(it.n)) {
      es += 8;
      notes = [...notes, "extra spell slots"];
    }
    if (slot === "helm") {
      es += 2;
      if (it.n.toLowerCase().includes("charm")) es += 2;
    }
    return [slot, es, notes];
  }

  /** who → stage → slot → ranked candidates. */
  plan(): Map<string, Map<string, Map<string, Entry[]>>> {
    const result = new Map<string, Map<string, Map<string, Entry[]>>>();
    for (const [who, c] of this.chars) {
      const per = new Map<string, Map<string, Entry[]>>();
      result.set(who, per);
      STAGES.forEach(([sid, , xp], si) => {
        if (si < STAGE_IDX[c.stage0]) return;
        if (c.last && si > STAGE_IDX[c.last]) return;
        const slots = new Map<string, Entry[]>();
        for (const it of this.items) {
          if (!this.usable(it, who)) continue;
          const avail = this.sources(it).filter((x) => x.si <= si);
          if (!avail.length) continue;
          const r = this.scoreItem(it, who, xp);
          if (!r) continue;
          const [slot, sc] = r;
          let best = avail[0];
          for (const x of avail) {
            if (cmp([x.rank, x.si], [best.rank, best.si]) < 0) best = x;
          }
          const others = avail.filter((x) => x.rank >= 0).sort((x, y) =>
            cmp([x.rank, x.si], [y.rank, y.si])
          );
          if (sc - Math.max(best.rank, 0) < 1) continue;
          const l = slots.get(slot) ?? [];
          l.push({
            r: it.r,
            n: it.n,
            sc: r1(sc - Math.max(best.rank, 0)),
            src: best.label,
            area: best.area,
            kind: best.kind,
            ref: best.ref,
            ings: best.ings,
            wk: best.wk,
            wr: best.wr,
            since: STAGES[avail[0].si][0],
            rank: best.rank,
            copies: this.copies(it, si) + (this.ownedTotal.get(it.r) ?? 0),
            // one entry per copy a source can give (store stock, capped at 3)
            srcs: others.flatMap((x) =>
              Array(Math.min(Math.max(x.n ?? 1, 1), 3)).fill({
                label: x.label,
                sc: r1(sc - Math.max(x.rank, 0)),
                area: x.area,
                kind: x.kind,
                ref: x.ref,
                ings: x.ings,
                wk: x.wk,
                wr: x.wr,
              })
            ),
          });
          slots.set(slot, l);
        }
        for (const [k, l] of slots) {
          l.sort((a, b) => b.sc - a.sc);
          const seen = new Set<string>();
          slots.set(
            k,
            l.filter((x) => !seen.has(x.n) && seen.add(x.n)).slice(0, 6),
          );
        }
        per.set(sid, slots);
      });
    }
    return result;
  }

  heldNow(): Map<string, Map<string, Entry[]>> {
    const out = new Map<string, Map<string, Entry[]>>();
    const xp0 = STAGES[STAGE_IDX[this.curStage]][2];
    for (const p of this.save.party) {
      const who = this.keyOf.get(p.name) ?? p.name;
      if (!this.chars.has(who)) continue;
      const slots = out.get(who) ?? new Map<string, Entry[]>();
      out.set(who, slots);
      for (const i of p.items) {
        const sl = i.slot ?? "";
        const it = this.byRef.get(i.resref);
        const r = it ? this.scoreItem(it, who, xp0) : null;
        let slot: string;
        if (sl.startsWith("weapon") || sl === "shield") {
          if (!r || !["weapon", "ranged", "shield"].includes(r[0])) continue;
          slot = r[0];
        } else if (SAVE_SLOT[sl]) slot = SAVE_SLOT[sl];
        else continue;
        const sc = r ? r[1] : 0;
        const e: Entry = {
          r: i.resref,
          n: i.name,
          sc: r1(sc),
          src: "equipped now",
          area: null,
          since: "now",
          held: true,
        };
        const cur = slots.get(slot) ?? [];
        slots.set(slot, cur);
        if (
          ["weapon", "ranged", "shield", "armor", "ammo"].includes(slot) &&
          cur.length
        ) {
          if (sc > cur[0].sc) cur[0] = e;
        } else cur.push(e);
      }
    }
    return out;
  }

  allocate(
    r: Map<string, Map<string, Map<string, Entry[]>>>,
  ): Map<string, Map<string, Map<string, Entry[]>>> {
    const held = this.heldNow();
    const slotsOf = (who: string) => {
      if (!held.has(who)) held.set(who, new Map());
      return held.get(who)!;
    };
    const listOf = (who: string, slot: string) => {
      const m = slotsOf(who);
      if (!m.has(slot)) m.set(slot, []);
      return m.get(slot)!;
    };
    // copies ever brought into the party (worn now + planned acquisitions); replacing an item does not give its source back
    const taken = new Map<string, number>();
    for (const w of held.values()) {
      for (const l of w.values()) {
        for (const x of l) taken.set(x.n, (taken.get(x.n) ?? 0) + 1);
      }
    }
    // replaced items that are still in the party, ready to hand down
    const spares = new Map<string, string[]>();
    const drop = (e: Entry | undefined, who: string) => {
      if (!e) return;
      spares.set(e.n, [
        ...(spares.get(e.n) ?? []),
        this.chars.get(who)?.label ?? who,
      ]);
    };
    // copies in packs and bags (owned, not worn): a craft uses these before anything someone wears
    const loose = new Map<string, number>();
    for (const p of this.save.party) {
      for (const i of p.items) loose.set(i.name, (loose.get(i.name) ?? 0) + 1);
      for (const b of p.bags ?? []) {
        for (const x of b.items) {
          const n = x.replace(/\s*\[[^\]]*\].*$/, "");
          loose.set(n, (loose.get(n) ?? 0) + 1);
        }
      }
    }
    for (const w of held.values()) {
      for (const l of w.values()) {
        for (const x of l) loose.set(x.n, (loose.get(x.n) ?? 0) - 1);
      }
    }
    // worn items a craft took off someone: who → [item, craft]; later picks that rely on the freed slot say so
    const freed = new Map<string, [string, string, string][]>();
    // a craft uses up its ingredients: pack copies first, then spares, else the worn copy
    const consume = (names: string[], craft: string) => {
      for (const n of names) {
        const lo = loose.get(n) ?? 0;
        if (lo > 0) {
          loose.set(n, lo - 1);
          taken.set(n, (taken.get(n) ?? 0) + 1);
          continue;
        }
        const sp = spares.get(n);
        if (sp?.length) {
          sp.shift();
          continue;
        }
        outer: for (const [w, sl] of held) {
          for (const l of sl.values()) {
            const i = l.findIndex((e) => e.n === n);
            if (i >= 0) {
              const [e] = l.splice(i, 1);
              freed.set(w, [...(freed.get(w) ?? []), [n, craft, e.r]]);
              break outer;
            }
          }
        }
      }
    };
    const out = new Map<string, Map<string, Map<string, Entry[]>>>();
    STAGES.forEach(([sid], si) => {
      if (si < STAGE_IDX[this.curStage]) return;
      const cand: [number, string, string, Entry][] = [];
      for (const who of this.priority) {
        for (const [slot, lst] of r.get(who)?.get(sid) ?? []) {
          for (const x of lst) {
            cand.push([x.sc, who, slot, x]);
          }
        }
      }
      cand.sort((a, b) =>
        cmp([-a[0], this.priority.indexOf(a[1])], [
          -b[0],
          this.priority.indexOf(b[1]),
        ])
      );
      for (const [, who, slot, x0] of cand) {
        let x = x0;
        const c = this.chars.get(who)!;
        if (!held.has(who) && c.stage0 && si < STAGE_IDX[c.stage0]) continue;
        const ammoKinds = new Set(
          [
            ...(this.launchers.get(who) ?? []),
            ...(slotsOf(who).get("ranged") ?? []).map((e) =>
              this.byRef.get(e.r)?.g ?? ""
            ),
          ].map((g) => AMMO[g]).filter(Boolean),
        );
        // one quiver per kind of ammo the character's launchers use (bow + sling = arrows and bullets)
        const cap = slot === "ammo"
          ? Math.max(1, ammoKinds.size)
          : CAP[slot] ?? (slot === "weapon" && c.offhand ? 2 : 1);
        const cur = listOf(who, slot);
        if (cur.some((y) => y.n === x.n)) continue;
        if (slot === "ammo") {
          // ammo must fit a launcher the character carries in a weapon slot or is getting (a mage/thief can keep a bow and a sling)
          const groups = new Set([
            ...(slotsOf(who).get("ranged") ?? []).map((e) =>
              this.byRef.get(e.r)?.g
            ),
            ...(this.launchers.get(who) ?? []),
          ]);
          const fits = [...groups].some((lg) =>
            lg && AMMO[lg] === this.byRef.get(x.r)?.g
          );
          if (!fits) continue;
        }
        const spare = spares.get(x.n)?.[0];
        if (spare) {
          const self = spare === (c.label ?? who);
          x = {
            ...x,
            src: self
              ? "hand down: re-equip your own (in your pack)"
              : `hand down from ${spare} (replaced)`,
            area: null,
            kind: "party",
            ref: x.r,
            ings: undefined,
            wk: "handdown",
            wr: x.r,
          };
        } else {
          const t = taken.get(x.n) ?? 0;
          if (t >= (x.copies ?? 1)) continue;
          const own = this.ownedTotal.get(x.r) ?? 0;
          if (t >= own) {
            const k = t - own;
            if (!x.srcs || k >= x.srcs.length) continue; // every source already used
            x = {
              ...x,
              src: x.srcs[k].label,
              sc: x.srcs[k].sc,
              area: x.srcs[k].area,
              kind: x.srcs[k].kind,
              ref: x.srcs[k].ref,
              ings: x.srcs[k].ings,
              wk: x.srcs[k].wk,
              wr: x.srcs[k].wr,
            };
          }
        }
        if (x.sc < 1.5) continue;
        if (this.excl.has(x.r)) {
          const worst = cur.length >= cap
            ? cur.reduce((bi, e, i, a) => (e.sc < a[bi].sc ? i : bi), 0)
            : null;
          const others: [string, number, Entry][] = [];
          for (const [sl, lst] of slotsOf(who)) {
            lst.forEach((e, k) => {
              if (this.excl.has(e.r) && !(sl === slot && k === worst)) {
                others.push([sl, k, e]);
              }
            });
          }
          if (others.length) {
            const [sl0, k0, e0] = others[0];
            const base = worst !== null ? cur[worst].sc : 0;
            if (sl0 === slot) continue;
            if (x.sc - base <= e0.sc + 0.5) continue;
            drop(slotsOf(who).get(sl0)!.splice(k0, 1)[0], who);
            x = {
              ...x,
              note: `wear instead of ${e0.n} (only one of these at a time)`,
            };
          } else {
            const f = (freed.get(who) ?? []).find(([, , r]) =>
              this.excl.has(r)
            );
            if (f) {
              x = {
                ...x,
                note: `only after crafting ${f[1]} uses up this character's ${
                  f[0]
                } (only one of these at a time)`,
              };
            }
          }
        }
        if (cur.length < cap) {
          cur.push({ ...x, upgrade_of: null, upgrade_sc: 0, got: sid });
        } else {
          // ammo replaces ammo of the same kind only
          const same = (e: Entry) =>
            slot !== "ammo" ||
            this.byRef.get(e.r)?.g === this.byRef.get(x.r)?.g;
          const worst = cur.reduce(
            (
              bi,
              e,
              i,
              a,
            ) => (same(e) && (!same(a[bi]) || e.sc < a[bi].sc) ? i : bi),
            0,
          );
          if (!same(cur[worst])) continue;
          const margin =
            ["weapon", "ranged", "armor", "shield", "ammo"].includes(slot)
              ? 0.5
              : 1.0;
          if (x.sc <= cur[worst].sc + margin) continue;
          drop(cur[worst], who);
          cur[worst] = {
            ...x,
            upgrade_of: cur[worst].n,
            upgrade_sc: cur[worst].sc,
            got: sid,
          };
        }
        if (spare) spares.get(x.n)!.shift();
        else taken.set(x.n, (taken.get(x.n) ?? 0) + 1);
        if (x.ings?.length) consume(x.ings, x.n);
      }
      const snap = new Map<string, Map<string, Entry[]>>();
      for (const [w, sl] of held) {
        snap.set(
          w,
          new Map([...sl].map(([k, v]) => [k, v.map((e) => ({ ...e }))])),
        );
      }
      out.set(sid, snap);
    });
    return out;
  }
}

function effectScore(
  eq: string[] | null,
  accessory = true,
): [number, string[]] {
  let sc = 0, acSeen = false;
  const notes: string[] = [];
  const num = (s: string) => {
    const m = s.match(/([+-]?\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  };
  for (const e of eq ?? []) {
    const v = num(e);
    if (e.startsWith("armor class")) {
      if (accessory && !acSeen && v > 0) {
        sc += 2 * v;
        acSeen = true;
        notes.push(`AC+${v}`);
      }
    } else if (e.startsWith("save vs") || e.startsWith("all saves")) {
      sc += 0.35 * v * (e.startsWith("all") ? 5 : 1);
    } else if (e.startsWith("magic resistance")) sc += 0.15 * v;
    else if (e.includes("resistance")) sc += 0.03 * v;
    else if (/^(strength|dexterity|constitution) set/.test(e)) {
      sc += Math.max(0, v - 15) * 1.5;
    } else if (/^(strength|dexterity|constitution)/.test(e)) sc += 1.5 * v;
    else if (/^(intelligence|wisdom|charisma)/.test(e)) sc += 0.5 * v;
    else if (/^(to-hit bonus|damage bonus)/.test(e)) sc += 1.2 * v;
    else if (e.startsWith("attacks per round") && !e.includes("set")) {
      sc += 4 * (v >= 6 ? (v - 5) - 0.5 : v);
    } else if (e.startsWith("regeneration")) sc += 2;
    else if (e.startsWith("haste")) sc += 6;
    else if (e.startsWith("movement rate")) sc += 1;
  }
  return [sc, notes];
}

// ---------------------------------------------------------------- loaders
async function loadWorld(
  ctx: Ctx,
): Promise<{ wm: World; save: SaveRec; all: SaveRec[] }> {
  const areas = await need(
    ctx,
    "areas",
    `swamp behavior run ${ctx.globalArgs.game} sync`,
  );
  const saves = await need(
    ctx,
    "saves-all",
    `swamp behavior run ${ctx.globalArgs.game} saves --input world=true --input vars='^chapter$'`,
  );
  const save = newestSave(saves);
  if (!save.world) {
    throw new Error(
      `Newest save ${save.name} has no world state. Run: swamp behavior run ${ctx.globalArgs.game} saves --input world=true --input vars='^chapter$'`,
    );
  }
  const ar = ((areas.areas ?? []) as Rec[]).map((a) => ({
    r: a.resref as string,
    n: (a.name as string) ?? null,
    p: (a.parent as string) ?? null,
    c: a.campaign as string,
    mapName: (a.mapName as string) ?? null,
    eetName: (a.eetName as string) ?? null,
    links: a.links as string[] | undefined,
    edges: a.edges as Ar["edges"],
    revealedBy: a.revealedBy as Ar["revealedBy"],
    gatedBy: a.gatedBy as Ar["gatedBy"],
    creatures: a.creatures as Ar["creatures"],
  }));
  if (!ar.some((a) => a.edges)) {
    throw new Error(
      `Area index has no world-map links. Run: swamp behavior run ${ctx.globalArgs.game} sync`,
    );
  }
  const world: Record<string, WorldArea> = {};
  for (const [k, v] of Object.entries(save.world)) world[k.toLowerCase()] = v;
  const flags: Record<string, number> = {};
  for (const [k, v] of Object.entries(save.worldmap ?? {})) {
    flags[k.toLowerCase()] = v;
  }
  return {
    wm: new World(ctx.globalArgs, ar, world, flags),
    save,
    all: (saves.saves ?? []) as SaveRec[],
  };
}

function repoPath(ctx: Ctx, p: string): string {
  return p.startsWith("/") ? p : `${ctx.repoDir}/${p}`;
}

// ---------------------------------------------------------------- behavior
/** Behavior definition: party gear plan, where to go next, and the gear page. */
export const behavior = {
  type: "@keeb/bg-plan",
  version: "2026.11.22.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    gear: {
      description:
        "Gear plan from the newest save: per stage the picks (with done marks) and each character's loadout.",
      schema: GearSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    next: {
      description:
        "Where to go next: every reachable area scored on gear, XP and progress, ranked.",
      schema: NextSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    page: {
      description:
        "The gear.html page written from the gear plan and the scorecard.",
      schema: PageSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    gear: {
      description:
        "Plan every party member's gear by stage from the newest save (worn items kept unless beaten; looted and killed sources dropped). Picks from the chapter-start save's plan and the previous plan that the newest save shows on their character are kept and marked done.",
      arguments: z.object({
        since: z.string().optional().describe(
          "Older save (name) whose plan to mark progress against; default the 'Chapter <N> Start' save of the current chapter. Picks of the previous plan are always carried over.",
        ),
      }),
      execute: async (args: { since?: string }, context: Ctx) => {
        const a = context.globalArgs;
        context.logger.info("Planning gear for {n} party members from {game}", {
          n: a.party.length,
          game: a.game,
        });
        const { wm, save, all } = await loadWorld(context);
        const meta = await need(
          context,
          "meta",
          `swamp behavior run ${a.game} sync`,
        );
        if (!meta.itemGroups || typeof meta.itemGroups !== "object") {
          throw new Error(
            `${a.game}/meta has no itemGroups. Run: swamp behavior run ${a.game} sync`,
          );
        }
        const items: It[] = [];
        for (const group of Object.keys(meta.itemGroups as Rec)) {
          const d = await need(
            context,
            `items-${slug(group)}`,
            `swamp behavior run ${a.game} sync (meta lists ${group} but its items are missing)`,
          );
          for (const i of (d.items ?? []) as Rec[]) {
            if (!i.droppable || !i.name) continue;
            items.push({
              r: i.resref as string,
              n: i.name as string,
              g: i.group as string,
              e: (i.enchantment as number) ?? 0,
              p: (i.price as number) ?? 0,
              u: (i.unusableBits as number) ?? 0,
              ku: (i.kitUnusable as number) ?? 0,
              two: !!i.twoHanded,
              cursed: !!i.cursed,
              str: (i.minStrength as number) ?? 0,
              a: (i.attack as Rec) ?? null,
              ac: (i.armorClass as number) ?? null,
              eq: (i.equipped as string[]) ?? [],
              areas: (i.areas as string[]) ?? [],
              w: ((i.where ?? []) as Rec[]).map((w) => ({
                k: w.kind as string,
                n: w.name as string,
                r: w.resref as string,
                a: (w.area as string) ?? null,
                an: (w.areaName as string) ?? null,
                ea: (w.allegiance as string) ?? "",
                comp: !!w.companion,
              })),
            });
          }
        }
        const storesD = await need(
          context,
          "stores",
          `swamp behavior run ${a.game} sync`,
        );
        const stores: St[] = ((storesD.stores ?? []) as Rec[]).map((s) => ({
          r: s.resref as string,
          n: s.name as string,
          a: (s.area as string) ?? null,
          an: (s.areaName as string) ?? null,
          mk: (s.priceMarkup as number) ?? 100,
          items: (s.items as Rec[]).map((i) => i.resref as string),
          stock: (s.items as Rec[]).map((i) => (i.stock as number) ?? 1),
        }));
        const exclD = await need(
          context,
          "table-itemexcl",
          `swamp behavior run ${a.game} table --input name=itemexcl`,
        );
        const excl = Object.keys(exclD.rows as Rec).map((k) => k.toLowerCase());
        let levels = "";
        if (a.levels) {
          const path = repoPath(context, a.levels);
          try {
            levels = await Deno.readTextFile(path);
          } catch (e) {
            throw new Error(
              `Cannot read levels file ${path}: ${
                (e as Error).message
              }. Fix the levels global argument or remove it to use the save's proficiencies.`,
            );
          }
        }
        let recipes = "";
        if (a.recipes) {
          try {
            recipes = await Deno.readTextFile(a.recipes);
          } catch (e) {
            context.logger.warning(
              "Cannot read recipes {path} ({error}); planning without Thalantyr crafts",
              { path: a.recipes, error: (e as Error).message },
            );
          }
        }
        const g = new Gear(a, wm, items, stores, excl, save, levels, recipes);
        const alloc = g.allocate(g.plan());
        const picksOf = (gg: Gear, al: typeof alloc, sid: string): Pick[] => {
          const picks: Pick[] = [];
          for (const who of gg.priority) {
            for (const [slot, lst] of al.get(sid)?.get(who) ?? []) {
              for (const x of lst) {
                if (x.got !== sid) continue;
                const [cls, t] = tagOf(x.src);
                picks.push({
                  key: `${sid}|${who}|${slot}|${x.r}`,
                  stage: sid,
                  who,
                  label: gg.chars.get(who)?.label ?? who,
                  slot,
                  resref: x.r,
                  item: x.n,
                  replaces: x.upgrade_of ?? null,
                  how: x.src,
                  tag: t,
                  tagClass: cls,
                  where: x.area ? wm.name(wm.rootOf(x.area)) : "",
                  area: x.area ? wm.rootOf(x.area) : null,
                  score: x.sc,
                  gain: r1(x.sc - (x.upgrade_sc ?? 0)),
                  note: x.note ?? null,
                  done: false,
                  srcKind: x.kind,
                  srcRef: x.ref,
                  srcWk: x.wk,
                  srcWr: x.wr,
                  check: gg.evidence(x),
                });
              }
            }
          }
          return picks;
        };

        const label = (who: string) => g.chars.get(who)?.label ?? who;
        const carries = (who: string, resref: string) =>
          save.party.some((p) =>
            (g.keyOf.get(p.name) ?? p.name) === who &&
            p.items.some((i) => i.resref === resref)
          );
        const roots = new Map<string, Set<string>>();
        for (const ar of wm.areas.values()) {
          if (ar.p === ar.r && ar.n) {
            const st = wm.stageOf(ar.r);
            if (st) roots.set(st, (roots.get(st) ?? new Set()).add(ar.n));
          }
        }
        const prevPicks = new Map<string, Pick[]>();
        const addPrev = (sid: string, ps: Pick[]) =>
          prevPicks.set(sid, [...(prevPicks.get(sid) ?? []), ...ps]);
        const chapterNow = save.globals.CHAPTER ?? save.globals.chapter ?? 1;
        const baseName = args.since ||
          all.find((s) =>
            s.name !== save.name &&
            s.name.toLowerCase().includes(
              a.baselineSave.replace("{chapter}", String(chapterNow))
                .toLowerCase(),
            )
          )?.name;
        let baseline: string | null = null;
        if (baseName) {
          const old = all.find((s) => s.name === baseName);
          if (!old) throw new Error(`No save named ${baseName}`);
          // the older save's party against today's world (looted state is only kept for the newest save)
          const og = new Gear(a, wm, items, stores, excl, old, levels, recipes);
          const oal = og.allocate(og.plan());
          for (const [sid] of STAGES) {
            if (oal.has(sid)) addPrev(sid, picksOf(og, oal, sid));
          }
          baseline = old.name;
        }
        const prev = await context.readResource("gear");
        for (const s of ((prev?.stages ?? []) as Rec[])) {
          addPrev(s.id as string, (s.picks as Pick[]) ?? []);
        }
        const stages: z.infer<typeof GearSchema>["stages"] = [];
        for (const [sid, slabel] of STAGES) {
          const st = alloc.get(sid);
          if (!st) continue;
          const picks = picksOf(g, alloc, sid);
          // carry over earlier picks the save now shows done
          const have = new Set(picks.map((p) => p.key));
          for (const p of prevPicks.get(sid) ?? []) {
            if (have.has(p.key)) continue;
            if (p.done || carries(p.who, p.resref)) {
              picks.push({ ...p, done: true, note: null }); // an old plan's "wear instead of" no longer applies
              have.add(p.key);
            }
          }
          picks.sort((x, y) =>
            cmp([x.done ? 1 : 0, x.where, g.priority.indexOf(x.who)], [
              y.done ? 1 : 0,
              y.where,
              g.priority.indexOf(y.who),
            ])
          );
          const loadouts = g.priority.filter((w) => st.get(w)?.size).map((
            who,
          ) => ({
            who,
            label: label(who),
            slots: SLOTS.flatMap((slot) =>
              (st.get(who)?.get(slot) ?? []).map((x) => {
                const [cls, t] = x.held ? ["have", "worn"] : tagOf(x.src);
                return {
                  slot,
                  item: x.n,
                  how: x.src,
                  tag: t,
                  tagClass: cls,
                  isNew: x.got === sid,
                  replaces: x.got === sid ? x.upgrade_of ?? null : null,
                };
              })
            ),
          }));
          stages.push({
            id: sid,
            label: slabel,
            areas: [...(roots.get(sid) ?? [])].sort(),
            picks,
            loadouts,
          });
        }
        const chapter = save.globals.CHAPTER ?? save.globals.chapter ?? 1;
        const open = stages[0]?.picks.filter((p) => !p.done).length ?? 0;
        const done = stages[0]?.picks.filter((p) => p.done).length ?? 0;
        context.logger.info(
          "{save} chapter {chapter}: {open} picks open, {done} done this chapter",
          { save: save.name, chapter, open, done },
        );
        const h = await context.writeResource("gear", "gear", {
          generatedAt: new Date().toISOString(),
          save: save.name,
          baseline,
          chapter,
          area: save.mainArea,
          reputation: save.reputation,
          stage: g.curStage,
          stages,
        });
        context.logger.info("Wrote {name} ({stages} stages)", {
          name: h.name,
          stages: stages.length,
        });
        return { dataHandles: [h] };
      },
    },
    next: {
      description:
        "Rank every area reachable in the current chapter: gear (sum of open upgrade gains there), XP (kill XP of creatures still alive: hostile in full, neutral-at-spawn at neutralWeight, times xpScale), progress (main-quest objective, unexplored). Total = 5·gear + 3·xp + 2·progress on 0–10 scales.",
      arguments: z.object({
        limit: z.number().int().min(1).max(100).default(12).describe(
          "Options kept",
        ),
      }),
      execute: async (args: { limit?: number }, context: Ctx) => {
        const a = context.globalArgs;
        context.logger.info("Ranking areas reachable from the newest save", {});
        const { wm, save } = await loadWorld(context);
        const gear = await context.readResource("gear");
        if (!gear) {
          throw new Error(
            `No gear plan. Run: swamp behavior run ${selfName(context)} gear`,
          );
        }
        if (gear.save !== save.name) {
          throw new Error(
            `Gear plan is for ${gear.save}, newest save is ${save.name}. Run: swamp behavior run ${
              selfName(context)
            } gear`,
          );
        }
        const chapter =
          (save.globals.CHAPTER ?? save.globals.chapter ?? 1) as number;
        const curStage = gear.stage as string;
        const si = STAGE_IDX[curStage];
        const stage = ((gear.stages as Rec[]).find((s) => s.id === curStage) ??
          { picks: [] }) as { picks: Pick[] };
        const open = stage.picks.filter((p) => !p.done);
        const equipNow = open.filter((p) => p.tag === "equip");
        const from = wm.rootOf(save.mainArea.toLowerCase());

        // hops over world-map links between areas you can travel to; an unrevealed area is one past its nearest revealing neighbour
        const hops = new Map<string, number>([[from, 0]]);
        const q = [from];
        while (q.length) {
          const cur = q.shift()!;
          for (const n of wm.areas.get(cur)?.links ?? []) {
            if (hops.has(n) || !wm.known(n)) continue;
            hops.set(n, hops.get(cur)! + 1);
            q.push(n);
          }
        }
        const incoming = new Map<string, { from: string; dir: string }[]>();
        for (const ar of wm.areas.values()) {
          for (const e of ar.edges ?? []) {
            const l = incoming.get(e.to) ?? [];
            l.push({ from: ar.r, dir: e.dir });
            incoming.set(e.to, l);
          }
        }
        const discover = (r: string): string[] => {
          if (wm.known(r)) return [];
          const f = wm.flags[r] ?? 0;
          const steps: string[] = [];
          if (f & 1) {
            steps.push(
              `${wm.name(r)} is on your map but you can't travel there yet`,
            );
          }
          if (f & 2) {
            const via = (incoming.get(r) ?? []).filter((x) =>
              wm.known(x.from) && hops.has(x.from)
            )
              .sort((x, y) => hops.get(x.from)! - hops.get(y.from)!);
            if (via.length) {
              const v = via[0];
              steps.push(
                `Travel to ${
                  wm.name(v.from)
                }, walk to its ${v.dir} edge and pick ${
                  wm.name(r)
                } on the world map`,
              );
              if (!hops.has(r)) hops.set(r, hops.get(v.from)! + 1);
              return steps;
            }
          }
          const ar = wm.areas.get(r);
          const talks = (ar?.revealedBy ?? []).filter((x) =>
            x.kind === "dialogue" && x.area && x.name !== x.resref
          );
          for (const t of talks) {
            steps.push(`Talk to ${t.name} (${wm.name(t.area)})`);
          }
          if ((ar?.revealedBy ?? []).some((x) => x.kind === "script")) {
            steps.push(
              "Or reached by the story: the game reveals it at a plot point",
            );
          }
          if (!steps.length) {
            steps.push(
              "Revealed by a quest or event not traced in the game files",
            );
          }
          if (talks.length > 1) steps.unshift("Any one of these reveals it:");
          return steps;
        };
        const visitedRoots = new Set(
          Object.keys(wm.world).map((x) => wm.rootOf(x)),
        );
        const objective = a.objectives.find((o) => o.chapter === chapter);
        const objRoot = objective
          ? wm.rootOf(objective.area.toLowerCase())
          : null;

        type Mark = {
          name: string;
          unit: number;
          alive: { x: number; y: number }[];
          inside: Set<string>;
          placed: Set<string>;
          dead: { x: number; y: number }[];
          deadCount: number;
        };
        type Opt = {
          area: string;
          gearRaw: number;
          picks: Pick[];
          xpRaw: number;
          xpNeutral: number;
          cres: Map<string, Set<string>>;
          marks: Map<string, Mark>;
          top: Map<
            string,
            { name: string; count: number; xp: number; neutral: boolean }
          >;
          obj: string | null;
          unexplored: boolean;
        };
        const opts = new Map<string, Opt>();
        const opt = (r: string): Opt => {
          if (!opts.has(r)) {
            opts.set(r, {
              area: r,
              gearRaw: 0,
              picks: [],
              xpRaw: 0,
              xpNeutral: 0,
              cres: new Map(),
              marks: new Map(),
              top: new Map(),
              obj: null,
              unexplored: !visitedRoots.has(r),
            });
          }
          return opts.get(r)!;
        };
        const reachable = (r: string) => {
          if (wm.excludedRef(r)) return false;
          const st = wm.stageOf(r);
          return !!st && STAGE_IDX[st] <= si;
        };
        for (const ar of wm.areas.values()) {
          if (ar.p === ar.r && ar.links && reachable(ar.r)) opt(ar.r);
        }
        for (const p of open) {
          if (p.tag === "equip" || !p.area || !opts.has(p.area)) continue;
          // never send you somewhere on a source the save contradicts or that depends on unchecked conditions
          if (
            p.check && p.check.level !== "confirmed" &&
            p.check.level !== "expected"
          ) continue;
          const o = opt(p.area);
          o.gearRaw += Math.max(p.gain, 0);
          o.picks.push(p);
        }
        // XP: hostiles alive. Visited areas: live actors in the save; unvisited: as placed.
        for (const ar of wm.areas.values()) {
          if (!ar.creatures?.length) continue;
          const root = wm.rootOf(ar.r);
          if (!opts.has(root)) continue;
          const ast = wm.stageOf(ar.r);
          if (!ast || STAGE_IDX[ast] > si) continue; // behind a quest-locked entrance you cannot open yet
          const o = opt(root);
          const enemies = ar.creatures.filter((c) =>
            c.allegiance === "enemy" || c.allegiance === "neutral"
          );
          const wa = wm.world[ar.r];
          const add = (
            c: { name: string; xp: number; allegiance: string },
            n: number,
          ) => {
            const neutral = c.allegiance === "neutral";
            const v = c.xp * a.xpScale * (neutral ? a.neutralWeight : 1);
            o.xpRaw += v * n;
            if (neutral) o.xpNeutral += v * n;
            const name = c.name;
            o.cres.set(
              name,
              (o.cres.get(name) ?? new Set()).add(
                (c as { cre?: string }).cre ?? "",
              ),
            );
            const t = o.top.get(name) ?? { name, count: 0, xp: 0, neutral };
            t.count += n;
            t.xp += v * n;
            o.top.set(name, t);
          };
          // for the map: where each creature is (saved position when visited), and which are dead
          const mark = (
            c: { name: string; xp: number; allegiance: string },
          ) => {
            const unit = c.xp * a.xpScale *
              (c.allegiance === "neutral" ? a.neutralWeight : 1);
            const m = o.marks.get(c.name) ??
              {
                name: c.name,
                unit,
                alive: [],
                inside: new Set<string>(),
                placed: new Set<string>(),
                dead: [],
                deadCount: 0,
              };
            o.marks.set(c.name, m);
            return m;
          };
          const isRoot = ar.r === root;
          if (!wa) {
            for (const c of enemies) {
              add(c, c.count);
              (isRoot ? mark(c).placed : mark(c).inside).add(c.cre);
            }
          } else {
            for (const c of enemies) {
              const acts = wa.actors.filter((x) =>
                x.cre.toLowerCase() === c.cre.slice(1)
              );
              const alive = acts.filter((x) => x.hp > 0);
              const dead = acts.filter((x) => x.hp <= 0);
              if (alive.length) add(c, alive.length);
              if (!alive.length && !dead.length) continue;
              const m = mark(c);
              if (isRoot) {
                for (const x of alive) {
                  m.alive.push({ x: x.x ?? 0, y: x.y ?? 0 });
                }
                for (const x of dead) m.dead.push({ x: x.x ?? 0, y: x.y ?? 0 });
              } else if (alive.length) m.inside.add(c.cre);
              m.deadCount += dead.length;
            }
          }
        }
        if (objRoot && opts.has(objRoot)) opt(objRoot).obj = objective!.task;
        const list = [...opts.values()];
        const max = (f: (o: Opt) => number) => Math.max(1e-9, ...list.map(f));
        const mg = max((o) => o.gearRaw), mx = max((o) => o.xpRaw);
        const W = { gear: 5, xp: 3, progress: 2 };
        const scored = list.map((o) => {
          const gs = r1(10 * o.gearRaw / mg),
            xs = r1(10 * o.xpRaw / mx),
            ps = (o.obj ? 7 : 0) + (o.unexplored ? 3 : 0);
          return {
            o,
            gs,
            xs,
            ps,
            total: r1((W.gear * gs + W.xp * xs + W.progress * ps) / 10),
          };
        }).filter((s) => s.total > 0)
          .sort((x, y) =>
            cmp([-x.total, hops.get(x.o.area) ?? 99], [
              -y.total,
              hops.get(y.o.area) ?? 99,
            ])
          )
          .slice(0, args.limit ?? 12);
        // locked entrances in front of what this option counts: who to talk to first
        const unlockSteps = (root: string): string[] => {
          const out: string[] = [];
          const seen = new Set<string>();
          for (const [r, ar] of wm.areas) {
            if (wm.rootOf(r) !== root) continue;
            const g = wm.lock(r);
            if (!g || seen.has(g.region)) continue;
            const st = wm.stageOf(r);
            if (!st || STAGE_IDX[st] > si) continue;
            seen.add(g.region);
            const who = g.openedBy.filter((o) => o.area).map((o) =>
              `${o.name} (${wm.name(o.area)})`
            );
            if (who.length) {
              out.push(
                `The entrance there is hidden until you take the quest: talk to ${
                  [...new Set(who)].join(" or ")
                }`,
              );
            }
            void ar;
          }
          return out;
        };
        const discovery = new Map(
          scored.map((
            s,
          ) => [s.o.area, [...discover(s.o.area), ...unlockSteps(s.o.area)]]),
        );
        const MAPPED = 5;
        const options = scored.map((s, i) => ({
          rank: i + 1,
          area: s.o.area,
          areaName: wm.name(s.o.area),
          hops: hops.get(s.o.area) ?? null,
          total: s.total,
          discover: discovery.get(s.o.area) ?? [],
          map: i < MAPPED
            ? `${a.mapsDir.replace(/\/+$/, "")}/${s.o.area}/next.png`
            : null,
          gear: {
            score: s.gs,
            raw: r1(s.o.gearRaw),
            picks: s.o.picks.sort((x, y) => y.gain - x.gain),
          },
          xp: {
            score: s.xs,
            raw: Math.round(s.o.xpRaw),
            neutral: Math.round(s.o.xpNeutral),
            killed: [...s.o.marks.values()].filter((m) =>
              m.deadCount > 0 && m.unit >= 25
            ).map((m) => ({ name: m.name, count: m.deadCount })),
            top: [...s.o.top.values()].sort((x, y) => y.xp - x.xp).slice(0, 5)
              .map((t) => ({
                ...t,
                xp: Math.round(t.xp),
                cres: [...(s.o.cres.get(t.name) ?? [])].filter(Boolean),
              })),
          },
          progress: {
            score: s.ps,
            objective: s.o.obj,
            unexplored: s.o.unexplored,
          },
        }));
        const COLORS = [
          "#7CFC00",
          "#40c8ff",
          "#ffb020",
          "#ff60ff",
          "#ffff40",
          "#60ffd0",
        ];
        const marksOf = new Map(scored.map((s) => [s.o.area, s.o.marks]));
        const mapRequests = options.filter((o) => o.map).map((o) => {
          const targets: Rec[] = [];
          const notes: Rec[] = [];
          o.gear.picks.forEach((p, i) => {
            const kind = p.srcKind === "store" || p.srcKind === "dialog"
              ? p.srcKind
              : "item";
            targets.push({
              kind,
              ref: kind === "item" ? p.resref : p.srcRef ?? p.resref,
              label: `${p.item} → ${p.label}`,
              color: COLORS[i % COLORS.length],
            });
          });
          // every creature worth XP: alive in red where the save has it (placed spot if unvisited), killed in grey
          for (
            const m of [...(marksOf.get(o.area)?.values() ?? [])].filter((m) =>
              m.unit >= 25
            )
          ) {
            const n = m.alive.length + m.placed.size + m.inside.size;
            const lbl = `${m.name} ×${m.alive.length || n} (${
              Math.round(m.unit * (m.alive.length || n)).toLocaleString("en-US")
            } XP)`;
            m.alive.forEach((p, j) =>
              notes.push({
                x: p.x,
                y: p.y,
                label: j ? "" : lbl,
                color: "#ff5050",
              })
            );
            [...m.placed].forEach((cre, j) =>
              targets.push({
                kind: "creature",
                ref: cre,
                label: j || m.alive.length ? "" : lbl,
                color: "#ff5050",
              })
            );
            [...m.inside].forEach((cre, j) =>
              targets.push({
                kind: "creature",
                ref: cre,
                label: j ? "" : m.name,
                color: "#ff5050",
              })
            );
            m.dead.forEach((p, j) =>
              notes.push({
                x: p.x,
                y: p.y,
                label: j ? "" : `✓ ${m.name} ×${m.dead.length} killed`,
                color: "#9a9a9a",
              })
            );
          }
          return {
            area: o.area,
            targets,
            notes,
            doors: true,
            zoom: 2,
            out: repoPath(context, o.map!),
          };
        });
        for (const o of options.slice(0, 5)) {
          context.logger.info(
            "{rank}. {name} — total {total} (gear {g}, xp {x}, progress {p}), {hops} hops",
            {
              rank: o.rank,
              name: o.areaName,
              total: o.total,
              g: o.gear.score,
              x: o.xp.score,
              p: o.progress.score,
              hops: o.hops ?? "?",
            },
          );
        }
        const h = await context.writeResource("next", "next", {
          generatedAt: new Date().toISOString(),
          save: save.name,
          chapter,
          from,
          fromName: wm.name(from),
          weights: W,
          xpScale: a.xpScale,
          equipNow,
          options,
          mapRequests,
        });
        context.logger.info(
          "Wrote {name}: {n} areas ranked, {m} maps requested",
          {
            name: h.name,
            n: options.length,
            m: mapRequests.length,
          },
        );
        return { dataHandles: [h] };
      },
    },
    page: {
      description:
        "Write gear.html from the gear plan and the scorecard: what to do next, the scorecard, and a checklist per chapter.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Ctx) => {
        const me = selfName(context);
        const gear = await context.readResource("gear");
        const next = await context.readResource("next");
        if (!gear || !next) {
          throw new Error(`Run: swamp behavior run ${me} gear, then next`);
        }
        if (gear.save !== next.save) {
          throw new Error(
            `gear (${gear.save}) and next (${next.save}) are from different saves; rerun next`,
          );
        }
        const out = repoPath(context, context.globalArgs.out);
        context.logger.info("Writing {out} from {save}", {
          out,
          save: gear.save as string,
        });
        // map links relative to the page, wherever out and mapsDir point
        const nx = next as z.infer<typeof NextSchema>;
        const linked = {
          ...nx,
          options: nx.options.map((o) => ({
            ...o,
            map: o.map
              ? relative(dirname(out), repoPath(context, o.map))
              : null,
          })),
        };
        const html = renderPage(gear as z.infer<typeof GearSchema>, linked);
        await Deno.writeTextFile(out, html.text);
        context.logger.info(
          "{out}: {checks} checks, {done} done from the save",
          { out, checks: html.checks, done: html.done },
        );
        const h = await context.writeResource("page", "page", {
          generatedAt: new Date().toISOString(),
          out,
          save: gear.save as string,
          checks: html.checks,
          done: html.done,
        });
        return { dataHandles: [h] };
      },
    },
  },
};

// ---------------------------------------------------------------- page
function renderPage(
  gear: z.infer<typeof GearSchema>,
  next: z.infer<typeof NextSchema>,
): { text: string; checks: number; done: number } {
  let checks = 0, done = 0;
  const box = (p: Pick) => {
    checks++;
    if (p.done) done++;
    return `<input type="checkbox" data-k="${esc(p.key)}"${
      p.done ? ' checked disabled data-save="1"' : ""
    }>`;
  };
  const t = (cls: string, label: string) =>
    `<span class="t ${cls}">${esc(label)}</span>`;
  const EV: Record<string, [string, string]> = {
    confirmed: ["ok", "✓ in your save"],
    expected: ["exp", "expected"],
    unconfirmed: ["unc", "unconfirmed"],
    missing: ["miss", "✗ not there"],
  };
  const ev = (c: { level: string; why: string }) =>
    `<span class="ev ${EV[c.level][0]}" title="${esc(c.why)}">${
      EV[c.level][1]
    }: ${esc(c.why)}</span>`;
  const o = [
    `<!doctype html><html><head><meta charset="utf-8"><title>Gear Plan</title><style>
body { margin:0; background:#14110f; color:#e8dfcf; font:14px/1.45 Georgia, serif; }
main { max-width:1200px; margin:0 auto; padding:20px 20px 56px; }
h1 { color:#d4a84b; font-size:26px; margin:0 0 8px; }
h2 { color:#d4a84b; font-size:20px; border-bottom:1px solid #3a322a; padding-bottom:5px; margin-top:36px; }
h3 { color:#e8dfcf; font-size:15px; margin:16px 0 4px; }
table { width:100%; border-collapse:collapse; background:#1d1915; margin:6px 0; }
th, td { text-align:left; padding:5px 8px; border-bottom:1px solid #3a322a; vertical-align:top; }
th { color:#a89c88; font-weight:normal; font-size:11px; text-transform:uppercase; letter-spacing:.6px; }
td.num { text-align:right; font-variant-numeric:tabular-nums; }
td.chk { width:22px; } input[type=checkbox] { accent-color:#d4a84b; width:16px; height:16px; cursor:pointer; }
tr.new td.item { color:#f0c060; font-weight:bold; }
tr.done td { opacity:.4; text-decoration:line-through; } tr.done td.chk { opacity:1; text-decoration:none; }
body.hide-done tr.done { display:none; }
.t { font-size:11px; padding:1px 5px; border-radius:3px; margin-right:6px; white-space:nowrap; }
.loot { background:#2f4a2f; } .buy { background:#2f3f5a; } .kill { background:#5a3a2f; } .have { background:#3a5a4a; }
.warn { background:#7a2020; } .craft { background:#4a2f5a; } .quest { background:#4a4a2f; } .check { background:#555; }
.dim { color:#a89c88; font-size:13px; } .src { color:#cfc5b4; }
.ev { font-size:12px; margin-left:6px; } .ev.ok { color:#7fd07f; } .ev.exp { color:#a89c88; } .ev.unc { color:#e0b050; } .ev.miss { color:#ff6060; }
#next { background:#221c15; border:1px solid #6b5326; padding:12px 18px; margin:10px 0 0; }
#next ol { margin:6px 0; padding-left:22px; } #next li { margin:6px 0; } #next ul { margin:2px 0; padding-left:18px; }
#next b.go { color:#f0c060; } a { color:#f0c060; } a:visited { color:#d4a84b; }
.prog { color:#a89c88; font-size:13px; font-weight:normal; margin-left:8px; }
#bar { position:sticky; top:0; background:#14110f; padding:8px 0; border-bottom:1px solid #3a322a; z-index:1; font-size:13px; }
#bar button { background:#2a241e; color:#e8dfcf; border:1px solid #3a322a; padding:3px 10px; cursor:pointer; font:inherit; margin-left:8px; }
</style></head><body><main>`,
  ];
  o.push(
    `<h1>Gear Plan</h1><div class="dim">${
      esc(gear.save)
    } · chapter ${gear.chapter} · ${
      esc(next.fromName)
    } · reputation ${gear.reputation}${
      gear.baseline ? ` · ticks since ${esc(gear.baseline)}` : ""
    }</div>`,
  );
  o.push(
    `<div id="bar"><label><input type="checkbox" id="hidedone"> hide done</label> <span id="total"></span> <button id="reset">clear manual checks</button></div>`,
  );

  // what to do next
  o.push(`<section id="next"><h2 style="margin-top:4px">Do next</h2><ol>`);
  if (next.equipNow.length) {
    o.push(
      `<li><b class="go">Equip from your packs</b><ul>${
        next.equipNow.map((p) =>
          `<li>${esc(p.label)}: ${esc(p.item)} (${esc(p.slot)}${
            p.replaces ? `, replaces ${esc(p.replaces)}` : ""
          })${p.note ? ` — ${esc(p.note)}` : ""}</li>`
        ).join("")
      }</ul></li>`,
    );
  }
  for (const op of next.options.slice(0, 5)) {
    const lines: string[] = [];
    if (op.progress.objective) {
      lines.push(
        `<li>${t("quest", "main quest")}${esc(op.progress.objective)}</li>`,
      );
    }
    for (const p of op.gear.picks) {
      lines.push(
        `<li>${t(p.tagClass, p.tag)}${esc(p.item)} → ${esc(p.label)} (${
          esc(p.slot)
        }): ${esc(p.how)}${p.check ? ` ${ev(p.check)}` : ""}</li>`,
      );
    }
    const topXp = op.xp.top.filter((c) => c.xp >= 50);
    if (op.xp.killed.length) {
      lines.push(
        `<li>${t("have", "killed")}${
          op.xp.killed.map((k) => `${esc(k.name)} ×${k.count}`).join(" · ")
        }</li>`,
      );
    }
    if (topXp.length) {
      lines.push(
        `<li>${t("kill", "xp")}${
          topXp.map((c) =>
            `${esc(c.name)} ×${c.count} (${c.xp.toLocaleString("en-US")})`
          ).join(" · ")
        }</li>`,
      );
    }
    if (op.progress.unexplored && !op.discover.length) {
      lines.push(`<li>${t("check", "explore")}not visited yet</li>`);
    }
    if (op.discover.length) {
      lines.unshift(
        `<li>${t("warn", "find it")}${op.discover.map(esc).join("<br>")}</li>`,
      );
    }
    const go = op.map
      ? `<a href="${esc(op.map)}">${esc(op.areaName)}</a>`
      : esc(op.areaName);
    o.push(
      `<li><b class="go">Go to ${go}</b> <span class="dim">${
        op.hops === null ? "" : `${op.hops} hop${op.hops === 1 ? "" : "s"} · `
      }score ${op.total}</span><ul>${lines.join("")}</ul></li>`,
    );
  }
  o.push(`</ol></section>`);

  // scorecard
  o.push(
    `<h2>Scorecard</h2><table><tr><th>#</th><th>Area</th><th>Hops</th><th>Gear</th><th>XP</th><th>Progress</th><th>Total</th><th>Gear upgrades</th><th>XP left</th><th>Progress</th></tr>`,
  );
  for (const op of next.options) {
    o.push(
      `<tr><td class="num">${op.rank}</td><td>${
        op.map
          ? `<a href="${esc(op.map)}">${esc(op.areaName)}</a>`
          : esc(op.areaName)
      }${op.discover.length ? " ✱" : ""}</td><td class="num">${
        op.hops ?? "—"
      }</td><td class="num">${op.gear.score}</td><td class="num">${op.xp.score}</td><td class="num">${op.progress.score}</td><td class="num"><b>${op.total}</b></td>` +
        `<td>${
          op.gear.picks.length
            ? `${op.gear.picks.length} · ${
              esc(op.gear.picks.map((p) => p.item).join(", "))
            }`
            : ""
        }</td>` +
        `<td class="num">${op.xp.raw.toLocaleString("en-US")}</td><td>${
          esc(
            [
              op.progress.objective ? "main quest" : "",
              op.progress.unexplored ? "unexplored" : "",
            ].filter(Boolean).join(", "),
          )
        }</td></tr>`,
    );
  }
  o.push(
    `</table><div class="dim">✱ has steps before you can get there · Total = (5 × gear + 3 × XP + 2 × progress) / 10 · each 0–10 · XP = kill XP × ${next.xpScale} · hops on the world map from ${
      esc(next.fromName)
    }</div>`,
  );

  // checklists
  for (const st of gear.stages) {
    o.push(`<h2 id="${esc(st.id)}">${esc(st.label)}</h2>`);
    if (st.picks.length) {
      o.push(
        `<h3>Pick up<span class="prog"></span></h3><table class="todo"><tr><th></th><th>Where</th><th>Item</th><th>For</th><th>How</th></tr>`,
      );
      for (const p of st.picks) {
        o.push(
          `<tr class="new"><td class="chk">${box(p)}</td><td>${
            esc(p.where)
          }</td><td class="item">${esc(p.item)}</td>` +
            `<td>${esc(p.label)} (${esc(p.slot)})${
              p.replaces ? ` replaces ${esc(p.replaces)}` : ""
            }${p.note ? ` · ${esc(p.note)}` : ""}</td>` +
            `<td>${t(p.tagClass, p.tag)}<span class="src">${esc(p.how)}</span>${
              p.check && !p.done ? ` ${ev(p.check)}` : ""
            }</td></tr>`,
        );
      }
      o.push(`</table>`);
    }
    o.push(`<details><summary class="dim">Loadouts</summary>`);
    for (const l of st.loadouts) {
      o.push(
        `<h3>${
          esc(l.label)
        }</h3><table><tr><th>Slot</th><th>Item</th><th>How</th></tr>`,
      );
      for (const x of l.slots) {
        o.push(
          `<tr class="${x.isNew ? "new" : ""}"><td class="dim">${
            esc(x.slot)
          }</td><td class="item">${esc(x.item)}${
            x.replaces
              ? ` <span class="dim">replaces ${esc(x.replaces)}</span>`
              : ""
          }</td><td>${t(x.tagClass, x.tag)}<span class="src">${
            esc(x.how)
          }</span></td></tr>`,
        );
      }
      o.push(`</table>`);
    }
    o.push(`</details>`);
  }
  o.push(`<script>
const K = 'bg-gear-done', done = JSON.parse(localStorage.getItem(K) || '{}');
const boxes = [...document.querySelectorAll('input[data-k]')];
function refresh() {
  for (const b of boxes) b.closest('tr').classList.toggle('done', b.checked);
  for (const t of document.querySelectorAll('table.todo')) {
    const bs = [...t.querySelectorAll('input[data-k]')], n = bs.filter(b => b.checked).length;
    t.previousElementSibling.querySelector('.prog').textContent = n + ' / ' + bs.length + ' done';
  }
  document.getElementById('total').textContent = boxes.filter(b => b.checked).length + ' / ' + boxes.length + ' done';
}
for (const b of boxes) {
  if (b.dataset.save) continue;
  b.checked = !!done[b.dataset.k];
  b.addEventListener('change', () => { if (b.checked) done[b.dataset.k] = 1; else delete done[b.dataset.k];
    localStorage.setItem(K, JSON.stringify(done)); refresh(); });
}
const hd = document.getElementById('hidedone');
hd.checked = localStorage.getItem(K + '-hide') === '1'; document.body.classList.toggle('hide-done', hd.checked);
hd.addEventListener('change', () => { localStorage.setItem(K + '-hide', hd.checked ? '1' : '0'); document.body.classList.toggle('hide-done', hd.checked); });
document.getElementById('reset').addEventListener('click', () => { if (confirm('Clear manual checks?')) {
  for (const k in done) delete done[k]; localStorage.setItem(K, '{}'); boxes.forEach(b => { if (!b.dataset.save) b.checked = false; }); refresh(); } });
refresh();
</script></main></body></html>`);
  return { text: o.join("\n"), checks, done };
}
