"""Register-before-exec barrier for fixed native operations and fixed Node workers."""
import hashlib
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent


def worker_command(config, operation, extra):
    """No executable/command/argument pass-through from the caller."""
    node = config['nodeExecutable']
    if operation == 'worker-probe' and len(extra) == 2:
        role, sequence = extra
        if sequence not in ('0', '1', '2', '3') or role != ('A', 'B', 'D', 'A')[int(sequence)]:
            raise ValueError('WORKER_PROBE_ORDER_REFUSED')
        output = Path(config['runDirectory']) / ('probe-' + sequence + '-' + role + '.json')
        return [node, str(HERE / 'keychain-fixture-probe.mjs'),
                str(Path(config['runDirectory']) / 'config.json'), role, str(output)]
    if operation == 'worker-roundtrip' and not extra:
        return [node, str(HERE / 'run-macos-roundtrip.mjs'), '--output', config['roundtripOutput']]
    if operation == 'worker-disabled' and not extra:
        return [node, str(HERE.parent / 'disabled-macos/ci.mjs'), 'run']
    raise ValueError('FIXED_WORKER_REFUSED')


def main(argv):
    if len(argv) < 2:
        return 2
    config_path, operation, *extra = argv
    config = json.loads(Path(config_path).read_text())
    if Path(config_path).resolve() != Path(config['runDirectory']) / 'config.json':
        return 2
    helper = Path(config['runDirectory']) / 'mac-keychain-fixture'
    if hashlib.sha256(helper.read_bytes()).hexdigest() != config['helperSha256']:
        return 3
    if operation.startswith('worker-'):
        args = worker_command(config, operation, extra)
    else:
        allowed = {'snapshot', 'identities', 'create', 'audit', 'inspect-item', 'select-default', 'select-search',
                   'restore-default', 'restore-search', 'secure-created', 'delete', 'deny', 'settings'}
        if operation not in allowed or extra:
            return 2
        args = ['/usr/bin/security', 'show-keychain-info', config['keychainPath']] if operation == 'settings' else [
            str(helper), operation, str(Path(config['runDirectory']) / 'config.plist')]
    if os.read(0, 1) != b'1':
        return 4
    if operation.startswith('worker-'):
        # Node receives no control channel; only the fixed launcher consumes it.
        fd = os.open(os.devnull, os.O_RDONLY)
        os.dup2(fd, 0)
        if fd != 0:
            os.close(fd)
    os.execve(args[0], args, os.environ)
    return 127


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
