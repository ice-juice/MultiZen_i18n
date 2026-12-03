"""Unprivileged guard tests. No sudo, desktop service, package install or executable fixture."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
import uuid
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
                  'XRAY_M6_LINUX_ROUNDTRIP': '1', 'XRAY_M6_LINUX_DISABLED': '1', 'XRAY_M5_APPIMAGE_MODE': 'dual-browser',
                  'API_KEY': 'do-not-inherit', 'HTTP_PROXY': 'http://private', 'XDG_DATA_HOME': '/user/data'}
        result = desktop.session_environment(parent, self.root)
        self.assertEqual(result['HOME'], parent['HOME'])
        self.assertEqual(parent['XDG_DATA_HOME'], '/user/data')
        for name in ('XRAY_M6_LINUX_ROUNDTRIP', 'XRAY_M6_LINUX_DISABLED', 'XRAY_M5_APPIMAGE_MODE'):
            self.assertEqual(result[name], parent[name])
        for name in ('CODEX_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'XAUTHORITY', 'API_KEY', 'HTTP_PROXY'):
            self.assertNotIn(name, result)
        for name, suffix in [('XDG_DATA_HOME', 'data'), ('XDG_CONFIG_HOME', 'config'), ('XDG_CACHE_HOME', 'cache'), ('XDG_RUNTIME_DIR', 'runtime')]:
            self.assertEqual(result[name], str(self.root / suffix))

    def test_disabled_session_budget_is_additive_and_requires_dual_abab(self):
        previous = desktop.session_budget('dual-browser', {'XRAY_M6_LINUX_ROUNDTRIP': '1'})
        combined = desktop.session_budget('dual-browser', {'XRAY_M6_LINUX_ROUNDTRIP': '1', 'XRAY_M6_LINUX_DISABLED': '1'})
        self.assertEqual(combined, {**previous, 'sessionSeconds': previous['sessionSeconds'] + 1000,
                                   'sessionMaxSeconds': previous['sessionMaxSeconds'] + 1000,
                                   'jobMinutes': previous['jobMinutes'] + 17, 'm6DisabledSeconds': 1000})
        self.assertEqual(desktop.session_budget('smoke', {'XRAY_M6_LINUX_DISABLED': '0'}), desktop.BUDGET.limits('smoke'))
        for mode, flag in [('smoke', '1'), ('dual-browser', '0')]:
            with self.subTest(mode=mode, abab=flag), self.assertRaisesRegex(RuntimeError, 'REQUIRES_ABAB_AND_DUAL_BROWSER'):
                desktop.session_budget(mode, {'XRAY_M6_LINUX_ROUNDTRIP': flag, 'XRAY_M6_LINUX_DISABLED': '1'})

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

    def copied_inputs(self, target='linux-x64', shipped=False):
        cache = self.root / 'scripts/xray-cross-platform/.runtime/cache' / str(uuid.uuid4())
        data = self.root / 'apps/desktop/release/network-acceptance/runs' / str(uuid.uuid4()) / 'userData'
        version = '146.0.7680.177.5' if target == 'linux-x64' else '146.0.7680.177.4'
        relative = 'chromium/cloakbrowser/' + version + '/chrome'
        binary = bytearray(64); binary[:6] = b'\x7fELF\x02\x01'; binary[18:20] = (62 if target == 'linux-x64' else 183).to_bytes(2, 'little')
        files = {relative: bytes(binary), str(Path(relative).parent / 'locales/test.pak').replace('\\', '/'): b'locale fixture'}
        if shipped: files[str(Path(relative).parent / 'chrome-sandbox').replace('\\', '/')] = bytes(binary) + b'helper fixture'
        for tree in (cache, data):
            for name, content in files.items():
                path = tree / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(content)
        entries = [{'path': name, 'type': 'file', 'sha256': helpers.digest(cache / name)} for name in files]
        source = {'schemaVersion': 1, 'task': 'xray-cross-platform', 'platformKey': target, 'verification': 'owned-file-inventory-sha256', 'files': entries,
            'provenance': {'verified': True, 'source': 'fresh-production-bootstrap-system-route', 'userSettingsRead': False, 'userProfilesRead': False,
                'engines': {'cloakbrowser': {'status': 'ready', 'version': version, 'binaryRelative': relative, 'binarySha256': helpers.digest(cache / relative),
                    'publicRelease': {'distribution': 'public-github-archive', 'archiveSha256': 'd' * 64}}}}}
        (cache / 'engine-cache.json').write_text(json.dumps(source), encoding='utf-8')
        copied = {**source, 'provenance': {'verified': True, 'source': 'copied-owned-cache', 'sourceReceiptSha256': helpers.digest(cache / 'engine-cache.json')}}
        (data / 'engine-cache.json').write_text(json.dumps(copied), encoding='utf-8')
        preflight = self.root / 'scripts/xray-cross-platform/evidence/m5' / (str(uuid.uuid4()) + '.json')
        preflight.parent.mkdir(parents=True, exist_ok=True)
        preflight.write_text(json.dumps({'status': 'PASS_LINUX_SANDBOX_PREFLIGHT', 'platformKey': target, 'sourceCommit': 'a' * 64,
            'runId': '1', 'runAttempt': '1', 'engineStrategy': 'native-userns' if target == 'linux-x64' else 'scoped-apparmor',
            'usernsRoute': 'not-restricted-by-recorded-sysctls' if target == 'linux-x64' else 'apparmor-restricted',
            'usernsProbe': {'status': 'PASS_REAL_UNPRIVILEGED_USERNS', 'namespaceExited': True}}), encoding='utf-8')
        return SimpleNamespace(role='copied-chromium', target=target, engine_cache=cache, copied_user_data=data, preflight=preflight), relative, source, copied

    def inspect_copy(self, args, diagnostics=None):
        with patch.object(helpers, 'ROOT', self.root), patch.object(helpers, 'DESKTOP', self.root / 'apps/desktop'), \
             patch.dict(os.environ, {'GITHUB_SHA': 'a' * 64, 'GITHUB_RUN_ID': '1', 'GITHUB_RUN_ATTEMPT': '1'}):
            return helpers.inspect_candidate(args, diagnostics)

    def test_both_official_helper_absence_layouts_are_asset_inputs_not_sandbox_success(self):
        for target in ('linux-x64', 'linux-arm64'):
            args, _relative, _source, _copy = self.copied_inputs(target)
            _root, helper, report = self.inspect_copy(args)
            self.assertIsNone(helper); self.assertFalse(report['sandboxRuntimeVerified'])
            self.assertEqual(report['helperContract']['kind'], 'not-distributed')
            self.assertEqual(report['proofs']['sourceChromiumInventory'], report['proofs']['copiedChromiumInventory'])
            self.assertEqual(report['helperContract']['inventoryEntries'], 2)

    def test_declared_but_missing_helper_stays_a_hard_failure_with_exact_relative_path(self):
        args, relative, _source, _copy = self.copied_inputs(shipped=True)
        missing = args.engine_cache / Path(relative).parent / 'chrome-sandbox'; missing.unlink()
        diagnostics = {}
        with self.assertRaisesRegex(RuntimeError, 'CHROMIUM_CACHE_INVENTORY_MISMATCH'):
            self.inspect_copy(args, diagnostics)
        self.assertEqual(diagnostics['stage'], 'source-chromium-inventory')
        self.assertEqual(diagnostics['path'], missing.relative_to(self.root).as_posix())

    def test_extra_helper_aliases_or_other_unsealed_bytes_are_never_absence(self):
        for tree in ('source', 'copy'):
            for name in ('chrome-sandbox', 'chrome_sandbox', 'suid_sandbox', 'locales/extra.pak', 'sandbox-empty-directory'):
                args, relative, _source, _copy = self.copied_inputs()
                path = (args.engine_cache if tree == 'source' else args.copied_user_data) / Path(relative).parent / name
                path.parent.mkdir(parents=True, exist_ok=True)
                if name.endswith('directory'): path.mkdir()
                else: path.write_bytes(b'unsealed fixture')
                with self.subTest(tree=tree, name=name), self.assertRaisesRegex(RuntimeError, 'CHROMIUM_CACHE_INVENTORY_MISMATCH|UNDECLARED_CHROMIUM_HELPER_PATH'):
                    self.inspect_copy(args)

    def test_sealed_aliases_and_source_copy_receipt_disagreement_are_rejected(self):
        for alias in ('chrome_sandbox', 'suid_sandbox', 'sandbox-helper'):
            args, relative, source, copied = self.copied_inputs()
            name = (Path(relative).parent / alias).as_posix()
            for receipt in (source, copied): receipt['files'] = [*receipt['files'], {'path': name, 'type': 'file', 'sha256': 'f' * 64}]
            with self.subTest(alias=alias), self.assertRaisesRegex(RuntimeError, 'UNEXPECTED_CHROMIUM_HELPER_LAYOUT'):
                helpers.POLICY.helper_asset_contract(source, copied, relative)
        args, relative, source, copied = self.copied_inputs()
        copied['files'] = copied['files'][:-1]
        with self.assertRaisesRegex(RuntimeError, 'SOURCE_COPY_CHROMIUM_RECEIPT_MISMATCH'):
            helpers.POLICY.helper_asset_contract(source, copied, relative)

    def test_absence_requires_current_run_real_namespace_route_and_public_archive(self):
        for failure in ('no-preflight', 'different-run', 'failed-namespace', 'unverified-archive'):
            args, _relative, source, copied = self.copied_inputs()
            if failure == 'no-preflight': args.preflight = None
            elif failure == 'unverified-archive':
                source['provenance']['engines']['cloakbrowser']['publicRelease']['distribution'] = 'unknown'
                (args.engine_cache / 'engine-cache.json').write_text(json.dumps(source), encoding='utf-8')
                copied['provenance']['sourceReceiptSha256'] = helpers.digest(args.engine_cache / 'engine-cache.json')
                (args.copied_user_data / 'engine-cache.json').write_text(json.dumps(copied), encoding='utf-8')
            else:
                report = json.loads(args.preflight.read_text(encoding='utf-8'))
                if failure == 'different-run': report['runId'] = '2'
                else: report['usernsProbe']['status'] = 'FAILED'
                args.preflight.write_text(json.dumps(report), encoding='utf-8')
            with self.subTest(failure=failure), self.assertRaises(RuntimeError): self.inspect_copy(args)

    def test_missing_input_diagnostic_is_portable_and_never_runs_sudo(self):
        missing = self.root / 'scripts/xray-cross-platform/.runtime/missing-cache'
        output = self.root / 'scripts/xray-cross-platform/evidence/m5/refused.json'
        with patch.object(helpers, 'ROOT', self.root), patch.object(helpers.sys, 'platform', 'linux'), \
             patch.object(helpers.os, 'geteuid', return_value=1001, create=True), patch.object(helpers.M0_GUARDS, 'check_context'), \
             patch.object(helpers.M0_GUARDS.platform, 'machine', return_value='x86_64'), patch.object(helpers.subprocess, 'run') as run, \
             contextlib.redirect_stdout(io.StringIO()):
            code = helpers.main(['--role', 'copied-chromium', '--target', 'linux-x64', '--engine-cache', str(missing),
                                 '--copied-user-data', str(missing), '--apply', '--output', str(output)])
        self.assertEqual(code, 2); run.assert_not_called()
        report = json.loads(output.read_text(encoding='utf-8'))
        self.assertEqual(report['reasonCode'], 'HELPER_BOUND_INPUT_MISSING')
        self.assertEqual(report['failure']['stage'], 'source-cache-scope')
        self.assertEqual(report['failure']['path'], 'scripts/xray-cross-platform/.runtime/missing-cache')
        self.assertNotIn(str(self.root), json.dumps(report))

    def test_asset_input_cli_never_configures_suid_or_claims_runtime_sandbox(self):
        args, _relative, _source, _copy = self.copied_inputs()
        output = self.root / 'scripts/xray-cross-platform/evidence/m5/asset-only.json'
        with patch.object(helpers, 'ROOT', self.root), patch.object(helpers, 'DESKTOP', self.root / 'apps/desktop'), \
             patch.object(helpers.sys, 'platform', 'linux'), patch.object(helpers.os, 'geteuid', return_value=1001, create=True), \
             patch.object(helpers.M0_GUARDS, 'check_context'), patch.object(helpers.M0_GUARDS.platform, 'machine', return_value='x86_64'), \
             patch.object(helpers.subprocess, 'run') as run, patch.dict(os.environ, {'GITHUB_SHA': 'a' * 64, 'GITHUB_RUN_ID': '1', 'GITHUB_RUN_ATTEMPT': '1'}), \
             contextlib.redirect_stdout(io.StringIO()):
            code = helpers.main(['--role', 'copied-chromium', '--target', 'linux-x64', '--engine-cache', str(args.engine_cache),
                '--copied-user-data', str(args.copied_user_data), '--preflight', str(args.preflight), '--apply', '--output', str(output)])
        self.assertEqual(code, 0); run.assert_not_called()
        report = json.loads(output.read_text(encoding='utf-8'))
        self.assertEqual(report['status'], 'VERIFIED_CHROMIUM_USERNS_INPUTS')
        self.assertFalse(report['helperConfigured']); self.assertFalse(report['sandboxRuntimeVerified'])
        self.assertEqual(report['privilegedTargetCount'], 0)


if __name__ == '__main__':
    unittest.main()
