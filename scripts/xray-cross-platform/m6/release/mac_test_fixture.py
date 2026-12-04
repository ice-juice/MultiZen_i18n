"""Reusable synthetic Keychain graph; the production JS validator still runs."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

BASE = Path(__file__).resolve().parent
REPOSITORY = BASE.parents[3]
POSIX = REPOSITORY / 'scripts/xray-cross-platform/m6/compatibility/posix'
_CACHE = {}
_SOURCE_NAMES = None
_spec = importlib.util.spec_from_file_location('synthetic_mac_closure_adapter', BASE / 'mac_keychain_closure.py')
K3 = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(K3)
_BRIDGE = r'''
import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
const [mode,source,output,options]=process.argv.slice(1);
if(mode==='sources') {
  const {FIXTURE_SOURCE_FILES}=await import(pathToFileURL(source));
  console.log(JSON.stringify(FIXTURE_SOURCE_FILES));
} else if(mode==='generate') {
  const {writeSyntheticProof}=await import(pathToFileURL(source));
  const result=await writeSyntheticProof(output,JSON.parse(await readFile(options,'utf8')));
  if(result.gate?.status!=='PASS_PREPROVISIONED_MAC_BUSINESS_CLOSURE')throw Error('Synthetic graph must pass the real business validator');
  console.log(JSON.stringify({status:'SYNTHETIC_TEST_GRAPH_VALIDATED',proof:'proof.json'}));
} else if(mode==='generate-closure') {
  const {writeSyntheticBusinessClosure}=await import(pathToFileURL(source));
  const result=await writeSyntheticBusinessClosure(output,JSON.parse(await readFile(options,'utf8')));
  if(result.closure?.status!=='PASS_K3_PREREQUISITE_AND_BUSINESS_CLOSURE')throw Error('Synthetic closure must pass the actual validator');
  console.log(JSON.stringify({status:'SYNTHETIC_TEST_GRAPH_VALIDATED',proof:'business-proof/proof.json'}));
} else throw Error('Unknown fixed fixture mode');
'''


def _node():
    pinned = REPOSITORY / 'scripts/xray-cross-platform/m0/platform-acceptance/.runtime/node-v22.23.5-win-x64/node.exe'
    if os.name == 'nt' and pinned.is_file(): return str(pinned)
    executable = shutil.which('node')
    if executable is None: raise RuntimeError('Node is required to build the real synthetic Mac proof graph')
    return executable


def _invoke(*arguments):
    env = {key: value for key, value in os.environ.items() if not any(name in key.upper() for name in ('TOKEN', 'SECRET', 'PASSWORD'))
           and key.upper() not in ('NODE_OPTIONS', 'NODE_PATH')}
    result = subprocess.run([_node(), '--input-type=module', '-e', _BRIDGE, *map(str, arguments)],
        cwd=REPOSITORY, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=60, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise AssertionError('Synthetic Mac graph generation failed: ' + result.stderr.decode('utf-8', errors='replace')[-6000:])
    return json.loads(result.stdout)


def source_names():
    global _SOURCE_NAMES
    if _SOURCE_NAMES is None:
        names = _invoke('sources', POSIX / 'keychain-fixture-hooks.mjs')
        assert isinstance(names, list) and names and len(names) == len(set(names))
        assert all(isinstance(name, str) and Path(name).name == name and '/' not in name and '\\' not in name for name in names)
        _SOURCE_NAMES = tuple(sorted({*('scripts/xray-cross-platform/m6/compatibility/posix/' + name for name in names), *K3.implementation_names()}))
    return _SOURCE_NAMES


def materialize(root, prefix, *, context, subject, source_map, candidate=None, include_closure=False):
    """Copy validated original bytes, then relocate proof references only."""
    options = {'platformKey': context['platformKey'], 'context': context, 'subject': subject,
               'sourceSha256': source_map, 'includeGate': True}
    if candidate is not None: options['candidate'] = candidate
    key = hashlib.sha256(json.dumps([options, include_closure], sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if key not in _CACHE:
        temporary = tempfile.TemporaryDirectory(prefix='release-mac-proof-cache-')
        try:
            folder = Path(temporary.name).resolve(); options_path = folder / 'options.json'
            options_path.write_text(json.dumps(options), encoding='utf-8')
            generated = folder / 'proof'
            result = _invoke('generate-closure' if include_closure else 'generate',
                POSIX / ('keychain-business-admission-test-fixture.mjs' if include_closure else 'keychain-business-test-fixture.mjs'), generated, options_path)
            assert result['status'] == 'SYNTHETIC_TEST_GRAPH_VALIDATED'
            proof = json.loads((generated / result['proof']).read_text(encoding='utf-8'))
            _CACHE[key] = (temporary, generated, proof)
        except BaseException:
            temporary.cleanup(); raise
    _temporary, generated, proof = _CACHE[key]
    destination = Path(root) / prefix
    assert not destination.exists()
    shutil.copytree(generated / 'business-proof' if include_closure else generated, destination)
    def relocate(value):
        if isinstance(value, list): return [relocate(item) for item in value]
        if isinstance(value, dict):
            if set(value) == {'path', 'sha256'}:
                assert not Path(value['path']).is_absolute() and '..' not in value['path'].split('/')
                path = Path(root) / prefix / value['path']
                assert hashlib.sha256(path.read_bytes()).hexdigest() == value['sha256']
                return {**value, 'path': prefix + '/' + value['path']}
            return {name: relocate(item) for name, item in value.items()}
        return value
    mapped = relocate(copy.deepcopy(proof))
    if not include_closure: return mapped
    closure_prefix = prefix + '-closure'
    shutil.copytree(generated / 'admission', Path(root) / closure_prefix)
    def reference(name):
        return {'path': name, 'sha256': hashlib.sha256((Path(root) / name).read_bytes()).hexdigest()}
    sidecar = {'schemaVersion': 1, 'kind': 'M6_MAC_BUSINESS_CLOSURE_RETAINED',
               'files': {name: reference(closure_prefix + '/' + name) for name in K3.FILES},
               'businessProof': reference(prefix + '/proof.json')}
    return mapped, sidecar
