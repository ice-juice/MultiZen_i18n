"""Native production-host acceptance; controlled real Xray, no user services.

Run with an already built native host and pinned core. This script never builds
or installs tools. Extended relay fixtures are optional separate evidence.
"""
import argparse
import ctypes
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import queue
import resource
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def need(value, message):
    if not value:
        raise RuntimeError(message)


class NativeHost:
    def __init__(self, host, core, mode='serve', port=None, nofile_limit=None):
        self.host = str(host)
        self.generation = str(uuid.uuid4())
        command = [self.host, mode, '--core', str(core), '--parent', str(os.getpid()), '--generation', self.generation]
        if port is not None:
            command += ['--port', str(port)]
        set_test_limit = None if nofile_limit is None else lambda: resource.setrlimit(resource.RLIMIT_NOFILE, (nofile_limit, nofile_limit))
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={}, preexec_fn=set_test_limit)
        self.queue, self.messages = queue.Queue(), []
        self.reader_error = None

        def consume():
            try:
                for raw in self.process.stdout:
                    need(len(raw) <= 4096, 'HOST_PROTOCOL_OUTPUT_LIMIT')
                    value = json.loads(raw)
                    self.messages.append(value)
                    self.queue.put(value)
            except Exception as error:
                self.reader_error = repr(error)
            finally:
                self.queue.put(None)

        self.thread = threading.Thread(target=consume, daemon=True)
        self.thread.start()
        self.file_snapshots = {}
        self.port = None
        try:
            self.prepared = self.next('prepared', 5)
            need(self.prepared['host']['pid'] == self.process.pid, 'HOST_PID_MISMATCH')
            self.directory = Path(self.prepared['udsPath']).parent
            self.directory_stat = self.directory.lstat()
            need(stat.S_IMODE(self.directory_stat.st_mode) == 0o700, 'PRIVATE_DIRECTORY_MODE')
            need(not list(self.directory.iterdir()), 'PREPARED_READ_CONFIG_OR_CREATED_SOCKET')
        except Exception:
            self.close()
            raise

    def next(self, expected=None, timeout=12):
        value = self.queue.get(timeout=timeout)
        need(value is not None, 'HOST_PROTOCOL_EOF:' + str(self.messages[-1:]))
        need(value.get('generation') == self.generation and value.get('protocolVersion') == 2, 'HOST_PROTOCOL_IDENTITY')
        if expected:
            need(value['type'] == expected, 'EXPECTED_' + expected + ':' + str(value))
        return value

    def configuration(self):
        return {'log': {'loglevel': 'none'}, 'inbounds': [{'listen': self.prepared['udsPath'] + ',0600', 'protocol': 'http', 'settings': {'allowTransparent': False}}], 'outbounds': [{'protocol': 'freedom', 'settings': {}}]}

    def configure(self, value=None):
        self.process.stdin.write(json.dumps(value or self.configuration()).encode() + b'\n')
        self.process.stdin.flush()

    def ready(self):
        result = self.next('ready')
        need(result['entryProtocol'] == 'http' and result['listenHost'] == '127.0.0.1' and result['listenerOwnerPid'] == self.process.pid, 'ENDPOINT_OWNER_OR_PROTOCOL')
        need(result['core'] == self.prepared['core'] and result['host'] == self.prepared['host'] and result['guardian'] == self.prepared['guardian'], 'ROLE_IDENTITY_CHANGED')
        self.port = result['port']
        need(0 < self.port <= 65535, 'ACTUAL_PORT_INVALID')
        for name in ('core.sock', 'core.sock.lock'):
            path = self.directory / name
            if path.exists():
                self.file_snapshots[name] = path.lstat()
        need('core.sock' in self.file_snapshots and stat.S_IMODE(self.file_snapshots['core.sock'].st_mode) == 0o600, 'UDS_MODE')
        return result

    def inspect(self, actor):
        result = subprocess.run([self.host, 'inspect', '--pid', str(actor['pid']), '--start', actor['start']], capture_output=True, text=True, timeout=3)
        need(result.returncode == 0, 'INSPECT_FAILED')
        return json.loads(result.stdout)

    def identities_stopped(self):
        return all(self.inspect(actor)['status'] in ('missing', 'different', 'same-stopped') for actor in (self.prepared['host'], self.prepared['core'], self.prepared['guardian']) if actor)

    def cleanup_snapshot(self):
        """The same restricted abnormal-host cleanup authorized for the adapter."""
        if not self.directory.exists():
            return True
        need(self.identities_stopped(), 'REFUSE_CLEANUP_LIVE_ROLE')
        current = self.directory.lstat()
        need((current.st_dev, current.st_ino, current.st_uid) == (self.directory_stat.st_dev, self.directory_stat.st_ino, self.directory_stat.st_uid), 'DIRECTORY_REPLACED')
        for path in self.directory.iterdir():
            expected = self.file_snapshots.get(path.name)
            need(expected is not None, 'UNKNOWN_PRIVATE_ENTRY')
            actual = path.lstat()
            need((actual.st_dev, actual.st_ino, actual.st_uid, actual.st_mode) == (expected.st_dev, expected.st_ino, expected.st_uid, expected.st_mode), 'PRIVATE_ENTRY_REPLACED')
        for name in self.file_snapshots:
            path = self.directory / name
            if path.exists():
                path.unlink()
        self.directory.rmdir()
        return True

    def close(self):
        if self.process.poll() is None:
            if not self.process.stdin.closed:
                self.process.stdin.close()
            try:
                self.process.wait(timeout=6)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=2)
        self.thread.join(timeout=2)
        self.process.stdout.close()
        self.process.stderr.close()
        need(not self.thread.is_alive() and self.reader_error is None, 'PROTOCOL_READER_FAILED')


