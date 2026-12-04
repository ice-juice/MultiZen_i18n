"""Native input boundaries and deadline tests with the pinned official core."""
import argparse
import ctypes
import fcntl
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import time

from acceptance import NativeHost, ROOT, digest, need, wait_reclaimed


def run_case(name, host, core):
    temporary = None
    if name in ('invalid_core_exec', 'check_invalid_core_exec'):
        temporary = tempfile.TemporaryDirectory(prefix='mzx-invalid-exec-')
        core = Path(temporary.name) / 'invalid-core'
        core.write_bytes(b'not an executable image\n');core.chmod(0o755)
    owner = NativeHost(host, core, 'check' if name.startswith('check_') else 'serve')
    expected = 0
    sent_at = time.monotonic()
    try:
        raw = json.dumps(owner.configuration(), separators=(',', ':')).encode()
        if name in ('invalid_core_exec', 'check_invalid_core_exec'):
            owner.configure();expected = 6
        elif name == 'fragmented_configuration':
            for offset in range(0, len(raw), 3):
                owner.process.stdin.write(raw[offset:offset + 3]);owner.process.stdin.flush()
            owner.process.stdin.write(b'\n');owner.process.stdin.flush()
            owner.ready();owner.process.stdin.close()
        elif name == 'maximum_configuration':
            owner.process.stdin.write(raw + b' ' * (65536 - len(raw)) + b'\n');owner.process.stdin.flush()
            owner.ready();owner.process.stdin.close()
        elif name in ('crlf_rejected', 'nul_rejected', 'invalid_utf8_rejected', 'empty_rejected'):
            bodies = {'crlf_rejected': raw + b'\r\n', 'nul_rejected': raw + b'\0\n',
                      'invalid_utf8_rejected': raw + b'\xed\xa0\x80\n', 'empty_rejected': b'\n'}
            owner.process.stdin.write(bodies[name]);owner.process.stdin.flush()
            expected = 8
        elif name == 'check_second_configuration_same_chunk':
            owner.process.stdin.write(raw + b'\n{}\n');owner.process.stdin.flush()
            expected = 2
        elif name in ('check_execution_timeout', 'check_blocked_configuration_timeout'):
            need(owner.inspect(owner.prepared['core'])['status'] == 'same-running', 'CORE_IDENTITY_CHANGED')
            os.kill(owner.prepared['core']['pid'], signal.SIGSTOP)
            if name == 'check_blocked_configuration_timeout':
                if sys.platform == 'linux':
                    core_links = {os.readlink(path) for path in Path(f'/proc/{owner.prepared["core"]["pid"]}/fd').iterdir()}
                    reduced = 0
                    for path in Path(f'/proc/{owner.process.pid}/fd').iterdir():
                        link = os.readlink(path)
                        if link.startswith('pipe:') and link in core_links:
                            descriptor = os.open(path, os.O_WRONLY | os.O_NONBLOCK)
                            try:
                                fcntl.fcntl(descriptor, fcntl.F_SETPIPE_SZ, 4096)
                                reduced += 1
                            finally:
                                os.close(descriptor)
                    need(reduced >= 1, 'OWNED_CORE_PIPE_NOT_REDUCED')
                owner.process.stdin.write(raw + b' ' * (65536 - len(raw)) + b'\n');owner.process.stdin.flush()
            else:
                owner.configure()
            expected = 12
        elif name == 'host_sigterm':
            owner.configure();owner.ready()
            os.kill(owner.process.pid, signal.SIGTERM);expected = 3
        else:
            raise RuntimeError('UNKNOWN_SCENARIO')
        code = owner.process.wait(timeout=11)
        owner.thread.join(timeout=2)
        elapsed = (time.monotonic() - sent_at) * 1000
        terminals = [message for message in owner.messages if message['type'] == 'terminated']
        need(len(terminals) == 1 and terminals[0]['cleanupConfirmed'], 'TERMINAL_CLEANUP_MISSING')
        need(code == expected and terminals[0]['exitCode'] == expected, 'EXIT_CODE_MISMATCH:' + str(terminals))
        if name in ('check_execution_timeout', 'check_blocked_configuration_timeout'):
            need(terminals[0]['reason'] == 'CHECK_TIMEOUT' and 4900 <= elapsed < 8500, 'CHECK_DEADLINE_WRONG')
            need(not any(message['type'] in ('ready', 'checked') for message in owner.messages), 'TIMED_OUT_CHECK_PUBLISHED_SUCCESS')
        need(wait_reclaimed(owner) and not owner.directory.exists(), 'OWNED_RESOURCE_SURVIVED')
        return {'passed': True, 'exitCode': code, 'terminal': terminals[0], 'durationMs': round(elapsed, 3)}
    finally:
        owner.close()
        if temporary:
            temporary.cleanup()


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
    scenarios = ['fragmented_configuration', 'maximum_configuration', 'crlf_rejected', 'nul_rejected',
                 'invalid_utf8_rejected', 'empty_rejected', 'check_second_configuration_same_chunk',
                 'check_execution_timeout', 'check_blocked_configuration_timeout', 'host_sigterm',
                 'invalid_core_exec', 'check_invalid_core_exec']
    report = {'status': 'RUNNING', 'platform': sys.platform, 'hostSha256': digest(args.host), 'coreSha256': digest(args.core),
              'sourceSha256': digest(ROOT / 'apps/desktop/resources/xray/host-posix/main.c'),
              'scriptSha256': digest(Path(__file__)), 'cases': []}
    for name in scenarios:
        row = {'scenario': name, 'passed': False}
        try:
            row.update(run_case(name, args.host.resolve(), args.core.resolve()))
        except Exception as error:
            row.update(errorType=type(error).__name__, error=str(error)[:1000])
        report['cases'].append(row)
        print(json.dumps(row), flush=True)
        while True:
            try:
                if os.waitpid(-1, os.WNOHANG)[0] == 0:
                    break
            except ChildProcessError:
                break
    report['status'] = 'PASS_NATIVE_PROTOCOL_BOUNDARIES' if all(row['passed'] for row in report['cases']) else 'FAIL'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    return 0 if report['status'] == 'PASS_NATIVE_PROTOCOL_BOUNDARIES' else 1


if __name__ == '__main__':
    raise SystemExit(main())
