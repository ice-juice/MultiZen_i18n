"""Official-core HTTP UDS transport: authorities, concurrency, FD reuse, ports."""
import argparse
import ctypes
import hashlib
import json
from pathlib import Path
import socket
import struct
import sys
import threading
import time

from acceptance import NativeHost, ROOT, digest, local_400, need, wait_reclaimed
from relay_acceptance import exact, fd_snapshot, wait_for


def stop(owner):
    owner.close()
    terminal = [item for item in owner.messages if item['type'] == 'terminated']
    need(len(terminal) == 1 and terminal[0]['cleanupConfirmed'] and terminal[0]['exitCode'] == 0, 'NORMAL_STOP_FAILED')
    need(wait_reclaimed(owner) and not owner.directory.exists(), 'RESOURCE_SURVIVED')


def real_exchange(owner, family=socket.AF_INET, hostname=None):
    payload = bytes(range(251)) * 2053
    target = socket.socket(family, socket.SOCK_STREAM)
    target.bind(('::1' if family == socket.AF_INET6 else '127.0.0.1', 0))
    target.listen(1);target.settimeout(5)
    errors = []
    greeting = b'IMMEDIATE_ORIGIN_GREETING\x00\xff'
    def serve():
        try:
            peer, _ = target.accept()
            with peer:
                peer.settimeout(5)
                peer.sendall(greeting)
                size = struct.unpack('!I', exact(peer, 4))[0]
                body = exact(peer, size)
                need(body == payload, 'UPSTREAM_PAYLOAD_MISMATCH')
                response = hashlib.sha256(body).digest() + body[::-1]
                for offset in range(0, len(response), 4093):
                    peer.sendall(response[offset:offset + 4093])
        except Exception as error:
            errors.append(repr(error))
    worker = threading.Thread(target=serve, daemon=True);worker.start()
    authority = (hostname or ('[::1]' if family == socket.AF_INET6 else '127.0.0.1')) + ':' + str(target.getsockname()[1])
    try:
        with socket.create_connection(('127.0.0.1', owner.port), timeout=7) as client:
            header = f'CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n'.encode()
            # Real HTTP header + first binary payload bytes are deliberately one
            # send. Response coalescing remains a kernel choice, not a claim.
            client.sendall(header + struct.pack('!I', len(payload)) + payload)
            response_header = bytearray()
            while not response_header.endswith(b'\r\n\r\n'):
                need(len(response_header) < 8192, 'HEADER_LIMIT')
                response_header.extend(exact(client, 1))
            need(response_header.split(b' ')[1] == b'200', 'CONNECT_REJECTED')
            need(exact(client, len(greeting)) == greeting, 'FIRST_RESPONSE_BYTES_LOST')
            response = exact(client, 32 + len(payload))
            need(response[:32] == hashlib.sha256(payload).digest() and response[32:] == payload[::-1], 'FULL_PAYLOAD_MISMATCH')
        worker.join(timeout=6)
        need(not worker.is_alive() and not errors, 'TARGET_FAILED:' + str(errors))
        return {'authority': authority, 'uploadBytes': len(payload), 'responseBytes': len(response),
                'sha256': hashlib.sha256(payload).hexdigest(), 'headerAndPayloadSingleWrite': True,
                'firstResponseBytesPreserved': True}
    finally:
        target.close();worker.join(timeout=6)


def fd_count(pid):
    snapshot = fd_snapshot(pid)
    return len(snapshot) if sys.platform == 'linux' else sum(line.startswith('f') and line[1:2].isdigit() for line in snapshot['lsof'].splitlines())


