"""Pure policy/ownership/protocol tests. Never sudo, parser, signal, profile load or OS write."""
import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path, PurePosixPath
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

BASE = Path(__file__).resolve().parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, BASE / filename)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


policy = load('m5_policy_test', 'apparmor-policy.py')
checkpoint = load('m5_checkpoint_test', 'apparmor-checkpoint.py')
ROOT = '/home/runner/work/MultiZen_i18n/MultiZen_i18n'
RUN = '9a21d7b1-7d05-4e2a-9e38-a04dfb5c636f'
DATA = ROOT + '/apps/desktop/release/network-acceptance/runs/' + RUN + '/userData'
ATTACH = policy.attach_for_user_data(ROOT, DATA)


def compiled_fixture(name=policy.PROFILE, suffix=b''):
    def string(code, value):
        encoded = value.encode() + b'\0'
        return bytes([code]) + len(encoded).to_bytes(2, 'little') + encoded
    header = string(4, 'version') + b'\x02' + (0x01000009).to_bytes(4, 'little')
    # Include a blob containing token-looking bytes, proving traversal uses
    # binary lengths rather than searching for textual profile markers.
    body = string(4, 'profile') + b'\x07' + string(5, name)
    blob = b'\x08\x04\x08\0profile\0\x07'
    body += string(4, 'aadfa') + b'\x06' + len(blob).to_bytes(4, 'little') + blob + b'\x08'
    return header + body + suffix


class FakeOps:
    """In-memory kernel/filesystem stand-in. No real paths are accessed."""
    def __init__(self):
        self.calls = []
        self.exists = self.created = False
        self.identity = None
        self.state = {'revision': 20, 'loaded': [], 'policy': None}
        self.load_failure = None
        self.lock_failure = self.partial_creation = False
        self.attached = []; self.stopped = True

    def acquire_lock(self):
        self.calls.append('lock')
        if self.lock_failure: raise RuntimeError('CANONICAL_PROFILE_LOCK_BUSY')

    def verify_inputs(self): self.calls.append('verify')
    def profile_exists(self): return self.exists
    def creation_started(self): return self.created
    def kernel_state(self): return copy.deepcopy(self.state)
    def syntax_check(self, body):
        self.calls.append('syntax'); self.compiled = policy.compiled_policy_proof(compiled_fixture(), body)
        return self.compiled

    def create_profile(self, body):
        self.calls.append('create'); self.exists = self.created = True
        if self.partial_creation: raise OSError('simulated incomplete write')
        self.identity = {'device': 1, 'inode': 91, 'uid': 0, 'gid': 0, 'mode': 0o644, 'bytes': len(body), 'sha256': policy.sha(body)}
        return copy.deepcopy(self.identity)

    def load_profile(self):
        self.calls.append('add')
        if self.load_failure == 'before': raise RuntimeError('APPARMOR_PARSER_ADD_FAILED')
        self.state = {'revision': 21, 'loaded': [{'name': policy.PROFILE, 'mode': 'unconfined'}], 'policy': {
            'directory': policy.PROFILE + '.42', 'device': 9, 'inode': 1001,
            'name': policy.PROFILE, 'mode': 'unconfined', 'attach': ATTACH, 'sha256': self.compiled['kernelProfileSha256']}}
        if self.load_failure == 'after': raise RuntimeError('APPARMOR_PARSER_ADD_FAILED')
        if self.load_failure == 'revision': self.state['revision'] += 1
        if self.load_failure == 'opaque': self.state['policy']['attach'] = '<unknown>'
        if self.load_failure == 'hash': self.state['policy'].update(attach='<unknown>', sha256='f' * 64)

    def current_file_identity(self): return copy.deepcopy(self.identity)
    def observe_browser(self, pid, start): return {'pid': pid, 'start': start, 'apparmorLabel': policy.PROFILE + ' (unconfined)'}
    def process_stopped(self, pid, start): return self.stopped
    def active_attached(self): return self.attached

    def unload_profile(self):
        self.calls.append('unload')
        self.state = {'revision': self.state['revision'] + 1, 'loaded': [], 'policy': None}

    def remove_profile(self): self.calls.append('remove'); self.exists = False
    def close(self): self.calls.append('close')


