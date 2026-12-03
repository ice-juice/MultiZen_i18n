"""Small owned SQLite fixtures; never opens application or user databases."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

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
        self.assertEqual(result['credentials'], [{'id': 'node', 'protocol': 'vless', 'bytes': 64, 'ciphertextSha256': hashlib.sha256(self.secret).hexdigest()}])
        self.assertTrue(result['databaseUnchangedDuringRead'])
        self.assertEqual(self.database.read_bytes(), before)
        self.assertNotIn(self.secret.hex(), json.dumps(result))
        self.assertEqual(list(self.database.parent.iterdir()), [self.database])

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
