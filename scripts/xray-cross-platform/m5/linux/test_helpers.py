"""Unprivileged guard tests. No sudo, desktop service, package install or executable fixture."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, BASE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


helpers = load('m5_test_helpers', 'sandbox-helpers.py')
desktop = load('m5_test_desktop', 'desktop-session.py')


class HelperGuards(unittest.TestCase):
    def setUp(self):
        (BASE / '.runtime').mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix='guards-', dir=BASE / '.runtime')
        self.root = Path(self.temporary.name).resolve()
        self.file = self.root / 'fixture'
        self.file.write_bytes(b'nonexecutable fixture')

    def tearDown(self):
        self.temporary.cleanup()

    def test_workspace_is_resolved_without_expanding_privileged_scope(self):
        self.assertEqual(helpers.ROOT, desktop.ROOT)
        self.assertTrue((helpers.ROOT / 'apps/desktop/package.json').is_file())

    def test_regular_owned_file_and_traversal_rejection(self):
        self.assertEqual(helpers.relative_file(self.root, 'fixture'), self.file)
        for value in ('../fixture', '/etc/passwd', 'C:/outside', 'nested\\file'):
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                helpers.relative_file(self.root, value)

    def test_hard_links_are_not_valid_helper_candidates(self):
        os.link(self.file, self.root / 'second')
        with self.assertRaisesRegex(RuntimeError, 'MULTIPLE_LINKS_REJECTED'):
            helpers.relative_file(self.root, 'fixture')

    def test_symlink_component_is_not_valid_helper_candidate(self):
        link = self.root / 'link'
        try:
            link.symlink_to(self.file)
        except OSError as error:
            self.skipTest('Host does not allow creating a test symlink: ' + type(error).__name__)
        with self.assertRaises(RuntimeError):
            helpers.relative_file(self.root, 'link')

    def test_exact_elf_architecture_is_required_without_executing_bytes(self):
        header = bytearray(64)
        header[:6] = b'\x7fELF\x02\x01'
        header[18:20] = (62).to_bytes(2, 'little')
        self.file.write_bytes(header)
        helpers.elf(self.file, 'linux-x64')
        with self.assertRaisesRegex(RuntimeError, 'NATIVE_ELF_ARCH_MISMATCH'):
            helpers.elf(self.file, 'linux-arm64')
        self.file.write_bytes(b'invalid')
        with self.assertRaisesRegex(RuntimeError, 'ELF64_LE_REQUIRED'):
            helpers.elf(self.file, 'linux-x64')

    def test_session_preserves_home_and_replaces_only_private_xdg_paths(self):
        parent = {'HOME': '/original/home', 'CODEX_HOME': '/original/codex', 'PATH': '/usr/bin',
                  'DBUS_SESSION_BUS_ADDRESS': 'user-session', 'DISPLAY': ':0', 'XAUTHORITY': '/user/auth',
                  'API_KEY': 'do-not-inherit', 'HTTP_PROXY': 'http://private', 'XDG_DATA_HOME': '/user/data'}
        result = desktop.session_environment(parent, self.root)
        self.assertEqual(result['HOME'], parent['HOME'])
        self.assertEqual(parent['XDG_DATA_HOME'], '/user/data')
        for name in ('CODEX_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'XAUTHORITY', 'API_KEY', 'HTTP_PROXY'):
            self.assertNotIn(name, result)
        for name, suffix in [('XDG_DATA_HOME', 'data'), ('XDG_CONFIG_HOME', 'config'), ('XDG_CACHE_HOME', 'cache'), ('XDG_RUNTIME_DIR', 'runtime')]:
            self.assertEqual(result[name], str(self.root / suffix))

    def test_unverified_apply_never_calls_privileged_subprocess(self):
        output = self.root / 'refused.json'
        with patch.object(helpers.M0_GUARDS, 'check_context', side_effect=RuntimeError('UNVERIFIED_CI_CONTEXT')), patch.object(helpers.subprocess, 'run') as run:
            with contextlib.redirect_stdout(io.StringIO()):
                code = helpers.main(['--role', 'private-electron', '--target', 'linux-x64', '--apply', '--output', str(output)])
            self.assertEqual(code, 2)
            self.assertEqual(json.loads(output.read_text())['status'], 'REFUSED')
            run.assert_not_called()

    def test_reuses_unmodified_m0_privileged_operation_and_reads_runner_targets(self):
        compile(helpers.M0_GUARDS.PRIVILEGED_OPERATION, '<reviewed-m0-fd-operation>', 'exec')
        self.assertIn('os.O_NOFOLLOW', helpers.M0_GUARDS.PRIVILEGED_OPERATION)
        self.assertIn('os.fchown(fd, 0, 0)', helpers.M0_GUARDS.PRIVILEGED_OPERATION)
        self.assertIsInstance(desktop.runner_targets(), set)


if __name__ == '__main__':
    unittest.main()
