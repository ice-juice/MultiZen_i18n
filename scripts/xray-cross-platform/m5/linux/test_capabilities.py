"""Pure capability interpretation, source/runner contracts and read-only boundaries."""
import ast
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('m5_capabilities_test', BASE / 'capabilities.py')
caps = importlib.util.module_from_spec(spec); spec.loader.exec_module(caps)


def complete():
    return {'policyValues': {
        'unprivilegedUsernsClone': {'status': 'readable', 'value': '1'},
        'apparmorRestrictUserns': {'status': 'readable', 'value': '1'},
        'maxUserNamespaces': {'status': 'readable', 'value': '1024'},
        'apparmorEnabled': {'status': 'readable', 'value': 'Y'},
        'apparmorHashPolicy': {'status': 'unreadable', 'errno': 13}},
        'sudoRead': {'exitCode': 0}, 'parser': {'status': 'present', 'syntax': {'status': 'accepted'}},
        'rootRead': {'readOnly': True, 'effectiveUid': 0, 'rootLabel': {'status': 'readable', 'value': 'unconfined'},
            'policyValues': {'apparmorHashPolicy': {'status': 'readable', 'value': 'Y'}},
            'revisionBefore': {'status': 'readable', 'value': '41'}, 'revisionAfter': {'status': 'readable', 'value': '41'},
            'policyInterface': {'status': 'readable', 'completeSamples': 3, 'canonicalPolicyCount': 0},
            'profiles': {'status': 'readable', 'parseComplete': True, 'canonicalMatches': []},
            'profileFile': {'status': 'absent'}, 'profileDirectory': {'status': 'present', 'type': 'directory', 'uid': 0, 'mode': 0o755},
            'namespaceMask': {'status': 'readable', 'value': 'userns_create'}, 'abi4': {'status': 'readable'}}}


