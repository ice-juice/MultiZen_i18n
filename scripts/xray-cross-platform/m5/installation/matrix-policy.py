"""One frozen-source root worker for the mounted Electron and two Cloak leases."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

BASE = Path(__file__).resolve().parent if '__file__' in globals() else None


def worker_identity(pid):
    directory = Path('/proc') / str(pid)
    raw = (directory / 'stat').read_text()
    fields = raw[raw.rfind(')') + 2:].split()
    if len(fields) < 20 or not fields[19].isdigit(): raise RuntimeError('MATRIX_WORKER_STAT_INVALID')
    return {'pid': pid, 'start': fields[19], 'uid': directory.stat().st_uid}


def worker():
    native = {'__name__': 'matrix_reviewed_policy'}
    exec(compile(_POLICY_SOURCE, '<frozen-policy>', 'exec'), native)
    mounted = {'__name__': 'matrix_reviewed_mounted', '_APPIMAGE_SUPPORT_SOURCE': _SUPPORT_SOURCE,
               '_APPIMAGE_CHECKOUT_ROOT': _ROOT, '_APPIMAGE_SOURCE_COMMIT': _COMMIT}
    exec(compile(_MOUNTED_SOURCE, '<frozen-mounted-policy>', 'exec'), mounted)
    need = native['need']; root = Path(_ROOT)
    need(sys.platform == 'linux' and os.geteuid() == 0 and sys.argv[1:] == ['--matrix-worker'], 'EXPLICIT_MATRIX_ROOT_WORKER_REQUIRED')
    reader = native['JsonLines'](sys.stdin); request = reader.receive(time.monotonic() + 15)
    need(request['sourceCommit'] == _COMMIT and request['root'] == _ROOT and request['maxSeconds'] == 2200, 'MATRIX_WORKER_INPUT_MISMATCH')
    ops = mounted['mounted_ops'](native, request, root, _COMMIT)
    authority = native['RevisionLedger'](root)
    electron = native['PolicyLease'](ops, ops.attach, authority, 'electron')
    leases = {'electron': electron}; cleanups = {}; closed_ops = set(); suites = []; data_paths = set()
    report = {'status': 'FAIL_MOUNTED_MATRIX_POLICY', 'sourceCommit': _COMMIT, 'taskRunId': request['taskRunId'],
              'platformKey': request['target'], 'runId': request['runId'], 'runAttempt': request['runAttempt'],
              'cleanupErrors': [], 'roles': {}, 'observations': [], 'workerIdentity': worker_identity(os.getpid())}
    seq = 0; current = None; released = False
    def emit(value): print(json.dumps(value, ensure_ascii=False, separators=(',', ':')), flush=True)
    def interrupt(_signal, _frame): raise RuntimeError('MATRIX_POLICY_INTERRUPTED')
    signal.signal(signal.SIGTERM, interrupt); signal.signal(signal.SIGINT, interrupt)
    try:
        ops.acquire_lock()
        active = electron.start(); report['roles']['electron'] = active
        emit({'event': 'ready', 'status': 'ACTIVE_MOUNTED_MATRIX_POLICY', 'workerIdentity': report['workerIdentity'], 'electron': active})
        deadline = time.monotonic() + 2200
        while True:
            message = reader.receive(deadline)
            if message.get('op') == 'eof': raise RuntimeError('MATRIX_POLICY_INPUT_CLOSED')
            seq += 1; need(message.get('seq') == seq, 'MATRIX_POLICY_MESSAGE_SEQUENCE')
            operation = message.get('op'); result = None
            if operation == 'begin-suite':
                suite = message['suite']
                need(current is None and len(suites) < 2 and suite == ('product', 'shared')[len(suites)], 'MATRIX_POLICY_SUITE_ORDER')
                child = message['request']
                for key in ('root', 'sourceCommit', 'runId', 'runAttempt', 'target', 'requestingUid'):
                    need(child[key] == request[key], 'MATRIX_CLOAK_RUN_MISMATCH')
                need(child['sourceCache'] == request['sourceCache'] and child['preflightSha256'] == request['preflightSha256']
                     and child['userData'] not in data_paths, 'MATRIX_CLOAK_INPUT_OR_REUSE_MISMATCH')
                receipt = next(row for row in child['files'] if row['path'] == str(Path(child['sourceCache']) / 'engine-cache.json'))
                need(receipt['identity']['sha256'] == request['sourceReceiptSha256'], 'MATRIX_ENGINE_SOURCE_CHANGED')
                copied = native['NativeOps'](child); copied.lock_fd = os.dup(ops.lock_fd)
                lease = native['PolicyLease'](copied, copied.attach, authority, suite); leases[suite] = lease
                result = lease.start(); report['roles'][suite] = result
                current = suite; data_paths.add(child['userData']); suites.append(suite)
            elif operation in ('observe-electron', 'observe-cloak'):
                need(current == message['suite'], 'MATRIX_OBSERVATION_SUITE_MISMATCH')
                role = 'electron' if operation == 'observe-electron' else current
                try: result = leases[role].observe(message['pid'], message['start'])
                except Exception as error:
                    failures = report.setdefault('observationFailures', [])
                    need(len(failures) < 96, 'MATRIX_OBSERVATION_FAILURE_LIMIT')
                    failures.append({'suite': current, 'role': role, 'reasonCode': str(error)})
                    # Keep known leases until the parent closes owned actors
                    # and releases/ends its channel. A failure stays failed.
                    emit({'event': 'reply', 'seq': seq, 'error': str(error)}); continue
                report['observations'].append({'suite': current, 'role': role, **result})
                need(len(report['observations']) <= 96, 'MATRIX_OBSERVATION_LIMIT')
            elif operation == 'end-suite':
                need(current == message['suite'], 'MATRIX_RELEASE_SUITE_MISMATCH')
                result = leases[current].cleanup(); cleanups[current] = result
                leases[current].ops.close(); closed_ops.add(current); current = None
            elif operation == 'finish':
                need(current is None and suites == ['product', 'shared'], 'COMPLETE_MATRIX_POLICY_ROUNDS_REQUIRED')
                released = True; break
            else: raise RuntimeError('MATRIX_POLICY_OPERATION_INVALID')
            emit({'event': 'reply', 'seq': seq, 'result': result})
    except Exception as error: report['reasonCode'] = str(error)
    finally:
        if not released: authority.aborting = True
        for role, lease in reversed(list(leases.items())):
            if role in cleanups: continue
            try: cleanups[role] = lease.cleanup()
            except Exception as error:
                report['cleanupErrors'].append({'role': role, 'reasonCode': str(error), 'unknownStatePreserved': True})
            finally:
                if role not in closed_ops:
                    try: lease.ops.close()
                    except Exception as error: report['cleanupErrors'].append({'role': role, 'reasonCode': str(error)})
        report.update(ledger=authority.report(), cleanup=cleanups, suites=suites)
    if released and not report['cleanupErrors'] and not report.get('observationFailures') and report['ledger']['status'] == 'PASS_POLICY_REVISION_LEDGER':
        report['status'] = 'PASS_MOUNTED_MATRIX_POLICY'
    emit({'event': 'finished', **report})
    return 0 if report['status'] == 'PASS_MOUNTED_MATRIX_POLICY' else 2


class Controller:
    def __init__(self, request, directory):
        root = BASE.parents[3]
        sources = {'_POLICY_SOURCE': root / 'scripts/xray-cross-platform/m5/linux/apparmor-policy.py',
                   '_MOUNTED_SOURCE': BASE / 'mounted-policy.py', '_SUPPORT_SOURCE': BASE / 'support.py'}
        namespace = {'__name__': 'matrix_parent_policy'}
        exec(compile(sources['_POLICY_SOURCE'].read_text(encoding='utf-8'), str(sources['_POLICY_SOURCE']), 'exec'), namespace)
        program = ''.join(name + '=' + repr(path.read_text(encoding='utf-8')) + '\n' for name, path in sources.items())
        program += '_ROOT=' + repr(str(root)) + '\n_COMMIT=' + repr(request['sourceCommit']) + '\n'
        program += Path(__file__).read_text(encoding='utf-8')
        self.finished = None; self.seq = 0; self.child = None; self.worker = None; self.close_errors = []
        self.protocol = (directory / 'matrix-policy.jsonl').open('x', encoding='utf-8')
        self.errors = None
        try:
            self.errors = (directory / 'matrix-policy.stderr.log').open('xb')
            self.child = subprocess.Popen(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-u', '-c', program, '--matrix-worker'],
                                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.errors, start_new_session=True)
        except Exception:
            self.protocol.close()
            if self.errors: self.errors.close()
            raise
        self.reader = namespace['JsonLines'](self.child.stdout)
        self.request = request

    def start(self):
        self.send(self.request)
        value = self.receive(90)
        if value.get('event') != 'ready': raise RuntimeError('MATRIX_POLICY_NOT_READY')
        identity = value['workerIdentity']
        if (type(identity.get('pid')) is not int or identity['pid'] <= 1 or identity.get('uid') != 0
                or worker_identity(identity['pid']) != identity): raise RuntimeError('MATRIX_WORKER_IDENTITY_MISMATCH')
        self.worker = identity
        self.active = value

    def send(self, value):
        self.child.stdin.write((json.dumps(value) + '\n').encode()); self.child.stdin.flush()

    def receive(self, seconds):
        return self.receive_until(time.monotonic() + seconds)

    def receive_until(self, deadline):
        value = self.reader.receive(deadline)
        self.protocol.write(json.dumps(value, ensure_ascii=False) + '\n'); self.protocol.flush()
        if value.get('op') == 'eof': raise RuntimeError('MATRIX_POLICY_EOF_WITHOUT_FINAL_RECEIPT')
        if value.get('event') == 'finished':
            self.finished = value
            if self.worker is not None and value.get('workerIdentity') != self.worker:
                raise RuntimeError('MATRIX_WORKER_FINAL_IDENTITY_MISMATCH')
        return value

    def call(self, operation, seconds=None, **values):
        self.seq += 1; self.send({'op': operation, 'seq': self.seq, **values})
        limit = 90 if operation == 'begin-suite' else 45
        result = self.receive(min(limit, seconds) if seconds is not None else limit)
        if result.get('event') != 'reply' or result.get('seq') != self.seq: raise RuntimeError('MATRIX_POLICY_REPLY_MISMATCH')
        if result.get('error'): raise RuntimeError(result['error'])
        return result['result']

    def close(self, complete=False):
        primary = None
        try:
            if self.finished is None:
                if complete:
                    self.seq += 1; self.send({'op': 'finish', 'seq': self.seq})
                else:
                    try: self.child.stdin.close()
                    except (BrokenPipeError, OSError): pass
                deadline = time.monotonic() + 60
                replies = 0
                while self.finished is None:
                    self.receive_until(deadline); replies += 1
                    if replies > 256: raise RuntimeError('MATRIX_POLICY_CLOSE_REPLY_LIMIT')
        except Exception as error: primary = error
        finally:
            # Every cleanup attempt is independent, and never extends the
            # final-receipt deadline or overwrites its original failure.
            actions = [('input', lambda: self.child.stdin.close() if not self.child.stdin.closed else None),
                       ('worker', lambda: self.child.wait(timeout=10)),
                       ('output', self.child.stdout.close), ('protocol', self.protocol.close), ('stderr', self.errors.close)]
            for name, action in actions:
                try: action()
                except Exception as error:
                    self.close_errors.append({'stage': name, 'reasonCode': str(error)})
                    if primary is None: primary = error
            if self.finished is not None:
                self.finished = {**self.finished, 'workerExitCode': self.child.poll(),
                                 'controllerCleanupErrors': self.close_errors}
        if primary is not None: raise primary
        return self.finished


if __name__ == '__main__': raise SystemExit(worker())
