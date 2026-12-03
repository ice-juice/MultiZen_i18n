"""No native launch: exercise real stop observations and failure cleanup ordering."""
import importlib.util
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock,patch

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('tested_m6_roundtrip_ci',HERE/'roundtrip-ci.py')
M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)


def actor(pid=123):
    return {'pid':pid,'start':'456','uid':1001,'device':1,'inode':2,'state':'S','kind':'application-child',
            'group':9,'session':9,'parentPid':9,'executable':'/bound/electron'}


class ControllerFailures(unittest.TestCase):
    def test_validate_hook_is_strictly_after_both_m5_gates_and_preserves_failures(self):
        entry_spec=importlib.util.spec_from_file_location('tested_m6_m5_hook',HERE.parents[2]/'m5/run-linux-ci.py')
        entry=importlib.util.module_from_spec(entry_spec);entry_spec.loader.exec_module(entry)
        for unpacked,mounted,roundtrip,expected,wanted in [(2,0,0,2,['unpacked']),(0,3,0,3,['unpacked','mounted']),(0,0,2,2,['unpacked','mounted','roundtrip']),(0,0,0,0,['unpacked','mounted','roundtrip'])]:
            calls=[];runner=Mock();runner.OUT=Path('/reports')
            def result(name,value):calls.append(name);return value
            runner.validate.side_effect=lambda **_kw:result('unpacked',unpacked)
            mount=Mock();mount.run_after_unpacked.side_effect=lambda _runner:result('mounted',mounted)
            hook=Mock();hook.run_in_session.side_effect=lambda _runner:result('roundtrip',roundtrip)
            with self.subTest(codes=(unpacked,mounted,roundtrip)),patch.object(entry,'shared',return_value=runner),\
                 patch.object(entry,'appimage_stage',return_value=mount),patch.object(entry,'load',return_value=hook),\
                 patch.dict(entry.os.environ,{'XRAY_M6_LINUX_DISABLED':'0'}):
                self.assertEqual(entry.main(['validate']),expected);self.assertEqual(calls,wanted)

    def test_budget_is_explicit_and_additive_without_changing_old_limits(self):
        limits={'sessionSeconds':3600,'sessionMaxSeconds':4000,'jobMinutes':80,'custom':1}
        self.assertEqual(M.session_budget(limits,{}),limits)
        self.assertEqual(M.session_budget(limits,{'XRAY_M6_LINUX_ROUNDTRIP':'1'}),
            {**limits,'sessionSeconds':4840,'sessionMaxSeconds':5240,'jobMinutes':101,'m6RoundtripSeconds':1240})
        with self.assertRaisesRegex(RuntimeError,'EXPLICIT'):M.enabled({'XRAY_M6_LINUX_ROUNDTRIP':'yes'})
        self.assertEqual(limits['sessionSeconds'],3600)

    def test_missing_reused_stopped_and_unobservable_are_not_conflated(self):
        saved=actor()
        for replacement,status in [({**saved},'same-running'),({**saved,'start':'789'},'different'),({**saved,'state':'Z'},'same-stopped')]:
            with patch.object(M.PROCESS,'process_identity',return_value=replacement):
                self.assertEqual(M.observe_actor(saved)['status'],status)
        with patch.object(M.PROCESS,'process_identity',side_effect=FileNotFoundError),patch.object(M.Path,'read_text',side_effect=FileNotFoundError):
            self.assertEqual(M.observe_actor(saved),{'pid':123,'status':'missing'})
        with patch.object(M.PROCESS,'process_identity',side_effect=FileNotFoundError),patch.object(M.Path,'read_text',return_value='zombie stat'),patch.object(M.PROCESS,'process_stat',return_value={'pid':123,'start':'456','state':'Z'}):
            self.assertEqual(M.observe_actor(saved)['status'],'same-stopped')
        with patch.object(M.PROCESS,'process_identity',side_effect=PermissionError('unknown owner')):
            with self.assertRaises(PermissionError):M.observe_actor(saved)
        with patch.object(M.PROCESS,'process_identity',return_value={**saved,'inode':99}):
            with self.assertRaisesRegex(RuntimeError,'SAVED_ACTOR_IDENTITY_CHANGED'):M.observe_actor(saved)

    def controller(self):
        value=M.Coordinator.__new__(M.Coordinator);value.deadline=1000;value.work_deadline=930;value.child=Mock();value.child.poll.return_value=0
        value.harness={'pid':9,'start':'1'};value.report={'cleanupErrors':[]};value.order=Mock()
        value.order.current={'actors':{(row['pid'],row['start']):row for row in [actor(pid) for pid in range(123,143)]}}
        return value

    def test_twenty_stubborn_actors_share_one_sixty_second_deadline(self):
        value=self.controller();clock=[0.0]
        def pause(seconds):clock[0]+=seconds
        with patch.object(M.time,'monotonic',side_effect=lambda:clock[0]),patch.object(M.time,'sleep',side_effect=pause),\
             patch.object(M,'observe_actor',side_effect=lambda row:{'pid':row['pid'],'status':'same-running'}),\
             patch.object(M.signal,'SIGKILL',9,create=True),patch.object(M.os,'kill') as kill:
            value.cleanup()
        self.assertLessEqual(clock[0],60.1);self.assertEqual(value.report['cleanupDeadline'],60)
        self.assertLess(kill.call_count,40);self.assertTrue(value.report['forcedActorCleanup'])
        self.assertEqual(len(value.report['cleanupErrors']),20)

    def test_unknown_harness_exit_preserves_all_actor_processes(self):
        value=self.controller();value.child.poll.return_value=None;value.child.wait.side_effect=TimeoutError('unknown exit')
        with patch.object(M.os,'kill') as kill,patch.object(M,'observe_actor') as observe:
            value.cleanup()
        kill.assert_not_called();observe.assert_not_called();value.order.stop_harness.assert_not_called()
        self.assertFalse(value.report['harnessStopped'])
        self.assertEqual(value.report['cleanupErrors'][-1]['reason'],'M6_HARNESS_EXIT_UNKNOWN')

    def test_independent_peer_is_observed_and_port_reclaimed_after_harness_exit(self):
        value=self.controller();value.order=None;value.fixture_actors=[{**actor(),'port':41000}]
        with patch.object(M.signal,'SIGKILL',9,create=True),patch.object(M,'observe_actor',return_value={'pid':123,'status':'different','start':'new'}),\
             patch.object(M.PORTS,'reclaimed') as port_proof,patch.object(M.os,'kill') as kill:
            value.cleanup()
        kill.assert_not_called();port_proof.assert_called_once()
        self.assertEqual(port_proof.call_args.args[0],value.fixture_actors[0])
        self.assertTrue(value.report['fixtureCleanupConfirmed'])
        self.assertEqual(value.report['fixtureExitObservations'][0]['observation']['status'],'different')

    def test_wrong_fixture_executable_keeps_owned_identity_before_refusing_admission(self):
        value=self.controller();value.order=None;value.fixture_actors=[];value.started=0;value.save=Mock()
        value.context={'requestingUid':1001};value.harness={'pid':9,'start':'1','group':9,'session':9}
        value.snapshot={'bindings':{'candidate':{'core':'/bound/xray'}}};value.actor=Mock(return_value={**actor(),'port':41000})
        with patch.object(M.time,'monotonic',return_value=10):
            with self.assertRaisesRegex(RuntimeError,'EXACT_FIXTURE_CORE_REQUIRED'):
                value.operation({'op':'register-fixtures','actors':[{'pid':123,'start':'456','port':41000}]})
        self.assertEqual(value.fixture_actors[0]['pid'],123)

    def test_failed_port_proof_is_saved_before_failure_and_does_not_release_policy(self):
        value=self.controller();value.current_stage='B-enable-and-save';value.cleanup_deadline=100;value.order.failed=None
        owned={**actor(),'kind':'core','port':41000,'networkNamespace':{'device':1,'inode':2}}
        value.order.current={'actors':{(123,'456'):owned}};value.report['stages']=[{'stage':value.current_stage}];value.save=Mock();value.policy=Mock()
        def refused(_actor,_observer,_deadline,record):
            record.update(status='FAIL_LINUX_PORT_RECLAMATION',confirmed=False,samples=[{'before':[{'state':10,'inode':999}]}])
            raise RuntimeError('M6_PORT_ACTIVE_OR_UNKNOWN_SOCKET')
        with patch.object(M.time,'monotonic',return_value=0),patch.object(M,'observe_actor',return_value={'pid':123,'status':'missing'}),\
             patch.object(M.PORTS,'reclaimed',side_effect=refused):
            with self.assertRaisesRegex(RuntimeError,'ACTIVE_OR_UNKNOWN'):
                value.operation({'op':'end-stage','stage':value.current_stage})
        value.save.assert_called_once();value.order.stopped.assert_not_called();value.policy.call.assert_not_called()
        evidence=value.report['stages'][0]['actorExitObservations'][0]
        self.assertEqual(evidence['observation']['status'],'missing');self.assertEqual(evidence['portReclamation']['samples'][0]['before'][0]['state'],10)
        self.assertIsNone(evidence['portBindable'])

    def test_unconfirmed_fixture_port_can_never_set_reclamation_true(self):
        value=self.controller();value.order=None;value.fixture_actors=[{**actor(),'port':41000}]
        with patch.object(M.signal,'SIGKILL',9,create=True),patch.object(M,'observe_actor',return_value={'pid':123,'status':'missing'}),\
             patch.object(M.PORTS,'reclaimed',side_effect=PermissionError('socket table unobservable')):
            value.cleanup()
        self.assertFalse(value.report['fixtureCleanupConfirmed'])
        self.assertEqual(value.report['cleanupErrors'][-1]['reason'],'socket table unobservable')

    def test_cleanup_failure_does_not_skip_policy_close_report_or_original_error(self):
        with tempfile.TemporaryDirectory(prefix='m6-controller-failure-') as temp:
            value=M.Coordinator.__new__(M.Coordinator);value.output=Path(temp);value.task=Path(temp)/'task';value.data=value.task/'data'
            value.context={'strategy':'scoped-apparmor'};value.owner={};value.deadline=1000;value.work_deadline=930;value.started=0;value.frozen={};value.snapshot={'reportFiles':{}}
            value.report={'status':'FAIL_M6_LINUX_CONTROLLER','cleanupErrors':[]};value.runner=SimpleNamespace(NODE='never-launched')
            value.policy=Mock();value.policy.finished={'status':'malformed','ledger':[]};value.policy.errors=[]
            value.order=None;value.child=None;value.cleanup=Mock(side_effect=RuntimeError('secondary cleanup error'))
            with patch.object(M.subprocess,'Popen',side_effect=RuntimeError('primary launch refusal')),\
                 patch.object(M.POLICY,'snapshot_inputs',return_value=value.snapshot):
                result=value.execute()
            value.policy.close.assert_called_once_with(complete=False)
            self.assertEqual(result['error']['reason'],'primary launch refusal')
            self.assertEqual(result['cleanupErrors'][0]['reason'],'secondary cleanup error')
            self.assertFalse(result['policyCleanupConfirmed']);self.assertEqual(result['status'],'FAIL_M6_LINUX_CONTROLLER')
            self.assertEqual(json.loads((Path(temp)/'controller.json').read_text())['error']['reason'],'primary launch refusal')


if __name__=='__main__':unittest.main(verbosity=2)
