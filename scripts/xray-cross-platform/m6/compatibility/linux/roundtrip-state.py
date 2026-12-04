"""Pure M6 actor/lease ordering over the existing strict policy guards.

Importing or constructing these objects does not inspect or mutate the OS.
Native admission and frozen-worker wiring are separate, explicitly scoped steps.
"""
import copy
import importlib.util
import json
from pathlib import Path, PurePosixPath
import re
import time
from types import SimpleNamespace
import uuid

if '_M6_BASE_POLICY_SOURCE' in globals():
    _native = {'__name__': 'm6_frozen_base_policy'}
    exec(compile(_M6_BASE_POLICY_SOURCE, '<frozen-base-policy>', 'exec'), _native)
    P = SimpleNamespace(**_native)
    CONTRACT = json.loads(_M6_ROUNDTRIP_CONTRACT)
else:
    HERE = Path(__file__).resolve().parent
    _spec = importlib.util.spec_from_file_location('m6_roundtrip_base_policy', HERE.parents[2] / 'm5/linux/apparmor-policy.py')
    P = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(P)
    CONTRACT = json.loads((HERE / 'roundtrip-contract.json').read_text(encoding='utf-8'))

need = P.need
STAGES = tuple(CONTRACT['stages'])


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
        self.name = CONTRACT['policy']['profilePrefix'] + self.task_id + ('-a' if role == 'baseline' else '-b')
        self.path = Path('/etc/apparmor.d') / self.name

    def render(self, attach):
        need(attach == self.executable, 'M6_BOUND_ATTACH_PATH_CHANGED')
        return 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile ' + self.name + ' "' + attach + '" flags=(unconfined) {\n  userns,\n}\n'


class RoundtripRevisionLedger(P.RevisionLedger):
    ORDER = [('add', 'electron'), ('remove', 'electron')] * 4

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
        need(0 <= stage_index < 4 and spec.package_role == STAGES[stage_index]['role'], 'M6_POLICY_STAGE_ROLE_MISMATCH')
        binding = self.bindings[spec.package_role]
        need(lease.attach == spec.executable == binding['executable'], 'M6_POLICY_PACKAGE_PATH_CHANGED')
        if operation == 'add': lease.m6_stage_index = stage_index
        else: need(lease.m6_stage_index == stage_index, 'M6_POLICY_GENERATION_CHANGED')
        super().begin(operation, lease)
        self.pending.update(stageIndex=stage_index, stage=STAGES[stage_index]['name'], packageRole=spec.package_role,
            packageReceiptSha256=binding['receiptSha256'], operationId=self.task_id + ':' + str(len(self.entries) + 1))

    def report(self):
        value = super().report()
        return {**value, 'status': 'PASS_M6_POLICY_REVISION_LEDGER' if value['status'] == 'PASS_POLICY_REVISION_LEDGER' else 'FAIL_M6_POLICY_REVISION_LEDGER',
                'taskRunId': self.task_id, 'stageCount': 4, 'legacyMountedOrderChanged': False}


def validate_ledger(report, task_id, bindings):
    need(report['status'] == 'PASS_M6_POLICY_REVISION_LEDGER' and report['taskRunId'] == task_uuid(task_id)
         and report['activeRoles'] == [] and report['pending'] is None and report['legacyMountedOrderChanged'] is False
         and len(report['entries']) == 8 and type(report['initialRevision']) is int, 'M6_COMPLETE_EIGHT_STEP_LEDGER_REQUIRED')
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


