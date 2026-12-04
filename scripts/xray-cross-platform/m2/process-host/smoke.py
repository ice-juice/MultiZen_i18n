"""Small native-host integration smoke, using the real pinned core."""
import argparse
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import threading
import uuid


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', required=True)
    parser.add_argument('--core', required=True)
    args = parser.parse_args()
    for mode in ('check', 'serve'):
        generation = str(uuid.uuid4())
        process = subprocess.Popen([args.host, mode, '--core', args.core, '--parent', str(os.getpid()), '--generation', generation], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        messages = queue.Queue()

        def read():
            for line in process.stdout:
                messages.put(json.loads(line))
            messages.put(None)

        thread = threading.Thread(target=read, daemon=True)
        thread.start()
        try:
            prepared = messages.get(timeout=5)
            assert prepared['type'] == 'prepared', prepared
            config = {'log': {'loglevel': 'none'}, 'inbounds': [{'listen': prepared['udsPath'] + ',0600', 'protocol': 'http', 'settings': {'allowTransparent': False}}], 'outbounds': [{'protocol': 'freedom', 'settings': {}}]}
            process.stdin.write(json.dumps(config).encode() + b'\n')
            process.stdin.flush()
            result = messages.get(timeout=12)
            assert result['type'] == ('checked' if mode == 'check' else 'ready'), result
            if mode == 'serve':
                with socket.create_connection(('127.0.0.1', result['port']), timeout=3) as stream:
                    stream.sendall(b'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
                    response = stream.recv(4096)
                    assert b'400 Bad Request' in response, response
                process.stdin.close()
            terminal = messages.get(timeout=6)
            assert terminal['type'] == 'terminated' and terminal['cleanupConfirmed'] and terminal['exitCode'] == 0, terminal
            assert process.wait(timeout=2) == 0
            assert not Path(prepared['udsPath']).parent.exists()
            print(json.dumps({'mode': mode, 'result': 'PASS', 'prepared': prepared, 'terminal': terminal}), flush=True)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=6)
            process.stdout.close()
            process.stderr.close()


if __name__ == '__main__':
    main()
