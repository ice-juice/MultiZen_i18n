"""Exercise the same relay against an independently owned UDS child, without Xray."""
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time


def run_controlled(probe, api, iterations):
    rows, cleanups = [], []
    fixture_source = Path(__file__).with_name('controlled_uds.py')
    for iteration in range(1, iterations + 1):
        directory = Path(tempfile.mkdtemp(prefix='mzfin-', dir='/tmp'))
        endpoint, result_path = directory / 'f.sock', directory / 'fixture.json'
        process = relay = None
        logs = tempfile.TemporaryFile()
        payload = bytes(range(256)) * 300
        client_rows = []
        cleanup = {'iteration': iteration, 'errors': []}
        try:
            allowed = ['PATH', 'PYTHONHOME', 'LD_LIBRARY_PATH', 'LANG', 'LC_ALL']
            env = {key: os.environ[key] for key in allowed if key in os.environ}
            process = subprocess.Popen([sys.executable, str(fixture_source), '--socket', str(endpoint), '--report', str(result_path)],
                                       stdin=subprocess.DEVNULL, stdout=logs, stderr=subprocess.STDOUT,
                                       env=env, start_new_session=True, close_fds=True)
            owner = type('OwnedFixture', (), {'process': process, 'pid': process.pid})()
            deadline = time.monotonic() + 5
            while not endpoint.exists() and time.monotonic() < deadline:
                probe.need(process.poll() is None, 'CONTROLLED_CHILD_EXITED')
                time.sleep(0.02)
            probe.need(endpoint.exists(), 'CONTROLLED_CHILD_NOT_READY')
            relay = probe.Relay(endpoint, owner, api)
            for mode in ('C', 'S'):
                row = {'iteration': iteration, 'scenario': 'relay_client_first_fin' if mode == 'C' else 'relay_server_first_fin', 'passed': False}
                try:
                    with socket.create_connection(('127.0.0.1', relay.port), timeout=8) as client:
                        client.sendall(mode.encode('ascii'))
                        if mode == 'C':
                            client.sendall(payload)
                            client.shutdown(socket.SHUT_WR)
                            length = struct.unpack('!I', probe.exact(client, 4))[0]
                            expected = b'AFTER_FIN:' + hashlib.sha256(payload).digest()
                            probe.need(length == len(expected) and probe.exact(client, length) == expected, 'CONTROLLED_POST_FIN_RESPONSE_INVALID')
                            probe.need(client.recv(1) == b'', 'CONTROLLED_RESPONSE_FIN_NOT_FORWARDED')
                        else:
                            length = struct.unpack('!I', probe.exact(client, 4))[0]
                            probe.need(probe.exact(client, length) == b'SERVER_FIRST_FIN', 'CONTROLLED_GREETING_INVALID')
                            probe.need(client.recv(1) == b'', 'CONTROLLED_SERVER_FIRST_FIN_NOT_FORWARDED')
                            # This specifically exceeds the old relay's 3-second upload join.
                            time.sleep(3.2)
                            client.sendall(payload)
                            client.shutdown(socket.SHUT_WR)
                        row.update({'clientObservedResponseFin': True, 'requestBytes': len(payload),
                                    'requestSha256': hashlib.sha256(payload).hexdigest(),
                                    'uploadAfterResponseFinDelayMs': 3200 if mode == 'S' else 0, 'passed': True})
                except (OSError, RuntimeError) as error:
                    row.update({'errorType': type(error).__name__, 'reason': str(error)[:200]})
                client_rows.append(row)
            code = process.wait(timeout=5)
            child_report = json.loads(result_path.read_text()) if result_path.exists() else {}
            child_cases = {item['mode']: item for item in child_report.get('cases', [])}
            for row, mode in zip(client_rows, ('C', 'S')):
                observed = child_cases.get(mode, {})
                row['childObservation'] = observed
                row['passed'] = row['passed'] and code == 0 and child_report.get('status') == 'PASS_CONTROLLED_UDS_CHILD' and observed.get('requestFinObserved') is True and observed.get('responseFinSent') is True and observed.get('receivedSha256') == hashlib.sha256(payload).hexdigest() and observed.get('receivedBytes') == len(payload)
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as error:
            client_rows.append({'iteration': iteration, 'scenario': 'fixture_setup_or_completion', 'passed': False, 'reason': str(error)[:200]})
        finally:
            if relay is not None:
                try:
                    relay.close()
                except (OSError, RuntimeError) as error:
                    cleanup['errors'].append('relay:' + type(error).__name__)
                cleanup['peerChecks'] = list(relay.peers)
                cleanup['peerChecksMatchOwnedChild'] = len(relay.peers) == 2 and all(p['pid'] == process.pid and p['uid'] == os.geteuid() for p in relay.peers)
                cleanup['relayErrors'] = relay.errors
            if process is not None:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=2)
                cleanup['ownedChildReaped'] = process.poll() is not None
            else:
                cleanup['ownedChildReaped'] = False
            logs.close()
            for path in (endpoint, result_path):
                if path.exists() or path.is_symlink():
                    path.unlink()
            directory.rmdir()
            cleanup['privateDirectoryRemoved'] = not directory.exists()
            rows.extend(client_rows)
            cleanups.append(cleanup)
    expected = {(i, name) for i in range(1, iterations + 1) for name in ('relay_client_first_fin', 'relay_server_first_fin')}
    matrix = {(r['iteration'], r['scenario']) for r in rows} == expected and len(rows) == len(expected)
    clean = all(c['ownedChildReaped'] and c['privateDirectoryRemoved'] and c.get('peerChecksMatchOwnedChild') and not c['errors'] and not c.get('relayErrors') for c in cleanups)
    return {'status': 'PASS_RELAY_HALF_CLOSE' if matrix and clean and all(r['passed'] for r in rows) else 'FAIL',
            'fixture': 'independent owned UDS child, no official Xray in this subtest',
            'fixtureSourceSha256': probe.sha(fixture_source), 'expectedCases': len(expected), 'exactScenarioMatrix': matrix,
            'cases': rows, 'cleanups': cleanups, 'cleanupVerified': clean}
