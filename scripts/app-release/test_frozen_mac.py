import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import frozen_mac as frozen


class FrozenMacTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.target = 'darwin-arm64'
        self.base = self.root / 'scripts/xray-cross-platform/m6/compatibility'
        self.output = self.root / 'frozen'
        self.config = self.base / 'posix/evidence/keychain-fixture' / self.target / 'k2a-proof/config.json'
        self.config.parent.mkdir(parents=True)
        self.context = {'platformKey': self.target, 'sourceCommit': 'a'*64, 'runId': '100', 'runAttempt': '2'}
        for change in (patch.multiple(frozen, ROOT=self.root, BASE=self.base),
                       patch.dict(os.environ, GITHUB_SHA='a'*64, GITHUB_RUN_ID='100',
                                  GITHUB_RUN_ATTEMPT='2', RUNNER_TEMP=str(self.root))):
            change.start()
            self.addCleanup(change.stop)
        bundles, hashes = [], {}
        for role in frozen.ROLES:
            bundle = self.root / role / 'MultiZen.app'
            bundle.mkdir(parents=True)
            (bundle / 'MultiZen').write_bytes(role.encode())
            (bundle / 'MultiZen').chmod(0o755)
            bundles.append({'role': role, 'bundle': str(bundle)})
        for key, path in frozen.receipts(self.target).items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(json.dumps(self.context).encode())
            hashes[key] = frozen.digest(path)
        self.config.write_text(json.dumps({'context': self.context, 'bundles': bundles, 'receiptSha256': hashes}))

    def test_seal_roundtrip_and_receipt_tampering(self):
        if os.name != 'nt':
            (self.root / 'A/MultiZen.app/current').symlink_to('MultiZen')
        frozen.seal(self.target, self.output)
        target = self.root / 'restored'
        with tarfile.open(self.output / 'packages.tar') as archive:
            frozen.unpack(archive, target)
        for role in frozen.ROLES:
            self.assertEqual((target / role / 'MultiZen.app/MultiZen').read_bytes(), role.encode())
        if os.name != 'nt':
            self.assertEqual((target / 'A/MultiZen.app/current').read_bytes(), b'A')
            self.assertEqual((target / 'B/MultiZen.app/MultiZen').stat().st_mode & 0o111, 0o111)
        frozen.receipts(self.target)['b'].write_bytes(b'altered')
        with self.assertRaisesRegex(ValueError, 'RECEIPT_CHANGED'):
            frozen.seal(self.target, self.root / 'second')

    def test_invalid_entries_refused_before_extraction(self):
        for name, link, size in [('../escape', '', 0), ('/abs', '', 0), ('A/MultiZen.app/link', '../../../out', 0),
                                 ('A/MultiZen.app/file', '', frozen.LIMIT+1), ('receipts/other', '', 1)]:
            row = tarfile.TarInfo(name)
            row.size = size
            if link:
                row.type, row.linkname = tarfile.SYMTYPE, link
            with self.assertRaises(ValueError):
                frozen.unpack([row], self.output)
            self.assertFalse(self.output.exists())

    def test_invalid_source_and_missing_receipts(self):
        with patch.dict(os.environ, GITHUB_RUN_ATTEMPT='3'), self.assertRaisesRegex(ValueError, 'UNEXPECTED_NORMAL'):
            frozen.seal(self.target, self.output)
        with self.assertRaisesRegex(ValueError, 'MISSING_ORIGINALS'):
            frozen.unpack([], self.output)
