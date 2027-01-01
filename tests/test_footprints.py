"""Public snapshot contract. Uses synthetic rows only."""
import sqlite3
import unittest
from datetime import datetime
from unittest.mock import patch
from pathlib import Path
from tempfile import TemporaryDirectory
import json

from scripts import export_footprints as exporter


class PublicFootprints(unittest.TestCase):
    def test_only_recognized_locations_before_midnight(self):
        midnight = datetime(2026, 12, 28, tzinfo=exporter.TZ)
        cutoff = int(midnight.timestamp())
        with TemporaryDirectory() as folder, patch.object(exporter, 'DATA', Path(folder)):
            features = [{'properties': {'name': s}} for s in (
                '北京市', '广东省', '广西壮族自治区', '宁夏回族自治区', '香港特别行政区',
                '澳门特别行政区', '西藏自治区', '新疆维吾尔自治区', '内蒙古自治区')]
            (exporter.DATA / 'china.json').write_text(json.dumps({'features': features}))
            (exporter.DATA / 'world.json').write_text(json.dumps({
                'features': [{'properties': {'name': '中国'}}]}))
            conn = sqlite3.connect(':memory:')
            self.addCleanup(conn.close)
            conn.execute('CREATE TABLE been_here_log(country,region,uv_id,ts,ip,ua)')
            rows = [('中国', '北京', 'A', cutoff - 1), ('中国', '北京市', 'B', cutoff - 1),
                    ('中国', '北京', 'C', cutoff - 1), ('中国', '北京市', 'C', cutoff - 1),
                    ('中国', '广东省', 'A', cutoff - 1), ('中国', '广东省', 'A', cutoff - 1),
                    ('中国', '广东省', 'B', cutoff - 1), ('中国', '广东省', ' ', cutoff - 1),
                    ('中国', '广东省', 'C', cutoff)]
            for country, region in [('其他', '北京市'), ('中国', '任意原始文本'), ('中国', None)]:
                rows.extend((country, region, uv, cutoff - 1) for uv in 'ABC')
            conn.executemany("INSERT INTO been_here_log VALUES(?,?,?,?,'192.0.2.1','private')", rows)
            self.assertEqual(exporter.aggregate(conn, midnight), {
                'through': '2026-12-27',
                'provinces': [{'name': '北京市', 'value': 4}, {'name': '广东省', 'value': 4}],
                'countries': [{'name': '中国', 'value': 14}]})

    def test_single_and_repeat_sign_ins_count_without_distinct_visitors(self):
        midnight = datetime(2026, 12, 28, tzinfo=exporter.TZ)
        cutoff = int(midnight.timestamp())
        conn = sqlite3.connect(':memory:')
        self.addCleanup(conn.close)
        conn.execute('CREATE TABLE been_here_log(country,region,uv_id,ts)')
        rows = [('中国', '香港', 'A'), ('中国', '香港特别行政区', 'A'),
                ('中国', '北京', None), ('美国', '香港', 'X'),
                ('United States', None, 'Y'), ('US', None, 'Z'),
                ('Japan', None, ' ')]
        for country in (None, 'Reserved', 'untrusted text'):
            rows.extend((country, '香港', u) for u in 'ABC')
        conn.executemany('INSERT INTO been_here_log VALUES(?,?,?,?)',
                         [(*r, cutoff - 1) for r in rows] + [('Japan', 'Tokyo', 'C', cutoff)])
        self.assertEqual(exporter.aggregate(conn, midnight), {
            'through': '2026-12-27',
            'provinces': [{'name': '香港特别行政区', 'value': 2}, {'name': '北京市', 'value': 1}],
            'countries': [{'name': '中国', 'value': 3}, {'name': '美国', 'value': 3},
                          {'name': '日本', 'value': 1}]})


if __name__ == '__main__':
    unittest.main()
