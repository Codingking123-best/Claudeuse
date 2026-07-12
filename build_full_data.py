#!/usr/bin/env python3
"""
build_full_data.py — one-time data baker for national-pokedex-local.html

Run this ONCE with an internet connection, in the same folder as the HTML:

    python3 build_full_data.py             # data only (~a few minutes)
    python3 build_full_data.py --sprites   # also download all sprites + artwork

It creates:
    pokedex-extra.js   every move from every game (Gen 1-9), abilities,
                       dex text, height/weight, catch rate, egg groups,
                       plus authoritative stats/types (auto-corrects the
                       hand-compiled values embedded in the HTML)
    sprites/           (with --sprites) 1025 sprites + official artwork,
                       so images work offline too

After it finishes, the Pokedex is 100% offline. Uses only the Python
standard library. Raw API responses are cached in .pokecache/ so an
interrupted run resumes instead of restarting.
"""
import json, os, sys, time, urllib.request, urllib.error

BASE = "https://pokeapi.co/api/v2"
MAX_ID = 1025
CACHE = ".pokecache"
UA = {"User-Agent": "local-pokedex-builder/1.0"}

VG_ORDER = ["red-blue","yellow","gold-silver","crystal","ruby-sapphire","emerald",
    "firered-leafgreen","colosseum","xd","diamond-pearl","platinum",
    "heartgold-soulsilver","black-white","black-2-white-2","x-y",
    "omega-ruby-alpha-sapphire","sun-moon","ultra-sun-ultra-moon",
    "lets-go-pikachu-lets-go-eevee","sword-shield",
    "brilliant-diamond-and-shining-pearl","legends-arceus","scarlet-violet"]

def fetch(url, binary=False, tries=5):
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
            return data if binary else json.loads(data)
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError) as e:
            if isinstance(e, urllib.error.HTTPError) and e.code == 404:
                return None
            if attempt == tries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))

def cached_json(kind, i):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, f"{kind}-{i}.json")
    if os.path.exists(path):
        with open(path) as f:
            return json.load(f)
    data = fetch(f"{BASE}/{kind}/{i}")
    with open(path, "w") as f:
        json.dump(data, f)
    time.sleep(0.05)  # be polite to the API
    return data

def flavor_of(species):
    best = ""
    for ft in species.get("flavor_text_entries", []):
        if ft["language"]["name"] == "en":
            best = ft["flavor_text"]
    return " ".join(best.replace("\f", " ").replace("\n", " ").split())

def genus_of(species):
    for g in species.get("genera", []):
        if g["language"]["name"] == "en":
            return g["genus"]
    return ""

def main():
    want_sprites = "--sprites" in sys.argv
    vgs, vg_idx = [], {}
    mth, mth_idx = [], {}

    def vgi(name):
        if name not in vg_idx:
            vg_idx[name] = len(vgs); vgs.append(name)
        return vg_idx[name]

    def mi(name):
        if name not in mth_idx:
            mth_idx[name] = len(mth); mth.append(name)
        return mth_idx[name]

    P = {}
    print(f"Fetching data for {MAX_ID} Pokemon from {BASE} ...")
    for i in range(1, MAX_ID + 1):
        p = cached_json("pokemon", i)
        s = cached_json("pokemon-species", i)

        stats = {x["stat"]["name"]: x["base_stat"] for x in p["stats"]}
        st = [stats["hp"], stats["attack"], stats["defense"],
              stats["special-attack"], stats["special-defense"], stats["speed"]]
        types = [t["type"]["name"] for t in sorted(p["types"], key=lambda t: t["slot"])]
        ab = [[a["ability"]["name"], 1 if a["is_hidden"] else 0]
              for a in sorted(p["abilities"], key=lambda a: a["slot"])]

        # moves: [name, methodIdx, [[vgIdx, level], ...]]
        mv = []
        for m in p["moves"]:
            per_method = {}
            for d in m["version_group_details"]:
                k = mi(d["move_learn_method"]["name"])
                per_method.setdefault(k, []).append(
                    [vgi(d["version_group"]["name"]), d["level_learned_at"]])
            for k, details in per_method.items():
                mv.append([m["move"]["name"], k, details])

        P[str(i)] = {
            "t": types, "st": st, "ab": ab,
            "h": p["height"], "w": p["weight"],
            "gn": genus_of(s), "fl": flavor_of(s),
            "cr": s.get("capture_rate", 0), "bh": s.get("base_happiness") or 0,
            "gr": (s.get("growth_rate") or {}).get("name", ""),
            "eg": [g["name"] for g in s.get("egg_groups", [])],
            "lg": 1 if s.get("is_legendary") else 0,
            "my": 1 if s.get("is_mythical") else 0,
            "mv": mv,
        }

        if want_sprites:
            os.makedirs("sprites/art", exist_ok=True)
            sp = p["sprites"]["front_default"]
            art = (p["sprites"].get("other", {}).get("official-artwork", {})
                   or {}).get("front_default")
            for url, path in ((sp, f"sprites/{i}.png"), (art, f"sprites/art/{i}.png")):
                if url and not os.path.exists(path):
                    try:
                        with open(path, "wb") as f:
                            f.write(fetch(url, binary=True))
                    except Exception as e:
                        print(f"  sprite {i}: {e}")

        if i % 25 == 0 or i == MAX_ID:
            print(f"  {i}/{MAX_ID}")

    # order version groups chronologically where known
    order = sorted(range(len(vgs)),
                   key=lambda k: (VG_ORDER.index(vgs[k]) if vgs[k] in VG_ORDER else 99, vgs[k]))
    remap = {old: new for new, old in enumerate(order)}
    vgs = [vgs[k] for k in order]
    for e in P.values():
        for row in e["mv"]:
            for d in row[2]:
                d[0] = remap[d[0]]

    extra = {"vgs": vgs, "mth": mth, "p": P}
    with open("pokedex-extra.js", "w", encoding="utf-8") as f:
        f.write("window.POKEDEX_EXTRA=")
        json.dump(extra, f, separators=(",", ":"), ensure_ascii=False)
        f.write(";")

    size = os.path.getsize("pokedex-extra.js") / 1e6
    print(f"\nDone. Wrote pokedex-extra.js ({size:.1f} MB).")
    if want_sprites:
        print("Sprites saved to ./sprites/ and ./sprites/art/.")
    print("Open national-pokedex-local.html — it now works 100% offline "
          "with every move from every game.")

if __name__ == "__main__":
    main()
