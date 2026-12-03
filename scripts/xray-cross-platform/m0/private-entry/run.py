"""M0 feasibility only: verified official Xray UDS + exclusive loopback TCP relay.

Uses Python's standard library, synthetic local payloads and owned subprocesses.
This is not the native production host or a lifecycle/guardian acceptance test.
"""
import argparse
import ctypes
import datetime
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

CASES = ('private_uds_and_peer_identity', 'socks_binary_round_trip', 'socks_half_close',
         'foreign_reuseport_listener_first', 'exclusive_relay_first_xray_competitor')


def need(value, reason):
    if not value:
        raise RuntimeError(reason)


def sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def exact(stream, length):
    data = bytearray()
    while len(data) < length:
        chunk = stream.recv(length - len(data))
        need(chunk, 'EARLY_STREAM_EOF')
        data.extend(chunk)
    return bytes(data)


def peer_api():
    if sys.platform == 'linux':
        need(hasattr(socket, 'SO_PEERCRED'), 'LINUX_SO_PEERCRED_UNAVAILABLE')
        return {'method': 'SO_PEERCRED', 'level': socket.SOL_SOCKET,
                'option': socket.SO_PEERCRED, 'structure': 'pid:int32,uid:uint32,gid:uint32', 'bytes': 12}
    need(sys.platform == 'darwin', 'NATIVE_POSIX_REQUIRED')
    sdk = subprocess.check_output(['/usr/bin/xcrun', '--show-sdk-path'], text=True, timeout=10).strip()
    header = Path(sdk) / 'usr/include/sys/un.h'
    content = header.read_text(encoding='utf-8')
    values = {}
    for name in ('SOL_LOCAL', 'LOCAL_PEERPID'):
        match = re.search(r'^\s*#\s*define\s+' + name + r'\s+(0x[0-9a-fA-F]+|[0-9]+)\b', content, re.M)
        need(match is not None, 'DARWIN_SDK_CONSTANT_MISSING_' + name)
        values[name] = int(match.group(1), 0)
    need(values == {'SOL_LOCAL': 0, 'LOCAL_PEERPID': 2}, 'DARWIN_SDK_CONSTANT_CHANGED')
    need(hasattr(ctypes.CDLL(None), 'getpeereid'), 'DARWIN_GETPEEREID_UNAVAILABLE')
    return {'method': 'LOCAL_PEERPID_and_getpeereid', 'level': values['SOL_LOCAL'],
            'option': values['LOCAL_PEERPID'], 'pidBytes': struct.calcsize('=i'),
            'sdkHeader': '<SDK>/usr/include/sys/un.h', 'sdkHeaderSha256': sha(header),
            'sourceReference': 'apple-oss-distributions/xnu bsd/sys/un.h and uipc_usrreq.c'}


def peer_identity(stream, api):
    if sys.platform == 'linux':
        pid, uid, gid = struct.unpack('=iII', stream.getsockopt(api['level'], api['option'], 12))
    else:
        pid = struct.unpack('=i', stream.getsockopt(api['level'], api['option'], 4))[0]
        uid_value, gid_value = ctypes.c_uint32(), ctypes.c_uint32()
        function = ctypes.CDLL(None, use_errno=True).getpeereid
        function.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32)]
        function.restype = ctypes.c_int
        need(function(stream.fileno(), ctypes.byref(uid_value), ctypes.byref(gid_value)) == 0, 'DARWIN_GETPEEREID_FAILED')
        uid, gid = uid_value.value, gid_value.value
    return {'pid': pid, 'uid': uid, 'gid': gid}


def config(listen, port=None):
    inbound = {'listen': listen, 'protocol': 'socks', 'settings': {'auth': 'noauth', 'udp': False},
               'streamSettings': {'network': 'tcp', 'security': 'none'}}
    if port is not None:
        inbound['port'] = port
    return {'log': {'loglevel': 'error'}, 'inbounds': [inbound],
            'outbounds': [{'protocol': 'freedom', 'settings': {}}]}