def reclamation_snapshot(owner):
    # Reap only the Popen child created by this test. Darwin may hide zombie
    # proc_pidinfo while kill(pid, 0) still succeeds; unknown remains a failure.
    host_exit = owner.process.poll()
    roles = {role: owner.inspect(actor)['status'] for role, actor in owner.prepared.items()
             if role in ('host', 'core', 'guardian') and actor}
    result = {'roles': roles, 'rolesStopped': all(status in ('missing', 'different', 'same-stopped') for status in roles.values()),
              'hostExitCode': host_exit, 'portBindable': owner.port is None, 'bindErrno': None, 'connectErrno': None}
    if owner.port:
        try:
            with socket.socket() as stream:
                stream.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                stream.bind(('127.0.0.1', owner.port));stream.listen(1)
                result['portBindable'] = True
        except OSError as error:
            result['bindErrno'] = error.errno
            with socket.socket() as probe:
                probe.settimeout(.05)
                result['connectErrno'] = probe.connect_ex(('127.0.0.1', owner.port))
    return result


def wait_reclaimed(owner, since=None, deadline=None):
    started = time.monotonic() if since is None else since
    deadline = started + 5 if deadline is None else deadline
    evidence = {'rolesStoppedMs': None, 'portBindableMs': None, 'firstBindErrno': None, 'lastBindErrno': None, 'checks': 0}
    while time.monotonic() < deadline:
        state = reclamation_snapshot(owner)
        elapsed = round((time.monotonic() - started) * 1000, 3)
        evidence.update(state);evidence['checks'] += 1;evidence['elapsedMs'] = elapsed
        if state['rolesStopped'] and evidence['rolesStoppedMs'] is None:
            evidence['rolesStoppedMs'] = elapsed
        if state['portBindable'] and evidence['portBindableMs'] is None:
            evidence['portBindableMs'] = elapsed
        if state['bindErrno'] is not None:
            if evidence['firstBindErrno'] is None:
                evidence['firstBindErrno'] = state['bindErrno']
            evidence['lastBindErrno'] = state['bindErrno']
        owner.reclamation = evidence
        if state['rolesStopped'] and state['portBindable'] and time.monotonic() <= deadline:
            return True
        time.sleep(0.01)
    owner.reclamation = evidence
    return False