class Capabilities(unittest.TestCase):
    def test_complete_observations_only_allow_a_future_profile_lifecycle_test(self):
        result = caps.assess(complete())
        self.assertEqual(result['status'], 'PASS_READ_ONLY_ENVIRONMENT_CAPABILITIES')
        self.assertEqual(result['canonicalCheckpoint']['status'], 'READY_FOR_SCOPED_PROFILE_LIFECYCLE_TEST')
        self.assertEqual(result['blockers'], [])

    def test_root_readable_hash_policy_is_not_confused_with_user_permission_denial(self):
        report = complete()
        self.assertEqual(caps.assess(report)['blockers'], [])
        report['rootRead']['policyValues']['apparmorHashPolicy'] = {'status': 'unreadable'}
        self.assertIn('kernel-policy-hashing-enabled', caps.assess(report)['blockers'])

    def test_missing_real_prerequisites_are_explicitly_blocked(self):
        cases = [
            (('rootRead', 'policyValues', 'apparmorHashPolicy'), {'status': 'readable', 'value': 'N'}, 'kernel-policy-hashing-enabled'),
            (('sudoRead', 'exitCode'), 1, 'sudo-read-only-snapshot-completed'),
            (('rootRead', 'rootLabel', 'value'), 'other-profile (enforce)', 'root-policy-namespace-is-unconfined'),
            (('rootRead', 'revisionAfter', 'value'), '42', 'kernel-revision-readable-and-stable'),
            (('rootRead', 'policyInterface', 'completeSamples'), 0, 'kernel-profile-fields-observed-readable'),
            (('rootRead', 'profiles', 'status'), 'unreadable', 'live-profile-list-readable'),
            (('rootRead', 'profileFile', 'status'), 'present', 'canonical-profile-preexists-neither-file-nor-kernel'),
            (('rootRead', 'profiles', 'canonicalMatches'), [{'name': 'multizen-cloakbrowser', 'mode': 'unconfined'}], 'canonical-profile-preexists-neither-file-nor-kernel'),
            (('rootRead', 'profileDirectory', 'mode'), 0o777, 'root-owned-profile-directory'),
            (('rootRead', 'namespaceMask', 'value'), '', 'kernel-userns-create-feature-advertised'),
            (('rootRead', 'abi4', 'status'), 'absent', 'abi4-file-readable'),
            (('parser', 'syntax', 'status'), 'rejected', 'trusted-parser-and-canonical-syntax-accepted'),
            (('policyValues', 'maxUserNamespaces', 'value'), '0', 'positive-user-namespace-limit')]
        for path, value, reason in cases:
            report = complete(); current = report
            for part in path[:-1]: current = current[part]
            current[path[-1]] = value
            with self.subTest(reason=reason):
                result = caps.assess(report)
                self.assertEqual(result['status'], 'BLOCKED_ENVIRONMENT')
                self.assertIn(reason, result['blockers'])

    def test_unrestricted_policy_is_not_profile_acceptance_even_if_other_fields_missing(self):
        report = complete(); report['policyValues']['apparmorRestrictUserns']['value'] = '0'
        report['rootRead']['policyValues']['apparmorHashPolicy']['value'] = 'N'
        result = caps.assess(report)
        self.assertEqual(result['status'], 'BLOCKED_ENVIRONMENT')
        self.assertEqual(result['canonicalCheckpoint']['status'], 'NOT_REQUIRED_CURRENT_POLICY')
        self.assertFalse(result['canonicalCheckpoint']['requiredByCurrentPolicy'])

    def test_clone_disabled_and_unknown_are_never_marked_not_required(self):
        for value in ({'status': 'readable', 'value': '0'}, {'status': 'unreadable'}):
            report = complete(); report['policyValues']['unprivilegedUsernsClone'] = value
            result = caps.assess(report)
            self.assertEqual(result['status'], 'BLOCKED_ENVIRONMENT')
            self.assertEqual(result['canonicalCheckpoint']['status'], 'BLOCKED_ENVIRONMENT')

    def test_unreadable_securityfs_does_not_prevent_a_complete_blocker_report(self):
        report = complete(); report.pop('rootRead'); report['sudoRead']['exitCode'] = 1
        result = caps.assess(report)
        self.assertEqual(result['status'], 'BLOCKED_ENVIRONMENT')
        self.assertIn('sudo-read-only-snapshot-completed', result['blockers'])
        self.assertIn('live-profile-list-readable', result['blockers'])

    def test_git_object_format_supports_exact_sha1_and_sha256_commits(self):
        self.assertTrue(caps.valid_commit('a' * 40, 'sha1'))
        self.assertTrue(caps.valid_commit('a' * 64, 'sha256'))
        for value, kind in [('a' * 40, 'sha256'), ('a' * 64, 'sha1'), ('A' * 64, 'sha256'), ('a' * 64, 'unknown')]:
            self.assertFalse(caps.valid_commit(value, kind))

    def test_sudo_worker_ast_has_no_mutation_process_or_network_capabilities(self):
        tree = ast.parse(caps.READ_ONLY_SECURITYFS)
        imports = {name.name for node in ast.walk(tree) if isinstance(node, ast.Import) for name in node.names}
        self.assertEqual(imports, {'hashlib', 'json', 'os', 'pathlib', 're', 'stat', 'sys'})
        forbidden = {'write', 'write_text', 'write_bytes', 'mkdir', 'makedirs', 'unlink', 'remove', 'rmdir', 'rename',
                     'chmod', 'chown', 'fchmod', 'fchown', 'system', 'popen', 'spawn', 'execv', 'execve', 'connect', 'flock'}
        called = {node.func.attr for node in ast.walk(tree) if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
        self.assertFalse(called & forbidden)
        flags = {node.attr for node in ast.walk(tree) if isinstance(node, ast.Attribute) and node.attr.startswith('O_')}
        self.assertEqual(flags, {'O_RDONLY', 'O_CLOEXEC', 'O_NONBLOCK'})
        self.assertNotIn('/run/lock', caps.READ_ONLY_SECURITYFS)

    def test_parser_calls_are_version_and_no_load_no_cache_syntax_only(self):
        tree = ast.parse((BASE / 'capabilities.py').read_text(encoding='utf-8'))
        parser = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'parser_probe')
        arguments = [tuple(value.value for value in node.args[0].elts[1:]) for node in ast.walk(parser)
                     if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'run']
        self.assertEqual(set(arguments), {('--version',), ('-Q', '-K')})
        called = {node.func.attr for node in ast.walk(tree) if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
        self.assertFalse(called & {'load_profile', 'unload_profile', 'acquire_lock', 'create_profile', 'chmod', 'chown'})

    def test_workflow_uses_exact_m0_linux_labels_and_no_runtime_or_package_setup(self):
        workflow = (caps.ROOT / '.github/workflows/xray-linux-environment.yml').read_text(encoding='utf-8')
        original = (caps.ROOT / '.github/workflows/xray-m0.yml').read_text(encoding='utf-8')
        for target, item in caps.TARGETS.items():
            self.assertRegex(original, re.escape('- os: ' + item['runner']) + r'\s+platform: ' + target + r'\s+machine: ' + item['machine'])
            self.assertRegex(workflow, re.escape('- os: ' + item['runner']) + r'\s+platform: ' + target)
        for forbidden in ('setup-node', 'setup-python', 'apt-get', 'pip install', 'yarn install', 'run-product-ci.py'):
            self.assertNotIn(forbidden, workflow)
        self.assertIn('GIT_DEFAULT_HASH: sha256', workflow)
        self.assertIn('persist-credentials: false', workflow)
        self.assertIn('contents: read', workflow)
        self.assertIn('*.json', workflow); self.assertIn('*.log', workflow)

    def test_local_probe_refuses_before_git_sudo_or_parser(self):
        (BASE / '.runtime').mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='capability-logic-', dir=BASE / '.runtime') as temp:
            root = Path(temp).resolve(); output = root / 'scripts/xray-cross-platform/evidence/m5/test.json'
            with patch.object(caps, 'ROOT', root), patch.object(caps.sys, 'platform', 'win32'), patch.object(caps, 'run') as command, contextlib.redirect_stdout(io.StringIO()):
                code = caps.main(['--target', 'linux-arm64', '--output', str(output)])
            command.assert_not_called(); self.assertEqual(code, 2)
            report = json.loads(output.read_text(encoding='utf-8'))
            self.assertEqual(report['status'], 'BLOCKED_ENVIRONMENT')
            for name in ('productAcceptance', 'm5Enabled', 'packageInstallationPerformed', 'rootLockCreated', 'profileMutationPerformed', 'sysctlMutationPerformed'):
                self.assertFalse(report[name])


if __name__ == '__main__':
    unittest.main()