class Core:
    def __init__(self, executable, configuration, directory):
        self.stderr = tempfile.TemporaryFile()
        self.process = None
        try:
            self.process = subprocess.Popen([str(executable), 'run', '-format=json', '-c', 'stdin:'],
                                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=self.stderr,
                                            cwd=directory, env={}, start_new_session=True, close_fds=True)
            self.process.stdin.write(json.dumps(configuration).encode('utf-8'))
            self.process.stdin.close()
        except BaseException:
            self.close()
            raise

    @property
    def pid(self):
        return self.process.pid

    def diagnostic(self):
        self.stderr.flush()
        self.stderr.seek(0)
        return self.stderr.read(4000).decode('utf-8', 'replace')

    def close(self):
        try:
            if self.process is not None:
                if self.process.stdin and not self.process.stdin.closed:
                    try:
                        self.process.stdin.close()
                    except OSError:
                        pass
                if self.process.poll() is None:
                    self.process.terminate()
                    try:
                        self.process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        os.killpg(self.process.pid, signal.SIGKILL)
                        self.process.wait(timeout=3)
                need(self.process.poll() is not None, 'OWNED_CORE_NOT_REAPED')
        finally:
            self.stderr.close()


class Relay:
    """Threaded feasibility forwarder; production host integration is out of scope."""
    def __init__(self, endpoint, core, api, port=0):
        self.endpoint, self.core, self.api = endpoint, core, api
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.connections, self.workers, self.peers, self.errors = set(), [], [], []
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 0)
            self.listener.bind(('127.0.0.1', port))
            self.listener.listen(16)
            self.port = self.listener.getsockname()[1]
            self.options = {'SO_REUSEADDR': self.listener.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR),
                            'SO_REUSEPORT': self.listener.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT)}
            need(self.options == {'SO_REUSEADDR': 1, 'SO_REUSEPORT': 0}, 'EXCLUSIVE_LISTENER_OPTIONS_MISMATCH')
            self.listener.settimeout(0.2)
            self.acceptor = threading.Thread(target=self.accept, daemon=True)
            self.acceptor.start()
        except BaseException:
            self.listener.close()
            raise

    def private_connection(self):
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.settimeout(3)
            connection.connect(str(self.endpoint))
            identity = peer_identity(connection, self.api)
            need(self.core.process.poll() is None, 'CORE_EXITED_BEFORE_FORWARDING')
            need(identity['pid'] == self.core.pid and identity['uid'] == os.geteuid(), 'PRIVATE_PEER_IDENTITY_MISMATCH')
            with self.lock:
                self.peers.append(identity)
            return connection
        except BaseException:
            connection.close()
            raise

    def accept(self):
        while not self.stop.is_set():
            try:
                client, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                if not self.stop.is_set():
                    self.errors.append('ACCEPT_FAILED')
                return
            if self.stop.is_set():
                client.close()
                return
            client.settimeout(3)
            with self.lock:
                self.connections.add(client)
                worker = threading.Thread(target=self.forward, args=(client,), daemon=True)
                self.workers.append(worker)
            worker.start()

    def copy(self, source, destination):
        try:
            while not self.stop.is_set():
                try:
                    data = source.recv(65536)
                except socket.timeout:
                    continue
                if not data:
                    try:
                        destination.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    return
                destination.sendall(data)
        except OSError:
            # The opposite socket is closed by the owning forward() finally block.
            return

    def forward(self, client):
        private, upload = None, None
        try:
            # Peer checks occur on EVERY UDS connection before any client byte is forwarded.
            private = self.private_connection()
            with self.lock:
                self.connections.add(private)
            upload = threading.Thread(target=self.copy, args=(client, private), daemon=True)
            upload.start()
            self.copy(private, client)
            upload.join(timeout=3)
        except (OSError, RuntimeError) as error:
            with self.lock:
                self.errors.append(type(error).__name__ + ':' + str(error).replace(str(self.endpoint), '<private-socket>')[:120])
        finally:
            for stream in (client, private):
                if stream is not None:
                    try:
                        stream.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    stream.close()
                    with self.lock:
                        self.connections.discard(stream)
            if upload is not None:
                upload.join(timeout=3)
                if upload.is_alive():
                    self.errors.append('UPLOAD_THREAD_NOT_STOPPED')

    def close(self):
        self.stop.set()
        self.listener.close()
        with self.lock:
            streams = list(self.connections)
        for stream in streams:
            try:
                stream.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            stream.close()
            with self.lock:
                self.connections.discard(stream)
        self.acceptor.join(timeout=2)
        with self.lock:
            workers = list(self.workers)
        deadline = time.monotonic() + 5
        for worker in workers:
            worker.join(timeout=max(0, deadline - time.monotonic()))
        need(not self.acceptor.is_alive() and not any(w.is_alive() for w in workers), 'RELAY_THREADS_NOT_STOPPED')
        need(not self.connections, 'RELAY_CONNECTIONS_NOT_CLOSED')


