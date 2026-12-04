"""Fake kernel and saved actors only; never executes a native policy command."""
import copy
import importlib.util
import json
from pathlib import Path
import unittest

HERE = Path(__file__).resolve().parent
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
S=load('tested_linux_roundtrip_state',HERE/'roundtrip-state.py')
F=load('reused_matrix_fake_kernel',HERE.parents[2]/'m5/installation/test_matrix.py')
TASK='119f997f-98f3-411c-9d63-583f23cf1383'
BINDINGS={'baseline':{'executable':'/tmp/runner/m6-linux-a-owned/source/apps/desktop/release/m6-native-a/linux-arm64-unpacked/@multizendesktop','receiptSha256':'a'*64},
          'candidate':{'executable':'/repo/apps/desktop/release/xray-product-ci/product-ci-123-1/linux-arm64/linux-arm64-unpacked/@multizendesktop','receiptSha256':'b'*64,
                       'host':'/repo/B/resources/xray/xray-host','core':'/repo/B/resources/xray/xray'}}


class EightStagePolicy(unittest.TestCase):
    def setUp(self):
        self.kernel=F.Kernel();self.ledger=S.RoundtripRevisionLedger(TASK,BINDINGS)
    def lease(self,role):
        ops=F.Ops(self.kernel,F.P.PROFILE,BINDINGS[role]['executable']);ops.acquire_lock()
        ops.profile_spec=S.ExactRoundtripSpec(TASK,role,ops.attach)
        return S.P.PolicyLease(ops,ops.attach,self.ledger,'electron')
    def finish(self):
        for stage in S.STAGES:
            lease=self.lease(stage['role']);lease.start();lease.observe(100,'1000');lease.cleanup()
        return self.ledger.report()
    def test_exact_eight_revisions_and_hash_chain_do_not_change_legacy_roles_or_order(self):
        before=copy.deepcopy(S.P.RevisionLedger.ORDER);report=self.finish();S.validate_ledger(report,TASK,BINDINGS)
        self.assertEqual(report['finalRevision'],18);self.assertEqual(S.P.RevisionLedger.ORDER,before);self.assertEqual(len(before),6)
        self.assertFalse(self.kernel.files);self.assertFalse(self.kernel.policies)
        with self.assertRaisesRegex(RuntimeError,'FIXED_PROFILE_ROLE'):S.P.ProfileSpec(S.ExactRoundtripSpec(TASK,'baseline',BINDINGS['baseline']['executable']).name,lambda _:'untrusted')
    def test_wrong_first_role_reordered_receipt_or_attach_never_mutates(self):
        with self.assertRaisesRegex(RuntimeError,'STAGE_ROLE'):self.lease('candidate').start()
        self.assertFalse(any(kind=='add' for kind,_ in self.kernel.calls))
        for bad in ('/tmp/*/electron','/tmp/../electron','/tmp/"electron','/tmp//electron'):
            with self.subTest(bad=bad),self.assertRaises(RuntimeError):S.ExactRoundtripSpec(TASK,'baseline',bad)
    def test_external_namespace_change_and_live_actor_block_removal(self):
        lease=self.lease('baseline');lease.start();lease.observe(100,'1000');self.kernel.attached.add(100)
        with self.assertRaisesRegex(RuntimeError,'RUNNING'):lease.cleanup()
        self.assertIsNone(self.ledger.pending);self.kernel.attached.clear();self.kernel.revision+=1
        with self.assertRaisesRegex(RuntimeError,'NAMESPACE_REVISION'):lease.cleanup()
        self.assertFalse(any(kind=='remove' for kind,_ in self.kernel.calls))
    def test_abort_can_remove_only_owned_active_generation_and_never_pass(self):
        lease=self.lease('baseline');lease.start();self.ledger.aborting=True;lease.cleanup()
        self.assertEqual(self.ledger.report()['status'],'FAIL_M6_POLICY_REVISION_LEDGER');self.assertFalse(self.kernel.files)
        with self.assertRaisesRegex(RuntimeError,'ABORT_CANNOT_ADD'):self.lease('candidate').start()
    def test_replay_rejects_stage_receipt_or_chain_tampering(self):
        report=self.finish()
        for key,bad in [('stageIndex',3),('packageReceiptSha256','f'*64),('attachPath','/foreign/electron'),('afterRevision',999)]:
            changed=copy.deepcopy(report);changed['entries'][0][key]=bad
            with self.subTest(key=key),self.assertRaises(RuntimeError):S.validate_ledger(changed,TASK,BINDINGS)


