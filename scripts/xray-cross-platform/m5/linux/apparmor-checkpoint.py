"""Future copy-before-launch checkpoint; no M4 integration or automatic M5 activation.

--apply holds a task-owned canonical profile until JSON-line release/EOF. Without
--apply, only the runner context, source and copied-engine proofs are inspected.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, BASE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


POLICY = load('m5_checkpoint_policy', 'apparmor-policy.py')
HELPERS = load('m5_checkpoint_helpers', 'sandbox-helpers.py')
need = POLICY.need


def portable(value):
    if isinstance(value, str): return value.replace(str(ROOT), '<repo>')
    if isinstance(value, list): return [portable(item) for item in value]
    if isinstance(value, dict): return {key: portable(item) for key, item in value.items()}
    return value


def require_source_commit(commit, github_sha):
    need(isinstance(commit, str) and re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', commit)
         and commit == github_sha, 'EXACT_CHECKOUT_COMMIT_REQUIRED')


def request_for(args):
    need(sys.platform == 'linux' and os.geteuid() != 0, 'ORDINARY_NATIVE_LINUX_USER_REQUIRED')
    HELPERS.M0_GUARDS.check_context(os.environ)
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True, timeout=5).strip()
    require_source_commit(commit, os.environ.get('GITHUB_SHA'))
    need(args.target == ('linux-x64' if os.uname().machine == 'x86_64' else 'linux-arm64'), 'NATIVE_LINUX_TARGET_MISMATCH')
    data = args.copied_user_data.absolute()
    attach = POLICY.attach_for_user_data(ROOT.as_posix(), data.as_posix())
    POLICY.verify_installer((ROOT / POLICY.INSTALLER_RELATIVE).read_bytes())
    root, helper, candidate = HELPERS.inspect_candidate(SimpleNamespace(role='copied-chromium', target=args.target,
        engine_cache=args.engine_cache.absolute(), copied_user_data=data, electron_report=None, product_candidate=None, preflight=args.preflight))
    need(root == data, 'EXACT_COPIED_USERDATA_MISMATCH')
    chrome = ROOT / candidate['executable']
    preflight = HELPERS.bound_userns_preflight(args.preflight, args.target)
    need(preflight['strategy'] == 'scoped-apparmor', 'SCOPED_APPARMOR_PREFLIGHT_REQUIRED')
    files = [chrome, args.engine_cache.absolute() / 'engine-cache.json', data / 'engine-cache.json']
    if helper is not None: files.append(helper)
    request = {'schemaVersion': 1, 'root': ROOT.as_posix(), 'userData': data.as_posix(), 'chrome': chrome.as_posix(),
        'sourceCache': args.engine_cache.absolute().as_posix(),
        'helperContract': candidate['proofs']['helperContract'],
        'preflight': str(ROOT / preflight['path']), 'preflightSha256': preflight['sha256'],
        'target': args.target, 'requestingUid': os.geteuid(), 'sourceCommit': commit, 'runId': os.environ['GITHUB_RUN_ID'],
        'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'maxSeconds': args.max_seconds,
        'files': [{'path': path.as_posix(), 'identity': POLICY.file_identity(path)} for path in files]}
    return request, {'attachPath': attach, 'copiedEngine': candidate, 'productionInstallerSha256': POLICY.INSTALLER_SHA256}


def send(child, message):
    child.stdin.write((json.dumps(message) + '\n').encode('utf-8')); child.stdin.flush()


def checkpoint(request, report, publish):
    source = (BASE / 'apparmor-policy.py').read_text(encoding='utf-8')
    report['executedGuardSha256'] = POLICY.sha(source.encode('utf-8'))
    child = None; finished = None
    def interrupted(_signal, _frame): raise RuntimeError('CHECKPOINT_CONTROLLER_INTERRUPTED')
    signal.signal(signal.SIGTERM, interrupted); signal.signal(signal.SIGINT, interrupted)
    with tempfile.TemporaryFile() as errors:
        try:
            # Root runs the exact already-read guard source; there is no shell,
            # package installation, arbitrary command callback or producer script.
            child = subprocess.Popen(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-u', '-c', source, '--privileged-worker'],
                                     cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors, start_new_session=True)
            reader = POLICY.JsonLines(child.stdout)
            send(child, request)
            first = reader.receive(time.monotonic() + 120)
            if first.get('event') == 'finished': finished = first
            need(first.get('event') == 'ready' and first.get('status') == 'ACTIVE_TASK_APPARMOR', 'NATIVE_APPARMOR_CHECKPOINT_NOT_READY')
            report.update(status='ACTIVE_TASK_APPARMOR', active=first)
            publish({'event': 'ready', **first})
            control = POLICY.JsonLines(sys.stdin)
            deadline = time.monotonic() + request['maxSeconds']
            while True:
                message = control.receive(deadline)
                if message.get('op') == 'eof': break
                need(message.get('op') in ('observe', 'release'), 'CHECKPOINT_OPERATION_INVALID')
                send(child, message)
                answer = reader.receive(time.monotonic() + 45)
                if answer.get('event') == 'finished': finished = answer; break
                need(message['op'] == 'observe' and answer.get('event') in ('observed', 'observation-failed'), 'CHECKPOINT_RESPONSE_MISMATCH')
                key = 'observations' if answer['event'] == 'observed' else 'observationFailures'
                report.setdefault(key, []).append(answer)
                publish(answer)
        except Exception as error:
            report['controllerError'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        finally:
            if child is not None:
                # EOF requests finally cleanup, not a blind privileged kill.
                try: child.stdin.close()
                except (BrokenPipeError, OSError): pass
                if finished is None:
                    try:
                        deadline = time.monotonic() + 45
                        while True:
                            answer = reader.receive(deadline)
                            if answer.get('event') == 'finished': finished = answer; break
                            need(answer.get('op') != 'eof', 'WORKER_FINISHED_WITHOUT_CLEANUP_REPORT')
                    except Exception as error:
                        report['workerCleanupError'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
                try: report['workerExitCode'] = child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    report['workerExitUnconfirmed'] = True
                report['workerPid'] = child.pid
            errors.seek(0, os.SEEK_END); size = errors.tell(); errors.seek(max(0, size - 8192))
            report['workerDiagnostic'] = errors.read(8192).decode('utf-8', errors='replace')
    if finished is not None:
        report['worker'] = finished
        report['cleanup'] = finished['cleanup']
    else:
        report['cleanup'] = {'confirmed': False, 'unknownStatePreserved': True}
    report['status'] = 'PASS_TASK_APPARMOR_LIFECYCLE' if finished and finished.get('status') == 'PASS_TASK_APPARMOR_LIFECYCLE' and report.get('workerExitCode') == 0 and 'controllerError' not in report else 'FAIL'
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', choices=['linux-x64', 'linux-arm64'], required=True)
    parser.add_argument('--engine-cache', type=Path, required=True)
    parser.add_argument('--copied-user-data', type=Path, required=True)
    parser.add_argument('--preflight', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--max-seconds', type=int, default=1200)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)
    output = args.output.resolve()
    need(output.is_relative_to(ROOT / 'scripts/xray-cross-platform') and output.suffix == '.json', 'TASK_JSON_EVIDENCE_PATH_REQUIRED')
    report = {'schemaVersion': 1, 'status': 'REFUSED', 'mode': 'apply' if args.apply else 'inspect',
              'globalUsernsPolicyChanged': False, 'productionCodeChanged': False, 'm5RunnerEnabled': False,
              'scope': 'Future per-copy canonical AppArmor checkpoint; no product or AppImage acceptance'}
    def publish(event):
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(portable(report), indent=2) + '\n', encoding='utf-8')
        print(json.dumps(portable(event)), flush=True)
    try:
        need(60 <= args.max_seconds <= 2400, 'BOUNDED_LEASE_REQUIRED')
        request, proof = request_for(args)
        report.update(proof, sourceCommit=request['sourceCommit'], runId=request['runId'], runAttempt=request['runAttempt'])
        if args.apply: checkpoint(request, report, publish)
        else: report['status'] = 'READY_FOR_NATIVE_APPARMOR_CHECKPOINT'
    except Exception as error:
        report['reasonCode'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        if report['status'] == 'ACTIVE_TASK_APPARMOR': report['status'] = 'FAIL'
    report['sourceSha256'] = {path.name: HELPERS.digest(path) for path in [Path(__file__), BASE / 'apparmor-policy.py', BASE / 'sandbox-helpers.py']}
    if report.get('executedGuardSha256') and report['executedGuardSha256'] != report['sourceSha256']['apparmor-policy.py']:
        report.update(status='FAIL', reasonCode='PRIVILEGED_GUARD_SOURCE_CHANGED_DURING_CHECKPOINT')
    report['limitations'] = ['No sysctl change, no production installer replace/remove mode, no --no-sandbox',
        'Only copied Chromium main attachment is observable through this checkpoint; other sandbox evidence is separate',
        'Native Linux lifecycle, renderer/GPU confinement, Electron/Camoufox, AppImage and upgrade acceptance remain separate',
        'Current M4 runner and desktop-session Linux blocks are unchanged; this tool does not enable M5']
    publish({'event': 'finished', **report})
    return 0 if report['status'].startswith(('READY_', 'PASS_')) else 2


if __name__ == '__main__':
    raise SystemExit(main())