class AppArmorGuards(unittest.TestCase):
    def test_compiled_profile_hash_matches_kernel_recipe_and_rejects_non_single_or_malformed_input(self):
        data = compiled_fixture(); result = policy.compiled_policy_proof(data, b'reviewed')
        offset = len(b'\x04\x08\0version\0\x02') + 4
        self.assertEqual(result['kernelProfileSha256'], policy.sha((0x01000009).to_bytes(4, 'little') + data[offset:]))
        self.assertEqual(result['compiledSha256'], policy.sha(data)); self.assertEqual(result['sourceTextSha256'], policy.sha(b'reviewed'))
        for bad in [b'', data[:-1], data + b'\0', data + data, compiled_fixture('other'),
                    data.replace(b'profile\0', b'profiles', 1), data[:-1] + b'\x0c', b'x' * (2 * 1024 * 1024 + 1)]:
            with self.subTest(size=len(bad)), self.assertRaises((RuntimeError, UnicodeError)):
                policy.compiled_policy_proof(bad, b'reviewed')

    def test_opaque_kernel_attach_is_accepted_only_with_exact_compiled_hash(self):
        ops = FakeOps(); ops.load_failure = 'opaque'; lease = policy.PolicyLease(ops, ATTACH)
        active = lease.start(); self.assertEqual(active['kernelIdentity']['policy']['attach'], '<unknown>')
        self.assertEqual(active['kernelIdentity']['policy']['sha256'], active['compiledPolicy']['kernelProfileSha256'])
        self.assertTrue(lease.cleanup()['confirmed']); self.assertIn('unload', ops.calls)
        ops = FakeOps(); ops.load_failure = 'hash'; lease = policy.PolicyLease(ops, ATTACH)
        with self.assertRaisesRegex(RuntimeError, 'COMPILED_KERNEL_POLICY_HASH_MISMATCH'): lease.start()
        self.assertEqual(lease.after_load['policy']['attach'], '<unknown>')
        with self.assertRaisesRegex(RuntimeError, 'OWNERSHIP_UNKNOWN'): lease.cleanup()
        self.assertNotIn('unload', ops.calls)

    def test_only_one_uuid_user_data_can_generate_canonical_profile(self):
        text = policy.canonical_text(ATTACH)
        self.assertEqual(text, 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile multizen-cloakbrowser ' + DATA + '/chromium/cloakbrowser/**/chrome flags=(unconfined) {\n  userns,\n}\n')
        self.assertEqual(text.count('**'), 1)

    def test_refuses_whitespace_metacharacters_aliases_and_public_cache(self):
        paths = [DATA.replace('MultiZen_i18n', 'Multi Zen'), DATA.replace('MultiZen_i18n', 'MultiZen*'),
                 DATA.replace('MultiZen_i18n', 'MultiZen{a,b}'), DATA.replace('MultiZen_i18n', "MultiZen'"),
                 DATA.replace('MultiZen_i18n', '多禅'), DATA.replace('/apps/', '//apps/'),
                 DATA.replace('/apps/', '/x/../apps/'), DATA.replace(RUN, '*'),
                 DATA.replace(RUN, RUN.upper()), DATA.replace('-4e2a-', '-1e2a-'),
                 ROOT + '/apps/desktop/release/userData', '/home/runner/.cache/chromium']
        for path in paths:
            with self.subTest(path=path), self.assertRaises(RuntimeError):
                policy.attach_for_user_data(ROOT, path)

    def test_installer_exact_lf_git_bytes_and_template_are_pinned(self):
        # Normalize only this Windows test fixture. Native worker accepts exact
        # pinned LF bytes and never normalizes an untrusted installer input.
        data = (checkpoint.ROOT / policy.INSTALLER_RELATIVE).read_bytes().replace(b'\r\n', b'\n')
        policy.verify_installer(data)
        self.assertEqual(policy.sha(data), policy.INSTALLER_SHA256)
        for changed in (data.replace(b'userns,', b'userns,\n  network,'), data.replace(b'\n', b'\r\n')):
            with self.assertRaisesRegex(RuntimeError, 'PRODUCTION_INSTALLER_SOURCE_CHANGED'):
                policy.verify_installer(changed)

    def test_loaded_profile_matching_is_exact_and_nested_names_are_conflicts(self):
        self.assertEqual(policy.matching_loaded('multizen-cloakbrowser-other (enforce)\n'), [])
        self.assertEqual(policy.matching_loaded('multizen-cloakbrowser (unconfined)\n'), [{'name': policy.PROFILE, 'mode': 'unconfined'}])
        self.assertEqual(len(policy.matching_loaded('multizen-cloakbrowser//child (enforce)\n')), 1)
        with self.assertRaisesRegex(RuntimeError, 'LIVE_PROFILE_LIST_MALFORMED'):
            policy.matching_loaded('unparseable live state')

    def test_proc_stat_preserves_start_when_comm_contains_parentheses(self):
        fields = ['R'] + ['0'] * 18 + ['123456'] + ['0'] * 3
        observed = policy.stat_identity('100 (chrome (child)) ' + ' '.join(fields))
        self.assertEqual(observed, {'state': 'R', 'start': '123456'})
        with self.assertRaises(RuntimeError): policy.stat_identity('invalid')

    def test_every_forbidden_sandbox_switch_is_rejected_including_equals_form(self):
        policy.verify_argv(b'/owned/chrome\0--disable-dev-shm-usage\0')
        for value in policy.FORBIDDEN_SWITCHES:
            for argument in (value, value + '=true'):
                with self.subTest(argument=argument), self.assertRaisesRegex(RuntimeError, 'BROWSER_SANDBOX_DISABLED'):
                    policy.verify_argv(b'/owned/chrome\0' + argument.encode() + b'\0')

    def test_source_copy_receipts_bind_exact_version_binary_helper_and_source_hash(self):
        relative = 'chromium/cloakbrowser/146.0.0.1/chrome-linux/chrome'
        records = [{'path': relative, 'type': 'file', 'sha256': 'a' * 64},
                   {'path': str(PurePosixPath(relative).parent / 'chrome-sandbox'), 'type': 'file', 'sha256': 'b' * 64}]
        source = {'schemaVersion': 1, 'task': 'xray-cross-platform', 'platformKey': 'linux-arm64',
                  'verification': 'owned-file-inventory-sha256', 'files': records, 'provenance': {
                      'verified': True, 'source': 'fresh-production-bootstrap-system-route', 'userSettingsRead': False,
                      'userProfilesRead': False, 'engines': {'cloakbrowser': {'status': 'ready', 'version': '146.0.0.1',
                      'binaryRelative': relative, 'binarySha256': 'a' * 64}}}}
        copied = {**source, 'provenance': {'verified': True, 'source': 'copied-owned-cache', 'sourceReceiptSha256': 'c' * 64}}
        policy.verify_receipts(source, copied, 'c' * 64, 'linux-arm64', relative, 'a' * 64, 'b' * 64)
        for wrong in ('source-hash', 'binary-hash', 'version', 'duplicate'):
            altered = copy.deepcopy(source); altered_copy = copy.deepcopy(copied)
            if wrong == 'source-hash': altered_copy['provenance']['sourceReceiptSha256'] = 'd' * 64
            elif wrong == 'binary-hash': altered_copy['files'][0]['sha256'] = 'd' * 64
            elif wrong == 'version': altered['provenance']['engines']['cloakbrowser']['version'] = '147.0.0.1'
            else: altered_copy['files'].append(altered_copy['files'][0])
            with self.subTest(wrong=wrong), self.assertRaises(RuntimeError):
                policy.verify_receipts(altered, altered_copy, 'c' * 64, 'linux-arm64', relative, 'a' * 64, 'b' * 64)

    def test_complete_lease_creates_adds_observes_unloads_and_removes_only_own_file(self):
        ops = FakeOps(); lease = policy.PolicyLease(ops, ATTACH)
        active = lease.start(); lease.observe(300, '111')
        result = lease.cleanup()
        self.assertEqual(active['status'], 'ACTIVE_TASK_APPARMOR')
        self.assertTrue(result['confirmed']); self.assertEqual(result['observedBrowserCount'], 1)
        self.assertEqual(ops.calls, ['lock', 'verify', 'syntax', 'create', 'add', 'unload', 'remove'])

    def test_preexisting_file_or_loaded_profile_is_never_overwritten(self):
        for kind in ('file', 'loaded', 'kernel-directory'):
            ops = FakeOps()
            if kind == 'file': ops.exists = True
            elif kind == 'loaded': ops.state['loaded'] = [{'name': policy.PROFILE, 'mode': 'unconfined'}]
            else: ops.state['policy'] = {'name': policy.PROFILE}
            lease = policy.PolicyLease(ops, ATTACH)
            with self.subTest(kind=kind), self.assertRaises(RuntimeError): lease.start()
            self.assertTrue(lease.cleanup()['confirmed'])
            self.assertNotIn('create', ops.calls); self.assertNotIn('remove', ops.calls)

    def test_busy_lock_stops_before_input_validation_or_mutation(self):
        ops = FakeOps(); ops.lock_failure = True
        lease = policy.PolicyLease(ops, ATTACH)
        with self.assertRaisesRegex(RuntimeError, 'CANONICAL_PROFILE_LOCK_BUSY'): lease.start()
        self.assertEqual(ops.calls, ['lock']); self.assertTrue(lease.cleanup()['confirmed'])

    def test_add_failure_with_proven_kernel_absence_removes_only_created_file(self):
        ops = FakeOps(); ops.load_failure = 'before'; lease = policy.PolicyLease(ops, ATTACH)
        with self.assertRaises(RuntimeError): lease.start()
        result = lease.cleanup()
        self.assertTrue(result['confirmed']); self.assertFalse(result['kernelUnloaded'])
        self.assertNotIn('unload', ops.calls); self.assertIn('remove', ops.calls)

    def test_uncertain_add_or_concurrent_revision_never_unloads_unknown_policy(self):
        for failure in ('after', 'revision'):
            ops = FakeOps(); ops.load_failure = failure; lease = policy.PolicyLease(ops, ATTACH)
            with self.assertRaises(RuntimeError): lease.start()
            with self.assertRaisesRegex(RuntimeError, 'LOAD_OUTCOME_OR_KERNEL_OWNERSHIP_UNKNOWN'): lease.cleanup()
            self.assertNotIn('unload', ops.calls); self.assertNotIn('remove', ops.calls)

    def test_partial_profile_write_cannot_be_reported_as_unmutated_cleanup(self):
        ops = FakeOps(); ops.partial_creation = True; lease = policy.PolicyLease(ops, ATTACH)
        with self.assertRaises(OSError): lease.start()
        with self.assertRaisesRegex(RuntimeError, 'PARTIAL_PROFILE_CREATION_UNVERIFIED'): lease.cleanup()
        self.assertNotIn('remove', ops.calls)

    def test_file_owner_inode_mode_or_hash_change_prevents_cleanup(self):
        for field, value in [('inode', 2), ('sha256', 'b' * 64), ('mode', 0o666), ('uid', 1000), ('gid', 1000)]:
            ops = FakeOps(); lease = policy.PolicyLease(ops, ATTACH); lease.start()
            ops.identity[field] = value
            with self.subTest(field=field), self.assertRaisesRegex(RuntimeError, 'CLEANUP_PROFILE_FILE_IDENTITY_CHANGED'): lease.cleanup()
            self.assertNotIn('unload', ops.calls); self.assertNotIn('remove', ops.calls)

    def test_kernel_revision_inode_mode_attach_or_hash_change_prevents_cleanup(self):
        for field, value in [('revision', 99), ('inode', 1002), ('mode', 'complain'), ('attach', '/other/**/chrome'), ('sha256', 'b' * 64)]:
            ops = FakeOps(); lease = policy.PolicyLease(ops, ATTACH); lease.start()
            if field == 'revision': ops.state[field] = value
            else: ops.state['policy'][field] = value
            with self.subTest(field=field), self.assertRaisesRegex(RuntimeError, 'CLEANUP_KERNEL_POLICY_IDENTITY_CHANGED'): lease.cleanup()
            self.assertNotIn('unload', ops.calls); self.assertNotIn('remove', ops.calls)

    def test_saved_or_unregistered_attached_process_blocks_unload(self):
        for tracked in (True, False):
            ops = FakeOps(); lease = policy.PolicyLease(ops, ATTACH); lease.start()
            if tracked: lease.observe(400, '123'); ops.stopped = False
            else: ops.attached = [999]
            with self.subTest(tracked=tracked), self.assertRaises(RuntimeError): lease.cleanup()
            self.assertNotIn('unload', ops.calls); self.assertNotIn('remove', ops.calls)

    def test_observation_requires_saved_identity_and_unchanged_policy(self):
        ops = FakeOps(); lease = policy.PolicyLease(ops, ATTACH); lease.start()
        for pid, start in ((0, '123'), (True, '123'), (5, '0'), (5, 123)):
            with self.subTest(pid=pid, start=start), self.assertRaisesRegex(RuntimeError, 'SAVED_BROWSER_IDENTITY_REQUIRED'):
                lease.observe(pid, start)
        ops.state['revision'] += 1
        with self.assertRaisesRegex(RuntimeError, 'ACTIVE_POLICY_IDENTITY_CHANGED'): lease.observe(5, '123')

    def test_json_lines_handles_buffered_multiple_messages_without_waiting_again(self):
        stream = Mock(); stream.fileno.return_value = 44
        reader = policy.JsonLines(stream)
        with patch.object(policy.select, 'select', return_value=([stream], [], [])) as select, patch.object(policy.os, 'read', return_value=b'{"op":"observe"}\n{"op":"release"}\n') as read:
            self.assertEqual(reader.receive(time.monotonic() + 1)['op'], 'observe')
            self.assertEqual(reader.receive(time.monotonic() + 1)['op'], 'release')
        select.assert_called_once(); read.assert_called_once()

    def test_partial_json_eof_and_expired_deadline_are_bounded(self):
        stream = Mock(); stream.fileno.return_value = 44
        reader = policy.JsonLines(stream); reader.buffer.extend(b'{"op":')
        with patch.object(policy.select, 'select', return_value=([stream], [], [])), patch.object(policy.os, 'read', return_value=b''):
            with self.assertRaisesRegex(RuntimeError, 'CHECKPOINT_PARTIAL_MESSAGE_AT_EOF'): reader.receive(time.monotonic() + 1)
        with self.assertRaisesRegex(RuntimeError, 'CHECKPOINT_LEASE_TIMEOUT'):
            policy.JsonLines(stream).receive(time.monotonic() - 1)

    def test_failed_browser_observation_keeps_lease_until_release_and_stays_failed(self):
        ops = FakeOps(); ops.attach = ATTACH
        ops.observe_browser = Mock(side_effect=RuntimeError('BROWSER_SANDBOX_DISABLED'))
        request = {'maxSeconds': 60, 'sourceCommit': 'a' * 40, 'runId': '1', 'runAttempt': '1', 'target': 'linux-arm64'}
        reader = Mock(); reader.receive.side_effect = [request, {'op': 'observe', 'pid': 10, 'start': '123'}, {'op': 'release'}]
        output = io.StringIO()
        with patch.object(policy.sys, 'argv', ['-c', '--privileged-worker']), patch.object(policy.sys, 'platform', 'linux'), \
             patch.object(policy.os, 'geteuid', return_value=0, create=True), patch.object(policy.signal, 'signal'), \
             patch.object(policy, 'JsonLines', return_value=reader), patch.object(policy, 'NativeOps', return_value=ops), contextlib.redirect_stdout(output):
            code = policy.worker_main()
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([item['event'] for item in events], ['ready', 'observation-failed', 'finished'])
        self.assertEqual(code, 2); self.assertEqual(events[-1]['status'], 'FAIL')
        self.assertTrue(events[-1]['cleanup']['confirmed']); self.assertIn('remove', ops.calls)

    def test_parser_interface_uses_add_only_and_exact_owned_descriptor(self):
        ops = policy.NativeOps.__new__(policy.NativeOps)
        ops.parser = PurePosixPath('/usr/sbin/apparmor_parser'); ops.profile_fd = 123
        ops.verify_lock = Mock(); ops.current_file_identity = Mock(return_value={'sha256': policy.sha(b'fixture')})
        compiled = compiled_fixture()
        with patch.object(policy.subprocess, 'run', return_value=SimpleNamespace(returncode=0, stdout=compiled)) as run, patch.object(policy.os, 'lseek'):
            ops.syntax_check(b'fixture'); ops.load_profile(); ops.unload_profile()
        self.assertEqual([call.args[0] for call in run.call_args_list], [
            ['/usr/sbin/apparmor_parser', '-Q', '-K'],
            ['/usr/sbin/apparmor_parser', '-S', '-K'],
            ['/usr/sbin/apparmor_parser', '-B', '-a', '-K'],
            ['/usr/sbin/apparmor_parser', '-R', '-K', '/proc/self/fd/123']])
        self.assertTrue(all(call.kwargs['timeout'] == 12 for call in run.call_args_list))
        self.assertTrue(all(run.call_args_list[index].kwargs['pass_fds'] == (123,) for index in (0, 2, 3)))
        self.assertEqual(run.call_args_list[2].kwargs['input'], compiled)
        ops.compiled_bytes += b'changed'
        with patch.object(policy.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'COMPILED_POLICY_CHANGED'): ops.load_profile()
            run.assert_not_called()

    def test_local_apply_refuses_before_any_privileged_process(self):
        (BASE / '.runtime').mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='apparmor-tests-', dir=BASE / '.runtime') as temp:
            output = Path(temp) / 'refused.json'
            with patch.object(checkpoint.sys, 'platform', 'win32'), patch.object(checkpoint.subprocess, 'Popen') as popen, contextlib.redirect_stdout(io.StringIO()):
                code = checkpoint.main(['--target', 'linux-arm64', '--engine-cache', temp, '--copied-user-data', temp, '--apply', '--output', str(output)])
            self.assertEqual(code, 2); popen.assert_not_called()
            self.assertEqual(json.loads(output.read_text(encoding='utf-8'))['status'], 'REFUSED')

    def test_checkpoint_accepts_exact_sha1_or_sha256_commit_binding(self):
        for size in (40, 64):
            commit = ('0123456789abcdef' * 4)[:size]
            with self.subTest(size=size):
                checkpoint.require_source_commit(commit, commit)

    def test_checkpoint_rejects_bad_commit_shape_or_github_sha_mismatch(self):
        cases = [(None, None), (123, 123), ('', ''), ('a' * 39, 'a' * 39), ('a' * 41, 'a' * 41),
                 ('a' * 63, 'a' * 63), ('a' * 65, 'a' * 65), ('g' * 40, 'g' * 40),
                 ('g' * 64, 'g' * 64), ('A' * 64, 'A' * 64), ('a' * 64 + '\n', 'a' * 64 + '\n'),
                 ('a' * 40, 'b' * 40), ('a' * 64, 'b' * 64), ('a' * 64, 'a' * 40), ('a' * 64, None)]
        for commit, expected in cases:
            with self.subTest(commit=commit, expected=expected), self.assertRaisesRegex(RuntimeError, 'EXACT_CHECKOUT_COMMIT_REQUIRED'):
                checkpoint.require_source_commit(commit, expected)


if __name__ == '__main__':
    unittest.main()
