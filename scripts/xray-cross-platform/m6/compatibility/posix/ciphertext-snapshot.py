"""Read task-owned, fully closed SQLite credentials without decrypting or writing."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import stat


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def files(database):
    result = []
    for suffix in ('', '-wal', '-shm', '-journal'):
        path = Path(str(database) + suffix)
        if path.is_symlink():
            raise ValueError('DATABASE_OR_SIDECAR_REDIRECTED')
        if not path.exists():
            if suffix == '':
                raise ValueError('DATABASE_MISSING')
            result.append({'suffix': suffix, 'exists': False})
            continue
        info = path.lstat()
        if path.resolve(strict=True) != path or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('DATABASE_OR_SIDECAR_REDIRECTED')
        if info.st_size > 128 * 1024 * 1024:
            raise ValueError('OWNED_DATABASE_SIZE_LIMIT')
        if suffix in ('-wal', '-journal') and info.st_size:
            raise ValueError('UNMERGED_JOURNAL_REFUSED_NO_RESET_OR_CHECKPOINT')
        result.append({'suffix': suffix, 'exists': True, 'bytes': info.st_size, 'sha256': digest(path),
                       # File IDs and nanoseconds exceed JavaScript's exact integer range.
                       # Keep their full values through JSON.parse/stringify in runtime reports.
                       'device': str(info.st_dev), 'inode': str(info.st_ino), 'mode': info.st_mode, 'mtimeNs': str(info.st_mtime_ns)})
    return result


def snapshot(database, ids):
    database = Path(database).absolute()
    if database.resolve(strict=True) != database or not ids or len(ids) != len(set(ids)) or len(ids) > 4:
        raise ValueError('EXACT_OWNED_DATABASE_AND_UNIQUE_IDS_REQUIRED')
    before = files(database)
    # immutable=1 prevents SQLite from creating journal or shared-memory files.
    # Caller has already proved every application/runtime actor stopped; an
    # unmerged journal is refused above, never checkpointed or repaired here.
    connection = sqlite3.connect(database.as_uri() + '?mode=ro&immutable=1', uri=True)
    try:
        connection.execute('PRAGMA query_only=ON')
        rows = connection.execute('SELECT id,protocol,secret FROM proxy_catalog WHERE id IN (' + ','.join('?' for _ in ids) + ') ORDER BY id', ids).fetchall()
        if [row[0] for row in rows] != sorted(ids):
            raise ValueError('EXPECTED_ENCRYPTED_CREDENTIAL_ROWS_MISSING')
        credentials = []
        for identifier, protocol, secret in rows:
            if not isinstance(secret, bytes) or len(secret) < 16:
                raise ValueError('NONEMPTY_ENCRYPTED_BLOB_REQUIRED')
            credentials.append({'id': identifier, 'protocol': protocol, 'bytes': len(secret),
                                'ciphertextSha256': hashlib.sha256(secret).hexdigest()})
    finally:
        connection.close()
    after = files(database)
    if before != after:
        raise ValueError('READ_ONLY_SNAPSHOT_OBSERVED_DATABASE_CHANGE')
    return {'schemaVersion': 2, 'status': 'PASS_READ_ONLY_CIPHERTEXT_SNAPSHOT', 'credentials': credentials,
            'databaseFiles': before, 'databaseUnchangedDuringRead': True, 'decryptionExecuted': False,
            'scope': 'Supplementary digest evidence for this no-secret-edit scenario; authenticated product traffic remains the credential compatibility oracle.'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--database', required=True, type=Path)
    parser.add_argument('--ids', required=True, nargs='+')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    result = snapshot(args.database, args.ids)
    with args.output.open('x', encoding='utf-8') as output:
        json.dump(result, output, indent=2)
        output.write('\n')
    print(json.dumps({'status': result['status'], 'credentialRows': len(result['credentials']), 'decryptionExecuted': False}))