class LocalTarget:
    def __init__(self, half_close=False):
        self.half_close = half_close
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.connection = None
        self.error = None
        self.observed_eof = False
        try:
            self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self.server.bind(('127.0.0.1', 0))
            self.server.listen(1)
            self.server.settimeout(5)
            self.port = self.server.getsockname()[1]
            self.thread = threading.Thread(target=self.serve, daemon=True)
            self.thread.start()
        except BaseException:
            self.server.close()
            raise

    def serve(self):
        try:
            self.connection, _ = self.server.accept()
            self.connection.settimeout(5)
            if self.half_close:
                received = bytearray()
                while True:
                    data = self.connection.recv(65536)
                    if not data:
                        self.observed_eof = True
                        break
                    received.extend(data)
                    need(len(received) < 1024 * 1024, 'TARGET_REQUEST_TOO_LARGE')
                response = b'AFTER_EOF:' + hashlib.sha256(received).digest()
            else:
                size = struct.unpack('!I', exact(self.connection, 4))[0]
                need(size < 1024 * 1024, 'TARGET_REQUEST_TOO_LARGE')
                request = exact(self.connection, size)
                response = b'ECHO:' + request[::-1]
            framed = struct.pack('!I', len(response)) + response
            for start in range(0, len(framed), 4093):
                self.connection.sendall(framed[start:start + 4093])
            self.connection.shutdown(socket.SHUT_WR)
        except (OSError, RuntimeError) as error:
            self.error = type(error).__name__ + ':' + str(error)[:120]
        finally:
            if self.connection:
                self.connection.close()

    def close(self):
        self.server.close()
        if self.connection is not None:
            try:
                self.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self.connection.close()
        self.thread.join(timeout=6)
        need(not self.thread.is_alive(), 'LOCAL_TARGET_THREAD_NOT_STOPPED')


def socks_connect(port, target_port):
    stream = socket.create_connection(('127.0.0.1', port), timeout=5)
    try:
        stream.sendall(b'\x05\x01\x00')
        need(exact(stream, 2) == b'\x05\x00', 'SOCKS_GREETING_FAILED')
        stream.sendall(b'\x05\x01\x00\x01' + socket.inet_aton('127.0.0.1') + struct.pack('!H', target_port))
        version, reply, reserved, address_type = exact(stream, 4)
        need((version, reply, reserved) == (5, 0, 0), 'SOCKS_CONNECT_FAILED')
        lengths = {1: 4, 4: 16}
        address_size = exact(stream, 1)[0] if address_type == 3 else lengths.get(address_type)
        need(address_size is not None, 'SOCKS_ADDRESS_TYPE_INVALID')
        exact(stream, address_size + 2)
        return stream
    except BaseException:
        stream.close()
        raise


