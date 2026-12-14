"""Synthetic Windows receipts and real local Git objects; no application or installer execution."""
import copy
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


R = load('review_windows_tested', HERE / 'review-windows.py')
F = load('review_windows_fixture', HERE / 'release/test_aggregate.py')


class WindowsReview(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix='windows-m6-git-')
        cls.repo = Path(cls.temporary.name)
        probe = F.ReleaseEvidence(); probe.setUp()
        try: names = {*probe.read(probe.source)['files'], *R.TOOL_FILES, 'package.json'}
        finally: probe.tearDown()
        git = lambda *args: R.A.CANONICAL.git(cls.repo, *args)
        git('init', '--object-format=sha256'); git('config', 'user.name', 'M6 fixture')
        git('config', 'user.email', 'm6@example.invalid'); git('config', 'core.autocrlf', 'false')
        for name in names:
            path = cls.repo / name; path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, path)
        git('add', '.'); git('commit', '-m', 'synthetic Windows M6 source identity')
        cls.commit = git('rev-parse', 'HEAD').decode().strip()
        cls.source, cls.inputs = R.A.CANONICAL.source_manifest(cls.repo, cls.commit)

    @classmethod
    def tearDownClass(cls): cls.temporary.cleanup()

    def setUp(self):
        self.f = F.ReleaseEvidence()
        self.f.version_override = json.loads(self.inputs['apps/desktop/package.json'])['version']
        self.f.source_override = self.source
        self.f.lock_override = self.inputs['yarn.lock']
        self.f.setUp()
        self.receipt = self.f.target()
        self.receipt.update(sourceManifest=self.f.source, lockfile=self.f.lock, blockers=[])
        self.save()

    def tearDown(self): self.f.tearDown()

    def save(self): self.f.put('receipt.json', self.receipt)

    def check(self): return R.review(self.f.root, self.repo)

    def test_complete_original_graph_passes_without_granting_global_or_update_qualification(self):
        value = self.check()
        self.assertEqual(value['status'], 'PASS_WINDOWS_M6', value)
        self.assertEqual(len(value['requirements']), 6)
        self.assertEqual(value['sourceCommit'], self.commit)
        for name in ('publicationAuthorized', 'automaticUpdateValidated', 'minimumWindowsVersionValidated', 'allPlatformM6Complete'):
            self.assertFalse(value[name])

    def test_missing_requirement_cross_attempt_and_wrong_platform_fail(self):
        original = copy.deepcopy(self.receipt)
        for change in (lambda r: r['requirements'].pop('installer-semver'),
                       lambda r: r['run'].update(attempt='2'),
                       lambda r: r.update(platformKey='darwin-arm64'),
                       lambda r: r.update(blockers=['original failure'])):
            self.receipt = copy.deepcopy(original); change(self.receipt); self.save()
            self.assertEqual(self.check()['status'], 'BLOCKED_WINDOWS_M6')

    def test_changed_package_is_not_repaired_by_pass_labels(self):
        (self.f.root / self.receipt['artifacts'][0]['path']).write_bytes(b'changed')
        self.assertEqual(self.check()['status'], 'BLOCKED_WINDOWS_M6')

    def test_rehashed_raw_failed_result_is_rechecked(self):
        ref = self.receipt['requirements']['data-roundtrip']['rawReport']
        raw = self.f.read(ref); raw['result'] = 'FAIL'
        self.f.rewrite(ref, raw); self.save()
        result = self.check()
        self.assertEqual(result['status'], 'BLOCKED_WINDOWS_M6')
        self.assertEqual(result['requirements']['data-roundtrip']['status'], 'BLOCKED')

    def test_fake_source_manifest_and_uncommitted_reader_are_rejected(self):
        ref = self.receipt['sourceManifest']; source = self.f.read(ref)
        source['files']['yarn.lock'] = 'f' * 64
        self.f.rewrite(ref, source); self.save()
        self.assertIn('CANONICAL_GIT_TREE_DIFFERS', self.check()['blockers'])
        self.f.rewrite(ref, self.source)
        self.receipt['candidate']['canonicalSourceManifestSha256'] = ref['sha256']; self.save()
        with patch.object(R, 'TOOL_FILES', [*R.TOOL_FILES, 'scripts/xray-cross-platform/m6/test_review_windows.py']):
            self.assertEqual(self.check()['status'], 'BLOCKED_WINDOWS_M6')

    def test_large_source_manifest_allowance_does_not_expand_ordinary_report_limit(self):
        ref = self.f.put('large.json', b'{"padding":"' + b'x' * R.A.MAX_JSON + b'"}')
        with self.assertRaisesRegex(ValueError, 'BOUNDED_JSON_REQUIRED'):
            R.A.referenced(self.f.root, ref)
        self.assertIn('padding', R.A.referenced(self.f.root, ref, max_bytes=R.A.CANONICAL.MAX_MANIFEST_BYTES))

    def test_source_limits_remain_enforced(self):
        for name, value, error in [('MAX_TREE_BYTES', 1, 'GIT_TREE_LIMIT'),
                                  ('MAX_SOURCE_FILES', 1, 'CANONICAL_SOURCE_SIZE_LIMIT'),
                                  ('MAX_SOURCE_BYTES', 1, 'CANONICAL_SOURCE_SIZE_LIMIT'),
                                  ('MAX_MANIFEST_BYTES', 1, 'CANONICAL_MANIFEST_SIZE_LIMIT')]:
            with self.subTest(name=name), patch.object(R.A.CANONICAL, name, value):
                with self.assertRaisesRegex(ValueError, error):
                    R.A.CANONICAL.source_manifest(self.repo, self.commit)


if __name__ == '__main__': unittest.main()
