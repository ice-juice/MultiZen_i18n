"""Bounded native-relay acceptance against an explicitly non-Xray child fixture.

Each fault targets identities obtained from this invocation. Artifact cleanup is
inode constrained. No product/browser processes, global tools, or network peers.
"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import resource
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

from acceptance import NativeHost, ROOT, digest, local_400, need, wait_reclaimed, reclamation_snapshot


def fnv64(payload):
    value = 14695981039346656037
    for byte in payload:
        value = ((value ^ byte) * 1099511628211) & ((1 << 64) - 1)
    return f'{value:016x}'


def exact(stream, size):
    value = bytearray()
    while len(value) < size:
        block = stream.recv(min(65536, size - len(value)))
        need(block, f'EARLY_EOF:{len(value)}/{size}')
        value.extend(block)
    return bytes(value)


def wait_for(predicate, label, seconds=5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(.01)
    raise RuntimeError(label)


def fixture_records(path):
    if not path.exists():
        return []
    try:
        return [json.loads(line) for line in path.read_text().splitlines()]
    except json.JSONDecodeError:
        return []


def record_matches(path, mode, payload):
    wanted = {'mode': mode, 'bytes': len(payload), 'fnv64': fnv64(payload), 'requestFin': True}
    wait_for(lambda: wanted in fixture_records(path), 'FIXTURE_PAYLOAD_OR_FIN_MISMATCH')
    return wanted


def round_trip(owner, payload, mode=b'C', stream=None, progress=None):
    owned = stream is None
    stream = stream or socket.create_connection(('127.0.0.1', owner.port), timeout=15)
    try:
        if progress is None:
            stream.sendall(mode + payload)
        else:
            progress.update(phase='upload', uploadBytes=0, responseBytes=0)
            frame = mode + payload
            while progress['uploadBytes'] < len(frame):
                sent = stream.send(frame[progress['uploadBytes']:progress['uploadBytes'] + 65536])
                need(sent > 0, 'UPLOAD_ZERO_WRITE')
                progress['uploadBytes'] += sent
                progress['lastProgressAt'] = time.monotonic()
        stream.shutdown(socket.SHUT_WR)
        if progress is not None:
            progress['phase'] = 'response_header'
        size = struct.unpack('!I', exact(stream, 4))[0]
        need(size == len(payload), 'RESPONSE_LENGTH_MISMATCH')
        if progress is None:
            received = exact(stream, size)
        else:
            progress['phase'] = 'download'
            received = bytearray()
            while len(received) < size:
                block = stream.recv(min(65536, size - len(received)))
                need(block, 'RESPONSE_EARLY_EOF')
                received.extend(block)
                progress['responseBytes'] = len(received)
                progress['lastProgressAt'] = time.monotonic()
        need(received == payload and stream.recv(1) == b'', 'RESPONSE_PAYLOAD_OR_FIN_MISMATCH')
        if progress is not None:
            progress['phase'] = 'complete'
        return {'bytes': size, 'sha256': hashlib.sha256(received).hexdigest()}
    finally:
        if owned:
            stream.close()


def rss_kib(pid):
    if sys.platform == 'linux':
        fields = dict(line.split(':', 1) for line in Path(f'/proc/{pid}/status').read_text().splitlines())
        return int(fields['VmRSS'].split()[0])
    value = subprocess.run(['/bin/ps', '-o', 'rss=', '-p', str(pid)], capture_output=True, text=True, timeout=3)
    need(value.returncode == 0 and value.stdout.strip().isdigit(), 'RSS_UNOBSERVABLE')
    return int(value.stdout.strip())


def fd_snapshot(pid):
    if sys.platform == 'linux':
        result = {}
        for path in Path(f'/proc/{pid}/fd').iterdir():
            try:
                result[path.name] = os.readlink(path)
            except FileNotFoundError:
                pass
        return result
    result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), '-Fftn'], capture_output=True, text=True, timeout=3)
    need(result.returncode == 0, 'MAC_FD_INSPECTION_UNAVAILABLE')
    return {'lsof': result.stdout}


def active_closed(stream):
    try:
        return stream.recv(65536) == b''
    except (ConnectionResetError, BrokenPipeError):
        return True
    except (TimeoutError, BlockingIOError):
        return False


def run_case(name, host, fixture):
    owner = None
    streams = []
    foreign = None
    repair = None
    details = {}
    with tempfile.TemporaryDirectory(prefix='mzx-fixture-') as temporary:
        report_path = Path(temporary) / 'report.jsonl'
        try:
            child_limit = 64 if name == 'low_descriptor_limit' else None
            owner = NativeHost(host, fixture, nofile_limit=child_limit)
            prepared_fds = {role: fd_snapshot(actor['pid']) for role, actor in owner.prepared.items()
                            if role in ('host', 'core', 'guardian') and actor}
            config = owner.configuration()
            config['fixtureReport'] = str(report_path)
            canary = 'config-only-' + owner.generation
            config['fixtureCanary'] = canary
            owner.configure(config)
            owner.ready()
            start_rss = rss_kib(owner.process.pid)
            expected_cleanup = True
            if name == 'client_first_fin':
                payload = bytes(range(256)) * 8193
                details['response'] = round_trip(owner, payload)
                details['fixture'] = record_matches(report_path, 'C', payload)
            elif name == 'server_first_fin_delayed_upload':
                stream = socket.create_connection(('127.0.0.1', owner.port), timeout=8)
                streams.append(stream)
                stream.sendall(b'S')
                need(exact(stream, 4) == struct.pack('!I', 10), 'SERVER_GREETING_LENGTH')
                need(exact(stream, 10) == b'SERVER_FIN' and stream.recv(1) == b'', 'SERVER_FIN_NOT_FORWARDED')
                started = time.monotonic()
                # Deliberately exceeds the previously rejected three-second cutoff.
                time.sleep(3.25)
                payload = bytes(range(251)) * 4097
                stream.sendall(payload)
                stream.shutdown(socket.SHUT_WR)
                details['fixture'] = record_matches(report_path, 'S', payload)
                details['postFinUploadDelayMs'] = round((time.monotonic() - started) * 1000, 3)
            elif name == 'slow_reader_backpressure':
                payload = bytes(range(256)) * 16385
                errors, answers = [], []
                stream = socket.create_connection(('127.0.0.1', owner.port), timeout=20)
                streams.append(stream)
                stream.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
                stream.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                progress = {'phase': 'created', 'uploadBytes': 0, 'responseBytes': 0}
                transfer_started = time.monotonic()
                def exchange():
                    try:
                        answers.append(round_trip(owner, payload, b'B', stream, progress))
                    except Exception as error:
                        errors.append(repr(error))
                worker = threading.Thread(target=exchange, daemon=True)
                worker.start()
                peak, probes = start_rss, 0
                deadline = transfer_started + 20
                while worker.is_alive() and time.monotonic() < deadline:
                    peak = max(peak, rss_kib(owner.process.pid))
                    local_400(owner.port)
                    probes += 1
                    worker.join(timeout=.02)
                details['transfer'] = {key: value for key, value in progress.items() if key != 'lastProgressAt'}
                details['transfer'].update(elapsedMs=round((time.monotonic() - transfer_started) * 1000, 3),
                                           sndbuf=stream.getsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF),
                                           tcpNoDelay=stream.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY),
                                           lastProgressMs=round((progress.get('lastProgressAt', transfer_started) - transfer_started) * 1000, 3),
                                           fixtureRecords=fixture_records(report_path), errors=errors)
                if worker.is_alive() or errors or len(answers) != 1:
                    stream.close();worker.join(timeout=1)
                    raise RuntimeError('BACKPRESSURE_TRANSFER_FAILED:' + json.dumps(details['transfer']))
                need(peak < 32 * 1024, 'HOST_MEMORY_UNBOUNDED')
                details.update(response=answers[0], fixture=record_matches(report_path, 'B', payload),
                               rssStartKiB=start_rss, rssPeakKiB=peak, concurrentControlProbes=probes)
            elif name in ('connection_cap_existing_preserved', 'low_descriptor_limit'):
                observed_limit = child_limit or resource.getrlimit(resource.RLIMIT_NOFILE)[0]
                for _ in range(128):
                    stream = socket.create_connection(('127.0.0.1', owner.port), timeout=5)
                    stream.sendall(b'S')
                    try:
                        reply = exact(stream, 14)
                    except (RuntimeError, ConnectionResetError):
                        stream.close()
                        need(observed_limit < 272 and len(streams) >= 8, 'UNEXPECTED_EARLY_CAP')
                        break
                    need(reply == struct.pack('!I', 10) + b'SERVER_FIN' and stream.recv(1) == b'', 'CAP_CONNECTION_NOT_READY')
                    streams.append(stream)
                capacity = len(streams)
                need(capacity <= 128 and (capacity == 128 or observed_limit < 272), 'CAP_WRONG')
                extra = socket.create_connection(('127.0.0.1', owner.port), timeout=2)
                streams.append(extra)
                extra.sendall(b'COVER_CAP')
                need(wait_for(lambda: active_closed(extra), 'OVER_CAP_NOT_REJECTED', 2), 'OVER_CAP_NOT_REJECTED')
                payload = b'ORIGINAL_CONNECTION_SURVIVES' * 29
                streams[0].sendall(payload)
                streams[0].shutdown(socket.SHUT_WR)
                details['fixture'] = record_matches(report_path, 'S', payload)
                details.update(connectionCap=capacity, nofileSoftLimit=observed_limit, existingPreserved=True, rssPeakKiB=rss_kib(owner.process.pid))
                need(details['rssPeakKiB'] < 32 * 1024, 'CAP_MEMORY_UNBOUNDED')
            elif name in ('active_core_sigkill', 'active_host_sigkill', 'active_guardian_sigkill', 'backpressure_stdin_eof'):
                stream = socket.create_connection(('127.0.0.1', owner.port), timeout=.1)
                streams.append(stream)
                stream.sendall(b'Cactive-payload')
                started = time.monotonic()
                if name == 'backpressure_stdin_eof':
                    stream.setblocking(False)
                    sent = 0
                    while sent < 16 * 1024 * 1024:
                        try:
                            sent += stream.send(b'x' * 65536)
                        except BlockingIOError:
                            break
                    details['queuedBytes'] = sent
                    owner.process.stdin.close()
                else:
                    role = name.split('_')[1]
                    need(owner.prepared[role], 'MISSING_TARGET_ROLE')
                    os.kill(owner.prepared[role]['pid'], signal.SIGKILL)
                wait_for(lambda: active_closed(stream), 'ACTIVE_CONNECTION_SURVIVED', max(.01, started + 5 - time.monotonic()))
                details['connectionClosedMs'] = round((time.monotonic() - started) * 1000, 3)
                details['beforeClientClose'] = reclamation_snapshot(owner)
                # EOF/RST proves the host side closed. Release the test client's
                # remaining half before testing reuse of this same TCP port.
                stream.close()
                reclaimed = wait_reclaimed(owner, since=started, deadline=started + 5)
                details['reclamation'] = owner.reclamation
                need(reclaimed, 'ACTOR_OR_ENTRY_SURVIVED:' + json.dumps(details))
                details['faultCleanupMs'] = round((time.monotonic() - started) * 1000, 3)
                need(details['faultCleanupMs'] < 5000, 'FAULT_DEADLINE_EXCEEDED')
            elif name == 'wrong_peer_replaced_socket':
                original = owner.directory / 'core.sock'
                renamed = owner.directory / 'core.sock.owned-original'
                original.rename(renamed)
                foreign = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                foreign.bind(str(original));os.chmod(original, 0o600);foreign.listen(4);foreign.settimeout(3)
                replacement_stat = original.lstat()
                def restore_socket():
                    actual = original.lstat()
                    need((actual.st_dev, actual.st_ino) == (replacement_stat.st_dev, replacement_stat.st_ino), 'TEST_REPLACEMENT_CHANGED')
                    original.unlink()
                    need(renamed.lstat().st_ino == owner.file_snapshots['core.sock'].st_ino, 'TEST_ORIGINAL_CHANGED')
                    renamed.rename(original)
                repair = restore_socket
                stream = socket.create_connection(('127.0.0.1', owner.port), timeout=2)
                streams.append(stream)
                stream.sendall(b'BUSINESS_BYTES_MUST_NOT_REACH_FOREIGN')
                peer, _ = foreign.accept()
                with peer:
                    peer.settimeout(2)
                    need(peer.recv(1024) == b'', 'FOREIGN_RECEIVED_BUSINESS_BYTES')
                details['foreignBusinessBytes'] = 0
                expected_cleanup = False
            elif name == 'replaced_directory_preserved':
                original = owner.directory
                renamed = original.with_name(original.name + '.owned-original')
                need(not renamed.exists(), 'TEST_RENAMED_ALREADY_EXISTS')
                original.rename(renamed)
                original.mkdir(mode=0o700)
                sentinel = original / 'foreign-sentinel'
                sentinel.write_text('preserve')
                replacement_stat = original.lstat()
                def restore_directory():
                    actual = original.lstat()
                    need((actual.st_dev, actual.st_ino) == (replacement_stat.st_dev, replacement_stat.st_ino), 'TEST_REPLACEMENT_CHANGED')
                    need(sentinel.read_text() == 'preserve' and list(original.iterdir()) == [sentinel], 'FOREIGN_DIRECTORY_DAMAGED')
                    sentinel.unlink();original.rmdir()
                    need(renamed.lstat().st_ino == owner.directory_stat.st_ino, 'TEST_ORIGINAL_CHANGED')
                    renamed.rename(original)
                repair = restore_directory
                expected_cleanup = False
            elif name == 'fd_and_credential_boundary':
                live = {role: fd_snapshot(actor['pid']) for role, actor in owner.prepared.items()
                        if role in ('host', 'core', 'guardian') and actor}
                if sys.platform == 'linux':
                    app_pipe = prepared_fds['host']['0']
                    need(app_pipe not in prepared_fds['core'].values(), 'CORE_INHERITED_APP_LIFE_PIPE')
                    host_sockets = {value for value in live['host'].values() if value.startswith('socket:')}
                    need(host_sockets and host_sockets.isdisjoint(live['core'].values()), 'CORE_INHERITED_HOST_LISTENER')
                    need(live['core'].get('1') == '/dev/null' and live['core'].get('2') == '/dev/null', 'CORE_STDIO_NOT_DISCARDED')
                    for role in ('host', 'core', 'guardian'):
                        actor = owner.prepared.get(role)
                        if actor:
                            for entry in ('cmdline', 'environ'):
                                need(canary.encode() not in Path(f'/proc/{actor["pid"]}/{entry}').read_bytes(), 'CONFIG_IN_ARGV_OR_ENV')
                    if owner.prepared['guardian']:
                        need(app_pipe not in live['guardian'].values(), 'GUARDIAN_INHERITED_APP_LIFE_PIPE')
                else:
                    for role in ('core', 'guardian'):
                        need('127.0.0.1:' + str(owner.port) not in live[role]['lsof'], 'CHILD_INHERITED_LISTENER')
                    for role, actor in owner.prepared.items():
                        if role in ('host', 'core', 'guardian') and actor:
                            args = subprocess.run(['/bin/ps', 'eww', '-p', str(actor['pid']), '-o', 'command='], capture_output=True, timeout=3)
                            need(args.returncode == 0 and canary.encode() not in args.stdout, 'CONFIG_IN_ARGV_OR_ENV')
                need(canary not in json.dumps(owner.messages), 'CONFIG_IN_PROTOCOL')
                need(set(path.name for path in owner.directory.iterdir()) <= {'core.sock', 'core.sock.lock'}, 'CONFIG_TEMP_FILE')
                details.update(preparedFds=prepared_fds, readyFds=live, canaryAbsentFromArgvEnvProtocol=True,
                               noConfigurationTempFile=True, preConfigForkOrdering='source-reviewed; not a process-memory scan')
            else:
                raise RuntimeError('UNKNOWN_SCENARIO:' + name)
            if owner.process.poll() is None and not owner.process.stdin.closed:
                owner.process.stdin.close()
            code = owner.process.wait(timeout=6)
            owner.thread.join(timeout=2)
            terminals = [message for message in owner.messages if message['type'] == 'terminated']
            hard_host = name == 'active_host_sigkill'
            if not hard_host:
                need(len(terminals) == 1, 'TERMINAL_MESSAGE_MISSING')
                terminal = terminals[0]
                need(terminal['exitCode'] == code and terminal['cleanupConfirmed'] == expected_cleanup, 'TERMINAL_CLEANUP_WRONG:' + str(terminal))
                if not expected_cleanup:
                    need(code == 11 and terminal['reason'] == 'CLEANUP_FAILED' and not terminal['retryable'], 'REPLACEMENT_NOT_FAIL_CLOSED')
                elif name not in ('active_core_sigkill', 'active_guardian_sigkill'):
                    need(code == 0, 'EXPECTED_SUCCESS')
            need(wait_reclaimed(owner), 'OWNED_ROLES_OR_PORT_SURVIVED')
            if repair:
                repair();repair = None
                details['foreignReplacementPreserved'] = True
            if hard_host or not expected_cleanup:
                owner.cleanup_snapshot()
            need(not owner.directory.exists(), 'TEST_PRIVATE_DIRECTORY_SURVIVED')
            return {'passed': True, 'exitCode': code, 'terminal': terminals[-1] if terminals else None, **details}
        finally:
            for stream in streams:
                stream.close()
            if foreign:
                foreign.close()
            if owner:
                owner.close()
                if repair:
                    repair()
                if owner.directory.exists() and wait_reclaimed(owner):
                    owner.cleanup_snapshot()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--fixture', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if sys.platform == 'linux':
        need(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0, 'TEST_SUBREAPER_FAILED')
    scenarios = ['client_first_fin', 'server_first_fin_delayed_upload', 'slow_reader_backpressure',
                 'connection_cap_existing_preserved', 'low_descriptor_limit', 'active_core_sigkill', 'active_host_sigkill',
                 'backpressure_stdin_eof', 'wrong_peer_replaced_socket', 'replaced_directory_preserved',
                 'fd_and_credential_boundary']
    if sys.platform == 'darwin':
        scenarios.append('active_guardian_sigkill')
    report = {'status': 'RUNNING', 'platform': sys.platform, 'hostSha256': digest(args.host),
              'sourceSha256': digest(ROOT / 'apps/desktop/resources/xray/host-posix/main.c'),
              'fixtureSha256': digest(args.fixture), 'fixtureSourceSha256': digest(Path(__file__).with_name('relay_fixture.c')),
              'scriptSha256': digest(Path(__file__)), 'scope': 'Controlled native relay; this is NOT official Xray end-to-end FIN support', 'cases': []}
    for name in scenarios:
        row = {'scenario': name, 'passed': False}
        started = time.monotonic()
        try:
            row.update(run_case(name, args.host.resolve(), args.fixture.resolve()))
        except Exception as error:
            row.update(errorType=type(error).__name__, error=str(error)[:1000])
        row['durationMs'] = round((time.monotonic() - started) * 1000, 3)
        report['cases'].append(row)
        print(json.dumps({'scenario': name, 'passed': row['passed'], 'error': row.get('error')}), flush=True)
        while True:
            try:
                if os.waitpid(-1, os.WNOHANG)[0] == 0:
                    break
            except ChildProcessError:
                break
    report['status'] = 'PASS_CONTROLLED_RELAY' if all(row['passed'] for row in report['cases']) else 'FAIL'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    return 0 if report['status'] == 'PASS_CONTROLLED_RELAY' else 1


if __name__ == '__main__':
    raise SystemExit(main())