def run_case(name, host, core):
    owners, foreign = [], None
    try:
        if name in ('foreign_addr_first', 'foreign_addr_reuseport_first'):
            foreign = socket.socket()
            foreign.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if name == 'foreign_addr_reuseport_first':
                foreign.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            foreign.bind(('127.0.0.1', 0));foreign.listen(1);foreign.settimeout(2)
            owner = NativeHost(host, core, port=foreign.getsockname()[1]);owners.append(owner)
            owner.configure()
            terminal = owner.next('terminated');owner.process.wait(timeout=6)
            need(terminal['reason'] == 'PORT_BIND_CONFLICT' and terminal['cleanupConfirmed'] and not terminal['retryable'], 'FOREIGN_PORT_NOT_EXCLUSIVE')
            with socket.create_connection(foreign.getsockname(), timeout=2) as client:
                peer, _ = foreign.accept()
                with peer:
                    peer.sendall(b'foreign-preserved');need(exact(client, 17) == b'foreign-preserved', 'FOREIGN_LISTENER_DAMAGED')
            need(wait_reclaimed(owner) and not owner.directory.exists(), 'CONFLICT_RESOURCES_SURVIVED')
            return {'passed': True, 'foreignPreserved': True, 'terminal': terminal}
        count = 3 if name == 'concurrent_instances_isolated' else 1
        for _ in range(count):
            owner = NativeHost(host, core);owners.append(owner)
            config = owner.configuration()
            if name == 'domain_authority':
                config['dns'] = {'hosts': {'m2-loopback.test': '127.0.0.1'}}
                config['outbounds'][0]['settings'] = {'domainStrategy': 'UseIPv4'}
            owner.configure(config);owner.ready()
        if name in ('ipv4_authority', 'ipv6_authority', 'domain_authority'):
            result = real_exchange(owners[0], socket.AF_INET6 if name == 'ipv6_authority' else socket.AF_INET,
                                   'm2-loopback.test' if name == 'domain_authority' else None)
        elif name == 'concurrent_instances_isolated':
            need(len({owner.port for owner in owners}) == 3, 'CONCURRENT_PORT_REUSED')
            results, errors = [], []
            def run(owner):
                try:
                    results.append(real_exchange(owner))
                except Exception as error:
                    errors.append(repr(error))
            threads = [threading.Thread(target=run, args=(owner,), daemon=True) for owner in owners]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10)
            need(not errors and all(not thread.is_alive() for thread in threads) and len(results) == 3, 'CONCURRENT_TRAFFIC_FAILED:' + str(errors))
            stop(owners[0])
            local_400(owners[1].port);local_400(owners[2].port)
            result = {'distinctPorts': [owner.port for owner in owners], 'transfers': results, 'otherInstancesPreservedAfterOneStop': True}
        elif name == 'repeated_connections_fd_stable':
            owner = owners[0]
            baseline = fd_count(owner.process.pid)
            counts = []
            for iteration in range(100):
                local_400(owner.port)
                if iteration % 10 == 9:
                    counts.append(fd_count(owner.process.pid))
            wait_for(lambda: fd_count(owner.process.pid) == baseline, 'HOST_FD_LEAK')
            result = {'connections': 100, 'baselineHostFds': baseline, 'sampledHostFds': counts,
                      'finalHostFds': fd_count(owner.process.pid)}
        else:
            raise RuntimeError('UNKNOWN_SCENARIO')
        for owner in owners:
            if owner.process.poll() is None:
                stop(owner)
        return {'passed': True, **result}
    finally:
        for owner in owners:
            owner.close()
        if foreign:
            foreign.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--expected-core-sha256', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    need(digest(args.core) == args.expected_core_sha256, 'CORE_INTEGRITY')
    if sys.platform == 'linux':
        need(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0, 'TEST_SUBREAPER_FAILED')
    scenarios = ['ipv4_authority', 'ipv6_authority', 'domain_authority', 'concurrent_instances_isolated',
                 'repeated_connections_fd_stable', 'foreign_addr_first', 'foreign_addr_reuseport_first']
    report = {'status': 'RUNNING', 'platform': sys.platform, 'hostSha256': digest(args.host), 'coreSha256': digest(args.core),
              'sourceSha256': digest(ROOT / 'apps/desktop/resources/xray/host-posix/main.c'), 'scriptSha256': digest(Path(__file__)), 'cases': []}
    for name in scenarios:
        row = {'scenario': name, 'passed': False}
        try:
            row.update(run_case(name, args.host.resolve(), args.core.resolve()))
        except Exception as error:
            row.update(errorType=type(error).__name__, error=str(error)[:1000])
        report['cases'].append(row)
        print(json.dumps(row), flush=True)
    report['status'] = 'PASS_NATIVE_TOPOLOGY' if all(row['passed'] for row in report['cases']) else 'FAIL'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    return 0 if report['status'] == 'PASS_NATIVE_TOPOLOGY' else 1


if __name__ == '__main__':
    raise SystemExit(main())
