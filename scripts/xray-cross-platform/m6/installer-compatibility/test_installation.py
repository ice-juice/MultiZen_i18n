"""Temporary files and a fake installer callback. Never execute an installer or access registry."""
import copy
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('installer_cycle', Path(__file__).with_name('installation.py'))
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)


class InstallerGuards(unittest.TestCase):
    def test_order_and_unknown_outcome_cannot_be_replayed(self):
        state = {'status': 'ADMITTED', 'transitions': [], 'pending': None}
        self.assertEqual(C.validate_order(state, 'A-create', 'A'), 0)
        for value, stage, role in [(state, 'B-upgrade', 'B'), ({**state, 'pending': {'status': 'RUNNING'}}, 'A-create', 'A'),
                                   ({**state, 'status': 'FAILED'}, 'A-create', 'A')]:
            with self.assertRaises(RuntimeError): C.validate_order(value, stage, role)

    def test_readonly_is_refused_without_clearing_any_attribute(self):
        values = {'': 0, 'MultiZen.exe': 1}; before = dict(values)
        with self.assertRaisesRegex(RuntimeError, 'READONLY'): C.require_writable_installation(values)
        self.assertEqual(values, before); C.require_writable_installation({'': 0, 'MultiZen.exe': 0})

    def test_bound_input_cannot_be_rehashed_implicitly(self):
        with tempfile.TemporaryDirectory(prefix='multizen-installer-ref-') as temp:
            path = Path(temp).resolve() / 'proof.json'; C.write(path, {'original': True}); ref = C.reference(path)
            self.assertTrue(C.referenced(ref)['original']); C.write(path, {'original': False})
            with self.assertRaisesRegex(RuntimeError, 'BOUND_INPUT_CHANGED'): C.referenced(ref)


