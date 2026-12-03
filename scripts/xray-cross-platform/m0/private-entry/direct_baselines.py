"""Observe official HTTP/SOCKS half-close baselines without relabeling failure as support."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

BASELINE_NAMES = ('http_uds_direct_client_first_eof', 'http_tcp_direct_client_first_eof',
                  'socks_tcp_direct_client_first_eof', 'http_uds_via_relay_client_first_eof',
                  'http_uds_policy_2s_client_first_eof')


def owns_tcp_listener(pid, port):
    """Confirm this owned core has the listener; does not claim exclusive ownership."""
    if sys.platform == 'linux':
        inodes = set()
        for descriptor in (Path('/proc') / str(pid) / 'fd').iterdir():
            try:
                value = str(descriptor.readlink())
                if value.startswith('socket:[') and value.endswith(']'):
                    inodes.add(value[8:-1])
            except OSError:
                pass
        table = (Path('/proc') / str(pid) / 'net/tcp').read_text().splitlines()[1:]
        owned = any(len(row) > 9 and row[1].upper() == f'0100007F:{port:04X}'
                    and row[3] == '0A' and row[9] in inodes for row in (line.split() for line in table))
        return {'owned': owned, 'method': 'proc_owned_pid_fd_inode_and_ipv4_listener', 'exclusivePortProven': False}
    result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(pid), '-iTCP:' + str(port), '-sTCP:LISTEN', '-F', 'pn'], capture_output=True, text=True, timeout=2)
    lines = result.stdout.splitlines()
    return {'owned': result.returncode == 0 and 'p' + str(pid) in lines and 'n127.0.0.1:' + str(port) in lines,
            'method': 'lsof_owned_pid_ipv4_listener', 'exclusivePortProven': False}


def observe(probe, core_path, api, name, iteration):
    directory = Path(tempfile.mkdtemp(prefix='mzbase-', dir='/tmp'))
    endpoint = directory / 'core.sock'
    core = relay = None
    row = {'scenario': name, 'iteration': iteration, 'endToEndHalfCloseSupported': False,
           'status': 'FAIL_UNCLASSIFIED', 'cleanupVerified': False}
    try:
        uds = name.startswith('http_uds')
        protocol = 'socks' if name.startswith('socks') else 'http'
        if uds:
            configuration = probe.config(str(endpoint) + ',0600')
        else:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
                reservation.bind(('127.0.0.1', 0))
                port = reservation.getsockname()[1]
            configuration = probe.config('127.0.0.1', port)
        if protocol == 'socks':
            configuration['inbounds'][0].update({'protocol': 'socks', 'settings': {'auth': 'noauth', 'udp': False}})
        if name == BASELINE_NAMES[4]:
            configuration['policy'] = {'levels': {'0': {'connIdle': 30, 'uplinkOnly': 2, 'downlinkOnly': 2}}}
        row.update({'protocol': protocol, 'transport': 'uds' if uds else 'tcp',
                    'configuredDownlinkOnlySeconds': 2 if name == BASELINE_NAMES[4] else 'upstream-default-1'})
        core = probe.Core(core_path, configuration, directory)
        deadline = time.monotonic() + 5
        ownership = None
        while time.monotonic() < deadline:
            probe.need(core.process.poll() is None, 'BASELINE_CORE_EXITED')
            if not uds:
                ownership = owns_tcp_listener(core.pid, port)
            if (uds and endpoint.exists()) or (not uds and ownership['owned']):
                break
            time.sleep(0.02)
        probe.need(endpoint.exists() if uds else ownership and ownership['owned'], 'BASELINE_CORE_NOT_LISTENING')
        if ownership:
            row['tcpListenerOwnership'] = ownership
        if uds:
            relay = probe.Relay(endpoint, core, api)
            target = relay
        else:
            target = type('OwnedDirectTcpEndpoint', (), {'port': port, 'transport_label': 'official_core_direct_tcp'})()
        row['ordinaryPayloadRoundTrip'] = probe.exchange(target, direct_uds=uds and name != BASELINE_NAMES[3], protocol=protocol)
        try:
            result = probe.exchange(target, half_close=True, direct_uds=uds and name != BASELINE_NAMES[3], protocol=protocol)
            row.update({'status': 'SUPPORTED_END_TO_END_HALF_CLOSE', 'endToEndHalfCloseSupported': True, 'observation': result})
        except (OSError, RuntimeError) as error:
            observation = getattr(error, 'observation', {})
            known = (str(error) == 'EARLY_STREAM_EOF' and observation.get('targetReceivedPayloadMatches') is True
                     and observation.get('targetSawEof') is True and observation.get('targetResponseWriteAttempted') is True
                     and observation.get('capturedBeforeClientCleanup') is True
                     and observation.get('proxyNegotiationCompleted') is True and observation.get('requestUploadCompleted') is True
                     and observation.get('failureStage') == 'response_length'
                     and isinstance(observation.get('targetEofDelayMs'), (int, float)))
            row.update({'status': 'KNOWN_UPSTREAM_LIMITATION' if known else 'FAIL_UNCLASSIFIED',
                        'reason': str(error).replace(str(directory), '<baseline-dir>')[:300],
                        'observation': observation})
    except (OSError, RuntimeError) as error:
        row.update({'status': 'FAIL_UNCLASSIFIED', 'reason': str(error).replace(str(directory), '<baseline-dir>')[:300]})
    finally:
        errors = []
        if relay is not None:
            try:
                relay.close()
            except (OSError, RuntimeError) as error:
                errors.append(type(error).__name__)
            errors.extend('relay:' + item for item in relay.errors)
            row['relayPeerChecks'] = list(relay.peers)
        if core is not None:
            row['ownedCorePid'] = core.pid
            try:
                row['diagnostics'] = core.diagnostics()
            except (OSError, RuntimeError) as error:
                errors.append('core-diagnostics:' + type(error).__name__)
            try:
                core.close()
            except Exception as error:
                errors.append(type(error).__name__)
            row['ownedCoreReaped'] = core.process.poll() is not None
        if core is None or core.process.poll() is not None:
            for name in ('core.sock', 'core.sock.lock'):
                path = directory / name
                if path.exists() or path.is_symlink():
                    path.unlink()
            directory.rmdir()
        row['cleanupVerified'] = not errors and not directory.exists()
        row['cleanupErrors'] = errors
    return row


def run_baselines(probe, core_path, api, iterations, include_policy=True):
    selected = BASELINE_NAMES if include_policy else BASELINE_NAMES[:4]
    rows = [observe(probe, core_path, api, name, iteration)
            for iteration in range(1, iterations + 1) for name in selected]
    comparisons = []
    for iteration in range(1, iterations + 1):
        batch = {r['scenario']: r for r in rows if r['iteration'] == iteration}
        default = batch[BASELINE_NAMES[0]].get('observation', {}).get('targetEofDelayMs')
        extended = batch.get(BASELINE_NAMES[4], {}).get('observation', {}).get('targetEofDelayMs')
        item = {'iteration': iteration,
                            'sameOutcomeAcrossOfficialEntriesAndRelay': all(batch[name]['status'] == 'KNOWN_UPSTREAM_LIMITATION' for name in BASELINE_NAMES[:4]),
                            'defaultDelayMs': default}
        if include_policy:
            item.update({'extendedPolicyDelayMs': extended, 'policyOnlyDelaysClose': isinstance(default, (int, float)) and isinstance(extended, (int, float)) and extended >= default + 500
                         and batch[BASELINE_NAMES[4]]['status'] == 'KNOWN_UPSTREAM_LIMITATION'})
        comparisons.append(item)
    verified = (len(rows) == iterations * len(selected) and all(r['status'] == 'KNOWN_UPSTREAM_LIMITATION' and r['cleanupVerified'] for r in rows)
                and all(c['sameOutcomeAcrossOfficialEntriesAndRelay'] and (not include_policy or c['policyOnlyDelaysClose']) for c in comparisons))
    return {'status': 'KNOWN_UPSTREAM_LIMITATION_CONFIRMED' if verified else 'FAIL_UNCLASSIFIED',
            'endToEndHalfCloseSupported': False, 'expectedObservations': iterations * len(selected),
            'observations': rows, 'comparisons': comparisons,
            'interpretation': 'Official freedom does not forward request EOF as target TCP CloseWrite; the timeout closes the connection instead. This is a measured baseline limitation, not support.'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--expected-sha256', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--iterations', type=int, default=5)
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location('private_entry_probe', Path(__file__).with_name('run.py'))
    probe = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(probe)
    probe.need(probe.sha(args.core) == args.expected_sha256, 'CORE_INTEGRITY_FAILED')
    source_hash = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    probe_hash = probe.sha(Path(__file__).with_name('run.py'))
    report = run_baselines(probe, args.core.resolve(), probe.peer_api(), args.iterations)
    report.update({'coreSha256': args.expected_sha256, 'sourceSha256': source_hash, 'probeSourceSha256': probe_hash,
                   'sourcesUnchangedDuringRun': source_hash == hashlib.sha256(Path(__file__).read_bytes()).hexdigest() and probe_hash == probe.sha(Path(__file__).with_name('run.py'))})
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'status': report['status'], 'observations': len(report['observations']), 'comparisons': report['comparisons']}))
    raise SystemExit(0 if report['status'] == 'KNOWN_UPSTREAM_LIMITATION_CONFIRMED' else 2)
