"""Read-only extraction of search-related evidence from the supplied Camoufox bundle."""
import argparse
import hashlib
import json
import zipfile
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--engine-root', required=True)
parser.add_argument('--output', required=True)
args = parser.parse_args()
root = Path(args.engine_root).resolve()
evidence = {'readOnly': True, 'files': {}, 'sources': []}
targets = {
    'SearchEngineSelector.sys.mjs': [(116, 126), (330, 350)],
    'EnterprisePoliciesParent.sys.mjs': [(617, 633)],
    'SearchService.sys.mjs': [(733, 752)],
}
for archive in ('omni.ja', 'browser/omni.ja'):
    path = root / archive
    evidence['files'][archive] = hashlib.sha256(path.read_bytes()).hexdigest()
    with zipfile.ZipFile(path) as bundle:
        for entry in bundle.namelist():
            name = Path(entry).name
            if name not in targets:
                continue
            raw = bundle.read(entry)
            lines = raw.decode('utf-8').splitlines()
            evidence['sources'].append({
                'archive': archive, 'entry': entry,
                'sha256': hashlib.sha256(raw).hexdigest(),
                'excerpts': [
                    {'startLine': start, 'endLine': end, 'text': '\n'.join(lines[start - 1:end])}
                    for start, end in targets[name]
                ],
            })
policy_path = root / 'distribution/policies.json'
raw = policy_path.read_bytes()
evidence['files']['distribution/policies.json'] = hashlib.sha256(raw).hexdigest()
evidence['searchPolicy'] = json.loads(raw)['policies']['SearchEngines']
output = Path(args.output)
output.parent.mkdir(parents=True, exist_ok=True)
output.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'sourceCount': len(evidence['sources']), 'readOnly': True}))
