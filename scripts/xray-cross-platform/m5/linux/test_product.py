"""Pure Linux product contracts. No namespaces, sudo, desktop, helper or profile changes."""
import copy
import importlib.util
from pathlib import Path
import unittest

BASE = Path(__file__).resolve().parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, BASE / filename)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module


preflight = load('m5_product_preflight_test', 'preflight.py')
observer = load('m5_product_observer_test', 'sandbox-observer.py')
lifecycle = load('m5_product_lifecycle_test', 'lifecycle.py')


def actor(pid, kind='main'):
    return {'pid': pid, 'start': '100', 'sameExecutable': True, 'flags': [], 'disabledSandboxEnvironment': [],
            'type': kind, 'seccomp': '0' if kind == 'main' else '2', 'noNewPrivs': '0' if kind == 'main' else '1',
            'firefoxProcessType': 'tab' if kind == 'firefox-content' else None,
            'namespaces': {'user': 'user:[10]', 'pid': 'pid:[20]' if kind == 'main' else 'pid:[21]'}}


class ProductContracts(unittest.TestCase):
    def test_upstream_joined_titles_require_exact_executable_and_role_position(self):
        chrome = '/owned/chrome'; fox = '/owned/camoufox-bin'
        renderer = observer.classify_argv([chrome + ' --type=renderer --lang=en-US'], chrome, 'cloakbrowser')
        self.assertEqual(renderer['type'], 'renderer'); self.assertEqual(renderer['argvFields'], 1)
        self.assertEqual(renderer['argvEncoding'], 'verified-executable-space-joined-title')
        content = observer.classify_argv([fox + ' -contentproc -parentPid 123 42 tab'], fox, 'camoufox')
        self.assertEqual(content['type'], 'firefox-content'); self.assertEqual(content['firefoxProcessType'], 'tab')
        for args, executable, engine in [(['/other/chrome --type=renderer'], chrome, 'cloakbrowser'),
                ([chrome + ' --label=untrusted --type=renderer'], chrome, 'cloakbrowser'),
                ([chrome + ' --type=renderer --type=utility'], chrome, 'cloakbrowser'),
                ([fox + ' --label=untrusted -contentproc 42 tab'], fox, 'camoufox'),
                ([fox + ' -contentproc 42 socket'], fox, 'camoufox'),
                ([fox + ' -contentproc 42 tab extra'], fox, 'camoufox')]:
            with self.subTest(args=args):
                self.assertNotIn(observer.classify_argv(args, executable, engine)['type'], ('renderer', 'firefox-content'))

    def test_joined_title_retains_forbidden_switch_detection_without_exporting_argument_values(self):
        value = observer.classify_argv(['/owned/chrome --type=renderer --no-sandbox=false --proxy-server=user:secret@host'], '/owned/chrome', 'cloakbrowser')
        self.assertIn('--no-sandbox', value['flags']); self.assertNotIn('secret', str(value))
        observation = {'readOnly': True, 'main': actor(10), 'content': [{**actor(11, 'renderer'), **value}], 'executableSha256': 'a' * 64}
        with self.assertRaisesRegex(RuntimeError, 'SANDBOX_DISABLED'): observer.validate(observation, 'cloakbrowser', 'content')

    def test_aggregate_requires_compiled_text_and_kernel_binding_even_for_opaque_attach(self):
        compiled = {'status': 'PASS_SINGLE_COMPILED_POLICY', 'profileName': 'multizen-cloakbrowser',
                    'sourceTextSha256': 'a' * 64, 'compiledSha256': 'b' * 64, 'kernelProfileSha256': 'c' * 64,
                    'compiledBytes': 256, 'interfaceVersion': 9}
        kernel = {'revision': 21, 'policy': {'name': 'multizen-cloakbrowser', 'mode': 'unconfined', 'attach': '<unknown>', 'sha256': 'c' * 64}}
        active = {'compiledPolicy': compiled, 'kernelIdentity': kernel, 'fileIdentity': {'sha256': 'a' * 64}, 'attachPath': '/owned/**/chrome'}
        report = {'worker': {'active': active, 'compiledPolicy': compiled, 'kernelAfterLoad': kernel, 'kernelBefore': {'revision': 20}}}
        lifecycle.LinuxLifecycle.check_compiled_policy(report)
        for key, bad in [('kernelProfileSha256', 'f' * 64), ('sourceTextSha256', 'f' * 64), ('compiledBytes', 0)]:
            changed = copy.deepcopy(report); changed['worker']['active']['compiledPolicy'][key] = bad
            with self.subTest(key=key), self.assertRaises(RuntimeError): lifecycle.LinuxLifecycle.check_compiled_policy(changed)
        changed = copy.deepcopy(report); changed['worker']['kernelBefore']['revision'] = 19
        with self.assertRaises(RuntimeError): lifecycle.LinuxLifecycle.check_compiled_policy(changed)

    def test_gecko_self_argument_does_not_make_auxiliary_process_web_content(self):
        for role in ('gpu', 'rdd', 'socket', 'utility', 'forkserver', 'unknown'):
            observed = observer.classify_argv(['/owned/camoufox', '-contentproc', '-parentBuildID', '152', role])
            self.assertNotEqual(observed['type'], 'firefox-content')
            self.assertEqual(observed['firefoxProcessType'], role)
        content = observer.classify_argv(['/owned/camoufox', '-contentproc', '-parentBuildID', '152', 'tab'])
        self.assertEqual(content['type'], 'firefox-content'); self.assertEqual(content['firefoxProcessType'], 'tab')
        self.assertNotEqual(observer.classify_argv(['/owned/camoufox', '-contentproc'])['type'], 'firefox-content')
        self.assertEqual(observer.classify_argv(['/owned/chrome', '--type=renderer'])['type'], 'renderer')

    def test_failed_observation_retains_bounded_kernel_roles_without_raw_argv_or_environment(self):
        value = {'readOnly': True, 'main': actor(10), 'content': [{**actor(11, 'firefox-content'), 'seccomp': '0',
                 'rawArgv': ['sensitive'], 'environ': {'secret': 'sensitive'}}], 'descendants': [actor(12, 'firefox-socket')],
                 'executableSha256': 'a' * 64, 'secret': 'sensitive'}
        saved = observer.bounded_observation(value)
        with self.assertRaisesRegex(RuntimeError, 'SECCOMP'): observer.validate(saved, 'camoufox', 'content')
        self.assertEqual(saved['content'][0]['seccomp'], '0')
        self.assertEqual(saved['descendants'][0]['type'], 'firefox-socket')
        self.assertNotIn('rawArgv', saved['content'][0]); self.assertNotIn('environ', saved['content'][0]); self.assertNotIn('secret', saved)
        with self.assertRaisesRegex(RuntimeError, 'LIMIT'): observer.bounded_observation({**value, 'content': [actor(11)] * 513})

    def test_auxiliary_or_unknown_role_never_satisfies_content_sandbox_even_if_seccomp_is_set(self):
        for role in ('firefox-socket', 'firefox-utility', 'firefox-unknown'):
            value = {'readOnly': True, 'main': actor(10), 'content': [actor(11, role)], 'executableSha256': 'a' * 64}
            with self.subTest(role=role), self.assertRaisesRegex(RuntimeError, 'WEB_CONTENT_ROLE'):
                observer.validate(value, 'camoufox', 'content')

    def test_namespace_probe_requires_real_separation_and_single_host_mapping(self):
        parent = {'device': 4, 'inode': 10}
        proof = {'uid': 0, 'euid': 0, 'gid': 0, 'userNamespace': {'device': 4, 'inode': 11},
                 'uidMap': ['0', '1001', '1'], 'gidMap': ['0', '1002', '1'], 'setgroups': 'deny'}
        preflight.accept_namespace(proof, parent, 1001, 1002)
        for field, value in [('userNamespace', parent), ('uidMap', ['0', '0', '4294967295']), ('setgroups', 'allow'), ('euid', 1001)]:
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                preflight.accept_namespace({**proof, field: value}, parent, 1001, 1002)

    def test_main_observation_does_not_claim_broker_or_ui_renderer_is_sandboxed(self):
        report = observer.validate({'readOnly': True, 'main': actor(10), 'content': [], 'executableSha256': 'a' * 64}, 'application', 'main')
        self.assertEqual(report['status'], 'PASS_OWNED_MAIN_LAUNCH')
        self.assertEqual(report['main']['seccomp'], '0')
        self.assertNotIn('content', report)

    def test_real_chromium_content_needs_seccomp_no_new_privs_and_namespace(self):
        value = {'readOnly': True, 'main': actor(10), 'content': [actor(11, 'renderer')], 'executableSha256': 'a' * 64}
        self.assertEqual(observer.validate(value, 'cloakbrowser', 'content')['status'], 'PASS_OWNED_CONTENT_SANDBOX')
        for field, item in [('seccomp', '0'), ('noNewPrivs', '0'), ('namespaces', value['main']['namespaces'])]:
            changed = copy.deepcopy(value); changed['content'][0][field] = item
            with self.subTest(field=field), self.assertRaises(RuntimeError): observer.validate(changed, 'cloakbrowser', 'content')

    def test_firefox_reports_namespace_fact_without_claiming_unobserved_separation(self):
        main, content = actor(10), actor(11, 'firefox-content')
        content['namespaces'] = dict(main['namespaces'])
        result = observer.validate({'readOnly': True, 'main': main, 'content': [content], 'executableSha256': 'a' * 64}, 'camoufox', 'content')
        self.assertFalse(result['content'][0]['userOrPidNamespaceSeparated'])
        self.assertEqual(result['content'][0]['seccomp'], '2')

    def test_disabled_switches_environment_and_missing_content_never_pass(self):
        value = {'readOnly': True, 'main': actor(10), 'content': [actor(11, 'renderer')], 'executableSha256': 'a' * 64}
        for target in ('main', 'content'):
            for field, bad in [('flags', ['--no-sandbox']), ('disabledSandboxEnvironment', ['MOZ_DISABLE_CONTENT_SANDBOX'])]:
                changed = copy.deepcopy(value)
                (changed['main'] if target == 'main' else changed['content'][0])[field] = bad
                with self.subTest(target=target, field=field), self.assertRaises(RuntimeError): observer.validate(changed, 'cloakbrowser', 'content')
        with self.assertRaisesRegex(RuntimeError, 'UNOBSERVABLE'):
            observer.validate({**value, 'content': []}, 'camoufox', 'content')

    def test_helper_condition_requires_real_root_mode_and_unchanged_bytes_identity(self):
        original = {'sha256': 'a' * 64, 'device': 1, 'inode': 2, 'bytes': 50, 'uid': 1001, 'gid': 1001, 'mode': '0o755'}
        proof = {'status': 'PASS_EXACT_HELPER_CONFIGURATION', 'before': original,
                 'after': {**original, 'uid': 0, 'gid': 0, 'mode': '0o4755'}}
        lifecycle.LinuxLifecycle.check_helper(proof)
        for field, value in [('uid', 1001), ('mode', '0o755'), ('sha256', 'b' * 64), ('inode', 3)]:
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                lifecycle.LinuxLifecycle.check_helper({**proof, 'after': {**proof['after'], field: value}})

    def test_asset_only_absence_is_route_bound_and_cannot_replace_electron_helper(self):
        contract = {'kind': 'not-distributed', 'expectedRelative': 'chromium/cloakbrowser/146.0.7680.177.5/chrome-sandbox',
                    'inventorySha256': 'a' * 64, 'inventoryEntries': 2}
        inventory = {'complete': True, 'sha256': 'a' * 64, 'entries': 2}
        proof = {'status': 'VERIFIED_CHROMIUM_USERNS_INPUTS', 'role': 'copied-chromium', 'helper': None,
            'helperConfigured': False, 'privilegedTargetCount': 0, 'sandboxRuntimeVerified': False, 'helperContract': contract,
            'publicArchiveSha256': 'b' * 64, 'usernsPreflight': {'sha256': 'd' * 64, 'strategy': 'native-userns'},
            'proofs': {'helperContract': contract, 'sourceEngineReceiptSha256': 'c' * 64,
                       'sourceChromiumInventory': inventory, 'copiedChromiumInventory': inventory}}
        lifecycle.LinuxLifecycle.check_chromium_inputs(proof, 'd' * 64, 'native-userns', 'c' * 64)
        with self.assertRaises(RuntimeError): lifecycle.LinuxLifecycle.check_helper(proof)
        for field, bad in [('sandboxRuntimeVerified', True), ('privilegedTargetCount', 1), ('helperConfigured', True), ('helper', 'foreign-helper')]:
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                lifecycle.LinuxLifecycle.check_chromium_inputs({**proof, field: bad}, 'd' * 64, 'native-userns', 'c' * 64)
        with self.assertRaises(RuntimeError): lifecycle.LinuxLifecycle.check_chromium_inputs(proof, 'f' * 64, 'native-userns', 'c' * 64)
        with self.assertRaises(RuntimeError): lifecycle.LinuxLifecycle.check_chromium_inputs(proof, 'd' * 64, 'scoped-apparmor', 'c' * 64)
        with self.assertRaises(RuntimeError): lifecycle.LinuxLifecycle.check_chromium_inputs(proof, 'd' * 64, 'native-userns', 'f' * 64)


if __name__ == '__main__': unittest.main()
