"""Offline evidence review; reads Git blobs and invokes only pure JS validators."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import zipfile

BASE = Path(__file__).resolve().parent
SOURCE = '3f4d71b728b68dadab50d732324c81793adfb83e4a96d9336ea1d48ce658859c'
RUN = '47334586924'
PREFIX = 'scripts/xray-cross-platform/m6/compatibility/posix/'
FIELDS = ['pid', 'start', 'uid', 'ppid', 'pgid', 'executable']
NATIVE_ORDER = ['status', 'uid', 'ppid', 'pgid', 'start', 'children', 'executable', 'pid']

def sha(data):
    return hashlib.sha256(data).hexdigest()

def compact(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()

def save(name, value):
    data = (json.dumps(value, indent=2, ensure_ascii=False) + '\n').encode()
    path = BASE / name
    if path.exists():
        assert path.read_bytes() == data, 'Refusing to replace an earlier review: ' + name
    else:
        with path.open('xb') as stream:
            stream.write(data)

def reconstruct_observation(value):
    """Accept reconstructed bytes only if both original length and digest agree."""
    diagnostic = value.get('native')
    stderr = ''
    if diagnostic:
        stderr = ('KEYCHAIN_PROCESS_OBSERVATION:phase={phase} pid={pid} bytes={bytes} errno={errno} '
                  'expected={expected} killResult={killResult} killErrno={killErrno}\n').format(**diagnostic)
    if value['exitCode']:
        assert value['errorLabel'] == 'PROCESS_IDENTITY_UNKNOWN'
        stderr += 'KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0\n'
        stdout = ''
    elif value['result']['status'] == 'absent':
        stdout = json.dumps({'pid': value['pid'], 'status': 'absent'}, separators=(',', ':')) + '\n'
    else:
        actor = {**value['result'], 'children': value['children']}
        stdout = json.dumps({key: actor[key] for key in NATIVE_ORDER}, separators=(',', ':')) + '\n'
    for stream, text in [('stdout', stdout), ('stderr', stderr)]:
        raw = text.encode()
        assert len(raw) == value[stream + 'Bytes'] and sha(raw) == value[stream + 'Sha256'], (value['pid'], stream)
    return {'pid': value['pid'], 'phase': value['phase'], 'attempt': value['attempt'],
            'stdoutSha256': sha(stdout.encode()), 'stderrSha256': sha(stderr.encode()),
            'status': 'PASS_LENGTH_AND_SHA256_RECONSTRUCTION'}

parser = argparse.ArgumentParser()
parser.add_argument('--source-repository', required=True)
parser.add_argument('--node', required=True)
args = parser.parse_args()
binding = json.loads((BASE / 'source-binding-review.json').read_bytes())
assert binding['sourceCommit'] == SOURCE and binding['runId'] == RUN
ui = (BASE / 'actions-ui-final.json').read_bytes()
assert len(ui) == binding['actionsUi']['bytes'] and sha(ui) == binding['actionsUi']['sha256']
canonical = {}
for row in binding['sourceFiles']:
    raw = subprocess.check_output(['git', '-c', 'core.longpaths=true', 'show', SOURCE + ':' + row['path']], cwd=args.source_repository)
    blob = subprocess.check_output(['git', 'rev-parse', SOURCE + ':' + row['path']], cwd=args.source_repository, text=True).strip()
    assert sha(raw) == row['sha256'] and len(raw) == row['bytes'] and blob == row['gitBlob']
    canonical[row['path']] = raw
with tempfile.TemporaryDirectory(prefix='sdk-original-review-') as temporary:
    folder = Path(temporary)
    for source in binding['validatorImportClosure']:
        (folder / Path(source).name).write_bytes(canonical[source])
    result = subprocess.run([args.node, str(BASE / 'validate-candidate.mjs'), str(folder), str(BASE)],
                            capture_output=True, check=True, timeout=30)
    assert result.stderr == b''
    validators = json.loads(result.stdout)

targets = {}
for artifact in binding['artifacts']:
    platform = artifact['platformKey']
    archive_path = BASE / platform / 'artifact.zip'
    archive_bytes = archive_path.read_bytes()
    assert len(archive_bytes) == artifact['zipBytes'] and sha(archive_bytes) == artifact['zipSha256']
    raw = (BASE / platform / 'compile.json').read_bytes()
    assert len(raw) == artifact['compileBytes'] and sha(raw) == artifact['compileSha256']
    with zipfile.ZipFile(archive_path) as archive:
        assert archive.namelist() == ['compile.json'] and archive.read('compile.json') == raw
    report = json.loads(raw)
    assert (report['sourceCommit'], report['runId'], report['runAttempt'], report['platformKey']) == (SOURCE, RUN, '1', platform)
    assert set(report['sourceSha256']) == {row['path'] for row in binding['sourceFiles'] if row['reportedByBothCompileReceipts']}
    for path, digest in report['sourceSha256'].items():
        assert sha(canonical[path]) == digest
    probe, execution = report['processLifecycleProbe'], report['processLifecycleExecution']
    assert report['helper']['binarySha256'] == probe['helperSha256']
    assert report['helper']['sourceSha256'] == sha(canonical[PREFIX + 'mac-keychain-fixture.c'])
    assert report['helper']['signature'] == 'ad-hoc'
    outer = (json.dumps(probe, sort_keys=True) + '\n').encode()
    assert len(outer) == execution['stdoutBytes'] and sha(outer) == execution['stdoutSha256']
    assert execution['stderrBytes'] == 0 and execution['stderrSha256'] == sha(b'')
    assert len(outer) < 512 * 1024 and execution['code'] == 0
    direct = probe['rechecks'][0]
    assert probe['recheckExercised'] and len(probe['rechecks']) == 1
    assert direct['first'] == probe['firstObservation']
    assert direct['first']['ownedPopenPolls'][0]['returnCode'] is None
    assert direct['first']['ownedPopenPollsAfterFailure'][0]['returnCode'] == 37
    direct_bytes = [reconstruct_observation(row) for row in [direct['first'], direct['second'], probe['finalObservation']]]
    descendant = probe['registeredDescendant']
    retry = descendant['rechecks'][0]
    assert len(descendant['rechecks']) == 1 and descendant['registeredBeforeExit']
    assert retry['first']['parentChain'] == [descendant['parentIdentity']]
    assert descendant['childIdentity']['pgid'] == descendant['parentIdentity']['pgid']
    descendant_bytes = [reconstruct_observation(row) for row in [retry['first'], retry['parentBefore'], retry['second'], retry['parentAfter'], descendant['finalObservation']]]
    journal = {'actors': {str(row['pid']) + ':' + row['start']: row for row in [descendant['parentIdentity'], descendant['childIdentity']]}, 'intent': None}
    assert sha(compact(journal)) == descendant['journalSha256BeforeExit']
    assert 0 < retry['completedMonotonic'] - retry['startedMonotonic'] < 1
    assert retry['completedMonotonic'] < retry['deadline'] <= retry['originalDeadline']

    cleanup = probe['detachedTreeCleanup']
    actors = {row['pid']: row for row in cleanup['initialActors']}
    journal = {'actors': {str(row['pid']) + ':' + row['start']: row for row in actors.values()}, 'ownedGroups': cleanup['ownedGroups'], 'intent': None}
    assert sha(compact(journal)) == cleanup['initialJournalSha256']
    calls = cleanup['nativeCalls']
    raw_checks = []
    for index, call in enumerate(calls):
        if call['operation'] == 'process':
            for stream in ['stdout', 'stderr']:
                data = call[stream].encode()
                assert len(data) == call[stream + 'Bytes'] and sha(data) == call[stream + 'Sha256']
            raw_checks.append(index)
        else:
            assert 'stdout' not in call and 'stderr' not in call
            assert call['completeListingParsed'] and call['stderrBytes'] == 0 and call['stderrSha256'] == sha(b'')
    signal_checks = []
    for signal in cleanup['signalLedger']:
        index = signal['finalObservationIndex']
        observed = json.loads(calls[index]['stdout'])
        assert calls[index]['pid'] == signal['actor']['pid']
        assert {key: observed[key] for key in FIELDS} == signal['actor']
        original = actors[observed['pid']]
        if observed['ppid'] == 1:
            parent = calls[index - 1]
            assert parent['operation'] == 'process' and parent['pid'] == original['ppid']
            assert json.loads(parent['stdout']) == signal['parentAbsence'] == {'pid': original['ppid'], 'status': 'absent'}
            assert 'killResult=-1 killErrno=3\n' in parent['stderr']
        else:
            assert observed['ppid'] == original['ppid'] and signal['parentAbsence'] is None
        signal_checks.append({'pid': observed['pid'], 'signal': signal['signal'], 'finalObservationIndex': index,
                              'fullIdentityBound': True, 'oldParentAbsenceBound': signal['parentAbsence']})
    assert len(signal_checks) == 2 and all(row['signal'] == 'SIGTERM' for row in signal_checks)
    assert cleanup['productionCleanupSucceeded'] and cleanup['status'] == 'PASS_NATIVE_OWNED_TREE_CLEANUP'
    assert cleanup['cleanupProcessDiagnostics']['phase'] == 'actors-stopped'
    assert cleanup['cleanupProcessDiagnostics']['signalLedgerTruncated'] is False
    assert cleanup['fallback']['method'] == 'private-EOF-only' and cleanup['fallback']['productionStatusUnchanged']
    assert cleanup['fallback']['actors'] == cleanup['finalActors']
    for observation in cleanup['cleanupProcessDiagnostics']['processObservations']:
        assert any(call.get('pid') == observation['pid'] and call['stdoutSha256'] == observation['stdoutSha256']
                   and call['stderrSha256'] == observation['stderrSha256'] for call in calls)
    group_checks = [{**call, 'index': index, 'rawStdoutAvailable': False,
                     'fullListingHashIndependentlyRecomputed': False}
                    for index, call in enumerate(calls) if call['operation'] == 'owned-groups']
    assert len(group_checks) == 2 and group_checks[-1]['matchingActors'] == []
    assert sorted(row['pid'] for row in group_checks[0]['matchingActors']) == sorted(row['pid'] for row in signal_checks)
    targets[platform] = {
        'status': 'PASS_ALL_THREE_ACTUAL_NATIVE_PROCESS_MECHANISMS',
        'originalCompileSha256': sha(raw), 'candidatePureValidators': validators['targets'][platform],
        'helperSha256': probe['helperSha256'], 'helperBinaryArchived': False,
        'helperEvidence': 'Source-bound runtime image-hash equality before and after; no offline helper binary inspection',
        'lifecycleOutput': {**execution, 'status': 'PASS_EXACT_LENGTH_AND_SHA256_RECONSTRUCTION'},
        'directOwnedChild': {'status': probe['directChildStatus'], 'actor': probe['liveIdentity'],
                             'exitEvent': probe['exitEvent'], 'recheckExercised': probe['recheckExercised'],
                             'recheckCount': len(probe['rechecks']), 'firstFailurePreserved': True,
                             'heldPopenReturnCode': 37, 'finalTrueEsrchAbsence': True, 'observationBytes': direct_bytes},
        'registeredDescendant': {'status': descendant['status'], 'parent': descendant['parentIdentity'],
                                 'child': descendant['childIdentity'], 'registeredBeforeExit': True,
                                 'recheckCount': 1, 'firstFailurePreserved': True, 'parentReapAck': descendant['parentReapAck'],
                                 'parentIdentityBeforeAfterUnchanged': True, 'parentChildrenEmptyAfterReap': True,
                                 'finalTrueEsrchAbsence': True, 'journalSha256Reconstructed': descendant['journalSha256BeforeExit'],
                                 'timing': {key: retry[key] for key in ['startedMonotonic', 'originalDeadline', 'deadline', 'completedMonotonic']},
                                 'elapsedSeconds': retry['completedMonotonic'] - retry['startedMonotonic'],
                                 'observationBytes': descendant_bytes},
        'detachedTreeCleanup': {'status': cleanup['status'], 'productionCleanupSucceeded': True,
                                'initialActors': cleanup['initialActors'], 'ownedGroups': cleanup['ownedGroups'],
                                'stableWalkCount': 2, 'journalSha256Reconstructed': cleanup['initialJournalSha256'],
                                'workerExit': cleanup['workerExit'], 'applicationAfterWorkerExit': cleanup['applicationAfterWorkerExit'],
                                'productionMethod': 'Lease.stop_actors(journal, True)',
                                'signals': signal_checks, 'finalActors': cleanup['finalActors'],
                                'processNativeCallCount': len(raw_checks), 'allProcessRawHashesRecomputed': True,
                                'groupObservations': group_checks, 'diagnosticPhase': 'actors-stopped',
                                'productionResultEstablishedBeforeFallback': True, 'fallback': cleanup['fallback']},
        'keychainCreated': False, 'keychainConfigurationChanged': False, 'keychainItemsRead': False,
        'memoryAccessTemplateStatus': report['memoryAccessTemplate']['status'],
    }

review = {
    'schemaVersion': 1, 'kind': 'M6_INDEPENDENT_DUAL_MAC_THREE_PROCESS_MECHANISM_REVIEW',
    'status': 'PASS_BOTH_SDK_ORIGINALS_ALL_THREE_NATIVE_MECHANISMS',
    'sourceCommit': SOURCE, 'runId': RUN, 'runAttempt': '1', 'runObservation': binding['actionsUi'],
    'sourceBindingsChecked': 14, 'workflowGitBlobAlsoChecked': True,
    'reviewerNodeVersion': validators['nodeVersion'],
    'reviewScripts': [{'path': name, 'sha256': sha((BASE / name).read_bytes())} for name in ['review-originals.py', 'validate-candidate.mjs']],
    'targets': targets,
    'limitations': [
        'SDK-only compile, memory ACL and controlled Python-process evidence; no product Keychain, normal K2a, KF02 or K3 business acceptance.',
        'Historical Intel descendant failure and ARM cleanup failure are not diagnosed by these successful probes.',
        'Each owned-groups call retains length, digest and parsed matching actors, but not raw ps stdout; the full listing digest cannot be independently recomputed offline.',
        'Lifecycle stdout reconstruction matches its recorded length and digest. Journal reconstruction matches recorded digests; journal lengths and standalone journal files were not included in the ZIP.',
        'Helper binaries are not archived. The two reports provide source-bound runtime helper image hashes, not offline binary inspection.',
        'The SDK UI summary shows 40s total duration; full compile/probe runtime and per-step duration are not inferred.',
        'Production cleanup success and final absence precede separate EOF fallback in exact candidate source; there is no timestamped signal ledger.',
    ],
    'historicalFailureRootCauseProven': False, 'normalK2aAcceptanceGranted': False,
    'faultAcceptanceGranted': False, 'businessAcceptanceGranted': False,
    'publicationAuthorized': False, 'nativeActionsPerformedByReviewer': False,
}
save('review.json', review)
print(json.dumps({'status': review['status'], 'sourceCommit': SOURCE, 'runId': RUN,
                  'targets': {key: {'directPid': value['directOwnedChild']['actor']['pid'],
                                    'descendantElapsedSeconds': value['registeredDescendant']['elapsedSeconds'],
                                    'cleanupActorPids': [row['pid'] for row in value['detachedTreeCleanup']['initialActors']],
                                    'processRawHashesChecked': value['detachedTreeCleanup']['processNativeCallCount']}
                              for key, value in targets.items()}}, indent=2))
