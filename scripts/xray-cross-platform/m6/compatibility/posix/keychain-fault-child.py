"""KF02 only: blocked Python -> exact fixed Node worker. No general arguments."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent


def command(config, argv):
    spec = importlib.util.spec_from_file_location('fault_checkpoint', HERE / 'keychain-fault-checkpoint.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    fault = module.validate(config, HERE)
    if not fault or fault['caseId'] != 'KF02-worker-native-ready' or argv != ['worker-probe', 'A', '0']:
        raise RuntimeError('FIXED_FAULT_WORKER_REQUIRED')
    node = config['nodeExecutable']
    if hashlib.sha256(Path(node).read_bytes()).hexdigest() != fault['nodeSha256']:
        raise RuntimeError('FAULT_NODE_BYTES_CHANGED')
    return [node, str(HERE / 'keychain-fault-worker.mjs'), str(Path(config['runDirectory']) / 'config.json')]


def main(argv):
    if len(argv) != 4:
        return 2
    config_path = Path(argv[0])
    config = json.loads(config_path.read_text())
    if config_path.resolve() != Path(config['runDirectory']) / 'config.json':
        return 2
    args = command(config, argv[1:])
    if os.read(0, 1) != b'1':
        return 4
    fd = os.open(os.devnull, os.O_RDONLY)
    os.dup2(fd, 0)
    if fd != 0:
        os.close(fd)
    os.execve(args[0], args, os.environ)
    return 127


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
