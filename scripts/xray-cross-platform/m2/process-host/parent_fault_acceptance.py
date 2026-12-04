"""Kill only an owned application wrapper at observable native-host phases.

The production host binary is unchanged. A stopped, identity-checked owned core
makes the config/listener-before-exec window deterministic. No global tracing or
process scanning. Unobservable fork instructions are not claimed as coverage.
"""
import argparse
import ctypes
import json
import os
from pathlib import Path
import queue
import signal
import socket
import subprocess
import sys
import threading
import time

from acceptance import NativeHost, ROOT, digest, need


def emit(value):
    print(json.dumps(value), flush=True)


def inspect(host, actor):
    value = subprocess.run([str(host), 'inspect', '--pid', str(actor['pid']), '--start', actor['start']], capture_output=True, text=True, timeout=2)
    need(value.returncode == 0, 'INSPECT_FAILED')
    return json.loads(value.stdout)['status']


def wrapper(args):
    mode = 'check' if args.scenario == 'check_execution' else 'serve'
    owner = NativeHost(args.host, args.core, mode, args.port if mode == 'serve' else None)
    try:
        emit({'event': 'prepared', 'roles': {role: owner.prepared[role] for role in ('host', 'core', 'guardian')},
              'directory': str(owner.directory), 'directoryIdentity': [owner.directory_stat.st_dev, owner.directory_stat.st_ino, owner.directory_stat.st_uid]})
        need(sys.stdin.readline() == 'advance\n', 'CONTROLLER_COMMAND_INVALID')
        if args.scenario == 'prepared_gate':
            pass
        elif args.scenario == 'partial_configuration':
            owner.process.stdin.write(b'{"log":{"loglevel":');owner.process.stdin.flush()
        elif args.scenario in ('listener_before_exec', 'check_execution'):
            actor = owner.prepared['core']
            need(inspect(args.host, actor) == 'same-running', 'CORE_IDENTITY_CHANGED')
            os.kill(actor['pid'], signal.SIGSTOP)
            owner.configure()
            if mode == 'serve':
                deadline = time.monotonic() + 2
                while True:
                    try:
                        with socket.create_connection(('127.0.0.1', args.port), timeout=.05):
                            break
                    except OSError:
                        need(time.monotonic() < deadline, 'LISTENER_WINDOW_UNOBSERVED')
                        time.sleep(.005)
                need(not (owner.directory / 'core.sock').exists(), 'STOPPED_CORE_ALREADY_EXECUTED')
            else:
                # Config was submitted; SIGSTOP keeps the owned child in its
                # pre-exec gate and prevents a fast official -test from finishing.
                time.sleep(.025)
        elif args.scenario == 'ready':
            owner.configure();owner.ready()
        else:
            raise RuntimeError('UNKNOWN_PHASE')
        emit({'event': 'phase', 'scenario': args.scenario, 'port': args.port if mode == 'serve' and args.scenario in ('ready', 'listener_before_exec') else None})
        sys.stdin.readline()  # The controller kills this owned wrapper here.
    finally:
        owner.close()


