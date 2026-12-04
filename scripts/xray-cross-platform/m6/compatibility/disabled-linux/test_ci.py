"""Minimal internal hook refactor and D subclass preserve the tested cleanup loop."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch,Mock

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('tested_disabled_linux_ci',HERE/'ci.py');M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)


class ControllerReuse(unittest.TestCase):
    def test_default_ABAB_hooks_keep_original_paths_results_and_bound_validators(self):
        value=M.BASE.Coordinator.__new__(M.BASE.Coordinator);value.runner=SimpleNamespace(NODE='node');value.output=Path('/reports');value.task_id='task'
        value.snapshot={'bindings':{'same':'binding'}};value.context={'same':'context'}
        self.assertEqual(value.harness_command(Path('/session')),[str(value.runner.NODE),str(M.BASE.HERE/'roundtrip-runner.mjs'),'--session',str(Path('/session'))])
        with patch.object(M.BASE.POLICY,'read_json',return_value={'raw':True}) as read:
            self.assertEqual(value.read_runtime_report(),{'raw':True});read.assert_called_once_with(value.output/'roundtrip.json')
        value.check_runtime_report({'result':'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP','cleanupErrors':[],'fixtureCleanup':{'confirmed':True}})
        with self.assertRaisesRegex(RuntimeError,'RAW_ROUNDTRIP'):value.check_runtime_report({'result':'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP','cleanupErrors':[],'fixtureCleanup':{'confirmed':True}})
        with patch.object(M.BASE.S,'validate_ledger') as validate:
            value.validate_ledger({'ledger':1});validate.assert_called_once_with({'ledger':1},'task',value.snapshot['bindings'])
        with patch.object(M.BASE.POLICY,'snapshot_inputs',return_value={'snapshot':1}) as snapshot:
            self.assertEqual(value.snapshot_inputs(),{'snapshot':1});snapshot.assert_called_once_with(value.context)

    def test_D_reuses_exact_loop_actor_and_cleanup_instead_of_replacing_them(self):
        for name in ('execute','save','actor','cleanup'):self.assertIs(getattr(M.Coordinator,name),getattr(M.BASE.Coordinator,name))
        value=M.Coordinator.__new__(M.Coordinator);value.context={'sessionId':'session'};value.snapshot={'disabledCommit':'d'}
        raw={'result':'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP','cleanupErrors':[],'fixtureReclamation':{'confirmed':True},'sourceGuardsVerified':True,
            'disabledCommit':'d','sessionId':'session','stages':[{'name':name,'leaseReleaseStatus':'CONFIRMED'} for name in ('B-create','D-disabled','B-restored')]}
        value.check_runtime_report(raw)
        for change in ({'result':'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP'},{'sessionId':'another'},{'disabledCommit':'other'},{'sourceGuardsVerified':False}):
            with self.assertRaisesRegex(RuntimeError,'D_RAW_RUNTIME'):value.check_runtime_report({**raw,**change})
        with patch.object(M.BASE.Coordinator,'operation',return_value={'same':True}) as original:
            self.assertEqual(value.operation({'op':'cleanup-stage'}),{'same':True});original.assert_called_once_with({'op':'cleanup-stage'})

    def test_D_budget_is_explicit_independent_and_additive(self):
        original={'sessionSeconds':7640,'sessionMaxSeconds':8840,'jobMinutes':153}
        self.assertEqual(M.session_budget(original,{}),original)
        self.assertEqual(M.session_budget(original,{'XRAY_M6_LINUX_DISABLED':'1'}),{**original,'sessionSeconds':8640,'sessionMaxSeconds':9840,'jobMinutes':170,'m6DisabledSeconds':1000})
        with self.assertRaises(RuntimeError):M.enabled({'XRAY_M6_LINUX_DISABLED':'true'})


if __name__=='__main__':unittest.main(verbosity=2)
