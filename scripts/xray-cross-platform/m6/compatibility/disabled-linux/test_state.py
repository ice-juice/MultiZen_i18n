"""Fixed D six-step ledger and inherited actor guards; fake kernel only."""
import copy
import importlib.util
from pathlib import Path
import unittest

HERE=Path(__file__).resolve().parent
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,path);value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
S=load('tested_disabled_linux_state',HERE/'state.py')
F=load('disabled_linux_original_fake_kernel',HERE.parents[2]/'m5/installation/test_matrix.py')
TASK='119f997f-98f3-411c-9d63-583f23cf1383'
BINDINGS={'candidate':{'executable':'/repo/B/@multizendesktop','receiptSha256':'b'*64,'host':'/repo/B/resources/xray/xray-host','core':'/repo/B/resources/xray/xray'},
          'baseline':{'executable':'/tmp/runner/m6-linux-d-owned/source/apps/desktop/release/disabled-output/linux-arm64-unpacked/@multizendesktop','receiptSha256':'d'*64,
                      'host':'/tmp/D/resources/xray/xray-host','core':'/tmp/D/resources/xray/xray'}}


class FixedSixSteps(unittest.TestCase):
    def setUp(self):self.kernel=F.Kernel();self.ledger=S.RoundtripRevisionLedger(TASK,BINDINGS)
    def lease(self,role):
        ops=F.Ops(self.kernel,F.P.PROFILE,BINDINGS[role]['executable']);ops.acquire_lock()
        ops.profile_spec=S.ExactRoundtripSpec(TASK,role,ops.attach)
        return S.P.PolicyLease(ops,ops.attach,self.ledger,'electron')
    def complete(self):
        for stage in S.STAGES:
            lease=self.lease(stage['role']);lease.start();lease.observe(100,'1000');lease.cleanup()
        return self.ledger.report()
    def test_fixed_B_D_B_replays_six_real_fake_kernel_mutations_without_changing_existing_orders(self):
        legacy=copy.deepcopy(S.P.RevisionLedger.ORDER);abab=copy.deepcopy(S.BASE.RoundtripRevisionLedger.ORDER)
        report=self.complete();S.validate_ledger(report,TASK,BINDINGS)
        self.assertEqual(report['finalRevision'],16);self.assertEqual(len(report['entries']),6)
        self.assertEqual([row['stage'] for row in report['entries']],['B-create']*2+['D-disabled']*2+['B-restored']*2)
        self.assertEqual(S.P.RevisionLedger.ORDER,legacy);self.assertEqual(S.BASE.RoundtripRevisionLedger.ORDER,abab)
        self.assertEqual(len(legacy),6);self.assertEqual(len(abab),8);self.assertFalse(self.kernel.files);self.assertFalse(self.kernel.policies)
        self.assertTrue(all(row['profileName'].startswith('multizen-xray-m6-disabled-') for row in report['entries']))
    def test_wrong_first_role_and_abab_profile_are_refused_before_mutation(self):
        with self.assertRaisesRegex(RuntimeError,'STAGE_ROLE'):self.lease('baseline').start()
        self.assertFalse(any(kind=='add' for kind,_ in self.kernel.calls))
        lease=self.lease('candidate');lease.spec=lease.ops.profile_spec=S.BASE.ExactRoundtripSpec(TASK,'candidate',BINDINGS['candidate']['executable'])
        with self.assertRaisesRegex(RuntimeError,'INTERNAL_EXACT_SPEC'):lease.start()
        self.assertFalse(any(kind=='add' for kind,_ in self.kernel.calls))
    def test_live_actor_external_revision_and_changed_receipt_fail_closed(self):
        lease=self.lease('candidate');lease.start();lease.observe(100,'1000');self.kernel.attached.add(100)
        with self.assertRaisesRegex(RuntimeError,'RUNNING'):lease.cleanup()
        self.kernel.attached.clear();self.kernel.revision+=1
        with self.assertRaisesRegex(RuntimeError,'NAMESPACE_REVISION'):lease.cleanup()
        self.setUp();report=self.complete();report['entries'][2]['packageReceiptSha256']='f'*64
        with self.assertRaisesRegex(RuntimeError,'CHAIN_OR_REVISION'):S.validate_ledger(report,TASK,BINDINGS)
    def test_partial_cleanup_cannot_become_a_complete_three_stage_pass(self):
        lease=self.lease('candidate');lease.start();self.ledger.aborting=True;lease.cleanup()
        self.assertEqual(self.ledger.report()['status'],'FAIL_M6_DISABLED_POLICY_REVISION_LEDGER')
        with self.assertRaisesRegex(RuntimeError,'ABORT_CANNOT_ADD'):self.lease('baseline').start()


class ThreeStageActorOrder(unittest.TestCase):
    def test_three_stages_use_inherited_owned_actor_cleanup_and_refuse_a_fourth_stage(self):
        now=[1.0];harness={'pid':900,'start':'9000'}
        order=S.ActorLeaseOrder(TASK,BINDINGS,1001,harness,'native-userns',clock=lambda:now[0])
        self.assertEqual(order.deadline,1001)
        self.assertIs(S.ActorLeaseOrder.register,S.BASE.ActorLeaseOrder.register)
        self.assertIs(S.ActorLeaseOrder.can_release,S.BASE.ActorLeaseOrder.can_release)
        self.assertIs(S.ActorLeaseOrder.released,S.BASE.ActorLeaseOrder.released)
        for index,stage in enumerate(S.STAGES):
            order.begin(stage['name']);order.ready({'status':'NATIVE_USERNS_NO_POLICY','policyMutations':0})
            pid=100+index;actor={'pid':pid,'start':str(pid*10),'uid':1001,'device':1,'inode':2,'kind':'product-main',
                'parentPid':900,'group':pid,'session':pid,'executable':BINDINGS[stage['role']]['executable']}
            order.register(actor);order.observe_main({'pid':pid,'start':actor['start'],'status':'PASS_OWNED_MAIN_LAUNCH','sandboxDisableSwitchPresent':False})
            with self.assertRaisesRegex(RuntimeError,'LIVE_OR_UNOBSERVED'):order.released({'confirmed':True})
            order.stopped(pid,actor['start'],{'pid':pid,'status':'missing'});order.released({'confirmed':True,'policyMutations':0})
            self.assertEqual(order.report()['status'],'PASS_LOGICAL_ACTOR_LEASE_ORDER' if index==2 else 'INCOMPLETE_LOGICAL_ACTOR_LEASE_ORDER')
        with self.assertRaisesRegex(RuntimeError,'STAGE_ORDER'):order.begin('B-restored')
        self.assertEqual(len(order.report()['completed']),3)
    def test_scoped_ready_refuses_an_old_abab_profile_name(self):
        order=S.ActorLeaseOrder(TASK,BINDINGS,1001,{'pid':900,'start':'9000'},'scoped-apparmor',clock=lambda:1)
        order.begin('B-create')
        with self.assertRaisesRegex(RuntimeError,'EXACT_STAGE_LEASE'):
            order.ready({'status':'ACTIVE_TASK_APPARMOR','attachPath':BINDINGS['candidate']['executable'],
                'compiledPolicy':{'profileName':S.BASE.ExactRoundtripSpec(TASK,'candidate',BINDINGS['candidate']['executable']).name}})


if __name__=='__main__':unittest.main(verbosity=2)