class ActorOrder(unittest.TestCase):
    def setUp(self):
        self.now=1.0;self.harness={'pid':900,'start':'9000'}
        self.order=S.ActorLeaseOrder(TASK,BINDINGS,1001,self.harness,'native-userns',clock=lambda:self.now)
    def main(self,index=0):
        pid=100+index
        return {'kind':'product-main','pid':pid,'start':str(1000+index),'uid':1001,'device':1,'inode':1000+index,
                'parentPid':900,'group':pid,'session':pid,'executable':BINDINGS[S.STAGES[index]['role']]['executable']}
    def active(self,index=0):
        self.order.begin(S.STAGES[index]['name']);self.order.ready({'status':'NATIVE_USERNS_NO_POLICY','policyMutations':0})
        actor=self.main(index);self.order.register(actor)
        self.order.observe_main({'pid':actor['pid'],'start':actor['start'],'status':'PASS_OWNED_MAIN_LAUNCH','sandboxDisableSwitchPresent':False})
        return actor
    def test_four_normal_stages_require_saved_stopped_actors_before_release(self):
        for index in range(4):
            actor=self.active(index)
            with self.assertRaisesRegex(RuntimeError,'LIVE_OR_UNOBSERVED'):self.order.can_release()
            self.order.stopped(actor['pid'],actor['start'],{'pid':actor['pid'],'status':'missing'})
            self.order.released({'confirmed':True})
        result=self.order.report();self.assertEqual(result['status'],'PASS_LOGICAL_ACTOR_LEASE_ORDER');self.assertFalse(result['nativeAcceptance'])
    def test_no_registration_before_grant_or_with_foreign_owner_parent_or_generation(self):
        self.order.begin(S.STAGES[0]['name'])
        with self.assertRaisesRegex(RuntimeError,'BEFORE_READY'):self.order.register(self.main())
        self.order.ready({'status':'NATIVE_USERNS_NO_POLICY','policyMutations':0})
        for field,bad in [('uid',1002),('parentPid',901),('session',999),('start','0')]:
            with self.subTest(field=field),self.assertRaises(RuntimeError):self.order.register({**self.main(),field:bad})
        self.assertEqual(self.order.current['actors'],{})
    def test_failed_path_validation_preserves_saved_identity_but_prevents_next_stage(self):
        self.order.begin(S.STAGES[0]['name']);self.order.ready({'status':'NATIVE_USERNS_NO_POLICY','policyMutations':0})
        with self.assertRaisesRegex(RuntimeError,'EXECUTABLE'):self.order.register({**self.main(),'executable':'/foreign/electron'})
        self.assertIn((100,'1000'),self.order.current['actors']);self.assertIsNotNone(self.order.failed)
        with self.assertRaisesRegex(RuntimeError,'STAGE_ORDER'):self.order.begin(S.STAGES[1]['name'])
    def test_failed_harness_unknown_exit_prevents_declaring_safe_lease_release(self):
        actor=self.active();self.order.abort('fixture failure')
        self.order.stopped(actor['pid'],actor['start'],{'pid':actor['pid'],'status':'missing'})
        with self.assertRaisesRegex(RuntimeError,'HARNESS_MAY_STILL_SPAWN'):self.order.can_release()
        self.order.stop_harness(self.harness,True);self.assertTrue(self.order.can_release())
        with self.assertRaisesRegex(RuntimeError,'NORMAL_LEASE_RELEASE'):self.order.released({'confirmed':True})
    def test_stage_deadline_is_absolute_and_does_not_extend_on_repeated_observations(self):
        actor=self.active();deadline=self.order.current['deadline'];self.now=deadline+.1
        with self.assertRaisesRegex(RuntimeError,'ABSOLUTE_STAGE_DEADLINE'):
            self.order.observe_main({'pid':actor['pid'],'start':actor['start'],'status':'PASS_OWNED_MAIN_LAUNCH','sandboxDisableSwitchPresent':False})
        self.assertEqual(self.order.current['deadline'],deadline)


if __name__=='__main__':unittest.main(verbosity=2)
