"""Owned UDS child used to prove relay FIN semantics without official-core policy."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import socket
import struct


def exact(stream, size):
    result = bytearray()
    while len(result) < size:
        data = stream.recv(size - len(result))
        if not data:
            raise RuntimeError('EARLY_EOF')
        result.extend(data)
    return bytes(result)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--socket', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True)
    args = parser.parse_args()
    report = {'status': 'FAIL', 'pid': os.getpid(), 'uid': os.geteuid(), 'cases': []}
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        listener.bind(str(args.socket))
        args.socket.chmod(0o600)
        listener.listen(2)
        listener.settimeout(12)
        print(json.dumps({'ready': True, 'pid': os.getpid()}), flush=True)
        for expected_mode in (b'C', b'S'):
            connection, _ = listener.accept()
            with connection:
                connection.settimeout(12)
                mode = exact(connection, 1)
                if mode != expected_mode:
                    raise RuntimeError('UNEXPECTED_SCENARIO_ORDER')
                if mode == b'S':
                    greeting = b'SERVER_FIRST_FIN'
                    connection.sendall(struct.pack('!I', len(greeting)) + greeting)
                    connection.shutdown(socket.SHUT_WR)
                received = bytearray()
                while True:
                    chunk = connection.recv(65536)
                    if not chunk:
                        break
                    received.extend(chunk)
                    if len(received) > 1024 * 1024:
                        raise RuntimeError('FIXTURE_PAYLOAD_BOUND_EXCEEDED')
                digest = hashlib.sha256(received).hexdigest()
                if mode == b'C':
                    response = b'AFTER_FIN:' + bytes.fromhex(digest)
                    connection.sendall(struct.pack('!I', len(response)) + response)
                    connection.shutdown(socket.SHUT_WR)
                report['cases'].append({'mode': mode.decode(), 'requestFinObserved': True,
                                        'receivedBytes': len(received), 'receivedSha256': digest,
                                        'responseFinSent': True})
        report['status'] = 'PASS_CONTROLLED_UDS_CHILD'
    except (OSError, RuntimeError) as error:
        report['errorType'] = type(error).__name__
        report['reason'] = str(error)[:200]
    finally:
        listener.close()
        if args.socket.exists():
            args.socket.unlink()
        args.report.write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    return 0 if report['status'] == 'PASS_CONTROLLED_UDS_CHILD' else 2


if __name__ == '__main__':
    raise SystemExit(main())
