"""B-D-B adapter: inherited Linux loop/actor/port/cleanup, fixed new admission."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

HERE=Path(__file__).resolve().parent;ROOT=HERE.parents[4]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,path);value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
BASE=load('m6_d_audited_linux_controller',HERE.parent/'linux/roundtrip-ci.py')
POLICY=load('m6_d_exact_policy',HERE/'policy.py');S,P=POLICY.S,POLICY.P;need=P.need


def enabled(environment=None):
    value=(os.environ if environment is None else environment).get('XRAY_M6_LINUX_DISABLED','0')
    need(value in ('0','1'),'M6_D_EXPLICIT_MODE_REQUIRED');return value=='1'


def session_budget(original,environment=None):
    if not enabled(environment):return dict(original)
    extra=S.CONTRACT['budgets']['extensionSeconds']
    return {**original,'sessionSeconds':original['sessionSeconds']+extra,'sessionMaxSeconds':original['sessionMaxSeconds']+extra,
        'jobMinutes':original['jobMinutes']+(extra+59)//60,'m6DisabledSeconds':extra}


def source_files(before):
    frozen=BASE.source_files(before)
    names={path.relative_to(ROOT).as_posix() for path in HERE.iterdir() if path.is_file() and path.suffix in ('.py','.mjs','.json')}
    names.update('scripts/xray-cross-platform/m6/compatibility/'+name for name in ('disabled/source-variant.mjs','disabled/runtime-contract.mjs',
        'baseline-support.mjs','posix/prepare-macos-baseline.mjs','posix/mac-baseline-ci.mjs'))
    names.add('scripts/xray-cross-platform/m4/installation/windows/updater-config.mjs')
    for name in sorted(names):
        raw=(ROOT/name).read_bytes();need(subprocess.check_output(['git','show',before['sourceCommit']+':'+name],cwd=ROOT,timeout=30)==raw,'M6_D_SOURCE_NOT_EXACT_COMMIT:'+name)
        frozen[name]=hashlib.sha256(raw).hexdigest()
    return frozen


class Coordinator(BASE.Coordinator):
    def __init__(self,runner):
        need(sys.platform=='linux' and os.getuid()==os.geteuid()>0 and os.environ.get('GITHUB_ACTIONS')=='true'
            and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted' and os.environ.get('GITHUB_JOB')=='linux-product','M6_D_NATIVE_PRIVATE_JOB_REQUIRED')
        need(enabled() and runner.PRODUCT_PHASE=='m5' and runner.KEY in S.CONTRACT['targets'],'M6_D_EXPLICIT_IN_SESSION_REQUEST_REQUIRED')
        need(not any(os.environ.get(name) for name in ('GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN','NODE_OPTIONS','ELECTRON_RUN_AS_NODE')),'M6_CREDENTIAL_OR_NODE_INJECTION_REFUSED')
        self.runner=runner;self.started=time.monotonic();self.deadline=self.started+S.CONTRACT['budgets']['extensionSeconds'];self.work_deadline=self.deadline-70
        self.output=runner.OUT/'m6-disabled';need(not self.output.exists(),'M6_D_NEW_REPORT_DIRECTORY_REQUIRED')
        self.task_id=str(uuid.uuid4());self.task=HERE/'.runtime/roundtrip'/self.task_id;self.data=self.task/'userData'
        before=runner.read(runner.OUT/'environment.json');session=runner.read(runner.OUT/'session-context.json');preflight=runner.read(runner.OUT/'sandbox-preflight.json')
        self.frozen=source_files(before)
        self.context={'root':str(ROOT),'target':runner.KEY,'sourceCommit':before['sourceCommit'],'runId':os.environ['GITHUB_RUN_ID'],
            'runAttempt':os.environ['GITHUB_RUN_ATTEMPT'],'taskRunId':self.task_id,'requestingUid':os.getuid(),'runnerTemp':str(Path(os.environ['RUNNER_TEMP']).resolve(strict=True)),
            'sessionId':os.environ['XRAY_M5_SESSION_ID'],'dbusAddressSha256':hashlib.sha256(os.environ['DBUS_SESSION_BUS_ADDRESS'].encode()).hexdigest(),
            'display':os.environ['DISPLAY'],'homeSha256':hashlib.sha256(os.environ['HOME'].encode()).hexdigest(),
            'strategy':preflight['engineStrategy'],'controllerIdentity':POLICY.process_identity(os.getpid()),'scenario':'B-D-B'}
        need(self.context['sessionId']==session['sessionId'] and self.context['sourceCommit']==os.environ['GITHUB_SHA'],'M6_D_SAME_VERIFIER_AND_SESSION_REQUIRED')
        self.snapshot=self.snapshot_inputs()
        self.owner={'kind':'M6_LINUX_DISABLED_OWNED_DATA',**{key:self.context[key] for key in ('sourceCommit','target','runId','runAttempt','taskRunId','requestingUid','sessionId')},'data':str(self.data)}
        self.output.mkdir();(self.output/'allocation.json').write_text(json.dumps({'taskDirectory':str(self.task),'owner':self.owner})+'\n',encoding='utf-8')
        self.task.mkdir(parents=True,mode=0o700);self.data.mkdir(mode=0o700);(self.task/'owner.json').write_text(json.dumps(self.owner)+'\n',encoding='utf-8')
        self.policy=None;self.child=None;self.harness=None;self.order=None;self.cleanup_deadline=None;self.current_stage=None;self.fixture_actors=[]
        self.report={'schemaVersion':1,'kind':'M6_LINUX_DISABLED_CONTROLLER','status':'FAIL_M6_LINUX_CONTROLLER','platformKey':runner.KEY,
            'sourceCommit':self.context['sourceCommit'],'runId':self.context['runId'],'runAttempt':self.context['runAttempt'],'sessionId':self.context['sessionId'],
            'taskRunId':self.task_id,'disabledCommit':self.snapshot['disabledCommit'],'scenario':'B-D-B','cleanupErrors':[],'stages':[],
            'policyCleanupConfirmed':False,'privateSessionClosure':'DEFERRED_TO_M5_OUTER_GATE'}

    def harness_command(self,path):return [str(self.runner.NODE),str(HERE/'run-linux.mjs'),'--session',str(path)]
    def read_runtime_report(self):return POLICY.read_json(self.output/'runtime.json')
    def snapshot_inputs(self):return POLICY.snapshot_inputs(self.context)
    def validate_ledger(self,ledger):S.validate_ledger(ledger,self.task_id,self.snapshot['bindings'])
    def check_runtime_report(self,raw):
        need(raw['result']=='PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP' and raw['cleanupErrors']==[]
             and raw.get('fixtureReclamation',{}).get('confirmed') is True and raw.get('sourceGuardsVerified') is True
             and raw['disabledCommit']==self.snapshot['disabledCommit'] and raw['sessionId']==self.context['sessionId']
             and [row['name'] for row in raw['stages']]==['B-create','D-disabled','B-restored']
             and all(row['leaseReleaseStatus']=='CONFIRMED' for row in raw['stages']),'M6_D_RAW_RUNTIME_NOT_PASSED')

    def operation(self,message):
        if message['op']!='admit':return super().operation(message)
        need(self.order is None and time.monotonic()-self.started<=120 and len(self.fixture_actors)==1,'M6_D_ONE_BOUNDED_ADMISSION_REQUIRED')
        path=self.output/'admission.json';need(P.file_identity(path)['sha256']==message['sha256'],'M6_D_ADMISSION_FILE_CHANGED')
        admitted=POLICY.read_json(path)
        need(admitted['status']=='PASS_LINUX_DISABLED_METADATA_BINDING' and admitted['nativeAcceptance'] is False
             and admitted['taskRunId']==self.task_id and admitted['sourceCommit']==self.context['sourceCommit']
             and admitted['platformKey']==self.runner.KEY and admitted['runId']==self.context['runId'] and admitted['runAttempt']==self.context['runAttempt']
             and admitted['disabledCommit']==self.snapshot['disabledCommit'],'M6_D_BOUND_NODE_ADMISSION_REQUIRED')
        need(admitted['bindings']=={role:{key:row[key] for key in ('executable','receiptSha256')} for role,row in self.snapshot['bindings'].items()},'M6_D_ADMISSION_PATHS_CHANGED')
        need(self.snapshot_inputs()==self.snapshot,'M6_D_INPUT_CHANGED_DURING_ADMISSION')
        self.order=S.ActorLeaseOrder(self.task_id,self.snapshot['bindings'],self.context['requestingUid'],self.harness,self.context['strategy'])
        if self.context['strategy']=='scoped-apparmor':
            self.policy=POLICY.Controller(self.context,self.snapshot,self.harness,self.output,self.deadline,self.frozen);self.policy.start()
        self.report['admissionSha256']=message['sha256'];return {'ready':True,'strategy':self.context['strategy']}


def run_in_session(runner):
    if not enabled():return 0
    try:
        controller=Coordinator(runner);report=controller.execute();passed=report['status']=='PASS_M6_LINUX_CONTROLLER'
        raw=controller.read_runtime_report() if (controller.output/'runtime.json').is_file() else {}
        gate={'schemaVersion':1,'kind':'M6_SAME_SESSION_LINUX_DISABLED_POLICY_ROUNDTRIP_GATE','status':'PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP' if passed else 'FAIL',
            'platformKey':runner.KEY,'sourceCommit':controller.context['sourceCommit'],'runId':controller.context['runId'],'runAttempt':controller.context['runAttempt'],
            'sessionId':controller.context['sessionId'],'disabledCommit':controller.snapshot['disabledCommit'],
            'checks':[{'name':'fixed B-D-B in the current M5 session with complete actor/policy cleanup','passed':passed}],
            'sourceSha256':controller.frozen,'runtimeSha256':P.file_identity(controller.output/'runtime.json')['sha256'] if raw else None,
            'controllerSha256':P.file_identity(controller.output/'controller.json')['sha256'],
            'preparationSha256':controller.snapshot['reportFiles']['preparation']['identity']['sha256'],
            'fixtureReclamation':{'confirmed':report.get('fixtureCleanupConfirmed') is True},'policyCleanupConfirmed':report['policyCleanupConfirmed'],
            'inputsAndSourcesUnchanged':report.get('inputsAndSourcesUnchanged',False),'cleanupErrors':report['cleanupErrors'],
            'privateSessionClosure':'DEFERRED_TO_M5_OUTER_GATE','compatibilityResult':raw.get('result','NOT_EXECUTED')}
        (controller.output/'gate.json').write_text(json.dumps(BASE.portable(gate),ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        return 0 if passed else 2
    except Exception as error:
        output=runner.OUT/'m6-disabled';output.mkdir(exist_ok=True)
        with (output/'admission-failure.json').open('x',encoding='utf-8') as stream:
            json.dump({'status':'FAIL_M6_LINUX_DISABLED_ADMISSION','type':type(error).__name__,'reason':str(error)},stream)
        return 2
