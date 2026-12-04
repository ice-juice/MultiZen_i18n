"""Bind downloaded native reports to actual Git blobs, including checkout EOLs."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument('--publication-repo', type=Path, required=True)
parser.add_argument('--evidence', type=Path, required=True)
args = parser.parse_args()
receipt = json.loads((args.evidence / 'verified-downloads.json').read_text(encoding='utf-8'))
commit = receipt['sourceCommit']
assert re.fullmatch('[0-9a-f]{64}', commit)
digest = lambda data: hashlib.sha256(data).hexdigest()
rows, cache = [], {}
for artifact in receipt['artifacts']:
    environment = artifact['environment']
    assert environment['sourceCommit'] == commit
    assert environment['platformKey'] == artifact['platform']
    bindings = []
    for name, observed in environment['sourceSha256'].items():
        path = PurePosixPath(name)
        assert not path.is_absolute() and '..' not in path.parts and ':' not in name and '\\' not in name
        if name not in cache:
            blob = subprocess.check_output(['git', 'show', commit + ':' + name], cwd=args.publication_repo)
            options = {digest(blob): 'committed-bytes'}
            if b'\0' not in blob and b'\r\n' not in blob:
                options.setdefault(digest(blob.replace(b'\n', b'\r\n')), 'CRLF-checkout')
            cache[name] = options
        assert observed in cache[name], f'{artifact["platform"]}: unbound source {name}'
        bindings.append({'path': name, 'sha256': observed, 'representation': cache[name][observed]})
    rows.append({'platformKey': artifact['platform'], 'status': 'PASS_COMMITTED_SOURCE_BINDING', 'files': bindings})
result = {'status': 'PASS_ALL_DOWNLOADED_SOURCE_BINDINGS', 'sourceCommit': commit,
          'runId': receipt['runId'], 'platforms': rows,
          'scope': 'Reported source bytes bound to committed Git blobs; does not turn failed native gates into passes'}
if 'runAttempt' in receipt: result['runAttempt'] = receipt['runAttempt']
(args.evidence / 'source-binding-review.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
print(json.dumps({'status': result['status'], 'runId': result['runId'], 'platforms': len(rows), 'uniqueFiles': len(cache)}))
