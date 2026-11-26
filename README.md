# @keeb/baldurs-gate

Baldur's Gate (Enhanced Edition / EET) game data for swamp, read straight from
an installed game: items and where to find them, spells, kits, companions,
stores, the engine's rule tables, your save games, area maps, and a gear plan
for your party.

## Behaviors

| Behavior          | Method   | What it does                                                                                   |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `@keeb/bg-game`   | `sync`   | Index the install (`override/`, then `chitin.key` + BIFFs): items, spells, kits, NPCs, stores  |
|                   | `saves`  | Read every save: party, gear, gold, reputation, globals, journal, optionally the visited world |
|                   | `tables` | List the game's 2DA rule tables                                                                |
|                   | `table`  | One 2DA table, read live                                                                       |
|                   | `build`  | THAC0, attacks per round, damage bonus, saves, hit points, proficiency cap, XP for one line    |
|                   | `map`    | Render an area minimap PNG with door, item and note markers                                    |
|                   | `maps`   | Several maps in one run                                                                        |
| `@keeb/bg-lookup` | `find`   | List matching records in the instance's scope (domain + item groups)                           |
|                   | `get`    | One record in full, with every known source                                                    |
| `@keeb/bg-plan`   | `gear`   | Per game stage, the best usable upgrade per slot for each party member, from the newest save   |
|                   | `next`   | Score every reachable area on gear, XP and main-quest progress                                 |
|                   | `page`   | Write `gear.html` from the plan                                                                |

Item sources cover stores, bags, area containers, creature inventories (minus
undroppable copies), dialogue and script item actions. Random treasure tables
are not traced, so "no known source" does not mean unobtainable.

## Setup

```bash
swamp extension pull @keeb/baldurs-gate

swamp model create @keeb/bg-game game --global-arg gameDir=/path/to/bg-eet
swamp model method run game sync

# A scoped lookup: domain is item, spell, kit, npc or store
swamp model create @keeb/bg-lookup 2h-sword \
  --global-arg domain=item --global-arg groups=two-handed-sword
swamp model method run 2h-sword find --input minEnchant=3
swamp model method run 2h-sword get --input id=sw2h10
```

`find` inputs (all optional): `q`, `name`, `minEnchant`, `maxEnchant`,
`usableBy`, `campaign`, `obtainable`, `all`, `level`, `school`, `className`,
`sort`, `limit`, `verbose`.

Read results back as data:

```bash
swamp data query 'modelName == "2h-sword" && name == "result"' --select 'attributes.rows'
swamp model method run game saves --input vars='^chapter$'
swamp model method run game build --input className=FIGHTER --input level=8 \
  --input weapon=two-handed-sword --input pips=2 --input str=18 \
  --input strExtra=50 --input dex=16 --input con=17
```

Saves are read from
`~/.local/share/Baldur's Gate - Enhanced Edition Trilogy/save` by default
(`--input saveDir=<dir>` to change it).

## License

MIT
