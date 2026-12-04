"""Fixed B-D-B state: new six-step ledger, inherited audited actor ownership."""
import copy
import importlib.util
import json
from pathlib import Path
import re
import time
from types import SimpleNamespace
import uuid

if '_D_NATIVE_POLICY_SOURCE' in globals():
    _native={'__name__':'m6_disabled_frozen_native_policy'}
    exec(compile(_D_NATIVE_POLICY_SOURCE,'<frozen-original-native-policy>','exec'),_native)
    P=SimpleNamespace(**_native);CONTRACT=json.loads(_D_CONTRACT_SOURCE)
else:
    HERE=Path(__file__).resolve().parent
    _spec=importlib.util.spec_from_file_location('m6_disabled_inherited_actor_state',HERE.parent/'linux/roundtrip-state.py')
    BASE=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(BASE);P=BASE.P
    CONTRACT=json.loads((HERE/'contract.json').read_text(encoding='utf-8'))
need=P.need
STAGES=tuple(CONTRACT['stages'])
need([(row['name'],row['role']) for row in STAGES]==[('B-create','candidate'),('D-disabled','baseline'),('B-restored','candidate')], 'M6_D_FIXED_THREE_STAGES_REQUIRED')
need(CONTRACT['policy']['profilePrefix']=='multizen-xray-m6-disabled-' and CONTRACT['budgets']['extensionSeconds']==1000,'M6_D_FIXED_POLICY_AND_BUDGET_REQUIRED')
need([row['packageRole'] for row in STAGES]==['B','D','B'] and [row['disabled'] for row in STAGES]==[False,True,False]
     and CONTRACT['budgets']['stageSeconds']==180 and CONTRACT['budgets']['cleanupSeconds']==60
     and CONTRACT['policy']['mutations']==6 and CONTRACT['policy']['maximumActiveProfiles']==1,'M6_D_FIXED_SCENARIO_REQUIRED')

def task_uuid(value):
    parsed = uuid.UUID(value)
    need(parsed.version == 4 and str(parsed) == value, 'M6_CANONICAL_TASK_UUID_REQUIRED')
    return value


def exact_path(value):
    need(isinstance(value, str) and value.startswith('/') and not any(c in value for c in '\\"\n\r\0*?[]{}')
         and all(part not in ('', '.', '..') for part in value.split('/')[1:]), 'M6_EXACT_EXECUTABLE_PATH_REQUIRED')
    return value


class ExactRoundtripSpec:
    """Closed internal role factory; no change to the legacy ProfileSpec regex."""
    def __init__(self, task_id, role, executable):
        need(role in ('baseline', 'candidate'), 'M6_FIXED_PACKAGE_ROLE_REQUIRED')
        self.task_id, self.package_role, self.executable = task_uuid(task_id), role, exact_path(executable)
        self.name = CONTRACT['policy']['profilePrefix'] + self.task_id + ('-d' if role == 'baseline' else '-b')
        self.path = Path('/etc/apparmor.d') / self.name

    def render(self, attach):
        need(attach == self.executable, 'M6_BOUND_ATTACH_PATH_CHANGED')
        return 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile ' + self.name + ' "' + attach + '" flags=(unconfined) {\n  userns,\n}\n'


class RoundtripRevisionLedger(P.RevisionLedger):
    ORDER = [('add', 'electron'), ('remove', 'electron')] * 3

    def __init__(self, task_id, bindings, root=None):
        super().__init__(root)
        self.task_id = task_uuid(task_id)
        need(set(bindings) == {'baseline', 'candidate'}, 'M6_BOTH_PACKAGE_BINDINGS_REQUIRED')
        self.bindings = copy.deepcopy(bindings)
        for role, row in self.bindings.items():
            exact_path(row['executable'])
            need(re.fullmatch('[0-9a-f]{64}', row['receiptSha256']), 'M6_FROZEN_PACKAGE_RECEIPT_REQUIRED')
        need(self.bindings['baseline']['executable'] != self.bindings['candidate']['executable'], 'M6_DISTINCT_PACKAGE_PATHS_REQUIRED')

    def begin(self, operation, lease):
        spec = lease.spec
        need(isinstance(spec, ExactRoundtripSpec) and spec.task_id == self.task_id, 'M6_INTERNAL_EXACT_SPEC_REQUIRED')
        if self.aborting:
            need(operation == 'remove', 'M6_ABORT_CANNOT_ADD_A_PROFILE')
            stage_index = self.active['electron'].m6_stage_index if 'electron' in self.active else -1
        else: stage_index = len(self.entries) // 2
        need(0 <= stage_index < 3 and spec.package_role == STAGES[stage_index]['role'], 'M6_POLICY_STAGE_ROLE_MISMATCH')
        binding = self.bindings[spec.package_role]
        need(lease.attach == spec.executable == binding['executable'], 'M6_POLICY_PACKAGE_PATH_CHANGED')
        if operation == 'add': lease.m6_stage_index = stage_index
        else: need(lease.m6_stage_index == stage_index, 'M6_POLICY_GENERATION_CHANGED')
        super().begin(operation, lease)
        self.pending.update(stageIndex=stage_index, stage=STAGES[stage_index]['name'], packageRole=spec.package_role,
            packageReceiptSha256=binding['receiptSha256'], operationId=self.task_id + ':' + str(len(self.entries) + 1))

    def report(self):
        value = super().report()
        return {**value, 'status': 'PASS_M6_DISABLED_POLICY_REVISION_LEDGER' if value['status'] == 'PASS_POLICY_REVISION_LEDGER' else 'FAIL_M6_DISABLED_POLICY_REVISION_LEDGER',
                'taskRunId': self.task_id, 'stageCount': 3, 'legacyMountedOrderChanged': False, 'ababOrderChanged': False}


