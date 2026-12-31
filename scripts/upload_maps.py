"""Publish versioned, compressed basemaps using the paper database's OSS config."""
import gzip
import hashlib
import json
import os
from pathlib import Path

SITE = Path(__file__).resolve().parents[1]
CONFIG = SITE.parent / 'nature_task_generate' / 'config_oss.json'


def main():
    import oss2

    cfg = json.loads(CONFIG.read_text(encoding='utf-8')) if CONFIG.exists() else {}
    auth = oss2.Auth(os.environ.get('OSS_AK_ID') or cfg['access_key_id'],
                     os.environ.get('OSS_AK_SECRET') or cfg['access_key_secret'])
    bucket = oss2.Bucket(auth, os.environ.get('OSS_ENDPOINT') or cfg['endpoint'],
                         os.environ.get('OSS_BUCKET') or cfg['bucket'])
    # Never enumerate data/. Only public geometry belongs in the bucket.
    for name in ('china', 'world'):
        raw = (SITE / 'data' / f'{name}.json').read_bytes()
        if json.loads(raw).get('type') != 'FeatureCollection':
            raise ValueError(f'Invalid basemap: {name}')
        version = hashlib.sha256(raw).hexdigest()[:12]
        key = f'maps/{name}.{version}.json'
        payload = gzip.compress(raw, compresslevel=9, mtime=0)
        digest = hashlib.md5(payload).hexdigest()
        try:
            existing = bucket.head_object(key)
        except oss2.exceptions.NotFound:
            existing = None
        if existing is None:
            bucket.put_object(key, payload, headers={
                'Content-Type': 'application/json',
                'Content-Encoding': 'gzip',
                'Cache-Control': 'public, max-age=31536000, immutable',
                'x-oss-forbid-overwrite': 'true',
            })
        if bucket.head_object(key).etag.strip('"').lower() != digest:
            raise RuntimeError(f'Unexpected object checksum: {key}')
        print(f'{key}  {len(payload)} bytes verified')


if __name__ == '__main__':
    main()
