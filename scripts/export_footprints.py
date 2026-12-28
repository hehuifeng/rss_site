"""Publish only daily, thresholded province counts. Never export visitor rows."""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import os
import sqlite3
import tempfile

DATA = Path(__file__).resolve().parents[1] / 'data'
TZ = timezone(timedelta(hours=8))
MIN_VISITORS = 3


def aggregate(conn, boundary):
    names = {p['properties']['name'] for p in json.loads(
        (DATA / 'china.json').read_text(encoding='utf-8'))['features']} - {''}
    # Allowlist province names from the same boundary file used for the map.
    aliases = {n.removesuffix('省').removesuffix('市'): n for n in names}
    for prefix in ('内蒙古', '广西', '宁夏', '新疆', '西藏', '香港', '澳门'):
        aliases[prefix] = next(n for n in names if n.startswith(prefix))
    conn.create_function('province_name', 1, lambda s: s if s in names else aliases.get(s))
    rows = conn.execute("""
        SELECT province_name(region) AS province, COUNT(*) AS n
        FROM been_here_log
        WHERE country='中国' AND ts < ? AND province_name(region) IS NOT NULL
        GROUP BY province
        HAVING COUNT(DISTINCT NULLIF(TRIM(uv_id), '')) >= ?
        ORDER BY n DESC, province
    """, (int(boundary.timestamp()), MIN_VISITORS))
    return {'through': (boundary.date() - timedelta(days=1)).isoformat(),
            'provinces': [{'name': name, 'value': n} for name, n in rows]}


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
