"""Publish only daily, thresholded geographic counts. Never export visitor rows."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import os
import sqlite3
import tempfile

DATA = Path(__file__).resolve().parents[1] / 'data'
TZ = timezone(timedelta(hours=8))
MIN_VISITORS = 3


def locations(layer):
    features = json.loads((DATA / f'{layer}.json').read_text(encoding='utf-8'))['features']
    return [f['properties'] for f in features if f['properties'].get('name')]


def aggregate(conn, boundary):
    # Only emit names from the basemaps. ip2region uses both English and Chinese.
    countries = {alias.casefold(): p['name'] for p in locations('world')
                 for alias in (p['name'], *p.get('aliases', ()))}
    provinces = {}
    for p in locations('china'):
        name = p['name']
        provinces[name] = name
        for suffix in ('省', '市', '维吾尔自治区', '壮族自治区', '回族自治区', '自治区', '特别行政区'):
            if name.endswith(suffix):
                provinces[name.removesuffix(suffix)] = name
                break

    def country_name(country):
        return countries.get((country or '').strip().casefold())

    def province_name(country, region):
        if country_name(country) == '中国':
            return provinces.get((region or '').strip())

    conn.create_function('country_name', 1, country_name)
    conn.create_function('province_name', 2, province_name)

    def counts(expression):
        rows = conn.execute(f"""
            SELECT {expression} AS place, COUNT(*) AS n
            FROM been_here_log
            WHERE ts < ?
            GROUP BY place
            HAVING place IS NOT NULL AND COUNT(DISTINCT NULLIF(TRIM(uv_id), '')) >= ?
            ORDER BY n DESC, place
        """, (int(boundary.timestamp()), MIN_VISITORS))
        return [{'name': name, 'value': n} for name, n in rows]

    return {'through': (boundary.date() - timedelta(days=1)).isoformat(),
            'provinces': counts('province_name(country, region)'),
            'countries': counts('country_name(country)')}


def main():
    midnight = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    conn = sqlite3.connect((DATA / 'metrics.db').as_uri() + '?mode=ro', uri=True)
    try:
        summary = aggregate(conn, midnight)
    finally:
        conn.close()
    with tempfile.NamedTemporaryFile('w', dir=DATA, delete=False, encoding='utf-8') as f:
        json.dump(summary, f, ensure_ascii=False)
    os.chmod(f.name, 0o644)
    os.replace(f.name, DATA / 'footprints.json')


if __name__ == '__main__':
    main()
