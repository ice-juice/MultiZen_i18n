"""Small owned SQLite fixtures; never opens application or user databases."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('ciphertext_snapshot', HERE / 'ciphertext-snapshot.py')
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class CiphertextSnapshotTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='.ciphertext-fixture-', dir=HERE)
        self.addCleanup(self.temporary.cleanup)
        self.database = Path(self.temporary.name) / 'profiles.db'
        self.secret = b'v10' + os.urandom(61)
        connection = sqlite3.connect(self.database)
        try:
            connection.execute('CREATE TABLE proxy_catalog(id TEXT PRIMARY KEY, protocol TEXT, secret BLOB)')
            connection.execute('INSERT INTO proxy_catalog VALUES(?,?,?)', ('node', 'vless', self.secret))
            connection.commit()
        finally:
            connection.close()

    def test_digest_only_and_original_files_unchanged(self):
        before = self.database.read_bytes()
        result = MODULE.snapshot(self.database, ['node'])
        self.assertEqual(result['schemaVersion'], 2)
        self.assertEqual(result['credentials'], [{'id': 'node', 'protocol': 'vless', 'bytes': 64, 'ciphertextSha256': hashlib.sha256(self.secret).hexdigest()}])
        self.assertTrue(result['databaseUnchangedDuringRead'])
        self.assertEqual(self.database.read_bytes(), before)
        self.assertNotIn(self.secret.hex(), json.dumps(result))
        self.assertEqual(list(self.database.parent.iterdir()), [self.database])

    def test_large_file_identity_survives_real_javascript_json_roundtrip(self):
        identities = {'st_dev': 7831860794061730932, 'st_ino': 2**64 - 1, 'st_mtime_ns': 1796345962109311400}
        original_lstat = Path.lstat
        def observed(path):
            info = original_lstat(path)
            if path != self.database:
                return info
            return SimpleNamespace(**{name: identities.get(name, getattr(info, name)) for name in
                                      ('st_dev', 'st_ino', 'st_mtime_ns', 'st_mode', 'st_size', 'st_nlink')})
        before = self.database.read_bytes()
        with patch.object(Path, 'lstat', observed):
            snapshot = MODULE.snapshot(self.database, ['node'])
        row = snapshot['databaseFiles'][0]
        for name, attr in [('device', 'st_dev'), ('inode', 'st_ino'), ('mtimeNs', 'st_mtime_ns')]:
            self.assertEqual(row[name], str(identities[attr]))
        script = 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s))));'
        result = subprocess.run([os.environ.get('XRAY_TEST_NODE', 'node'), '-e', script], input=json.dumps(snapshot),
                                text=True, capture_output=True, timeout=10, check=True)
        self.assertEqual(json.loads(result.stdout), snapshot)
        self.assertEqual(self.database.read_bytes(), before)
        self.assertEqual(list(self.database.parent.iterdir()), [self.database])

    def test_single_unit_file_identity_change_during_read_still_fails(self):
        before = MODULE.files(self.database)
        for field in ('device', 'inode', 'mtimeNs'):
            after = json.loads(json.dumps(before))
            after[0][field] = str(int(before[0][field]) + 1)
            with self.subTest(field=field), patch.object(MODULE, 'files', side_effect=[before, after]), \
                    self.assertRaisesRegex(ValueError, 'OBSERVED_DATABASE_CHANGE'):
                MODULE.snapshot(self.database, ['node'])

    def test_unmerged_wal_refused_without_checkpoint_or_reset(self):
        wal = Path(str(self.database) + '-wal')
        wal.write_bytes(b'nonempty owned fixture WAL')
        before = self.database.read_bytes()
        with self.assertRaisesRegex(ValueError, 'UNMERGED_JOURNAL'):
            MODULE.snapshot(self.database, ['node'])
        self.assertEqual(wal.read_bytes(), b'nonempty owned fixture WAL')
        self.assertEqual(self.database.read_bytes(), before)

    def test_missing_and_duplicate_expected_credentials_refused(self):
        for identifiers in (['missing'], ['node', 'node'], []):
            with self.assertRaises(ValueError):
                MODULE.snapshot(self.database, identifiers)

    def test_plaintext_or_hardlinked_database_refused(self):
        connection = sqlite3.connect(self.database)
        try:
            connection.execute('UPDATE proxy_catalog SET secret=?', ('plaintext-secret-string',))
            connection.commit()
        finally:
            connection.close()
        with self.assertRaisesRegex(ValueError, 'ENCRYPTED_BLOB'):
            MODULE.snapshot(self.database, ['node'])
        alias = self.database.parent / 'alias.db'
        os.link(self.database, alias)
        with self.assertRaisesRegex(ValueError, 'REDIRECTED'):
            MODULE.snapshot(self.database, ['node'])


if __name__ == '__main__':
    unittest.main()
