"""Unprivileged path guard checks. This file never runs sudo/chown/chmod."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

BASE = Path(__file__).absolute().parent
spec = importlib.util.spec_from_file_location('sandbox_preparation', BASE / 'configure-linux-sandbox.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SandboxGuards(unittest.TestCase):
    def setUp(self):
        (BASE / '.runtime').mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix='sandbox-guards-', dir=BASE / '.runtime')
        self.root = Path(self.temp.name).absolute()
        self.private = self.root / 'private'
        self.private.mkdir()
        self.target = self.private / 'chrome-sandbox'
        self.target.write_bytes(b'synthetic path fixture, never executable')

    def tearDown(self):
        self.temp.cleanup()

    def test_only_private_regular_file_is_accepted(self):
        self.assertEqual(module.regular_file(self.target, self.private).st_size, self.target.stat().st_size)

    def test_outside_private_root_is_rejected(self):
        outside = self.root / 'outside'
        outside.write_bytes(b'outside')
        with self.assertRaisesRegex(RuntimeError, 'PATH_OUTSIDE_PRIVATE_RUNTIME'):
            module.regular_file(outside, self.private)

    def test_directory_is_not_helper(self):
        with self.assertRaisesRegex(RuntimeError, 'REGULAR_FILE_REQUIRED'):
            module.regular_file(self.private, self.private)

    def test_hard_link_is_rejected(self):
        try:
            os.link(self.target, self.private / 'other-link')
        except OSError as error:
            self.skipTest('Hard links unavailable: ' + type(error).__name__)
        with self.assertRaisesRegex(RuntimeError, 'MULTIPLE_LINKS_REJECTED'):
            module.regular_file(self.target, self.private)

    def test_symlink_file_is_rejected(self):
        link = self.private / 'linked-helper'
        try:
            link.symlink_to(self.target)
        except OSError as error:
            self.skipTest('Symlinks unavailable: ' + type(error).__name__)
        with self.assertRaisesRegex(RuntimeError, 'SYMLINK_COMPONENT_REJECTED'):
            module.regular_file(link, self.private)

    def test_symlink_directory_is_rejected(self):
        link = self.private / 'linked-directory'
        try:
            link.symlink_to(self.private, target_is_directory=True)
        except OSError as error:
            self.skipTest('Symlinks unavailable: ' + type(error).__name__)
        with self.assertRaisesRegex(RuntimeError, 'SYMLINK_COMPONENT_REJECTED'):
            module.regular_file(link / 'chrome-sandbox', self.private)

    def test_missing_github_context_is_rejected(self):
        with self.assertRaises(RuntimeError):
            module.check_context({})

    def test_privileged_snippet_parses_without_execution(self):
        compile(module.PRIVILEGED_OPERATION, '<sudo-helper-operation>', 'exec')


if __name__ == '__main__':
    unittest.main()
