/**
 * Fast lookups over the game index written by `@keeb/bg-game sync`.
 *
 * One instance per thing you want to ask about. The instance fixes the domain
 * and scope; `find` filters within it and `get` shows one record in full.
 *
 *   swamp behavior run 1h-sword find --input q=flame --input minEnchant=2
 *   swamp behavior run armor find --input usableBy=thief --input sort=ac
 *   swamp behavior run kit find --input q=rage
 *   swamp behavior run kit get --input id=berserker
 *
 * @module
 */
import { z } from "npm:zod@4";
import { slug, UNUSABLE_BITS } from "./_lib/ie.ts";

const GlobalArgsSchema = z.object({
  game: z.string().default("game").describe(
    "Name of the @keeb/bg-game instance whose index to read",
  ),
  domain: z.enum(["item", "spell", "kit", "npc", "store"]).describe(
    "What this instance looks up",
  ),
  groups: z.string().default("").describe(
    "Comma-separated scope. Items: groups such as long-sword,katana or belt. Spells: wizard,priest,innate. Empty means everything in the domain.",
  ),
  hands: z.enum(["any", "one", "two"]).default("any").describe(
    "Items only: restrict to one-handed or two-handed",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const FindArgsSchema = z.object({
  q: z.string().optional().describe(
    "Words that must all appear in the name or description",
  ),
  name: z.string().optional().describe(
    "Words that must all appear in the name",
  ),
  minEnchant: z.number().int().optional().describe(
    "Items: minimum enchantment",
  ),
  maxEnchant: z.number().int().optional().describe(
    "Items: maximum enchantment",
  ),
  usableBy: z.string().optional().describe(
    "Items: a class, race or alignment that must be able to use it, e.g. fighter, thief, mage, dwarf, evil",
  ),
  campaign: z.string().optional().describe(
    "Items, companions: only those found in bg1, sod, bg2, tob, watchers-keep or ee",
  ),
  obtainable: z.boolean().default(false).describe(
    "Items: only those with a known store, container or carrier",
  ),
  all: z.boolean().default(false).describe(
    "Items: include undroppable creature weapons and unnamed entries",
  ),
  level: z.number().int().optional().describe("Spells: spell level"),
  school: z.string().optional().describe("Spells: school, e.g. abjuration"),
  className: z.string().optional().describe(
    "Kits, companions: class, e.g. fighter, paladin, mage_thief",
  ),
  sort: z.enum(["default", "name", "enchant", "damage", "ac", "price", "level"])
    .default("default"),
  limit: z.number().int().min(1).max(500).default(20),
  verbose: z.boolean().default(false).describe(
    "Log the full description of each hit",
  ),
});

const GetArgsSchema = z.object({
  id: z.string().trim().min(1).describe(
    "Resource name (e.g. sw1h04), kit row name (e.g. BERSERKER), or a name or part of one",
  ),
});

const ResultSchema = z.object({
  generatedAt: z.string(),
  domain: z.string(),
  scope: z.string(),
  query: z.record(z.string(), z.unknown()),
  total: z.number(),
  shown: z.number(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const DetailSchema = z.object({
  generatedAt: z.string(),
  domain: z.string(),
  id: z.string(),
  matches: z.number(),
  record: z.record(z.string(), z.unknown()).nullable(),
  others: z.array(z.string()),
});

type Rec = Record<string, unknown>;
type FindArgs = z.infer<typeof FindArgsSchema>;
type Ctx = {
  globalArgs: GlobalArgs;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    name: string,
    data: Rec,
  ) => Promise<{ name: string }>;
  queryData: (predicate: string) => Promise<unknown[]>;
};

const GAME_TYPE = "@keeb/bg-game";

/** Latest `dataName` written by the game instance, or null. Works on remote workers. */
async function load(ctx: Ctx, dataName: string): Promise<Rec | null> {
  const rows = await ctx.queryData(
    `modelName == ${JSON.stringify(ctx.globalArgs.game)} && modelType == ${
      JSON.stringify(GAME_TYPE)
    } && name == ${JSON.stringify(dataName)}`,
  ) as { attributes?: Rec }[];
  return rows[0]?.attributes ?? null;
}

function syncHint(ctx: Ctx): string {
  return `Run: swamp behavior run ${ctx.globalArgs.game} sync`;
}

function scopeList(ctx: Ctx): string[] {
  return ctx.globalArgs.groups.split(",").map((s) => s.trim().toLowerCase())
    .filter(
      (s) => s,
    );
}

async function loadRecords(ctx: Ctx): Promise<Rec[]> {
  const domain = ctx.globalArgs.domain;
  const scope = scopeList(ctx);
  if (domain === "item" || domain === "spell") {
    const meta = await load(ctx, "meta");
    if (!meta) {
      throw new Error(
        `No index found on "${ctx.globalArgs.game}". ${syncHint(ctx)}`,
      );
    }
    const groups = domain === "item" ? meta.itemGroups : meta.spellTypes;
    if (!groups || typeof groups !== "object") {
      throw new Error(
        `${ctx.globalArgs.game}/meta has no ${
          domain === "item" ? "itemGroups" : "spellTypes"
        } (index from an older or failed sync). ${syncHint(ctx)}`,
      );
    }
    const known = Object.keys(groups as Rec);
    const wanted = scope.length ? scope : known;
    const missing = wanted.filter((w) => !known.includes(w));
    if (missing.length) {
      throw new Error(
        `Unknown ${domain} group(s): ${missing.join(", ")}. Known: ${
          known.join(", ")
        }`,
      );
    }
    const out: Rec[] = [];
    const key = domain === "item" ? "items" : "spells";
    for (const group of wanted) {
      const dataName = `${key}-${slug(group)}`;
      const data = await load(ctx, dataName);
      if (!data || !Array.isArray(data[key])) {
        throw new Error(
          `${ctx.globalArgs.game}/meta lists ${domain} group "${group}" but ${ctx.globalArgs.game}/${dataName} is missing (partial sync). ${
            syncHint(ctx)
          }`,
        );
      }
      out.push(...(data[key] as Rec[]));
    }
    return out;
  }
  const dataName = domain === "kit"
    ? "kits"
    : domain === "npc"
    ? "npcs"
    : "stores";
  const data = await load(ctx, dataName);
  if (!data || !Array.isArray(data[dataName])) {
    throw new Error(
      `No ${dataName} index found on "${ctx.globalArgs.game}". ${
        syncHint(ctx)
      }`,
    );
  }
  return data[dataName] as Rec[];
}

function words(s: string | undefined): string[] {
  return (s ?? "").toLowerCase().split(/\s+/).filter((w) => w);
}

function hasAll(haystack: string, needles: string[]): boolean {
  const h = haystack.toLowerCase();
  return needles.every((n) => h.includes(n));
}

function text(r: Rec, key: string): string {
  const v = r[key];
  return typeof v === "string" ? v : "";
}

function num(r: Rec, key: string): number {
  const v = r[key];
  return typeof v === "number" ? v : 0;
}

function whereLine(r: Rec, max = 3): string {
  const list = (r.where ?? []) as Rec[];
  if (!list.length) return "no known source";
  const parts = list.slice(0, max).map((l) => {
    const kind = text(l, "kind");
    const camp = text(l, "campaign");
    const area = text(l, "area");
    const areaName = text(l, "areaName");
    const tail = [areaName ? `${areaName} ${area}` : area, camp].filter((x) =>
      x
    ).join(" ");
    if (kind === "store") return `sold by ${text(l, "name")}`;
    if (kind === "bag") {
      return `inside ${text(l, "name")} [${text(l, "resref")}]`;
    }
    if (kind === "dialogue") {
      return `given in dialogue by ${text(l, "name")} [${text(l, "resref")}]`;
    }
    if (kind === "script") {
      return `created by script ${text(l, "name")}${tail ? ` (${tail})` : ""}`;
    }
    if (kind === "creature") {
      return `carried by ${text(l, "name")}${tail ? ` (${tail})` : ""}`;
    }
    return `in ${text(l, "name")}${tail ? ` (${tail})` : ""}`;
  });
  const more = num(r, "whereCount") - Math.min(list.length, max);
  return parts.join("; ") + (more > 0 ? `; +${more} more` : "");
}

function itemLine(r: Rec): string {
  const attack = r.attack as Rec | null;
  const bits: string[] = [];
  if (attack) {
    bits.push(
      `${text(attack, "dice")} ${text(attack, "damageType")}, to-hit +${
        num(attack, "thac0")
      }, speed ${num(attack, "speed")}`,
    );
  }
  if (typeof r.armorClass === "number") bits.push(`AC ${r.armorClass}`);
  const eq = (r.equipped ?? []) as string[];
  if (eq.length) bits.push(eq.slice(0, 4).join(", "));
  if (r.twoHanded) bits.push("two-handed");
  if (r.cursed) bits.push("cursed");
  return `${text(r, "name") || "(unnamed)"} [${text(r, "resref")}] +${
    num(r, "enchantment")
  } ${text(r, "group")} | ${bits.join(" | ") || "-"} | ${whereLine(r)}`;
}

function capsLine(r: Rec): string {
  const caps = (r.proficiencyCaps ?? {}) as Record<string, number>;
  const byCap = new Map<number, string[]>();
  for (const [k, v] of Object.entries(caps)) {
    if (k.endsWith("-style")) continue;
    const list = byCap.get(v) ?? [];
    list.push(k);
    byCap.set(v, list);
  }
  const top = [...byCap.keys()].sort((a, b) => b - a);
  if (!top.length) return "no proficiency data";
  const best = top[0];
  const all = Object.keys(caps).filter((k) => !k.endsWith("-style")).length;
  const names = byCap.get(best)!;
  return `max ${best} pips in ${
    names.length === all ? "every weapon" : names.join(", ")
  }`;
}

function rowFor(domain: string, r: Rec): { line: string; row: Rec } {
  if (domain === "item") {
    return {
      line: itemLine(r),
      row: {
        resref: r.resref,
        name: r.name,
        group: r.group,
        enchantment: r.enchantment,
        attack: r.attack,
        armorClass: r.armorClass,
        equipped: r.equipped,
        twoHanded: r.twoHanded,
        price: r.price,
        where: r.where,
        whereCount: r.whereCount,
        campaigns: r.campaigns,
      },
    };
  }
  if (domain === "spell") {
    return {
      line: `${text(r, "name")} [${text(r, "resref")}] ${
        text(r, "type")
      } level ${num(r, "level")}, ${text(r, "school")}`,
      row: {
        resref: r.resref,
        name: r.name,
        type: r.type,
        level: r.level,
        school: r.school,
      },
    };
  }
  if (domain === "kit") {
    return {
      line: `${text(r, "name")} [${text(r, "rowName")}] ${
        text(r, "className")
      }${r.isBaseClass ? " (base class)" : ""} | ${capsLine(r)} | hit points ${
        text(r, "hitPointTable") || "?"
      }`,
      row: {
        name: r.name,
        rowName: r.rowName,
        className: r.className,
        isBaseClass: r.isBaseClass,
        proficiencyCaps: r.proficiencyCaps,
        alignments: r.alignments,
        hitPointTable: r.hitPointTable,
      },
    };
  }
  if (domain === "npc") {
    const s = (r.stats ?? {}) as Record<string, number>;
    const areas = (r.areas ?? []) as string[];
    return {
      line: `${text(r, "name")} [${text(r, "scriptName")}] ${
        text(r, "gender")
      } ${text(r, "race")} ${text(r, "className")}${
        r.kit ? ` (${r.kit})` : ""
      }, ${text(r, "alignment")} | STR ${s.str}${
        s.str === 18 && s.strExtra ? `/${s.strExtra}` : ""
      } DEX ${s.dex} CON ${s.con} INT ${s.int} WIS ${s.wis} CHA ${s.cha} | ${
        areas.length
          ? `placed in ${
            areas.slice(0, 4).map((a, i) => {
              const n = ((r.areaNames ?? []) as string[])[i];
              return n && n !== a ? `${n} (${a})` : a;
            }).join(", ")
          }`
          : "spawned by script"
      }`,
      row: {
        scriptName: r.scriptName,
        name: r.name,
        race: r.race,
        gender: r.gender,
        className: r.className,
        kit: r.kit,
        alignment: r.alignment,
        stats: r.stats,
        areas: r.areas,
        campaigns: r.campaigns,
      },
    };
  }
  const items = (r.items ?? []) as Rec[];
  return {
    line: `${text(r, "name") || "(unnamed store)"} [${
      text(r, "resref")
    }] sells ${items.length} items`,
    row: { resref: r.resref, name: r.name, itemCount: items.length },
  };
}

/** Behavior definition: scoped find/get over the game index. */
export const behavior = {
  type: "@keeb/bg-lookup",
  version: "2026.11.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description: "The rows returned by the last find on this instance.",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    detail: {
      description: "The full record returned by the last get on this instance.",
      schema: DetailSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    find: {
      description:
        "Filter this instance's scope and list the matches, best first. Every argument is optional.",
      arguments: FindArgsSchema,
      execute: async (args: FindArgs, ctx: Ctx) => {
        const domain = ctx.globalArgs.domain;
        ctx.logger.info("Finding {domain} in {scope} of {game}", {
          domain,
          scope: ctx.globalArgs.groups || "all",
          game: ctx.globalArgs.game,
        });
        let records = await loadRecords(ctx);
        const q = words(args.q);
        const nameWords = words(args.name);

        if (domain === "item") {
          if (!args.all) {
            records = records.filter((r) =>
              r.droppable === true && text(r, "name")
            );
          }
          if (ctx.globalArgs.hands === "one") {
            records = records.filter((r) => !r.twoHanded);
          }
          if (ctx.globalArgs.hands === "two") {
            records = records.filter((r) => r.twoHanded);
          }
          if (args.minEnchant !== undefined) {
            records = records.filter((r) =>
              num(r, "enchantment") >= args.minEnchant!
            );
          }
          if (args.maxEnchant !== undefined) {
            records = records.filter((r) =>
              num(r, "enchantment") <= args.maxEnchant!
            );
          }
          if (args.usableBy) {
            const bit =
              UNUSABLE_BITS[args.usableBy.toLowerCase().replace(/[ _/]/g, "-")];
            if (bit === undefined) {
              throw new Error(
                `Unknown usableBy "${args.usableBy}". Known: ${
                  Object.keys(UNUSABLE_BITS).join(", ")
                }`,
              );
            }
            records = records.filter((r) =>
              ((num(r, "unusableBits") >>> bit) & 1) === 0
            );
          }
          if (args.obtainable) {
            records = records.filter((r) => num(r, "whereCount") > 0);
          }
        }
        if (domain === "spell") {
          if (args.level !== undefined) {
            records = records.filter((r) => num(r, "level") === args.level);
          }
          if (args.school) {
            records = records.filter((r) =>
              text(r, "school").startsWith(args.school!.toLowerCase())
            );
          }
        }
        if ((domain === "kit" || domain === "npc") && args.className) {
          const c = args.className.toUpperCase().replace(/[ -/]/g, "_");
          records = records.filter((r) => text(r, "className") === c);
        }
        if ((domain === "item" || domain === "npc") && args.campaign) {
          const c = args.campaign.toLowerCase();
          records = records.filter((r) =>
            ((r.campaigns ?? []) as string[]).includes(c)
          );
        }
        if (nameWords.length) {
          records = records.filter((r) => hasAll(text(r, "name"), nameWords));
        }
        if (q.length) {
          if (domain === "store") {
            records = records.filter((r) =>
              hasAll(
                `${text(r, "name")} ${
                  ((r.items ?? []) as Rec[]).map((i) => text(i, "name")).join(
                    " ",
                  )
                }`,
                q,
              )
            );
          } else {
            records = records.filter((r) =>
              hasAll(
                `${text(r, "name")} ${text(r, "description")} ${
                  text(r, "rowName")
                } ${text(r, "scriptName")} ${
                  ((r.equipped ?? []) as string[]).join(" ")
                }`,
                q,
              )
            );
          }
        }

        const byName = (a: Rec, b: Rec) =>
          text(a, "name").localeCompare(text(b, "name"));
        const avg = (r: Rec) => num((r.attack ?? {}) as Rec, "average");
        const ac = (r: Rec) =>
          typeof r.armorClass === "number" ? r.armorClass : 99;
        const sort = args.sort === "default"
          ? (domain === "item"
            ? "enchant"
            : domain === "spell"
            ? "level"
            : "name")
          : args.sort;
        records.sort((a, b) => {
          if (sort === "enchant") {
            return num(b, "enchantment") - num(a, "enchantment") ||
              avg(b) - avg(a) ||
              byName(a, b);
          }
          if (sort === "damage") return avg(b) - avg(a) || byName(a, b);
          if (sort === "ac") return ac(a) - ac(b) || byName(a, b);
          if (sort === "price") {
            return num(b, "price") - num(a, "price") || byName(a, b);
          }
          if (sort === "level") {
            return num(a, "level") - num(b, "level") || byName(a, b);
          }
          return byName(a, b);
        });

        const shown = records.slice(0, args.limit);
        const rows: Rec[] = [];
        ctx.logger.info("{total} match, showing {shown}", {
          total: records.length,
          shown: shown.length,
        });
        for (const r of shown) {
          const { line, row } = rowFor(domain, r);
          rows.push(row);
          ctx.logger.info("{line}", { line });
          if (domain === "store" && q.length) {
            const hits = ((r.items ?? []) as Rec[]).filter((i) =>
              hasAll(text(i, "name"), q)
            );
            for (const i of hits.slice(0, 12)) {
              ctx.logger.info("    sells {name} [{resref}]", {
                name: text(i, "name"),
                resref: text(i, "resref"),
              });
            }
          }
          if (args.verbose && text(r, "description")) {
            ctx.logger.info("{description}", {
              description: text(r, "description"),
            });
          }
        }
        const handle = await ctx.writeResource("result", "result", {
          generatedAt: new Date().toISOString(),
          domain,
          scope: ctx.globalArgs.groups || "all",
          query: args as Rec,
          total: records.length,
          shown: shown.length,
          rows,
        });
        ctx.logger.info("Wrote {name} ({shown} of {total} rows)", {
          name: handle.name,
          shown: shown.length,
          total: records.length,
        });
        return { dataHandles: [handle] };
      },
    },
    get: {
      description:
        "Show one record in full: description, every number, and for items every known source.",
      arguments: GetArgsSchema,
      execute: async (args: z.infer<typeof GetArgsSchema>, ctx: Ctx) => {
        const domain = ctx.globalArgs.domain;
        ctx.logger.info("Getting {id} from {domain} in {scope} of {game}", {
          id: args.id,
          domain,
          scope: ctx.globalArgs.groups || "all",
          game: ctx.globalArgs.game,
        });
        const records = await loadRecords(ctx);
        const id = args.id.toLowerCase();
        const keyOf = (r: Rec) =>
          (text(r, "resref") || text(r, "rowName") || text(r, "scriptName"))
            .toLowerCase();
        let matches = records.filter((r) => keyOf(r) === id);
        if (!matches.length) {
          matches = records.filter((r) => text(r, "name").toLowerCase() === id);
        }
        if (!matches.length) {
          const w = words(args.id);
          matches = records.filter((r) => hasAll(text(r, "name"), w));
        }
        const record = matches[0] ?? null;
        const others = matches.slice(1, 15).map((r) =>
          `${text(r, "name")} [${keyOf(r)}]`
        );
        if (!record) {
          ctx.logger.info("Nothing in this scope matches {id}", {
            id: args.id,
          });
        } else {
          ctx.logger.info("{line}", { line: rowFor(domain, record).line });
          if (text(record, "description")) {
            ctx.logger.info("{description}", {
              description: text(record, "description"),
            });
          }
          if (domain === "item") {
            for (const l of (record.where ?? []) as Rec[]) {
              ctx.logger.info("  source: {line}", {
                line: whereLine({ where: [l], whereCount: 1 }),
              });
            }
          }
          if (domain === "kit") {
            const caps = (record.proficiencyCaps ?? {}) as Record<
              string,
              number
            >;
            ctx.logger.info("  proficiency caps: {caps}", {
              caps: Object.entries(caps).map(([k, v]) => `${k} ${v}`).join(
                ", ",
              ),
            });
            ctx.logger.info("  alignments: {a}", {
              a: ((record.alignments ?? []) as string[]).join(", ") || "any",
            });
            for (const a of (record.abilities ?? []) as Rec[]) {
              ctx.logger.info("  level {level}: {name} ({kind})", {
                level: num(a, "level"),
                name: text(a, "name"),
                kind: text(a, "kind"),
              });
            }
          }
          if (domain === "npc") {
            for (const v of (record.variants ?? []) as Rec[]) {
              const profs = (v.proficiencies ?? {}) as Record<string, number>;
              ctx.logger.info(
                "  {resref}: {kit}, level {levels}, {xp} xp, {hp} hp | pips: {pips} | carries: {items}",
                {
                  resref: text(v, "resref"),
                  kit: text(v, "kit") || "no kit",
                  levels: ((v.levels ?? []) as number[]).filter((n) =>
                    n > 0
                  ).join("/") || "0",
                  xp: num(v, "xp"),
                  hp: num(v, "maxHp"),
                  pips: Object.entries(profs).map(([k, n]) =>
                    `${k} ${n}`
                  ).join(", ") || "none",
                  items: ((v.items ?? []) as string[]).join(", ") || "nothing",
                },
              );
            }
          }
          if (domain === "store") {
            for (const i of ((record.items ?? []) as Rec[]).slice(0, 200)) {
              ctx.logger.info("  sells {name} [{resref}]", {
                name: text(i, "name"),
                resref: text(i, "resref"),
              });
            }
          }
          if (others.length) {
            ctx.logger.info("Also matched: {others}", {
              others: others.join("; "),
            });
          }
        }
        const handle = await ctx.writeResource("detail", "detail", {
          generatedAt: new Date().toISOString(),
          domain,
          id: args.id,
          matches: matches.length,
          record,
          others,
        });
        ctx.logger.info("Wrote {name} ({matches} matches)", {
          name: handle.name,
          matches: matches.length,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
