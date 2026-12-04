"""Fixed system command. Password never occurs in argv/environment/output/files."""
import errno
import json
import os
import select
import signal
import termios
import time


def set_partitions(keychain, label, cdhashes, password, register_child, timeout=15):
    if os.uname().sysname != 'Darwin':
        raise RuntimeError('NATIVE_MAC_REQUIRED')
    import re
    if not (os.path.isabs(keychain) and os.path.realpath(keychain) == keychain and
            label.startswith('m6-keychain-') and re.fullmatch(r'm6-keychain-[a-f0-9-]{36}', label)):
        raise RuntimeError('PARTITION_TARGET_REFUSED')
    if len(cdhashes) != 3 or len(set(cdhashes)) != 3 or not all(re.fullmatch(r'[a-f0-9]{40}', v) for v in cdhashes):
        raise RuntimeError('EXACT_THREE_CDHASHES_REQUIRED')
    if not isinstance(password, bytearray) or not 32 <= len(password) <= 128 or any(v in password for v in (0, 10, 13)):
        raise RuntimeError('SECRET_FRAME_REFUSED')
    args = ['/usr/bin/security', 'set-generic-password-partition-list', '-a', 'MultiZen Key', '-s',
            'MultiZen Safe Storage', '-l', label, '-S', ','.join('cdhash:' + x for x in cdhashes), keychain]
    master, slave = os.openpty()
    barrier_read, barrier_write = os.pipe()
    child = os.fork()
    if child == 0:
        try:
            os.close(master)
            os.close(barrier_write)
            os.setsid()
            import fcntl
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            for fd in (0, 1, 2):
                os.dup2(slave, fd)
            if slave > 2:
                os.close(slave)
            if os.read(barrier_read, 1) != b'1':
                os._exit(126)
            os.close(barrier_read)
            # Only the exact system command; no shell and no inherited secret env.
            os.execve(args[0], args, {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': os.environ['HOME'], 'LANG': 'C', 'LC_ALL': 'C'})
        finally:
            os._exit(127)
    prompt = ('password to unlock ' + keychain + ': ').encode()
    pending, count, sent, deadline, status = bytearray(), 0, False, time.monotonic() + timeout, None
    try:
        os.close(barrier_read)
        register_child(child)
        os.write(barrier_write, b'1')
        os.close(barrier_write)
        barrier_write = None
        while time.monotonic() < deadline:
            found, value = os.waitpid(child, os.WNOHANG)
            if found:
                status = value
                break
            if not select.select([master], [], [], 0.05)[0]:
                continue
            try:
                chunk = os.read(master, 4096)
            except OSError as error:
                if error.errno == errno.EIO:
                    continue
                raise
            count += len(chunk)
            if count > 32768:
                raise RuntimeError('PARTITION_OUTPUT_LIMIT')
            pending.extend(chunk)
            if password in pending:
                raise RuntimeError('PARTITION_SECRET_ECHO_DETECTED')
            if prompt in pending:
                if sent:
                    raise RuntimeError('PARTITION_PASSWORD_REPROMPT')
                # Observe the slave, not a guessed terminal setting on the master.
                if termios.tcgetattr(slave)[3] & (termios.ECHO | termios.ECHONL):
                    raise RuntimeError('PARTITION_TTY_ECHO_NOT_DISABLED')
                os.write(master, password + b'\n')
                sent = True
                pending.clear()
            if len(pending) > 8192:
                del pending[:-4096]
        if status is None:
            raise RuntimeError('PARTITION_COMMAND_TIMEOUT')
        code = os.waitstatus_to_exitcode(status)
        if not sent or code != 0:
            raise RuntimeError('PARTITION_COMMAND_FAILED_' + str(code))
        return {'status': 'PASS_EXACT_PARTITION_COMMAND', 'exitCode': code, 'passwordViaPrivatePty': True,
                'echoVerifiedDisabled': True, 'rawOutputRetained': False, 'target': keychain,
                'requestedPartitionCount': 3, 'partitionEntryVerified': False}
    finally:
        if barrier_write is not None:
            os.close(barrier_write)
        if status is None:
            # Child remains our unreaped exact PID; PID reuse cannot occur here.
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(child, 0)
        os.close(master)
        os.close(slave)
        for index in range(len(pending)):
            pending[index] = 0