def exchange(relay, half_close=False):
    target = LocalTarget(half_close=half_close)
    payload = (bytes(range(256)) + '本机透明转发'.encode('utf-8')) * 256
    try:
        with socks_connect(relay.port, target.port) as client:
            if half_close:
                client.sendall(payload)
                client.shutdown(socket.SHUT_WR)
                expected = b'AFTER_EOF:' + hashlib.sha256(payload).digest()
            else:
                client.sendall(struct.pack('!I', len(payload)) + payload)
                expected = b'ECHO:' + payload[::-1]
            size = struct.unpack('!I', exact(client, 4))[0]
            need(size < 1024 * 1024 and exact(client, size) == expected, 'PAYLOAD_NOT_TRANSPARENT')
            need(client.recv(1) == b'', 'RESPONSE_FIN_NOT_PROPAGATED')
        target.thread.join(timeout=1)
        need(target.error is None, 'LOCAL_TARGET_ERROR')
        if half_close:
            need(target.observed_eof, 'REQUEST_FIN_NOT_PROPAGATED')
        return {'requestBytes': len(payload), 'responseBytes': len(expected), 'requestHalfCloseObserved': target.observed_eof,
                'responseFinObserved': True, 'destination': 'owned loopback-only TCP fixture'}
    finally:
        target.close()


def fd_count():
    for name in ('/proc/self/fd', '/dev/fd'):
        if Path(name).is_dir():
            return len(os.listdir(name))
    return None


