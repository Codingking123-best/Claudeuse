#!/usr/bin/env python3
"""Build one JSON file containing every National Dex Pokemon's stats and full learnsets,
plus a deduplicated catalog of move stats. Uses PokeAPI/api-data static JSON.
"""
from __future__ import annotations

import json
import re
import sys
import zipfile
from pathlib import Path

MAX_ID = 1025


def load_json(path: Path) -> dict:
    with path.open('r', encoding='utf-8') as f:
        return json.load(f)


def ref_name(value):
    if value is None:
        return None
    if isinstance(value, dict):
        return value.get('name')
    return value


def english_name(entries, fallback: str) -> str:
    for entry in entries or []:
        if ref_name(entry.get('language')) == 'en':
            return entry.get('name') or fallback
    return fallback


def latest_english_flavor(entries) -> str:
    out = ''
    for entry in entries or []:
        if ref_name(entry.get('language')) == 'en':
            value = entry.get('flavor_text') or ''
            out = ' '.join(value.replace('\f', ' ').replace('\n', ' ').split())
    return out


def id_from_url(url: str | None) -> int | None:
    if not url:
        return None
    m = re.search(r'/(\d+)/?$', url)
    return int(m.group(1)) if m else None


def move_record(move: dict) -> dict:
    effect = ''
    short_effect = ''
    for entry in move.get('effect_entries', []):
        if ref_name(entry.get('language')) == 'en':
            effect = ' '.join((entry.get('effect') or '').replace('\n', ' ').split())
            short_effect = ' '.join((entry.get('short_effect') or '').replace('\n', ' ').split())
            break

    meta = move.get('meta') or {}
    normalized_meta = {
        'ailment': ref_name(meta.get('ailment')),
        'category': ref_name(meta.get('category')),
        'min_hits': meta.get('min_hits'),
        'max_hits': meta.get('max_hits'),
        'min_turns': meta.get('min_turns'),
        'max_turns': meta.get('max_turns'),
        'drain': meta.get('drain'),
        'healing': meta.get('healing'),
        'crit_rate': meta.get('crit_rate'),
        'ailment_chance': meta.get('ailment_chance'),
        'flinch_chance': meta.get('flinch_chance'),
        'stat_chance': meta.get('stat_chance'),
    }

    return {
        'id': move.get('id'),
        'name': move.get('name'),
        'display_name': english_name(move.get('names'), move.get('name') or ''),
        'type': ref_name(move.get('type')),
        'damage_class': ref_name(move.get('damage_class')),
        'target': ref_name(move.get('target')),
        'generation': ref_name(move.get('generation')),
        'power': move.get('power'),
        'accuracy': move.get('accuracy'),
        'pp': move.get('pp'),
        'priority': move.get('priority'),
        'effect_chance': move.get('effect_chance'),
        'effect': effect,
        'short_effect': short_effect,
        'meta': normalized_meta,
        'stat_changes': [
            {'stat': ref_name(change.get('stat')), 'change': change.get('change')}
            for change in move.get('stat_changes', [])
        ],
    }