class FakeTransitions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='multizen-installer-transitions-'); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve(); self.installed = self.root / 'MultiZen 安装 副本'; self.installed.mkdir()
        self.prepared = {}; self.account = {'sidSha256': 'sid', 'profileSha256': 'profile'}
        for role in ('A', 'B'):
            folder = self.root / role; folder.mkdir(); (folder / 'resources').mkdir()
            (folder / 'MultiZen.exe').write_bytes(('fixture ' + role).encode()); (folder / 'resources/app-update.yml').write_bytes(b'fixture provider')
            installer = self.root / (role + '-setup.exe'); installer.write_bytes(('NOT EXECUTABLE ' + role).encode())
            inv = self.root / (role + '-inventory.json'); C.write(inv, C.W.inventory(folder))
            self.prepared[role] = {'version': '0.4.6' if role == 'A' else '0.4.7', 'sourceDirectory': str(folder), 'inventory': C.reference(inv),
                'installer': {'path': str(installer), 'sha256': C.digest(installer)}, 'updaterConfiguration': {'sha256': C.digest(folder / 'resources/app-update.yml')}}
        self.install('B'); self.prepared_path = self.root / 'prepared.json'; C.write(self.prepared_path, self.prepared)
        data = self.root / 'userData'; data.mkdir()
        self.admission = {'context': {}, 'preparation': C.reference(self.prepared_path), 'account': self.account,
            'data': str(data), 'userDataIdentity': C.directory_identity(data),
            'installedDirectory': str(self.installed), 'originalBInventory': C.W.inventory(self.installed), 'originalBAttributes': self.attributes(self.installed)}
        self.admission_path = self.root / 'admission.json'; C.write(self.admission_path, self.admission)
        self.session = self.root / 'session.json'; C.write(self.session, {'admission': C.reference(self.admission_path), 'status': 'ADMITTED',
            'currentRole': 'B', 'transitions': [], 'pending': None, 'originalBRestored': False})
        self.calls = []; self.wrong_final = False
        for name, replacement in [('context', lambda value=None: {}), ('preparation', lambda path: self.prepared), ('account', lambda: self.account),
                ('no_running_product', lambda: None), ('protected_attributes', self.attributes), ('installed_registry', lambda *args: None)]:
            obj = patch.object(C, name, replacement); obj.start(); self.addCleanup(obj.stop)
        obj = patch.object(C.W, 'registry_snapshot', lambda: []); obj.start(); self.addCleanup(obj.stop)
        obj = patch.object(C.W, 'run_owned', self.fake_installer); obj.start(); self.addCleanup(obj.stop)

    def attributes(self, folder): return {row['path']: 0 for row in C.W.inventory(folder)}

    def install(self, role):
        source = Path(self.prepared[role]['sourceDirectory'])
        for file in source.rglob('*'):
            target = self.installed / file.relative_to(source)
            if file.is_dir(): target.mkdir(exist_ok=True)
            else: target.write_bytes(file.read_bytes())
        (self.installed / 'Uninstall MultiZen.exe').write_bytes(('fixture uninstaller ' + role).encode())

    def fake_installer(self, executable, command, cwd, log, timeout, env):
        role = 'A' if Path(executable).name.startswith('A-') else 'B'; self.calls.append(role)
        self.install('A' if self.wrong_final and len(self.calls) == 4 else role)
        Path(log).write_text('mock installer, no process executed', encoding='utf-8')
        return {'exitCode': 0, 'timedOut': False, 'cleanupConfirmed': True}

    def test_two_frozen_installers_four_transitions_restore_exact_b(self):
        for stage, role in C.STAGES: C.transition(self.session, stage, role)
        self.assertEqual(self.calls, ['A', 'B', 'A', 'B']); self.assertTrue(C.final(self.session)['originalBRestored'])
        self.assertEqual(C.W.inventory(self.installed), self.admission['originalBInventory'])

    def test_fake_success_without_b_restoration_blocks_retention(self):
        self.wrong_final = True
        for stage, role in C.STAGES[:3]: C.transition(self.session, stage, role)
        with self.assertRaises(RuntimeError): C.transition(self.session, *C.STAGES[3])
        self.assertEqual(C.read(self.session)['status'], 'FAILED')
        with self.assertRaisesRegex(RuntimeError, 'B_RESTORATION'): C.final(self.session)

    def test_mutated_installer_is_not_accepted_as_the_same_candidate(self):
        # The action-time guard remains effective even if an earlier check was stale.
        Path(self.prepared['A']['installer']['path']).write_bytes(b'changed same filename')
        with self.assertRaisesRegex(RuntimeError, 'INSTALLER_BYTES_CHANGED'): C.transition(self.session, 'A-create', 'A')
        self.assertEqual(C.read(self.session)['status'], 'FAILED')
        self.assertEqual(self.calls, [])

    def test_changed_registered_uninstaller_is_refused_before_nsis_can_execute_it(self):
        (self.installed / 'Uninstall MultiZen.exe').write_bytes(b'changed same owned filename')
        with self.assertRaisesRegex(RuntimeError, 'PREVIOUS_INSTALLED_BYTES'): C.transition(self.session, 'A-create', 'A')
        self.assertEqual(self.calls, [])

    def test_crash_diagnostic_does_not_retry_or_accept_failed_transition(self):
        def failed(executable, command, cwd, log, timeout, env):
            Path(log).write_text('mock failure; no installer executed', encoding='utf-8')
            return {'pid': 6760, 'exitCode': 3221225477, 'timedOut': False, 'cleanupConfirmed': True}
        diagnostic = {'status': 'NO_MATCHING_PUBLIC_CRASH_EVENT', 'path': 'owned/A-create-crash.json', 'sha256': 'a'*64}
        with (patch.object(C.W, 'run_owned', side_effect=failed) as run,
              patch.object(C.W, 'crash_diagnostic', return_value=diagnostic) as observe):
            with self.assertRaisesRegex(RuntimeError, 'NATIVE_INSTALLER_NOT_SUCCESSFUL'):
                C.transition(self.session, 'A-create', 'A')
            run.assert_called_once(); observe.assert_called_once()
        state = C.read(self.session)
        self.assertEqual(state['status'], 'FAILED'); self.assertEqual(state['transitions'], [])
        self.assertEqual(state['pending']['crashDiagnostic'], diagnostic)
        self.assertFalse(state['originalBRestored'])
        with self.assertRaisesRegex(RuntimeError, 'FAILED_OR_UNKNOWN'):
            C.transition(self.session, 'A-create', 'A')


if __name__ == '__main__': unittest.main()