def run_case(args, scenario):
    with socket.socket() as allocation:
        allocation.bind(('127.0.0.1', 0))
        port = allocation.getsockname()[1]
    command = [sys.executable, str(Path(__file__).resolve()), '--wrapper', '--scenario', scenario,
               '--host', str(args.host.resolve()), '--core', str(args.core.resolve()), '--port', str(port)]
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    messages = queue.Queue()
    def read():
        try:
            for line in child.stdout:
                messages.put(json.loads(line))
        finally:
            messages.put(None)
    reader = threading.Thread(target=read, daemon=True);reader.start()
    prepared = None
    try:
        prepared = messages.get(timeout=5)
        need(prepared and prepared['event'] == 'prepared', 'WRAPPER_PREPARED_MISSING')
        child.stdin.write(b'advance\n');child.stdin.flush()
        phase = messages.get(timeout=5)
        need(phase and phase['event'] == 'phase', 'WRAPPER_PHASE_MISSING')
        started = time.monotonic()
        child.kill();child.wait(timeout=2)
        statuses, port_released, directory_removed = {}, False, False
        while time.monotonic() - started < 5:
            statuses = {role: inspect(args.host, actor) for role, actor in prepared['roles'].items() if actor}
            stopped = all(value in ('same-stopped', 'different', 'missing') for value in statuses.values())
            port_released = phase['port'] is None
            if phase['port']:
                try:
                    with socket.socket() as probe:
                        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                        probe.bind(('127.0.0.1', phase['port']));probe.listen(1)
                        port_released = True
                except OSError:
                    pass
            directory_removed = not Path(prepared['directory']).exists()
            if stopped and port_released and directory_removed:
                break
            time.sleep(.01)
        need(stopped and port_released and directory_removed,
             'FAULT_NOT_RECLAIMED:' + json.dumps({'roles': statuses, 'portReleased': port_released, 'directoryRemoved': directory_removed}))
        return {'passed': True, 'phase': scenario, 'roles': statuses, 'portReleased': port_released,
                'privateDirectoryRemoved': directory_removed, 'faultCleanupMs': round((time.monotonic() - started) * 1000, 3)}
    finally:
        if child.poll() is None:
            child.kill();child.wait(timeout=2)
        if prepared:
            for actor in prepared['roles'].values():
                if actor and inspect(args.host, actor) == 'same-running':
                    os.kill(actor['pid'], signal.SIGKILL)
        reader.join(timeout=2)
        stderr = child.stderr.read(4096)
        child.stdin.close();child.stdout.close();child.stderr.close()
        need(not stderr, 'WRAPPER_DIAGNOSTIC:' + stderr.decode(errors='replace'))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--expected-core-sha256')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--iterations', type=int, default=20)
    parser.add_argument('--wrapper', action='store_true')
    parser.add_argument('--scenario')
    parser.add_argument('--port', type=int)
    args = parser.parse_args()
    if args.wrapper:
        wrapper(args);return 0
    need(1 <= args.iterations <= 20 and args.output, 'RUN_ARGUMENTS_INVALID')
    need(digest(args.core) == args.expected_core_sha256, 'CORE_INTEGRITY')
    if sys.platform == 'linux':
        need(ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0, 'TEST_SUBREAPER_FAILED')
    scenarios = ['prepared_gate', 'partial_configuration', 'listener_before_exec', 'check_execution', 'ready']
    report = {'status': 'RUNNING', 'platform': sys.platform, 'hostSha256': digest(args.host), 'coreSha256': digest(args.core),
              'sourceSha256': digest(ROOT / 'apps/desktop/resources/xray/host-posix/main.c'), 'scriptSha256': digest(Path(__file__)),
              'scope': 'Application SIGKILL at five observable phases; listener/check pre-exec use own SIGSTOP child; exact pre-prepared fork instructions not covered', 'cases': []}
    for scenario in scenarios:
        for iteration in range(1, args.iterations + 1):
            row = {'scenario': scenario, 'iteration': iteration, 'passed': False}
            try:
                row.update(run_case(args, scenario))
            except Exception as error:
                row.update(errorType=type(error).__name__, error=str(error)[:1000])
            report['cases'].append(row)
            while True:
                try:
                    if os.waitpid(-1, os.WNOHANG)[0] == 0:
                        break
                except ChildProcessError:
                    break
        emit({'scenario': scenario, 'cases': args.iterations, 'passed': sum(row['passed'] for row in report['cases'] if row['scenario'] == scenario)})
    report['status'] = 'PASS_OBSERVABLE_PARENT_FAULTS' if all(row['passed'] for row in report['cases']) else 'FAIL'
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    return 0 if report['status'] == 'PASS_OBSERVABLE_PARENT_FAULTS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
