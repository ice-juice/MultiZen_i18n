"""Pure routing/contract tests plus existing M4 child-environment regressions."""
import os
import copy
import hashlib
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[4]
RUNNER = ROOT / 'scripts/xray-cross-platform/m4/run-product-ci.py'


class SharedRunner(unittest.TestCase):
    def load(self, target, phase=None):
        values = {'PRODUCT_PLATFORM': target, 'XRAY_ENGINE_GITHUB_TOKEN': ''}
        with patch.dict(os.environ, values):
            previous = os.environ.pop('PRODUCT_PHASE', None)
            try:
                if phase is not None: os.environ['PRODUCT_PHASE'] = phase
                return runpy.run_path(str(RUNNER))
            finally:
                if previous is not None: os.environ['PRODUCT_PHASE'] = previous

    def test_default_mac_and_windows_keep_m4_paths_and_modes(self):
        for target in ('darwin-arm64', 'darwin-x64', 'win32-x64'):
            module = self.load(target)
            with self.subTest(target=target):
                self.assertEqual(module['PRODUCT_PHASE'], 'm4')
                self.assertFalse(module['LINUX'])
                self.assertEqual(module['MAC'], target.startswith('darwin-'))
                self.assertEqual(module['OUT'], ROOT / 'scripts/xray-cross-platform/evidence/m4/product-ci' / target)
                self.assertTrue(module['TASK'].is_relative_to(ROOT / 'scripts/xray-cross-platform/m4/.runtime'))

    def test_linux_requires_explicit_real_m5_phase(self):
        for target in ('linux-x64', 'linux-arm64'):
            module = self.load(target, 'm5')
            self.assertTrue(module['LINUX']); self.assertTrue(module['POSIX']); self.assertFalse(module['MAC'])
            self.assertTrue(module['OUT'].is_relative_to(ROOT / 'scripts/xray-cross-platform/evidence/m5'))
            self.assertTrue(module['TASK'].is_relative_to(ROOT / 'scripts/xray-cross-platform/m5/.runtime'))
            refused = self.load(target)
            with self.assertRaisesRegex(AssertionError, 'phase/target'):
                refused['identity']()

    def test_m4_rejects_prepared_runtime_or_lifecycle_hooks_before_actions(self):
        for target in ('darwin-arm64', 'darwin-x64', 'win32-x64'):
            module = self.load(target); function = module['validate']; scope = function.__globals__
            scope['read'] = Mock(return_value={'node': {}}); scope['identity'] = Mock(return_value={})
            scope['run'] = Mock()
            with self.assertRaisesRegex(AssertionError, 'Linux-only'):
                function(prepared_runtime_report=Path('untrusted.json'))
            scope['run'].assert_not_called()

    def test_intel_mac_native_mapping_is_explicit(self):
        module = self.load('darwin-x64')
        self.assertEqual(module['TARGETS']['darwin-x64'], ('Darwin', 'x86_64'))
        self.assertEqual(module['TARGETS']['darwin-arm64'], ('Darwin', 'arm64'))

    def test_invalid_phase_is_rejected_before_output_paths_or_directory_creation(self):
        for phase in ('', 'M5', '../outside', 'm5/../../outside', '/tmp/outside', 'm4\\..\\outside'):
            with self.subTest(phase=phase), patch.object(Path, 'mkdir') as mkdir:
                with self.assertRaisesRegex(ValueError, 'PRODUCT_PHASE_MUST_BE_M4_OR_M5'):
                    self.load('linux-x64', phase)
                mkdir.assert_not_called()

    def test_linux_launch_gate_requires_two_bound_independent_observations(self):
        module = self.load('linux-x64', 'm5'); gate = module['linux_launch_gate']
        actor = {'kind': 'product-main', 'pid': 1234, 'start': '500'}
        args = ['<repo>/apps/desktop/release/product', '--inspect=0', '--remote-debugging-port=0']
        record = {'schemaVersion': 1, 'status': 'PASS_LINUX_ELECTRON_LAUNCH', 'actor': actor,
                  'spawn': {'source': 'ChildProcess.spawnargs', 'status': 'OBSERVED', 'pid': 1234, 'complete': True,
                            'args': args, 'sha256': hashlib.sha256(json.dumps(args, separators=(',', ':')).encode()).hexdigest(),
                            'originalSha256': 'a' * 64, 'originalBytes': 123},
                  'commandLine': {'source': 'Electron.app.commandLine.hasSwitch', 'status': 'OBSERVED', 'platform': 'linux',
                                  'pid': 1234, 'executable': args[0], 'timeoutMs': 5000,
                                  'switches': {name: False for name in module['LINUX_FORBIDDEN_ELECTRON_SWITCHES']}}}
        gate(record, [actor], 'apps/desktop/release/product')
        for group, field, bad in [('spawn', 'source', '/proc/cmdline'), ('spawn', 'complete', False),
                ('spawn', 'args', []), ('spawn', 'sha256', 'b' * 64), ('commandLine', 'pid', 999),
                ('commandLine', 'switches', {}), ('commandLine', 'status', 'FAIL')]:
            changed = copy.deepcopy(record); changed[group][field] = bad
            with self.subTest(group=group, field=field), self.assertRaises((AssertionError, KeyError)):
                gate(changed, [actor], 'apps/desktop/release/product')
        for name in module['LINUX_FORBIDDEN_ELECTRON_SWITCHES']:
            changed = copy.deepcopy(record); changed['spawn']['args'].append('--' + name)
            changed['spawn']['sha256'] = hashlib.sha256(json.dumps(changed['spawn']['args'], separators=(',', ':')).encode()).hexdigest()
            with self.subTest(switch=name), self.assertRaises(AssertionError): gate(changed, [actor], 'apps/desktop/release/product')
        with self.assertRaises(AssertionError): gate(record, [{**actor, 'start': '501'}], 'apps/desktop/release/product')


if __name__ == '__main__': unittest.main()
