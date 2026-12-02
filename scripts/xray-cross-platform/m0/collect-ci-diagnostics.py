"""Collect only known textual M0 logs, never userData, keyrings or dependencies."""
import argparse
import hashlib
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--platform', required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[3]
base = root / 'scripts/xray-cross-platform/m0'
target = root / 'scripts/xray-cross-platform/evidence/ci' / args.platform / 'diagnostics'
target.mkdir(parents=True, exist_ok=True)
patterns = [
    'platform-acceptance/.runtime/prepare-*/*.log',
    'platform-acceptance/.runtime/storage-*/stdout.log',
    'platform-acceptance/.runtime/storage-*/stderr.log',
    'platform-acceptance/.runtime/linux-ci-*/keyring-*.log',
    'process-host/.runtime/run-*/build.log',
    'process-host/.runtime/run-*/stderr.log',
    'process-host/.runtime/run-*/raw.ndjson',
]
records = []
for pattern in patterns:
    for path in base.glob(pattern):
        if not path.is_file() or path.is_symlink():
            continue
        relative = path.relative_to(base)
        visible_relative = Path(*(part for part in relative.parts if part != '.runtime'))
        destination = target / visible_relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        data = path.read_bytes()
        text = data[:2 * 1024 * 1024].decode('utf-8', 'replace')
        text = text.replace(str(root), '<checkout>').replace(root.as_posix(), '<checkout>')
        destination.write_text(text, encoding='utf-8')
        records.append({'path': visible_relative.as_posix(), 'sourceBytes': len(data),
                        'sourceSha256': hashlib.sha256(data).hexdigest(), 'truncated': len(data) > 2 * 1024 * 1024})
(target / 'manifest.json').write_text(json.dumps({'platform': args.platform, 'logs': records}, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'collectedTextLogs': len(records)}))