def pokemon_record(pokemon: dict, species: dict) -> tuple[dict, set[int], int]:
    stats = {}
    bst = 0
    for item in pokemon.get('stats', []):
        name = ref_name(item.get('stat'))
        value = item.get('base_stat')
        stats[name] = {'base': value, 'effort_yield': item.get('effort', 0)}
        if isinstance(value, int):
            bst += value

    learnset = []
    move_ids: set[int] = set()
    detail_count = 0
    for item in pokemon.get('moves', []):
        move_ref = item.get('move') or {}
        move_id = id_from_url(move_ref.get('url'))
        if move_id is None:
            continue
        move_ids.add(move_id)
        details = []
        for detail in item.get('version_group_details', []):
            details.append({
                'version_group': ref_name(detail.get('version_group')),
                'learn_method': ref_name(detail.get('move_learn_method')),
                'level_learned_at': detail.get('level_learned_at', 0),
                'order': detail.get('order'),
            })
            detail_count += 1
        learnset.append({
            'move_id': move_id,
            'move_name': move_ref.get('name'),
            'learn_details': details,
        })

    species_names = species.get('names') or []
    genus = ''
    for entry in species.get('genera', []):
        if ref_name(entry.get('language')) == 'en':
            genus = entry.get('genus') or ''
            break

    return ({
        'id': pokemon.get('id'),
        'name': pokemon.get('name'),
        'display_name': english_name(species_names, pokemon.get('name') or ''),
        'species_id': id_from_url((pokemon.get('species') or {}).get('url')),
        'types': [
            {'slot': item.get('slot'), 'type': ref_name(item.get('type'))}
            for item in sorted(pokemon.get('types', []), key=lambda x: x.get('slot', 0))
        ],
        'stats': stats,
        'base_stat_total': bst,
        'abilities': [
            {
                'slot': item.get('slot'),
                'name': ref_name(item.get('ability')),
                'is_hidden': bool(item.get('is_hidden')),
            }
            for item in sorted(pokemon.get('abilities', []), key=lambda x: x.get('slot', 0))
        ],
        'height_decimeters': pokemon.get('height'),
        'weight_hectograms': pokemon.get('weight'),
        'base_experience': pokemon.get('base_experience'),
        'order': pokemon.get('order'),
        'is_default': pokemon.get('is_default'),
        'species': {
            'genus': genus,
            'flavor_text': latest_english_flavor(species.get('flavor_text_entries')),
            'capture_rate': species.get('capture_rate'),
            'base_happiness': species.get('base_happiness'),
            'growth_rate': ref_name(species.get('growth_rate')),
            'gender_rate': species.get('gender_rate'),
            'hatch_counter': species.get('hatch_counter'),
            'egg_groups': [ref_name(x) for x in species.get('egg_groups', [])],
            'is_baby': bool(species.get('is_baby')),
            'is_legendary': bool(species.get('is_legendary')),
            'is_mythical': bool(species.get('is_mythical')),
            'generation': ref_name(species.get('generation')),
            'habitat': ref_name(species.get('habitat')),
            'shape': ref_name(species.get('shape')),
            'color': ref_name(species.get('color')),
        },
        'learnset': learnset,
    }, move_ids, detail_count)


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit('usage: build_pokemon_stats_moves.py <api-data-root> <output-dir>')

    root = Path(sys.argv[1]).resolve()
    out_dir = Path(sys.argv[2]).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    api_root = root / 'data' / 'api' / 'v2'
    pokemon_out = {}
    all_move_ids: set[int] = set()
    learn_detail_count = 0

    for pid in range(1, MAX_ID + 1):
        pokemon = load_json(api_root / 'pokemon' / str(pid) / 'index.json')
        species = load_json(api_root / 'pokemon-species' / str(pid) / 'index.json')
        record, move_ids, count = pokemon_record(pokemon, species)
        pokemon_out[str(pid)] = record
        all_move_ids.update(move_ids)
        learn_detail_count += count
        if pid % 100 == 0 or pid == MAX_ID:
            print(f'Pokemon: {pid}/{MAX_ID}', flush=True)

    moves_out = {}
    missing_moves = []
    for index, move_id in enumerate(sorted(all_move_ids), start=1):
        path = api_root / 'move' / str(move_id) / 'index.json'
        if not path.exists():
            missing_moves.append(move_id)
            continue
        moves_out[str(move_id)] = move_record(load_json(path))
        if index % 100 == 0 or index == len(all_move_ids):
            print(f'Moves: {index}/{len(all_move_ids)}', flush=True)

    payload = {
        'schema_version': 1,
        'source': 'PokeAPI/api-data static JSON',
        'national_dex_max_id': MAX_ID,
        'pokemon_count': len(pokemon_out),
        'move_count': len(moves_out),
        'learn_detail_count': learn_detail_count,
        'missing_move_ids': missing_moves,
        'units': {'height': 'decimeters', 'weight': 'hectograms'},
        'pokemon': pokemon_out,
        'moves': moves_out,
    }

    json_path = out_dir / 'all-pokemon-stats-and-move-stats.json'
    with json_path.open('w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False, separators=(',', ':'))

    zip_path = out_dir / 'all-pokemon-stats-and-move-stats.zip'
    with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.write(json_path, json_path.name)

    report = {
        'pokemon_count': len(pokemon_out),
        'move_count': len(moves_out),
        'learn_detail_count': learn_detail_count,
        'missing_move_ids': missing_moves,
        'json_bytes': json_path.stat().st_size,
        'zip_bytes': zip_path.stat().st_size,
    }
    (out_dir / 'build-report.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
    print(json.dumps(report, indent=2), flush=True)


if __name__ == '__main__':
    main()