def validate_ledger(report, task_id, bindings):
    need(report['status'] == 'PASS_M6_DISABLED_POLICY_REVISION_LEDGER' and report['taskRunId'] == task_uuid(task_id)
         and report['activeRoles'] == [] and report['pending'] is None and report['legacyMountedOrderChanged'] is False and report['ababOrderChanged'] is False
         and len(report['entries']) == 6 and type(report['initialRevision']) is int, 'M6_D_COMPLETE_SIX_STEP_LEDGER_REQUIRED')
    previous = '0' * 64; revision = report['initialRevision']; active = {}
    for index, entry in enumerate(report['entries']):
        stage = STAGES[index // 2]; binding = bindings[stage['role']]
        spec = ExactRoundtripSpec(task_id, stage['role'], binding['executable'])
        body = {key:value for key,value in entry.items() if key != 'sha256'}
        need(entry['sha256'] == P.sha(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode())
             and entry['seq'] == index + 1 and entry['previousSha256'] == previous and entry['beforeRevision'] == revision
             and entry['afterRevision'] == revision + 1 and not entry['aborting'], 'M6_LEDGER_CHAIN_OR_REVISION_CHANGED')
        need((entry['operation'], entry['role']) == RoundtripRevisionLedger.ORDER[index]
             and entry['stageIndex'] == index // 2 and entry['stage'] == stage['name'] and entry['packageRole'] == stage['role']
             and entry['operationId'] == task_id + ':' + str(index + 1) and entry['packageReceiptSha256'] == binding['receiptSha256']
             and entry['profileName'] == spec.name and entry['attachPath'] == binding['executable'], 'M6_LEDGER_STAGE_BINDING_CHANGED')
        need(entry['before'] == active, 'M6_LEDGER_BEFORE_STATE_CHANGED')
        if index % 2 == 0:
            need(set(entry['after']) == {'electron'}, 'M6_ONE_ACTIVE_PROFILE_REQUIRED')
            active = entry['after']; state = active['electron']; compiled = state['compiledPolicy']; kernel = state['kernelIdentity']; policy = kernel['policy']
            need(compiled['status'] == 'PASS_SINGLE_COMPILED_POLICY' and compiled['profileName'] == spec.name
                 and compiled['sourceTextSha256'] == state['fileIdentity']['sha256'] == P.sha(spec.render(spec.executable).encode())
                 and kernel['revision'] == revision + 1 and kernel['loaded'] == [{'name':spec.name,'mode':'unconfined'}]
                 and policy['name'] == spec.name and policy['mode'] == 'unconfined' and policy['attach'] in (spec.executable, '<unknown>')
                 and policy['sha256'] == compiled['kernelProfileSha256'], 'M6_EXACT_COMPILED_KERNEL_BINDING_REQUIRED')
        else:
            need(entry['after'] == {}, 'M6_PROFILE_REMOVAL_NOT_PROVED'); active = {}
        revision += 1; previous = entry['sha256']
    need(report['finalRevision'] == revision and not active, 'M6_FINAL_NAMESPACE_STATE_CHANGED')



if '_D_NATIVE_POLICY_SOURCE' not in globals():
    class ActorLeaseOrder(BASE.ActorLeaseOrder):
        def __init__(self,task_id,bindings,owner_uid,harness,strategy,clock=time.monotonic):
            started=clock();super().__init__(task_id,bindings,owner_uid,harness,strategy,clock)
            self.deadline=min(self.deadline,started+CONTRACT['budgets']['extensionSeconds'])

        def begin(self,stage):
            need(self.failed is None and self.current is None and self.index<3 and stage==STAGES[self.index]['name'],'M6_D_STAGE_ORDER_OR_FAILURE')
            need(self.clock()<self.deadline,'M6_ABSOLUTE_RUN_DEADLINE')
            self.current={'stage':stage,'role':STAGES[self.index]['role'],'actors':{},'stopped':set(),'leaseReady':False,
                'observedMain':False,'harnessStopped':False,'ending':False,
                'deadline':min(self.deadline,self.clock()+CONTRACT['budgets']['stageSeconds'])}
            self.note('begin-stage',stage=stage)

        def ready(self,proof):
            current=self.current
            need(current is not None and not current['leaseReady'] and self.failed is None,'M6_LEASE_READY_ORDER')
            need(self.clock()<current['deadline'],'M6_ABSOLUTE_STAGE_DEADLINE')
            if self.strategy=='scoped-apparmor':
                expected=ExactRoundtripSpec(self.task_id,current['role'],self.bindings[current['role']]['executable'])
                need(proof['status']=='ACTIVE_TASK_APPARMOR' and proof['attachPath']==expected.executable
                    and proof['compiledPolicy']['profileName']==expected.name,'M6_D_EXACT_STAGE_LEASE_REQUIRED')
            else:need(proof=={'status':'NATIVE_USERNS_NO_POLICY','policyMutations':0},'M6_NO_UNNEEDED_POLICY_REQUIRED')
            current['leaseReady']=True;self.note('lease-ready',stage=current['stage'])

        def report(self):
            value=super().report()
            passed=self.failed is None and self.index==3 and self.current is None
            return {**value,'status':'PASS_LOGICAL_ACTOR_LEASE_ORDER' if passed else 'INCOMPLETE_LOGICAL_ACTOR_LEASE_ORDER',
                'scenario':'B-D-B','stageCount':3,'ababOrderChanged':False}
