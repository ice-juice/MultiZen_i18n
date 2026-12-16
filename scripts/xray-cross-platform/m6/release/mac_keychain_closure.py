"""Retained K3 prerequisite/creation sidecar. Only replay fixed local metadata validators."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

HERE = Path(__file__).resolve().parent
REPOSITORY = HERE.parents[3]
ENTRY = 'scripts/xray-cross-platform/m6/compatibility/posix/keychain-business-admission.mjs'
CASES = ('KF01-owner-after-seal', 'KF02-worker-native-ready', 'KF03-guardian-before-worker', 'KF04-owner-and-guardian')
TARGETS = ('darwin-x64', 'darwin-arm64')
IDENTITY_FILES = ('fixture.json', 'environment.json', 'recovery.json', 'config.json', 'config.plist',
                  'sealed-ready.json', 'sealed.json', 'original.json', 'cleanup.json', 'guardian.json',
                  'keychain-create-intent.plist', 'created-keychain.plist',
                  *(f'keychain-{step:02d}-{operation}-{phase}.plist'
                    for step, operation in enumerate(('create-item', 'set-settings', 'partition'), 1)
                    for phase in ('intent', 'complete')))
ARCHIVES = tuple('archives/' + case + '-' + target + '.zip' for target in TARGETS for case in ('K2a', *CASES))
FILES = ('admission.json', 'closure.json', *ARCHIVES, *('identity/' + name for name in IDENTITY_FILES))
STATUS = 'PASS_K3_PREREQUISITE_AND_BUSINESS_CLOSURE'


def need(condition, message):
    if not condition: raise ValueError('MAC_K3_' + message)


def required(receipt, source):
    # The canonical candidate tree decides scope; deleting a receipt flag or
    # omitting a local workspace file cannot downgrade a modern candidate.
    return receipt['platformKey'] in TARGETS and (ENTRY in (source or {}).get('files', {}) or 'macKeychainClosure' in receipt)


def limit(name):
    if name.startswith('archives/K2a-'): return 24 * 1024 * 1024
    if name.startswith('archives/'): return 96 * 1024 * 1024
    return (4 if name == 'admission.json' else 2) * 1024 * 1024


def required_files(admission):
    selection = admission['selection']
    if 'baseline' not in selection:
        return FILES
    need(re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', selection['baseline'])
         and selection.get('producerAttempt') and selection['faults'] == {}
         and selection['k2aRunId'] == admission['runId'], 'STANDARD_BASELINE_REQUIRED')
    return tuple(name for name in FILES if not name.startswith('archives/KF'))


def context_for(receipt):
    return {'sourceCommit': receipt['candidate']['sourceCommit'], 'platformKey': receipt['platformKey'],
            'arch': receipt['platformKey'].split('-')[1], 'runId': receipt['run']['id'], 'runAttempt': receipt['run']['attempt']}


def read_document(path, maximum, api):
    need(0 < path.stat().st_size <= maximum, 'BOUNDED_ORIGINAL_REQUIRED')
    return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=api.json_object)


def implementation_sources(source, api):
    """Hash the fixed validator and every relative static import before execution.

    Never import code from an artifact, a path in its JSON, or a Git blob. A
    historical candidate is reviewed using its matching adapter checkout.
    """
    checked = {}
    for name in implementation_names():
        need(name in source['files'], 'VALIDATOR_SOURCE_NOT_CANONICAL:' + name)
        path = api.owned_file(REPOSITORY, name)
        data = path.read_bytes(); checksum = hashlib.sha256(data).hexdigest()
        need(checksum in (source['files'][name], source.get('windowsCrlfSha256', {}).get(name)),
             'VALIDATOR_SOURCE_CHANGED:' + name)
        checked[name] = checksum
    return checked


def implementation_names():
    pending, checked = [ENTRY], set()
    imports = re.compile(r'''(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]''')
    while pending:
        name = pending.pop()
        if name in checked: continue
        path = REPOSITORY / name
        need(path.stat().st_size <= 2 * 1024 * 1024, 'VALIDATOR_SOURCE_LIMIT')
        checked.add(name)
        data = path.read_bytes()
        for dependency in imports.findall(data.decode('utf-8')):
            destination = (path.parent / dependency).resolve()
            need(destination.is_relative_to(REPOSITORY) and destination.suffix in ('.mjs', '.js', '.json'), 'VALIDATOR_IMPORT_ESCAPE')
            pending.append(destination.relative_to(REPOSITORY).as_posix())
    return sorted(checked)


_BRIDGE = r'''
import assert from 'node:assert/strict';
import {readFile, lstat, realpath} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
let input='';for await(const part of process.stdin){input+=part;assert.ok(input.length<=16*1024*1024);}
const request=JSON.parse(input),hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const allowed=new Map(request.files.map(row=>[resolve(row.path),row]));
const read=async(path,maximum=2*1024*1024)=>{
  path=resolve(path);const row=allowed.get(path);assert.ok(row,'K3_UNDECLARED_RETAINED_READ');
  const before=await lstat(path);assert.ok(before.isFile()&&!before.isSymbolicLink()&&before.size>0&&before.size<=maximum&&before.size<=row.limit);
  assert.equal(resolve(await realpath(path)),path);const bytes=await readFile(path),after=await lstat(path);
  for(const key of ['dev','ino','size','mtimeMs'])assert.equal(after[key],before[key]);
  assert.equal(bytes.length,before.size);assert.equal(hash(bytes),row.sha256,'K3_RETAINED_READ_CHANGED');return bytes;
};
const freeze=async(names,context)=>{assert.equal(context.sourceCommit,request.source.sourceCommit);
  return Object.fromEntries(names.map(name=>{assert.ok(Object.hasOwn(request.source.files,name),'K3_NONCANONICAL_SOURCE');return [name,request.source.files[name]];}));};
const readProof=async(directory,proof)=>{
  async function walk(value,key){
    if(Array.isArray(value))return Promise.all(value.map(row=>walk(row,key)));
    if(value&&typeof value==='object'){
      if('path'in value&&'sha256'in value){const bytes=await read(join(directory,value.path));assert.equal(hash(bytes),value.sha256);return key==='commandLogs'?bytes:JSON.parse(bytes);}
      return Object.fromEntries(await Promise.all(Object.entries(value).filter(([name])=>name!=='gateReport'||key==='disabled').map(async([name,row])=>[name,await walk(row,key==='commandLogs'||name==='commandLogs'?'commandLogs':name)])));
    }return value;
  }
  const raw=await walk(proof,'proof');raw.sealedPolicyBytes=await read(join(directory,proof.sealedPolicyReport.path));return raw;
};
const entry=process.argv[1];process.argv[1]='';
const {verifyBusinessClosure}=await import(pathToFileURL(entry));
const result=await verifyBusinessClosure(request.context,{directory:request.directory,businessDirectory:request.businessDirectory,
  read,freeze,readProof,env:{},selection:request.selection});
console.log(JSON.stringify({status:result.closure.status,closureSha256:result.closureSha256,
  admissionSha256:result.closure.admissionSha256,businessProofSha256:result.closure.businessProofSha256}));
'''


def replay(request, source, api):
    checked = implementation_sources(source, api)
    executable = shutil.which('node')
    need(executable is not None, 'LOCAL_NODE_REQUIRED')
    # Fixed code/entrypoint only. No inherited preload or API credential is
    # passed to the offline replay; artifact content is solely JSON on stdin.
    environment = {key: value for key, value in os.environ.items()
                   if not any(word in key.upper() for word in ('TOKEN', 'SECRET', 'PASSWORD'))
                   and key.upper() not in ('NODE_OPTIONS', 'NODE_PATH')}
    try:
        completed = subprocess.run([executable, '--input-type=module', '-e', _BRIDGE, str(REPOSITORY / ENTRY)],
            input=json.dumps(request).encode('utf-8'), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=REPOSITORY, env=environment, timeout=300, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except subprocess.TimeoutExpired as error:
        raise ValueError('MAC_K3_OFFLINE_REPLAY_TIMEOUT') from error
    need(implementation_sources(source, api) == checked, 'VALIDATOR_CHANGED_DURING_REPLAY')
    need(completed.returncode == 0, 'OFFLINE_REPLAY_REJECTED:' + completed.stderr.decode('utf-8', errors='replace')[-2400:])
    need(len(completed.stdout) <= 8192, 'REPLAY_OUTPUT_LIMIT')
    return json.loads(completed.stdout, object_pairs_hook=api.json_object)


def validate(root, proof, receipt, source, api):
    need(source is not None and source['sourceCommit'] == receipt['candidate']['sourceCommit'], 'CANONICAL_SOURCE_REQUIRED')
    need(set(proof) == {'schemaVersion', 'kind', 'files', 'businessProof'}, 'EXACT_SIDECAR_SHAPE')
    need(proof['schemaVersion'] == 1 and proof['kind'] == 'M6_MAC_BUSINESS_CLOSURE_RETAINED', 'SIDECAR_SCHEMA')
    need('admission.json' in proof['files'], 'COMPLETE_FIXED_ORIGINALS_REQUIRED')
    admission = read_document(api.referenced(root, proof['files']['admission.json'], as_json=False),
                              limit('admission.json'), api)
    files = required_files(admission)
    archives = tuple(name for name in files if name.startswith('archives/'))
    need(set(proof['files']) == set(files), 'COMPLETE_FIXED_ORIGINALS_REQUIRED')
    context = context_for(receipt); paths = {}; rows = []
    for name in files:
        path = api.referenced(root, proof['files'][name], as_json=False)
        need(0 < path.stat().st_size <= limit(name), 'BOUNDED_ORIGINAL_REQUIRED:' + name)
        paths[name] = path
        rows.append({'path': str(path), 'sha256': proof['files'][name]['sha256'], 'limit': limit(name)})
    directory = paths['closure.json'].parent
    need(all(path == directory / name for name, path in paths.items()), 'RELOCATED_ORIGINAL_LAYOUT_CHANGED')
    closure = read_document(paths['closure.json'], limit('closure.json'), api)
    for document in (admission, closure):
        need(all(document[key] == value for key, value in context.items()), 'SOURCE_RUN_ATTEMPT_TARGET_CHANGED')
        api.CANONICAL.validate_checkout(document, source)
    need(closure['schemaVersion'] == 1 and closure['kind'] == 'M6_MAC_BUSINESS_PREREQUISITE_CLOSURE'
         and closure['status'] == STATUS and closure['publicationAuthorized'] is False, 'CLOSURE_SCHEMA')
    need(closure['admissionSha256'] == proof['files']['admission.json']['sha256'], 'ADMISSION_BYTES_CHANGED')
    need(set(admission['archives']) == set(archives), 'EXACT_ARCHIVES_REQUIRED')
    need(sum(paths[name].stat().st_size for name in archives) <= 512 * 1024 * 1024, 'TOTAL_ARCHIVE_LIMIT')
    need(all(admission['archives'][name] == proof['files'][name]['sha256'] for name in archives), 'ARCHIVE_HASH_CHANGED')
    need(set(closure['identityOriginals']) == set(IDENTITY_FILES), 'COMPLETE_CREATION_GRAPH_REQUIRED')
    need(all(closure['identityOriginals'][name] == proof['files']['identity/' + name]['sha256'] for name in IDENTITY_FILES), 'CREATION_GRAPH_HASH_CHANGED')
    original_path = api.referenced(root, proof['businessProof'], as_json=False)
    original = read_document(original_path, 2 * 1024 * 1024, api)
    api.MAC_KEYCHAIN.shape(original)
    need(closure['businessProofSha256'] == proof['businessProof']['sha256'], 'ORIGINAL_BUSINESS_PROOF_CHANGED')
    business_directory = original_path.parent
    rows.append({'path': str(original_path), 'sha256': proof['businessProof']['sha256'], 'limit': 2 * 1024 * 1024})
    def bind(left, right):
        if isinstance(left, dict):
            need(isinstance(right, dict) and set(left) == set(right), 'BUSINESS_PROOF_SHAPE_CHANGED')
            if set(left) == {'path', 'sha256'}:
                path = api.referenced(root, right, as_json=False)
                need(path == api.owned_file(business_directory, left['path']) and left['sha256'] == right['sha256'], 'BUSINESS_PROOF_REFERENCE_CHANGED')
                rows.append({'path': str(path), 'sha256': right['sha256'], 'limit': 2 * 1024 * 1024})
            else:
                for key in left: bind(left[key], right[key])
        elif isinstance(left, list):
            need(isinstance(right, list) and len(left) == len(right), 'BUSINESS_PROOF_LIST_CHANGED')
            for first, second in zip(left, right): bind(first, second)
        else: need(left == right, 'BUSINESS_PROOF_VALUE_CHANGED')
    bind(original, receipt['macKeychain'])
    need(closure['businessGateSha256'] == original['gateReport']['sha256'], 'BUSINESS_GATE_CHANGED')
    need(closure['configFileSha256'] == original['configFile']['sha256'] == closure['identityOriginals']['config.json'], 'CONFIG_BYTES_CHANGED')
    # Replays authenticated metadata, every original ZIP, old business gate and
    # creation chain. Merely changing all outer hashes cannot repair a failure.
    request = {'context': context, 'directory': str(directory), 'businessDirectory': str(business_directory),
               'selection': admission['selection'], 'source': source, 'files': rows}
    result = replay(request, source, api)
    need(result == {'status': STATUS, 'closureSha256': proof['files']['closure.json']['sha256'],
                    'admissionSha256': proof['files']['admission.json']['sha256'],
                    'businessProofSha256': proof['businessProof']['sha256']}, 'REPLAY_RESULT_CHANGED')
    if 'baseline' in admission['selection']:
        result['baseline'] = admission['selection']['baseline']
    return {**result, 'archiveCount': len(archives), 'identityOriginalCount': len(IDENTITY_FILES), 'publicationAuthorized': False}