def run_iteration(number, core_path, api, report):
    directory = Path(tempfile.mkdtemp(prefix='mzxe-', dir='/tmp'))
    socket_path = directory / 'c.sock'
    core, relay = None, None
    records = []
    cleanup = {'iteration': number, 'ownedCoreReaped': False, 'relayClosed': False, 'privateDirectoryRemoved': False, 'errors': []}
    try:
        need(stat.S_IMODE(directory.stat().st_mode) == 0o700, 'PRIVATE_DIRECTORY_NOT_0700')
        need(len(os.fsencode(socket_path)) < 100, 'UDS_PATH_TOO_LONG')
        core = Core(core_path, config(str(socket_path) + ',0600'), directory)
        deadline = time.monotonic() + 8
        while not socket_path.exists() and time.monotonic() < deadline:
            need(core.process.poll() is None, 'CORE_EXITED_BEFORE_UDS_READY:' + core.diagnostic().replace(str(directory), '<private-dir>'))
            time.sleep(0.025)
        need(socket_path.exists(), 'UDS_READY_TIMEOUT')
        observed = socket_path.lstat()
        need(stat.S_ISSOCK(observed.st_mode) and observed.st_uid == os.geteuid(), 'UDS_NODE_IDENTITY_INVALID')
        need(stat.S_IMODE(observed.st_mode) == 0o600, 'UDS_MODE_NOT_0600')
        relay = Relay(socket_path, core, api)

        def private_check():
            with relay.private_connection() as stream:
                stream.sendall(b'\x05\x01\x00')
                need(exact(stream, 2) == b'\x05\x00', 'DIRECT_UDS_SOCKS_GREETING_FAILED')
            return {'directoryMode': '0o700', 'socketMode': '0o600', 'socketOwnerUid': observed.st_uid,
                    'privatePeerPid': core.pid, 'privatePeerUid': os.geteuid(), 'relayOptions': relay.options}

        def foreign_first():
            foreign = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            accidental = None
            try:
                foreign.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                foreign.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                foreign.bind(('127.0.0.1', 0))
                foreign.listen(1)
                foreign.settimeout(2)
                rejected = False
                code = None
                try:
                    accidental = Relay(socket_path, core, api, port=foreign.getsockname()[1])
                except OSError as error:
                    code = error.errno
                    rejected = code == errno.EADDRINUSE
                need(rejected, 'RELAY_COBOUND_FOREIGN_LISTENER')
                with socket.create_connection(foreign.getsockname(), timeout=2) as client:
                    owned, _ = foreign.accept()
                    with owned:
                        owned.sendall(b'FOREIGN_REMAINS')
                        need(exact(client, 15) == b'FOREIGN_REMAINS', 'FOREIGN_LISTENER_DAMAGED')
                return {'foreignReuseAddress': 1, 'foreignReusePort': 1, 'relayBindRejected': True,
                        'bindErrno': code, 'foreignListenerStillServing': True}
            finally:
                if accidental is not None:
                    accidental.close()
                foreign.close()

        def relay_first():
            competitor = Core(core_path, config('127.0.0.1', relay.port), directory)
            try:
                try:
                    code = competitor.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    raise RuntimeError('COMPETING_DEFAULT_XRAY_DID_NOT_REJECT_PORT')
                need(code != 0, 'COMPETING_DEFAULT_XRAY_EXITED_SUCCESSFULLY')
                diagnostic = competitor.diagnostic()
                need('address already in use' in diagnostic.lower(), 'COMPETITOR_FAILURE_NOT_PORT_CONFLICT')
                health = exchange(relay)
                return {'competitorExitCode': code, 'defaultXraySocketOptionsUnchanged': True,
                        'failureIsAddressInUse': True, 'originalRelayStillServing': True, 'health': health}
            finally:
                competitor.close()

        operations = ((CASES[0], private_check), (CASES[1], lambda: exchange(relay)),
                      (CASES[2], lambda: exchange(relay, half_close=True)),
                      (CASES[3], foreign_first), (CASES[4], relay_first))
        for name, operation in operations:
            started = time.monotonic()
            row = {'iteration': number, 'scenario': name, 'passed': False}
            try:
                row.update(operation())
                row['passed'] = True
            except (OSError, RuntimeError) as error:
                row.update({'errorType': type(error).__name__, 'reason': str(error).replace(str(directory), '<private-dir>')[:500]})
            row['elapsedMs'] = round((time.monotonic() - started) * 1000, 3)
            records.append(row)
    except (OSError, RuntimeError) as error:
        records.append({'iteration': number, 'scenario': 'setup', 'passed': False, 'errorType': type(error).__name__,
                        'reason': str(error).replace(str(directory), '<private-dir>')[:500]})
    finally:
        if relay is not None:
            try:
                relay.close()
                cleanup['relayClosed'] = True
            except (OSError, RuntimeError) as error:
                cleanup['errors'].append('relay:' + type(error).__name__ + ':' + str(error)[:120])
            cleanup['peerChecks'] = list(relay.peers)
            cleanup['allPeerChecksMatchOwnedCore'] = all(p['pid'] == core.pid and p['uid'] == os.geteuid() for p in relay.peers)
            cleanup['relayErrors'] = relay.errors
        if core is not None:
            cleanup['ownedCorePid'] = core.pid
            try:
                core.close()
                cleanup['ownedCoreReaped'] = core.process.poll() is not None
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                cleanup['errors'].append('core:' + type(error).__name__)
        # Each iteration created a fresh directory; remove only its own known UDS/lock.
        try:
            if core is None or cleanup['ownedCoreReaped']:
                for name in ('c.sock', 'c.sock.lock'):
                    owned = directory / name
                    if owned.exists() or owned.is_symlink():
                        owned.unlink()
                directory.rmdir()
        except OSError as error:
            cleanup['errors'].append('private-directory:' + type(error).__name__)
        cleanup['privateDirectoryRemoved'] = not directory.exists()
        report['cases'].extend(records)
        report['cleanups'].append(cleanup)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--expected-sha256', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--iterations', type=int, default=5)
    args = parser.parse_args()
    need(1 <= args.iterations <= 20, 'ITERATIONS_OUTSIDE_BOUNDED_RANGE')
    report = {'schemaVersion': 1, 'status': 'NOT_RUN', 'startedAtUtc': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'platform': sys.platform, 'machine': platform.machine(), 'python': platform.python_version(),
              'scope': 'M0 official Xray private UDS and exclusive Python relay feasibility only',
              'cases': [], 'cleanups': [], 'iterations': args.iterations, 'expectedCases': len(CASES) * args.iterations,
              'scriptSha256': sha(Path(__file__)), 'credentialsUsed': False, 'externalNetworkUsed': False}
    before_fds = fd_count()
    try:
        need(sys.platform in ('linux', 'darwin'), 'NATIVE_POSIX_REQUIRED')
        need(hasattr(socket, 'SO_REUSEPORT'), 'SO_REUSEPORT_QUERY_REQUIRED')
        need(re.fullmatch('[0-9a-f]{64}', args.expected_sha256) is not None, 'INVALID_EXPECTED_DIGEST')
        core = args.core.resolve(strict=True)
        need(sha(core) == args.expected_sha256, 'CORE_INTEGRITY_FAILED')
        report['coreSha256'] = args.expected_sha256
        report['coreVersion'] = subprocess.check_output([str(core), 'version'], text=True, timeout=5, env={}).strip()
        api = peer_api()
        report['peerIdentityApi'] = api
        for iteration in range(1, args.iterations + 1):
            run_iteration(iteration, core, api, report)
        need(sha(core) == args.expected_sha256, 'CORE_BYTES_CHANGED')
        expected = {(i, name) for i in range(1, args.iterations + 1) for name in CASES}
        actual = {(c['iteration'], c['scenario']) for c in report['cases']}
        complete = actual == expected and len(report['cases']) == len(expected)
        clean = len(report['cleanups']) == args.iterations and all(c['ownedCoreReaped'] and c['relayClosed'] and c['privateDirectoryRemoved'] and c.get('allPeerChecksMatchOwnedCore') and not c.get('relayErrors') and not c.get('errors') for c in report['cleanups'])
        after_fds = fd_count()
        fds_observed = isinstance(before_fds, int) and isinstance(after_fds, int)
        no_growth = after_fds <= before_fds if fds_observed else None
        report['fileDescriptors'] = {'before': before_fds, 'after': after_fds, 'noGrowth': no_growth,
                                     'verification': 'NOT_VERIFIED' if not fds_observed else 'VERIFIED_NO_GROWTH' if no_growth else 'GROWTH_DETECTED'}
        report.update({'exactScenarioMatrix': complete, 'cleanupVerified': clean,
                       'passedCases': sum(c['passed'] is True for c in report['cases']),
                       'status': 'PASS_PRIVATE_ENTRY_FEASIBILITY' if complete and clean and fds_observed and no_growth is True and all(c['passed'] for c in report['cases']) else 'FAIL'})
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        report.update({'status': 'NOT_RUN' if sys.platform not in ('linux', 'darwin') else 'FAIL', 'errorType': type(error).__name__, 'reason': str(error)[:500]})
    report['finishedAtUtc'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    report['limitations'] = ['Python relay proves transport feasibility only, not a native production host',
                            'No parent/guardian death, PID-reuse adversary, crash-window, TLS/VLESS, public-node or packaged-product acceptance',
                            'Slow-reader backpressure and forced-small-buffer behavior are not tested',
                            'Wrong-peer PID/UID rejection is implemented but no wrong-peer injection negative case is exercised',
                            'This Python relay has no core-exit watcher: dead-core connections are rejected, but automatic TCP listener closure is not implemented or verified',
                            'Server-first half-close with continued long-running upload is not tested; only the client-first half-close scenario is exercised',
                            'Fresh private directories, child handles, sockets and threads belong exclusively to this probe',
                            'M2 must close the above transport and core-death gaps when integrating the native relay, guardian and gated child lifecycle']
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'platform': sys.platform, 'cases': len(report['cases']),
                      'passedCases': report.get('passedCases'), 'cleanupVerified': report.get('cleanupVerified'),
                      'failedScenarios': [c for c in report['cases'] if not c['passed']]}))
    return 0 if report['status'] == 'PASS_PRIVATE_ENTRY_FEASIBILITY' else 2


if __name__ == '__main__':
    raise SystemExit(main())
