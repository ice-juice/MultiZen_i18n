"""Run the unchanged 22/9 product matrices inside one existing AppImage lease."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import subprocess
import sys
import time
from types import SimpleNamespace
import uuid

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module


S = load('matrix_mount_guards', BASE / 'support.py')
P = load('matrix_native_policy', BASE.parent / 'linux/apparmor-policy.py')
CHECKPOINT = load('matrix_checkpoint_inputs', BASE.parent / 'linux/apparmor-checkpoint.py')
POLICY = load('matrix_policy_controller', BASE / 'matrix-policy.py')
BUDGET = load('matrix_time_envelopes', BASE / 'budgets.py')
need = S.need
SOURCE_FILES = ['scripts/xray-cross-platform/m5/installation/' + name for name in
                ('matrix-controller.py', 'matrix-policy.py', 'matrix-session.mjs', 'budgets.py')]


def validate_ledger(report, task_id):
    need(report['status'] == 'PASS_MOUNTED_MATRIX_POLICY' and report['workerExitCode'] == 0
         and report['controllerCleanupErrors'] == [] and report['cleanupErrors'] == []
         and report['suites'] == ['product', 'shared'], 'COMPLETE_POLICY_COORDINATOR_REQUIRED')
    worker = report['workerIdentity']
    need(type(worker['pid']) is int and worker['pid'] > 1 and worker['uid'] == 0
         and isinstance(worker['start'], str) and re.fullmatch('[1-9][0-9]*', worker['start']), 'SAVED_POLICY_WORKER_REQUIRED')
    ledger = report['ledger']
    need(ledger['status'] == 'PASS_POLICY_REVISION_LEDGER' and ledger['activeRoles'] == [] and ledger['pending'] is None
         and type(ledger['initialRevision']) is int and len(ledger['entries']) == 6, 'COMPLETE_REVISION_LEDGER_REQUIRED')
    previous = '0' * 64; active = {}; revision = ledger['initialRevision']; cloak_paths = []
    for index, (entry, operation) in enumerate(zip(ledger['entries'], P.RevisionLedger.ORDER), 1):
        body = {key: value for key, value in entry.items() if key != 'sha256'}
        need(entry['sha256'] == P.sha(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode())
             and entry['seq'] == index and entry['previousSha256'] == previous and not entry['aborting']
             and (entry['operation'], entry['role']) == operation and entry['beforeRevision'] == revision
             and entry['afterRevision'] == revision + 1, 'REVISION_LEDGER_CHAIN_INVALID')
        need(entry['before'] == active, 'REVISION_LEDGER_BEFORE_STATE_CHANGED')
        after = entry['after']; role = entry['role']
        expected = set(active) | {role} if operation[0] == 'add' else set(active) - {role}
        need(set(after) == expected, 'REVISION_LEDGER_ROLE_TRANSITION_INVALID')
        for name, value in after.items():
            compiled, kernel = value['compiledPolicy'], value['kernelIdentity']; profile = kernel['policy']
            expected_name = S.profile_name(task_id) if name == 'electron' else P.PROFILE
            need(kernel['revision'] == revision + 1 and kernel['loaded'] == [{'name': expected_name, 'mode': 'unconfined'}]
                 and profile['name'] == expected_name and profile['mode'] == 'unconfined'
                 and compiled['status'] == 'PASS_SINGLE_COMPILED_POLICY' and compiled['profileName'] == expected_name
                 and compiled['sourceTextSha256'] == value['fileIdentity']['sha256']
                 and profile['sha256'] == compiled['kernelProfileSha256'], 'REVISION_LEDGER_PROFILE_HASH_INVALID')
            if name in active:
                old = copy.deepcopy(active[name]); old['kernelIdentity']['revision'] = revision + 1
                need(old == value, 'REVISION_LEDGER_OTHER_ACTIVE_PROFILE_CHANGED')
        if operation[0] == 'add':
            need(role not in active and entry['profileName'] == after[role]['compiledPolicy']['profileName']
                 and after[role]['kernelIdentity']['policy']['attach'] in (entry['attachPath'], '<unknown>'), 'REVISION_LEDGER_NEW_ROLE_INVALID')
            if role != 'electron': cloak_paths.append(entry['attachPath'])
        else: need(role in active and report['cleanup'][role]['confirmed'] is True, 'REVISION_LEDGER_RELEASE_MISSING')
        active = after; revision += 1; previous = entry['sha256']
    need(not active and ledger['finalRevision'] == revision and len(set(cloak_paths)) == 2, 'REVISION_LEDGER_FINAL_STATE_INVALID')


def validate_report(report, mounted, identity, candidate_sha, frozen, directory):
    need(report['status'] == 'PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES'
         and all(report[key] == value for key, value in identity.items())
         and report['candidateSha256'] == candidate_sha and report['artifactSha256'] == mounted['artifactSha256']
         and report['taskRunId'] == mounted['taskRunId'] and report['mountIdentity'] == mounted['mountIdentity'], 'MOUNTED_MATRIX_RUN_BINDING_REQUIRED')
    need(report['mountedTwoBrowserAcceptance'] is True and report['ordinaryMatrixPassed'] is True and report['sharedMatrixPassed'] is True
         and report['cleanupConfirmed'] is True and report['policyCleanupConfirmed'] is True and report['cleanupErrors'] == []
         and report['uiRendererSandboxAccepted'] is False, 'COMPLETE_MOUNTED_MATRIX_ACCEPTANCE_REQUIRED')
    need(report['sourceSha256'] == {name: frozen[name] for name in SOURCE_FILES}, 'MOUNTED_MATRIX_SOURCE_CHANGED')
    need(set(report['suites']) == {'product', 'shared'}, 'BOTH_MOUNTED_MATRICES_REQUIRED')
    data_paths = set(); expected_observations = set(); expected_attach = {}
    for name, count, launches in (('product', 22, 2), ('shared', 9, 1)):
        row = report['suites'][name]; path = directory / 'matrices' / name / (name + '.json')
        need(row['status'] == 'PASS' and row['checks'] == count and row['applicationLaunches'] == launches
             and row['cleanup']['confirmed'] is True and row['cleanup']['forced'] is False
             and row['report'] == path.relative_to(directory).as_posix()
             and path.is_file() and not path.is_symlink() and S.digest(path) == row['sha256'], 'MOUNTED_MATRIX_CHILD_REPORT_CHANGED')
        child = MatrixController.portable(S.read(path))
        need(child['result'] == 'PASS' and len(child['checks']) == count and child['cleanupErrors'] == []
             and child['platformKey'] == identity['platformKey'] and child['mountedSession']['taskRunId'] == mounted['taskRunId'], 'MOUNTED_MATRIX_CHILD_SCOPE_CHANGED')
        session = child['mountedSession']
        need(session['suite'] == name and session['mountIdentity'] == mounted['mountIdentity']
             and session['candidateSha256'] == candidate_sha and session['artifactSha256'] == mounted['artifactSha256']
             and all(session[key] == value for key, value in identity.items()), 'MOUNTED_CHILD_SESSION_BINDING_CHANGED')
        session_path = path.parent / 'session.json'
        need(session_path.is_file() and not session_path.is_symlink() and S.digest(session_path) == session['receiptSha256'], 'MOUNTED_SESSION_RECEIPT_CHANGED')
        need(child['linuxSandbox']['strategy'] == report['strategy'], 'MOUNTED_CHILD_STRATEGY_CHANGED')
        electron_attach = '<repo>/' + session['executable']
        need(expected_attach.get('electron', electron_attach) == electron_attach, 'SAME_MOUNTED_ELECTRON_REQUIRED')
        expected_attach['electron'] = electron_attach
        expected_attach[name] = P.attach_for_user_data('/repo', '/repo/' + row['userData']).replace('/repo/', '<repo>/')
        expected_observations.update((name, 'electron', v['pid'], v['start']) for v in child['linuxSandbox']['applications'])
        expected_observations.update((name, name, v['pid'], v['start']) for v in child['linuxSandbox']['mains'] if v['engine'] == 'cloakbrowser')
        data_paths.add(row['userData'])
    need(len(data_paths) == 2, 'MOUNTED_MATRIX_CACHE_REUSE_REFUSED')
    if report['strategy'] == 'scoped-apparmor':
        validate_ledger(report['policy'], report['taskRunId']); need(report['policyMutations'] == 6, 'MOUNTED_POLICY_MUTATION_COUNT')
        policy = report['policy']
        need(all(policy[key] == identity[key] for key in ('platformKey', 'sourceCommit', 'runId', 'runAttempt'))
             and policy['taskRunId'] == report['taskRunId'], 'MOUNTED_POLICY_RUN_BINDING_CHANGED')
        need({(v['suite'], v['role'], v['pid'], v['start']) for v in policy['observations']} == expected_observations
             and all(v['status'] == ('PASS_MOUNTED_ELECTRON_APPARMOR_ATTACHMENT' if v['role'] == 'electron'
                                    else 'PASS_OWNED_CHROMIUM_APPARMOR_ATTACHMENT') for v in policy['observations']), 'EVERY_MOUNTED_POLICY_ATTACHMENT_REQUIRED')
        need(all(entry['attachPath'] == expected_attach[entry['role']] for entry in policy['ledger']['entries']), 'MOUNTED_POLICY_ATTACH_BINDING_CHANGED')
    else:
        need(report['strategy'] == 'native-userns' and report['policyMutations'] == 0
             and report['policy'] == {'status': 'PASS_NATIVE_USERNS_NO_POLICY_MUTATIONS', 'workerStarted': False, 'entries': []}, 'NO_UNNEEDED_POLICY_MUTATIONS_REQUIRED')


class MatrixController:
    def __init__(self, verifier):
        self.v = verifier; self.directory = verifier.output.parent / 'matrices'
        self.directory.mkdir(exist_ok=False)
        self.runner = load('mounted_shared_product_gates', ROOT / 'scripts/xray-cross-platform/m4/run-product-ci.py')
        self.before = self.runner.read(self.runner.OUT / 'environment.json')
        need(self.runner.PRODUCT_PHASE == 'm5' and self.runner.LINUX and self.runner.sources() == self.before['sourceSha256'], 'FROZEN_MATRIX_SOURCE_REQUIRED')
        self.engine_source = Path(verifier.options.engine_cache).resolve(strict=True)
        need(self.engine_source == self.runner.ENGINES and S.digest(self.engine_source / 'engine-cache.json') == verifier.candidate['engineReceiptSha256'], 'SAME_FRESH_ENGINE_CACHE_REQUIRED')
        self.engine_receipt = S.read(self.engine_source / 'engine-cache.json')
        self.preflight_path = Path(os.environ['XRAY_LINUX_PREFLIGHT']).resolve(strict=True)
        self.preflight = S.read(self.preflight_path); self.strategy = self.preflight['engineStrategy']
        need(self.strategy in ('native-userns', 'scoped-apparmor') and self.preflight['platformKey'] == verifier.key
             and self.preflight['sourceCommit'] == verifier.candidate['sourceCommit']
             and self.preflight['runId'] == os.environ['GITHUB_RUN_ID'] and self.preflight['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'], 'SAME_RUN_MATRIX_PREFLIGHT_REQUIRED')
        self.policy = None; self.suites = {}; self.active_suite = None; self.seen_data = set(); self.child = None
        self.report = {'status': 'FAIL_MOUNTED_APPIMAGE_PRODUCT_MATRICES', 'platformKey': verifier.key,
            'sourceCommit': verifier.candidate['sourceCommit'], 'runId': os.environ['GITHUB_RUN_ID'],
            'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'sessionId': os.environ['XRAY_M5_SESSION_ID'],
            'artifactSha256': verifier.image_sha, 'candidateSha256': verifier.candidate_sha,
            'taskRunId': verifier.task_id, 'mountIdentity': verifier.mount, 'strategy': self.strategy,
            'sourceEngineReceiptSha256': verifier.candidate['engineReceiptSha256'], 'cleanupErrors': [], 'suites': {},
            'mountedTwoBrowserAcceptance': False, 'ordinaryMatrixPassed': False, 'sharedMatrixPassed': False,
            'uiRendererSandboxAccepted': False, 'policyMutations': 0}
        self.base_request = verifier.policy_request()
        for name in SOURCE_FILES + ['scripts/xray-cross-platform/m5/linux/engine-checkpoint.mjs',
                'scripts/xray-cross-platform/m5/linux/lifecycle.py', 'scripts/xray-cross-platform/m4/run-product-ci.py',
                'apps/desktop/scripts/test-network-app.mjs']:
            verifier.frozen_sources[name] = S.digest(ROOT / name)

    def persist(self):
        value = self.portable({**self.report, 'suiteDiagnostics': self.suites,
                              'actorReceipts': {name: row['actors'] for name, row in self.suites.items()}})
        self.path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    @staticmethod
    def portable(value):
        if isinstance(value, str): return value.replace(str(ROOT), '<repo>')
        if isinstance(value, list): return [MatrixController.portable(v) for v in value]
        if isinstance(value, dict): return {k: MatrixController.portable(v) for k, v in value.items()}
        return value

    def observe_application(self, pid, start):
        if self.policy:
            observation = self.policy_call('observe-electron', suite=self.active_suite, pid=pid, start=start)
        else:
            observer = P.NativeOps.__new__(P.NativeOps)
            observer.request = self.base_request; observer.chrome = self.v.mounted / self.v.name
            observation = observer.observe_owned_main(pid, start)
        return {**observation, 'status': 'PASS_OWNED_MAIN_LAUNCH', 'engine': 'application',
                'sourceSha256': self.v.frozen_sources['scripts/xray-cross-platform/m5/linux/apparmor-policy.py'],
                'scope': 'Independent saved mounted main identity; AppArmor attachment only when required; no UI renderer sandbox claim'}

    def policy_call(self, operation, **values):
        remaining = self.suite_deadline - time.monotonic()
        need(remaining > 0, 'MOUNTED_MATRIX_PHASE_TIMEOUT')
        return self.policy.call(operation, seconds=remaining, **values)

    def register(self, suite, message, browser=False):
        state = self.suites[suite]; pid, start = message['pid'], message['start']
        need(type(pid) is int and pid > 1 and isinstance(start, str) and re.fullmatch('[1-9][0-9]*', start), 'SAVED_MATRIX_ACTOR_REQUIRED')
        actor = S.process_identity(pid)
        need(actor['start'] == start and actor['uid'] == os.geteuid(), 'MATRIX_ACTOR_IDENTITY_CHANGED')
        if browser:
            engine = message['engine']; need(engine in ('cloakbrowser', 'camoufox'), 'MATRIX_BROWSER_ENGINE_INVALID')
            binary = Path(state['data']) / self.engine_receipt['provenance']['engines'][engine]['binaryRelative']
            kind = engine
        else:
            binary = self.v.mounted / self.v.name; kind = 'application'
            need(actor['parentPid'] == self.child.pid and actor['group'] == actor['session'] == pid, 'OWNED_MATRIX_APPLICATION_GROUP_REQUIRED')
        actual = binary.stat()
        need(Path(actor['executable']).resolve() == binary.resolve() and (actor['device'], actor['inode']) == (actual.st_dev, actual.st_ino), 'MATRIX_ACTOR_EXECUTABLE_CHANGED')
        record = {**actor, 'kind': kind}
        if not any(row['pid'] == pid and row['start'] == start for row in state['actors']): state['actors'].append(record)
        self.persist(); return {'registered': True, 'pid': pid, 'start': start}

    def operation(self, suite, message):
        self.v.verify_mount(); state = self.suites[suite]; op = message['op']
        if op == 'begin-suite':
            need(self.active_suite is None and 'start' not in state and message['engineSource'] == str(self.engine_source), 'MATRIX_SUITE_BEGIN_INVALID')
            data = Path(message['data']); P.attach_for_user_data(str(ROOT), str(data))
            need(str(data) not in self.seen_data, 'MATRIX_CACHE_REUSE_REFUSED')
            args = SimpleNamespace(target=self.v.key, engine_cache=self.engine_source, copied_user_data=data,
                                   preflight=self.preflight_path, max_seconds=1800)
            if self.policy:
                request, _proof = CHECKPOINT.request_for(args)
                active = self.policy_call('begin-suite', suite=suite, request=request)
                need(active['status'] == 'ACTIVE_TASK_APPARMOR', 'COORDINATED_CLOAK_NOT_READY')
            else:
                CHECKPOINT.HELPERS.inspect_candidate(SimpleNamespace(role='copied-chromium', target=self.v.key,
                    engine_cache=self.engine_source, copied_user_data=data, electron_report=None, product_candidate=None, preflight=self.preflight_path))
            self.active_suite = suite; self.seen_data.add(str(data)); state['data'] = str(data)
            state['start'] = {'status': 'PASS_COORDINATED_MATRIX_INPUTS', 'suite': suite, 'strategy': self.strategy,
                'userData': data.relative_to(ROOT).as_posix(), 'sourceReceiptSha256': self.v.candidate['engineReceiptSha256']}
            return state['start']
        need(self.active_suite == suite, 'MATRIX_SUITE_NOT_ACTIVE')
        if op == 'before-launch':
            state['launches'] += 1; need(state['launches'] <= (2 if suite == 'product' else 1), 'MATRIX_APPLICATION_LAUNCH_LIMIT')
            return {'ready': True}
        if op == 'register-app': return self.register(suite, message)
        if op == 'register-browser': return self.register(suite, message, True)
        if op == 'observe-electron':
            need(any(row['kind'] == 'application' and row['pid'] == message['pid'] and row['start'] == message['start'] for row in state['actors']), 'REGISTERED_MATRIX_APPLICATION_REQUIRED')
            return self.observe_application(message['pid'], message['start'])
        if op == 'observe-cloak':
            need(self.policy is not None and any(row['kind'] == 'cloakbrowser' and row['pid'] == message['pid'] and row['start'] == message['start'] for row in state['actors']), 'REGISTERED_MATRIX_CLOAK_REQUIRED')
            return self.policy_call('observe-cloak', suite=suite, pid=message['pid'], start=message['start'])
        if op == 'end-suite':
            need(all(not S.same_process(row) for row in state['actors']), 'MATRIX_ACTOR_STILL_RUNNING')
            if self.policy:
                cleanup = self.policy_call('end-suite', suite=suite); need(cleanup['confirmed'], 'COORDINATED_CLOAK_CLEANUP_FAILED')
            state['cleanup'] = {'confirmed': True, 'suite': suite, 'strategy': self.strategy,
                                'userData': state['start']['userData'], 'ownedActorsStopped': True}
            self.active_suite = None; return state['cleanup']
        raise RuntimeError('MATRIX_CHANNEL_OPERATION_INVALID')

    def cleanup_actors(self, suite, cleanup_deadline):
        state = self.suites[suite]; forced = False
        # Only registered identities are signalled. Detached application groups
        # are used only while their saved session/group leader still matches.
        for actor in reversed(state['actors']):
            need(time.monotonic() < cleanup_deadline, 'MATRIX_ACTOR_CLEANUP_TIMEOUT')
            if not S.same_process(actor): continue
            forced = True
            group = actor['kind'] == 'application' and actor['group'] == actor['session'] == actor['pid']
            for sig in (signal.SIGTERM, signal.SIGKILL):
                if not S.same_process(actor): break
                if group: os.killpg(actor['pid'], sig)
                else: os.kill(actor['pid'], sig)
                deadline = min(time.monotonic() + 4, cleanup_deadline)
                while time.monotonic() < deadline and S.same_process(actor): time.sleep(.05)
        need(all(not S.same_process(row) for row in state['actors']), 'MATRIX_ACTOR_CLEANUP_UNCONFIRMED')
        return {'confirmed': True, 'forced': forced, 'actors': state['actors']}

    def cleanup_suite(self, suite, resources):
        state = self.suites[suite]; deadline = time.monotonic() + BUDGET.MATRIX_CLEANUP_SECONDS
        errors = state.setdefault('cleanupErrors', [])
        def failed(stage, error):
            row = {'stage': stage, 'reasonCode': str(error)}
            errors.append(row); self.report['cleanupErrors'].append({'suite': suite, **row})
        for name, resource in resources:
            try: resource.close()
            except Exception as error: failed(name, error)
        if self.child is not None:
            for name in ('terminate', 'kill'):
                if self.child.poll() is not None: break
                try:
                    getattr(self.child, name)(); self.child.wait(timeout=min(10, max(.01, deadline - time.monotonic())))
                except Exception as error: failed('harness-' + name, error)
            state['harnessExitCode'] = self.child.poll()
            stopped = state['harnessExitCode'] is not None
        else:
            state['harnessExitCode'] = None; stopped = 'harness' not in state
        state['harnessStopped'] = stopped
        if stopped:
            try: state['actorCleanup'] = self.cleanup_actors(suite, deadline)
            except Exception as error: failed('actors', error)
        else:
            # A live harness could create another actor after a scan. Retain
            # the mount and policy failure rather than claiming safe teardown.
            failed('harness', RuntimeError('MATRIX_HARNESS_STOP_UNCONFIRMED'))
        if stopped: self.child = None
        try: self.persist()
        except Exception as error: failed('receipt', error)

    def run_suite(self, suite):
        directory = self.directory / suite; directory.mkdir()
        state = {'actors': [], 'launches': 0}; self.suites[suite] = state
        token = str(uuid.uuid4()); receipt_path = directory / 'session.json'
        receipt = {'schemaVersion': 1, 'suite': suite, 'token': token, 'taskRunId': self.v.task_id,
            'platformKey': self.v.key, 'sourceCommit': self.v.candidate['sourceCommit'], 'runId': os.environ['GITHUB_RUN_ID'],
            'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'sessionId': os.environ['XRAY_M5_SESSION_ID'],
            'controller': S.process_identity(os.getpid()), 'candidateSha256': self.v.candidate_sha,
            'artifactSha256': self.v.image_sha, 'mountIdentity': self.v.mount,
            'executable': (self.v.mounted / self.v.name).relative_to(ROOT).as_posix(),
            'appRun': (self.v.mounted / 'AppRun').relative_to(ROOT).as_posix(), 'appRunSha256': S.digest(self.v.mounted / 'AppRun'),
            'image': self.v.image.relative_to(ROOT).as_posix()}
        receipt_path.write_text(json.dumps(receipt, ensure_ascii=False) + '\n', encoding='utf-8')
        expected_receipt = {**receipt, 'token': '<task channel token>', 'receiptSha256': S.digest(receipt_path),
            'adapterSha256': S.digest(BASE / 'matrix-session.mjs')}
        report_path = directory / (suite + '.json'); parent, child_socket = socket.socketpair()
        env = {**os.environ, 'XRAY_MOUNTED_MATRIX_FD': str(child_socket.fileno())}
        argv = [str(self.v.node), str(ROOT / 'apps/desktop/scripts/test-network-app.mjs'), '--executable', str(self.v.mounted / self.v.name),
                '--output', str(report_path), '--xray', '--engines-directory', str(self.engine_source), '--mounted-session', str(receipt_path)]
        if suite == 'shared': argv.append('--shared-matrix')
        protocol = (directory / 'channel.jsonl').open('x', encoding='utf-8'); seq = 0; channel_open = True; stream = None
        try:
            with (directory / 'stdout.log').open('xb') as stdout, (directory / 'stderr.log').open('xb') as stderr:
                self.child = subprocess.Popen(argv, cwd=ROOT, env=env, stdout=stdout, stderr=stderr,
                    pass_fds=(child_socket.fileno(),), start_new_session=True)
                child_socket.close(); state['harness'] = S.process_identity(self.child.pid); self.persist()
                stream = parent.makefile('rb', buffering=0); reader = P.JsonLines(stream)
                deadline = self.suite_deadline = time.monotonic() + BUDGET.MATRIX_SECONDS
                while self.child.poll() is None and time.monotonic() < deadline:
                    if not channel_open: time.sleep(.05); continue
                    ready, _, _ = select.select([parent], [], [], .1)
                    if not ready: continue
                    message = reader.receive(min(deadline, time.monotonic() + 90))
                    if message.get('op') == 'eof':
                        channel_open = False; need('cleanup' in state, 'MATRIX_CHANNEL_CLOSED_BEFORE_RELEASE'); continue
                    seq += 1; need(seq <= 256 and message.get('seq') == seq and message.get('token') == token, 'MATRIX_CHANNEL_SEQUENCE_OR_TOKEN')
                    protocol.write(json.dumps({**message, 'token': '<task channel token>'}) + '\n'); protocol.flush()
                    try: result = self.operation(suite, message)
                    except Exception as error:
                        try:
                            parent.settimeout(min(5, max(.01, deadline - time.monotonic())))
                            parent.sendall((json.dumps({'seq': seq, 'token': token, 'error': str(error)}) + '\n').encode())
                        except Exception as reply_error: state['replyError'] = str(reply_error)
                        raise
                    parent.settimeout(min(5, max(.01, deadline - time.monotonic())))
                    parent.sendall((json.dumps({'seq': seq, 'token': token, 'result': result}) + '\n').encode())
                need(self.child.poll() is not None and self.child.returncode == 0, 'BOUNDED_MOUNTED_MATRIX_FAILED')
        finally:
            resources = [('child-channel', child_socket), ('parent-channel', parent), ('protocol', protocol)]
            if stream is not None: resources.insert(0, ('channel-stream', stream))
            self.cleanup_suite(suite, resources)
        need(not state['cleanupErrors'] and state.get('actorCleanup', {}).get('confirmed')
             and not state['actorCleanup']['forced'] and state['launches'] == (2 if suite == 'product' else 1), 'NORMAL_MATRIX_CLEANUP_AND_LAUNCHES_REQUIRED')
        result = S.read(report_path)
        self.runner.app_report_gate(result, self.v.candidate, self.before['sourceSha256'], self.engine_receipt,
            shared=suite == 'shared', executable=self.v.mounted / self.v.name, mounted=expected_receipt)
        self.runner.linux_lifecycle_module().LinuxLifecycle(self.runner).validate_matrix(result, self.before, S.digest(self.preflight_path),
            {'start': state['start'], 'cleanup': state['cleanup'], 'strategy': self.strategy})
        self.report['suites'][suite] = {'status': 'PASS', 'checks': 22 if suite == 'product' else 9,
            'report': report_path.relative_to(self.v.output.parent).as_posix(), 'sha256': S.digest(report_path),
            'userData': state['start']['userData'], 'applicationLaunches': state['launches'], 'cleanup': state['actorCleanup']}
        self.report['ordinaryMatrixPassed' if suite == 'product' else 'sharedMatrixPassed'] = True

    def execute(self):
        self.path = self.v.output.parent / 'product-matrices.json'; complete = False
        try:
            self.v.verify_mount()
            if self.strategy == 'scoped-apparmor':
                request = {**self.base_request, 'maxSeconds': BUDGET.MATRIX_EXTENSION_SECONDS, 'sourceCache': str(self.engine_source),
                    'sourceReceiptSha256': self.v.candidate['engineReceiptSha256'], 'preflightSha256': S.digest(self.preflight_path)}
                self.policy = POLICY.Controller(request, self.directory); self.policy.start()
            for suite in ('product', 'shared'): self.run_suite(suite)
            complete = True
        except Exception as error: self.report['error'] = {'type': type(error).__name__, 'message': str(error)}
        finally:
            if self.policy:
                try:
                    self.policy.close(complete=complete)
                except Exception as error: self.report['cleanupErrors'].append(str(error))
                proof = self.policy.finished
                self.report['policy'] = self.portable(proof) if proof is not None else {
                    'status': 'FAIL_NO_POLICY_FINAL_RECEIPT', 'controllerCleanupErrors': self.policy.close_errors}
                self.report['policyCleanupConfirmed'] = False
                try:
                    if proof is not None:
                        self.report['policyCleanupConfirmed'] = bool(proof.get('workerExitCode') is not None
                            and proof.get('controllerCleanupErrors') == [] and proof.get('cleanupErrors') == []
                            and proof.get('workerIdentity') == self.policy.worker and proof['ledger']['activeRoles'] == []
                            and proof['ledger']['pending'] is None and proof['cleanup'] and all(row['confirmed'] for row in proof['cleanup'].values()))
                        self.report['policyMutations'] = len(proof['ledger']['entries'])
                        if complete: validate_ledger(self.report['policy'], self.v.task_id)
                except Exception as error: self.report['cleanupErrors'].append(str(error))
            elif self.strategy == 'native-userns':
                self.report['policy'] = {'status': 'PASS_NATIVE_USERNS_NO_POLICY_MUTATIONS', 'workerStarted': False, 'entries': []}
                self.report['policyCleanupConfirmed'] = True
            else:
                self.report['policy'] = {'status': 'FAIL_POLICY_COORDINATOR_START', 'workerStarted': False}
                self.report['policyCleanupConfirmed'] = False
            try: self.v.verify_mount()
            except Exception as error: self.report['cleanupErrors'].append(str(error))
            self.report['sourceSha256'] = {name: self.before['sourceSha256'][name] for name in SOURCE_FILES}
            if complete and not self.report['cleanupErrors'] and self.report['policyCleanupConfirmed']:
                self.report.update(status='PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES', mountedTwoBrowserAcceptance=True)
            self.report['cleanupConfirmed'] = complete and not self.report['cleanupErrors'] and self.report.get('policyCleanupConfirmed', False)
            self.persist()
        return self.report