def local_400(port):
    with socket.create_connection(('127.0.0.1', port), timeout=3) as stream:
        stream.sendall(b'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
        data = bytearray()
        while b'\r\n\r\n' not in data:
            block = stream.recv(1024)
            need(block and len(data) < 8192, 'LOCAL_READY_RESPONSE')
            data.extend(block)
        need(data.startswith(b'HTTP/1.1 400 ') and b'Content-Length: 0' in data, 'LOCAL_400_MISMATCH')


def run_case(name, host, core):
    owner = None
    foreign = None
    result = {}
    try:
        if name == 'fixed_port_conflict':
            foreign = socket.socket()
            foreign.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            foreign.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            foreign.bind(('127.0.0.1', 0)); foreign.listen(1)
        mode = 'check' if name.startswith('check_') else 'serve'
        owner = NativeHost(host, core, mode, foreign.getsockname()[1] if foreign else None)
        if name in ('prepared_host_sigkill', 'prepared_core_sigkill'):
            actor = owner.prepared['host' if 'host' in name else 'core']
            os.kill(actor['pid'], signal.SIGKILL)
        elif name == 'prepared_stdin_eof':
            owner.process.stdin.close()
        elif name == 'oversized_configuration':
            try:
                owner.process.stdin.write(b' ' * 65537 + b'\n');owner.process.stdin.flush()
            except BrokenPipeError:
                pass
        elif name == 'missing_configuration_newline':
            owner.process.stdin.write(b'{"log":');owner.process.stdin.flush()
        else:
            owner.configure({'inbounds': [{'protocol': 'unsupported-protocol-negative-fixture'}]} if name == 'check_invalid' else None)
            if name == 'check_valid':
                owner.next('checked')
            elif name in ('check_invalid', 'fixed_port_conflict'):
                pass
            else:
                ready = owner.ready()
                result['port'] = ready['port']
                local_400(owner.port)
                if name == 'ready_core_sigkill':
                    os.kill(owner.prepared['core']['pid'], signal.SIGKILL)
                elif name == 'ready_host_sigkill':
                    os.kill(owner.process.pid, signal.SIGKILL)
                elif name == 'ready_guardian_sigkill':
                    need(owner.prepared['guardian'], 'MAC_GUARDIAN_MISSING')
                    os.kill(owner.prepared['guardian']['pid'], signal.SIGKILL)
                elif name == 'second_configuration':
                    owner.process.stdin.write(b'{}\n');owner.process.stdin.flush()
                elif name == 'real_http_connect_payload':
                    spec = importlib.util.spec_from_file_location('m0_private', ROOT / 'scripts/xray-cross-platform/m0/private-entry/run.py')
                    module = importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
                    result['exchange'] = module.exchange(owner)
                    owner.process.stdin.close()
                elif name == 'host_excludes_late_reuseport':
                    with socket.socket() as contender:
                        contender.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        contender.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                        try:
                            contender.bind(('127.0.0.1', owner.port));contender.listen(1)
                            raise RuntimeError('REUSEPORT_COMPETITOR_ACCEPTED')
                        except OSError as error:
                            need(error.errno == 98 if sys.platform == 'linux' else error.errno == 48, 'NOT_PORT_CONFLICT')
                    local_400(owner.port);owner.process.stdin.close()
                else:
                    owner.process.stdin.close()
        code = owner.process.wait(timeout=12)
        owner.thread.join(timeout=2)
        terminals = [m for m in owner.messages if m['type'] == 'terminated']
        hard_host = 'host_sigkill' in name
        if not hard_host:
            need(len(terminals) == 1 and terminals[0]['cleanupConfirmed'], 'TERMINAL_CLEANUP_NOT_CONFIRMED:' + str(terminals))
            need(terminals[0]['exitCode'] == code, 'EXIT_CODE_MISMATCH')
            if name == 'fixed_port_conflict':
                need(code == 9 and terminals[0]['reason'] == 'PORT_BIND_CONFLICT' and not terminals[0]['retryable'], 'FIXED_PORT_RETRY_UNSAFE')
            if name in ('check_valid', 'ready_stdin_eof', 'real_http_connect_payload', 'host_excludes_late_reuseport'):
                need(code == 0, 'EXPECTED_SUCCESS')
            else:
                need(code != 0, 'EXPECTED_REJECTION_OR_FAULT')
        need(wait_reclaimed(owner), 'OWNED_ROLES_OR_PORT_SURVIVED')
        if hard_host:
            owner.cleanup_snapshot()
        need(not owner.directory.exists(), 'PRIVATE_DIRECTORY_SURVIVED')
        if foreign:
            foreign.settimeout(2)
            with socket.create_connection(foreign.getsockname(), timeout=2) as client:
                connection, _ = foreign.accept()
                with connection:
                    connection.sendall(b'original');need(client.recv(8) == b'original', 'FOREIGN_LISTENER_DAMAGED')
        result.update({'passed': True, 'exitCode': code, 'terminal': terminals[-1] if terminals else None,
                       'rolesStopped': True, 'privateDirectoryRemoved': True, 'foreignPreserved': True})
        return result
    finally:
        if owner:
            owner.close()
        if foreign:
            foreign.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--expected-core-sha256', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--iterations', type=int, default=1)
    args = parser.parse_args()
    need(1 <= args.iterations <= 20, 'ITERATION_LIMIT')
    need(digest(args.core) == args.expected_core_sha256, 'CORE_INTEGRITY')
    if sys.platform == 'linux':
        need(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0, 'TEST_SUBREAPER_FAILED')
    scenarios = ['check_valid', 'check_invalid', 'prepared_stdin_eof', 'prepared_host_sigkill', 'prepared_core_sigkill',
                 'oversized_configuration', 'missing_configuration_newline', 'fixed_port_conflict',
                 'ready_stdin_eof', 'ready_core_sigkill', 'ready_host_sigkill', 'second_configuration',
                 'real_http_connect_payload', 'host_excludes_late_reuseport']
    if sys.platform == 'darwin':
        scenarios += ['ready_guardian_sigkill']
    source = ROOT / 'apps/desktop/resources/xray/host-posix/main.c'
    report = {'status': 'RUNNING', 'platform': sys.platform, 'hostSha256': digest(args.host), 'sourceSha256': digest(source),
              'coreSha256': digest(args.core), 'scriptSha256': digest(Path(__file__)), 'cases': [],
              'scope': 'Initial real-core host protocol/lifecycle/HTTP checks; extended relay and full parent-fault matrix pending'}
    for iteration in range(1, args.iterations + 1):
        for name in scenarios:
            row = {'scenario': name, 'iteration': iteration, 'passed': False}
            started = time.monotonic()
            try:
                row.update(run_case(name, args.host.resolve(), args.core.resolve()))
            except Exception as error:
                row.update({'errorType': type(error).__name__, 'error': str(error)[:1000]})
            row['durationMs'] = round((time.monotonic() - started) * 1000, 3)
            report['cases'].append(row)
            while True:
                try:
                    if os.waitpid(-1, os.WNOHANG)[0] == 0:
                        break
                except ChildProcessError:
                    break
    report['status'] = 'PASS_INITIAL_NATIVE_HOST' if all(r['passed'] for r in report['cases']) else 'FAIL'
    report['expectedCases'] = len(scenarios) * args.iterations
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'cases': len(report['cases']), 'failed': [r for r in report['cases'] if not r['passed']]}))
    return 0 if report['status'] == 'PASS_INITIAL_NATIVE_HOST' else 1


if __name__ == '__main__':
    raise SystemExit(main())