class ActorLeaseOrder:
    """A logical gate; native callers must independently observe every identity."""
    def __init__(self, task_id, bindings, owner_uid, harness, strategy, clock=time.monotonic):
        self.task_id, self.bindings = task_uuid(task_id), copy.deepcopy(bindings)
        need(set(bindings) == {'baseline', 'candidate'} and type(owner_uid) is int and owner_uid > 0, 'M6_ACTOR_OWNER_REQUIRED')
        need(strategy in ('native-userns', 'scoped-apparmor'), 'M6_VERIFIED_STRATEGY_REQUIRED')
        need(type(harness['pid']) is int and harness['pid'] > 1 and re.fullmatch('[1-9][0-9]*', harness['start']), 'M6_SAVED_HARNESS_REQUIRED')
        self.owner_uid, self.harness, self.strategy, self.clock = owner_uid, copy.deepcopy(harness), strategy, clock
        for binding in self.bindings.values():
            exact_path(binding['executable'])
            for path in binding.get('childExecutables', []): exact_path(path)
            for name in ('host', 'core'):
                if name in binding: exact_path(binding[name])
        self.deadline = clock() + CONTRACT['budgets']['extensionSeconds']
        self.index = 0; self.current = None; self.failed = None; self.completed = []; self.events = []

    def note(self, event, **fields):
        need(len(self.events) < 256, 'M6_ACTOR_EVENT_LIMIT')
        self.events.append({'seq': len(self.events) + 1, 'event': event, **fields})

    def begin(self, stage):
        need(self.failed is None and self.current is None and self.index < 4
             and stage == STAGES[self.index]['name'], 'M6_STAGE_ORDER_OR_FAILURE')
        need(self.clock() < self.deadline, 'M6_ABSOLUTE_RUN_DEADLINE')
        self.current = {'stage': stage, 'role': STAGES[self.index]['role'], 'actors': {}, 'stopped': set(),
            'leaseReady': False, 'observedMain': False, 'harnessStopped': False, 'ending': False,
            'deadline': min(self.deadline, self.clock() + CONTRACT['budgets']['stageSeconds'])}
        self.note('begin-stage', stage=stage)

    def ready(self, proof):
        current = self.current
        need(current is not None and not current['leaseReady'] and self.failed is None, 'M6_LEASE_READY_ORDER')
        need(self.clock() < current['deadline'], 'M6_ABSOLUTE_STAGE_DEADLINE')
        if self.strategy == 'scoped-apparmor':
            expected = ExactRoundtripSpec(self.task_id, current['role'], self.bindings[current['role']]['executable'])
            need(proof['status'] == 'ACTIVE_TASK_APPARMOR' and proof['attachPath'] == expected.executable
                 and proof['compiledPolicy']['profileName'] == expected.name, 'M6_EXACT_STAGE_LEASE_REQUIRED')
        else: need(proof == {'status': 'NATIVE_USERNS_NO_POLICY', 'policyMutations': 0}, 'M6_NO_UNNEEDED_POLICY_REQUIRED')
        current['leaseReady'] = True; self.note('lease-ready', stage=current['stage'])

    def register(self, actor):
        current = self.current
        need(current is not None and current['leaseReady'] and not current['harnessStopped'] and not current['ending']
             and (self.failed is None or current.get('cleanupDeadline') and actor.get('kind')!='product-main'), 'M6_REGISTER_BEFORE_READY_OR_AFTER_STOP')
        need(self.clock() < current.get('cleanupDeadline',current['deadline']), 'M6_ABSOLUTE_STAGE_DEADLINE')
        need(type(actor['pid']) is int and actor['pid'] > 1 and re.fullmatch('[1-9][0-9]*', actor['start'])
             and actor['uid'] == self.owner_uid and type(actor['device']) is int and type(actor['inode']) is int, 'M6_NATIVE_ACTOR_IDENTITY_REQUIRED')
        key = (actor['pid'], actor['start']); kind = actor['kind']
        need(kind in CONTRACT['actorKinds'], 'M6_FIXED_ACTOR_KIND_REQUIRED')
        if kind == 'product-main':
            need(not any(row['kind'] == kind for row in current['actors'].values()) and actor['parentPid'] == self.harness['pid']
                 and actor['group'] == actor['session'] == actor['pid'], 'M6_OWNED_MAIN_GROUP_REQUIRED')
        else:
            need(any(row['pid'] == actor['parentPid'] and (row['pid'], row['start']) not in current['stopped'] for row in current['actors'].values()), 'M6_SAVED_LIVE_PARENT_REQUIRED')
        need(key not in current['actors'] and len(current['actors']) < 128, 'M6_DUPLICATE_OR_EXCESS_ACTOR')
        # Save owned PID/start before checking role/path, so a failed validation
        # does not discard the identity needed for conservative owned cleanup.
        current['actors'][key] = copy.deepcopy(actor); self.note('registered', stage=current['stage'], pid=actor['pid'], start=actor['start'], kind=kind)
        binding = self.bindings[current['role']]
        allowed = ([binding['executable'], *binding.get('childExecutables', [])] if kind == 'application-child'
                   else [binding['executable']] if kind == 'product-main' else [binding.get('core' if kind == 'core' else 'host')])
        if actor['executable'] not in allowed:
            self.abort('M6_ACTOR_EXECUTABLE_OR_ROLE_CHANGED'); raise RuntimeError('M6_ACTOR_EXECUTABLE_OR_ROLE_CHANGED')

    def observe_main(self, observed):
        current = self.current; need(current is not None and self.failed is None, 'M6_OBSERVATION_ORDER')
        need(self.clock() < current['deadline'], 'M6_ABSOLUTE_STAGE_DEADLINE')
        key = (observed['pid'], observed['start'])
        need(key in current['actors'] and current['actors'][key]['kind'] == 'product-main'
             and observed['status'] in ('PASS_OWNED_MAIN_LAUNCH', 'PASS_OWNED_CHROMIUM_APPARMOR_ATTACHMENT')
             and observed['sandboxDisableSwitchPresent'] is False, 'M6_INDEPENDENT_MAIN_OBSERVATION_REQUIRED')
        current['observedMain'] = True; self.note('observed-main', stage=current['stage'], pid=key[0], start=key[1])

    def stop_harness(self, identity, confirmed):
        need(identity == self.harness and confirmed is True and self.current is not None, 'M6_HARNESS_EXIT_UNCONFIRMED')
        self.current['harnessStopped'] = True; self.note('harness-stopped', stage=self.current['stage'])

    def stopped(self, pid, start, observation, port_bindable=None):
        current = self.current; key = (pid, start)
        need(current is not None and key in current['actors'] and observation.get('pid') == pid
             and observation.get('status') in ('missing', 'different', 'same-stopped'), 'M6_ACTOR_EXIT_UNCONFIRMED')
        if observation['status'] == 'same-stopped': need(observation.get('start') == start, 'M6_STOPPED_IDENTITY_MISMATCH')
        if current['actors'][key].get('port'): need(port_bindable is True, 'M6_OWNED_PORT_NOT_RECLAIMED')
        current['stopped'].add(key); self.note('actor-stopped', stage=current['stage'], pid=pid, start=start)

    def can_release(self):
        current = self.current
        need(current is not None and current['leaseReady'] and current['actors'] and current['observedMain']
             and current['stopped'] == set(current['actors']), 'M6_LIVE_OR_UNOBSERVED_STAGE_ACTORS')
        if self.failed is not None: need(current['harnessStopped'], 'M6_FAILED_HARNESS_MAY_STILL_SPAWN')
        current['ending'] = True
        return True

    def released(self, proof):
        self.can_release()
        need(self.failed is None and proof['confirmed'] is True and not proof.get('forcedBrowserTermination')
             and (self.strategy == 'native-userns' or proof.get('kernelUnloaded') is True), 'M6_NORMAL_LEASE_RELEASE_REQUIRED')
        current = self.current
        self.completed.append({'stage': current['stage'], 'role': current['role'], 'actors': list(current['actors'].values()), 'cleanup': copy.deepcopy(proof)})
        self.note('lease-released', stage=current['stage']); self.current = None; self.index += 1

    def abort(self, reason):
        if self.failed is None:
            self.failed = reason
            if len(self.events) < 256: self.note('failed', reason=reason)

    def report(self):
        passed = self.failed is None and self.index == 4 and self.current is None
        return {'status': 'PASS_LOGICAL_ACTOR_LEASE_ORDER' if passed else 'INCOMPLETE_LOGICAL_ACTOR_LEASE_ORDER',
            'taskRunId': self.task_id, 'completed': self.completed, 'events': self.events, 'failure': self.failed,
            'current':None if self.current is None else {key:value for key,value in self.current.items() if key not in ('actors','stopped')}
                | {'actors':list(self.current['actors'].values()),'stopped':[{'pid':pid,'start':start} for pid,start in sorted(self.current['stopped'])]},
            'nativeAcceptance': False, 'policyMutationsExecutedByStateMachine': 0}
