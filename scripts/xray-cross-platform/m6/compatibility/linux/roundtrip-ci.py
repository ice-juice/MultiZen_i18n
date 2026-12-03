"""One ordinary-user M6 controller inside the still-open M5 private session."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys
import time
import uuid

HERE=Path(__file__).resolve().parent;ROOT=HERE.parents[4]
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
POLICY=load('m6_scoped_roundtrip_policy',HERE/'roundtrip-policy.py');S,P=POLICY.S,POLICY.P;need=P.need
PROCESS=load('m6_saved_process_identity',ROOT/'scripts/xray-cross-platform/m5/installation/support.py')
PORTS=load('m6_linux_port_reclamation',HERE/'roundtrip-ports.py')


def enabled(environment=None):
    value=(os.environ if environment is None else environment).get('XRAY_M6_LINUX_ROUNDTRIP','0')
    need(value in ('0','1'),'M6_EXPLICIT_ROUNDTRIP_MODE_REQUIRED');return value=='1'


def session_budget(original,environment=None):
    if not enabled(environment):return dict(original)
    extra=S.CONTRACT['budgets']['extensionSeconds']
    return {**original,'sessionSeconds':original['sessionSeconds']+extra,'sessionMaxSeconds':original['sessionMaxSeconds']+extra,
            'jobMinutes':original['jobMinutes']+(extra+59)//60,'m6RoundtripSeconds':extra}


def portable(value):
    if isinstance(value,str):return value.replace(str(ROOT),'<repo>')
    if isinstance(value,list):return [portable(item) for item in value]
    if isinstance(value,dict):return {key:portable(item) for key,item in value.items()}
    return value


def observe_actor(saved):
    """Keep real absence, PID reuse, zombies and unknown observation distinct."""
    try:row=PROCESS.process_identity(saved['pid'])
    except (FileNotFoundError,ProcessLookupError):
        # A zombie has no exe link, but still has a readable /proc stat identity.
        try:row=PROCESS.process_stat((Path('/proc')/str(saved['pid'])/'stat').read_text())
        except (FileNotFoundError,ProcessLookupError):return {'pid':saved['pid'],'status':'missing'}
        if row['start']!=saved['start']:return {**row,'status':'different'}
        need(row['state'] in ('Z','X'),'M6_ACTOR_EXECUTABLE_UNOBSERVABLE')
        return {**row,'status':'same-stopped'}
    if row['start']!=saved['start']:return {**row,'status':'different'}
    need(all(row[key]==saved[key] for key in ('pid','device','inode','uid')),'M6_SAVED_ACTOR_IDENTITY_CHANGED')
    return {**row,'status':'same-stopped' if row['state'] in ('Z','X') else 'same-running'}


def source_files(before):
    names=set(before['sourceSha256'])
    names.update(path.relative_to(ROOT).as_posix() for path in HERE.iterdir() if path.is_file() and path.suffix in ('.py','.mjs','.json'))
    names.update('scripts/xray-cross-platform/m6/compatibility/'+name for name in ('inputs.mjs','roundtrip-contract.mjs',
        'posix/contract.mjs','posix/roundtrip-contract.mjs','posix/mac-package.mjs','posix/ciphertext-snapshot.py'))
    names.update(('scripts/xray-cross-platform/m4/product/process-observer.c',
        'scripts/xray-cross-platform/m4/product/package-negatives.mjs',
        'apps/desktop/scripts/fixtures/xray-app-peers.mjs','apps/desktop/tests/fixtures/networkServers.ts',
        'apps/desktop/tests/fixtures/network-test-key.pem','apps/desktop/tests/fixtures/network-geo-cert.pem',
        'apps/desktop/tests/fixtures/network-test-cert.pem'))
    frozen={}
    for name in sorted(names):
        data=(ROOT/name).read_bytes();checksum=hashlib.sha256(data).hexdigest()
        need(name not in before['sourceSha256'] or before['sourceSha256'][name]==checksum,'M6_EXISTING_M5_SOURCE_CHANGED')
        original=subprocess.check_output(['git','show',before['sourceCommit']+':'+name],cwd=ROOT,timeout=30)
        need(original==data,'M6_SOURCE_NOT_EXACT_COMMIT:'+name);frozen[name]=checksum
    return frozen


class Coordinator:
    def __init__(self,runner):
        need(sys.platform=='linux' and os.getuid()==os.geteuid()>0 and os.environ.get('GITHUB_ACTIONS')=='true'
             and os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted' and os.environ.get('GITHUB_JOB')=='linux-product','M6_NATIVE_PRIVATE_JOB_REQUIRED')
        need(enabled() and runner.PRODUCT_PHASE=='m5' and runner.KEY in S.CONTRACT['targets'],'M6_EXPLICIT_IN_SESSION_REQUEST_REQUIRED')
        need(not any(os.environ.get(name) for name in ('GH_TOKEN','GITHUB_TOKEN','XRAY_ENGINE_GITHUB_TOKEN','NODE_OPTIONS','ELECTRON_RUN_AS_NODE')),'M6_CREDENTIAL_OR_NODE_INJECTION_REFUSED')
        self.runner=runner;self.started=time.monotonic();self.deadline=self.started+S.CONTRACT['budgets']['extensionSeconds']
        self.work_deadline=self.deadline-S.CONTRACT['budgets']['workerCloseSeconds']
        self.output=runner.OUT/'m6-roundtrip';need(not self.output.exists(),'M6_NEW_REPORT_DIRECTORY_REQUIRED')
        self.task_id=str(uuid.uuid4());self.task=HERE/'.runtime/roundtrip'/self.task_id
        self.data=self.task/'userData'
        before=runner.read(runner.OUT/'environment.json');session=runner.read(runner.OUT/'session-context.json');preflight=runner.read(runner.OUT/'sandbox-preflight.json')
        self.frozen=source_files(before)
        self.context={'root':str(ROOT),'target':runner.KEY,'sourceCommit':before['sourceCommit'],'runId':os.environ['GITHUB_RUN_ID'],
            'runAttempt':os.environ['GITHUB_RUN_ATTEMPT'],'taskRunId':self.task_id,'requestingUid':os.getuid(),'runnerTemp':str(Path(os.environ['RUNNER_TEMP']).resolve(strict=True)),
            'sessionId':os.environ['XRAY_M5_SESSION_ID'],'dbusAddressSha256':hashlib.sha256(os.environ['DBUS_SESSION_BUS_ADDRESS'].encode()).hexdigest(),
            'display':os.environ['DISPLAY'],'homeSha256':hashlib.sha256(os.environ['HOME'].encode()).hexdigest(),
            'strategy':preflight['engineStrategy'],'controllerIdentity':POLICY.process_identity(os.getpid())}
        need(self.context['sessionId']==session['sessionId'] and self.context['sourceCommit']==os.environ['GITHUB_SHA'],'M6_SAME_VERIFIER_AND_SESSION_REQUIRED')
        self.snapshot=POLICY.snapshot_inputs(self.context)
        self.owner={'kind':'M6_LINUX_ROUNDTRIP_OWNED_DATA',**{key:self.context[key] for key in ('sourceCommit','target','runId','runAttempt','taskRunId','requestingUid','sessionId')},'data':str(self.data)}
        self.output.mkdir()
        (self.output/'allocation.json').write_text(json.dumps({'taskDirectory':str(self.task),'owner':self.owner})+'\n',encoding='utf-8')
        self.task.mkdir(parents=True,mode=0o700);self.data.mkdir(mode=0o700)
        (self.task/'owner.json').write_text(json.dumps(self.owner)+'\n',encoding='utf-8')
        self.policy=None;self.child=None;self.harness=None;self.order=None;self.cleanup_deadline=None;self.current_stage=None;self.fixture_actors=[]
        self.report={'schemaVersion':1,'status':'FAIL_M6_LINUX_CONTROLLER','platformKey':runner.KEY,'sourceCommit':self.context['sourceCommit'],
            'runId':self.context['runId'],'runAttempt':self.context['runAttempt'],'sessionId':self.context['sessionId'],'taskRunId':self.task_id,
            'cleanupErrors':[],'stages':[],'policyCleanupConfirmed':False,'privateSessionClosure':'DEFERRED_TO_M5_OUTER_GATE'}

    def save(self):
        (self.output/'controller.json').write_text(json.dumps(portable(self.report),ensure_ascii=False,indent=2)+'\n',encoding='utf-8')

    def harness_command(self,path):
        return [str(self.runner.NODE),str(HERE/'roundtrip-runner.mjs'),'--session',str(path)]

    def read_runtime_report(self):
        return POLICY.read_json(self.output/'roundtrip.json')

    def check_runtime_report(self,raw):
        need(raw['result']=='PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP' and raw['cleanupErrors']==[]
             and raw.get('fixtureCleanup',{}).get('confirmed') is True,'M6_RAW_ROUNDTRIP_NOT_PASSED')

    def validate_ledger(self,ledger):
        S.validate_ledger(ledger,self.task_id,self.snapshot['bindings'])

    def snapshot_inputs(self):
        return POLICY.snapshot_inputs(self.context)

    def actor(self,message,kind):
        need(type(message['pid']) is int and message['pid']>1 and isinstance(message['start'],str),'M6_SAVED_ACTOR_REQUIRED')
        value=PROCESS.process_identity(message['pid']);need(value['start']==message['start'],'M6_ACTOR_START_CHANGED')
        actor={**value,'kind':kind}
        if message.get('port') is not None:
            need(kind=='core' and type(message['port']) is int and 1024<=message['port']<=65535,'M6_CORE_PORT_REQUIRED');actor['port']=message['port']
            actor['networkNamespace']=PORTS.network_namespace(actor['pid'])
            need(actor['networkNamespace']==PORTS.network_namespace(os.getpid()) and observe_actor(actor)['status']=='same-running','M6_CORE_NAMESPACE_OR_IDENTITY_CHANGED')
        return actor

    def operation(self,message):
        op=message['op']
        if op=='register-fixtures':
            need(self.order is None and not self.fixture_actors and time.monotonic()-self.started<=120,'M6_ONE_BOUNDED_FIXTURE_REGISTRATION')
            need(isinstance(message.get('actors'),list) and len(message['actors'])==1,'M6_ONE_INDEPENDENT_CORE_REQUIRED')
            for row in message['actors']:
                actor=self.actor(row,'core')
                need(actor['uid']==self.context['requestingUid'] and actor['parentPid']==self.harness['pid']
                     and actor['group']==self.harness['group'] and actor['session']==self.harness['session'],'M6_OWNED_FIXTURE_GROUP_REQUIRED')
                self.fixture_actors.append(actor);self.report['fixtureActors']=self.fixture_actors
                need(actor['executable']==self.snapshot['bindings']['candidate']['core'] and actor.get('port'),'M6_EXACT_FIXTURE_CORE_REQUIRED')
            self.save();return {'registered':True}
        if op=='admit':
            need(self.order is None and time.monotonic()-self.started<=120,'M6_ONE_BOUNDED_ADMISSION_REQUIRED')
            need(len(self.fixture_actors)==1,'M6_REGISTERED_INDEPENDENT_PEER_REQUIRED')
            path=self.output/'admission.json';need(P.file_identity(path)['sha256']==message['sha256'],'M6_ADMISSION_FILE_CHANGED')
            admitted=POLICY.read_json(path)
            need(admitted['status']=='PASS_LINUX_ROUNDTRIP_METADATA_BINDING' and admitted['nativeAcceptance'] is False
                 and admitted['taskRunId']==self.task_id and admitted['sourceCommit']==self.context['sourceCommit']
                 and admitted['platformKey']==self.runner.KEY and admitted['runId']==self.context['runId'] and admitted['runAttempt']==self.context['runAttempt'],
                 'M6_BOUND_NODE_ADMISSION_REQUIRED')
            need(admitted['bindings']=={role:{key:row[key] for key in ('executable','receiptSha256')} for role,row in self.snapshot['bindings'].items()},'M6_ADMISSION_PATHS_CHANGED')
            need(POLICY.snapshot_inputs(self.context)==self.snapshot,'M6_INPUT_CHANGED_DURING_ADMISSION')
            self.order=S.ActorLeaseOrder(self.task_id,self.snapshot['bindings'],self.context['requestingUid'],self.harness,self.context['strategy'])
            if self.context['strategy']=='scoped-apparmor':
                self.policy=POLICY.Controller(self.context,self.snapshot,self.harness,self.output,self.deadline,self.frozen);self.policy.start()
            self.report['admissionSha256']=message['sha256'];return {'ready':True,'strategy':self.context['strategy']}
        need(self.order is not None,'M6_ADMISSION_REQUIRED')
        if op=='begin-stage':
            self.order.begin(message['stage']);self.current_stage=message['stage'];self.cleanup_deadline=None
            proof=self.policy.call(op,self.order.current['deadline'],stage=self.current_stage) if self.policy else {'status':'NATIVE_USERNS_NO_POLICY','policyMutations':0}
            self.order.ready(proof);self.report['stages'].append({'stage':self.current_stage,'lease':proof});self.save()
            return {'lease':proof,'deadline':min(self.work_deadline,self.order.current['deadline'])}
        need(message.get('stage')==self.current_stage and self.order.current is not None,'M6_ACTIVE_STAGE_REQUIRED')
        if op=='register-main':
            actor=self.actor(message,'product-main');self.order.register(actor);self.save();return {'registered':True}
        if op=='observe-main':
            if self.policy:value=self.policy.call(op,self.order.current['deadline'],stage=self.current_stage,pid=message['pid'],start=message['start'])
            else:
                observer=P.NativeOps.__new__(P.NativeOps);role=self.order.current['role'];observer.chrome=Path(self.snapshot['bindings'][role]['executable'])
                observer.request={'requestingUid':self.context['requestingUid'],'files':[self.snapshot['payloads'][role]['executable']]}
                value=observer.observe_owned_main(message['pid'],message['start'])
            self.order.observe_main(value);return value
        if op=='register-actors':
            need(isinstance(message['actors'],list) and len(message['actors'])<=128,'M6_ACTOR_BATCH_LIMIT')
            for row in message['actors']:
                actor=self.actor(row,row['kind']);key=(actor['pid'],actor['start']);saved=self.order.current['actors'].get(key)
                if saved is None:self.order.register(actor)
                else:
                    need(all(actor[field]==saved[field] for field in ('kind','uid','device','inode','executable','parentPid','group','session')),'M6_REGISTERED_ACTOR_CHANGED')
                    if actor.get('port'):
                        need(not saved.get('port') or saved['port']==actor['port'],'M6_CORE_PORT_CHANGED');saved['port']=actor['port']
                        need(not saved.get('networkNamespace') or saved['networkNamespace']==actor['networkNamespace'],'M6_CORE_NAMESPACE_CHANGED')
                        saved['networkNamespace']=actor['networkNamespace']
            self.save();return {'registered':True}
        if op=='cleanup-stage':
            need(self.cleanup_deadline is None,'M6_ONE_CLEANUP_PHASE_REQUIRED')
            self.cleanup_deadline=min(self.work_deadline,time.monotonic()+S.CONTRACT['budgets']['cleanupSeconds'])
            self.order.current['cleanupDeadline']=self.cleanup_deadline
            if message.get('failed'):self.order.abort('M6_HARNESS_STAGE_FAILED')
            return {'deadline':self.cleanup_deadline}
        if op=='end-stage':
            need(self.cleanup_deadline is not None and time.monotonic()<self.cleanup_deadline and self.order.failed is None,'M6_SUCCESSFUL_BOUNDED_CLEANUP_REQUIRED')
            for (pid,start),actor in self.order.current['actors'].items():
                observation=observe_actor(actor)
                need(observation['status'] in ('missing','different','same-stopped'),'M6_REGISTERED_ACTOR_STILL_RUNNING')
                exit_record={'actor':actor,'observation':observation,'portBindable':None}
                self.report['stages'][-1].setdefault('actorExitObservations',[]).append(exit_record)
                port_free=None
                if actor.get('port'):
                    exit_record['portReclamation']={}
                    try:
                        PORTS.reclaimed(actor,observe_actor,self.cleanup_deadline,exit_record['portReclamation'])
                        port_free=exit_record['portBindable']=True
                    finally:self.save()
                self.order.stopped(pid,start,observation,port_free)
            self.order.can_release()
            proof=self.policy.call(op,self.cleanup_deadline,stage=self.current_stage) if self.policy else {'confirmed':True,'policyMutations':0}
            self.order.released(proof);self.report['stages'][-1]['cleanup']=proof;self.current_stage=None;self.cleanup_deadline=None;self.save();return proof
        raise RuntimeError('M6_CHANNEL_OPERATION_REFUSED')

    def cleanup(self):
        deadline=min(self.work_deadline,time.monotonic()+60)
        self.report['cleanupDeadline']=deadline
        if self.child is not None:
            for name in ('terminate','kill'):
                if self.child.poll() is not None:break
                self.report['forcedHarnessCleanup']=True
                try:
                    need(time.monotonic()<deadline,'M6_AGGREGATE_CLEANUP_DEADLINE')
                    getattr(self.child,name)();self.child.wait(timeout=min(5,max(.001,deadline-time.monotonic())))
                except Exception as error:self.report['cleanupErrors'].append({'stage':'harness-'+name,'reason':str(error)})
            self.report['harnessExitCode']=self.child.poll();self.report['harnessStopped']=self.child.poll() is not None
        if self.order is not None and self.order.current is not None:
            self.order.abort('M6_INCOMPLETE_STAGE_CLEANUP')
            if self.report.get('harnessStopped'):
                self.order.stop_harness(self.harness,True)
                for actor in reversed(list(self.order.current['actors'].values())):
                    try:
                        for sig in (signal.SIGTERM,signal.SIGKILL):
                            observation=observe_actor(actor)
                            if observation['status']!='same-running':break
                            need(time.monotonic()<deadline,'M6_AGGREGATE_CLEANUP_DEADLINE')
                            self.report.setdefault('forcedActorCleanup',[]).append({'pid':actor['pid'],'start':actor['start'],'signal':int(sig)})
                            if actor['kind']=='product-main' and actor['group']==actor['session']==actor['pid']:os.killpg(actor['pid'],sig)
                            else:os.kill(actor['pid'],sig)
                            until=min(deadline,time.monotonic()+4)
                            while time.monotonic()<until and observe_actor(actor)['status']=='same-running':time.sleep(.05)
                        observation=observe_actor(actor)
                        self.report.setdefault('abortActorObservations',[]).append({'actor':actor,'observation':observation})
                        need(observation['status'] in ('missing','different','same-stopped'),'M6_ACTOR_CLEANUP_UNCONFIRMED')
                    except Exception as error:self.report['cleanupErrors'].append({'stage':'actor','pid':actor['pid'],'reason':str(error)})
            else:self.report['cleanupErrors'].append({'stage':'actors','reason':'M6_HARNESS_EXIT_UNKNOWN'})
        fixtures=getattr(self,'fixture_actors',[])
        self.report['fixtureCleanupConfirmed']=False
        if fixtures and self.report.get('harnessStopped'):
            observations=[]
            for actor in fixtures:
                try:
                    for sig in (signal.SIGTERM,signal.SIGKILL):
                        if observe_actor(actor)['status']!='same-running':break
                        need(time.monotonic()<deadline,'M6_AGGREGATE_CLEANUP_DEADLINE')
                        self.report.setdefault('forcedActorCleanup',[]).append({'pid':actor['pid'],'start':actor['start'],'signal':int(sig),'fixture':True})
                        os.kill(actor['pid'],sig)
                        until=min(deadline,time.monotonic()+4)
                        while time.monotonic()<until and observe_actor(actor)['status']=='same-running':time.sleep(.05)
                    observation=observe_actor(actor);observations.append({'actor':actor,'observation':observation})
                    need(observation['status'] in ('missing','different','same-stopped'),'M6_FIXTURE_CLEANUP_UNCONFIRMED')
                    observations[-1]['portReclamation']={}
                    PORTS.reclaimed(actor,observe_actor,deadline,observations[-1]['portReclamation'])
                    observations[-1]['portBindable']=True
                except Exception as error:self.report['cleanupErrors'].append({'stage':'fixture','pid':actor['pid'],'reason':str(error)})
            self.report['fixtureExitObservations']=observations
            self.report['fixtureCleanupConfirmed']=len(observations)==1 and observations[0].get('portBindable') is True
        elif fixtures:self.report['cleanupErrors'].append({'stage':'fixtures','reason':'M6_HARNESS_EXIT_UNKNOWN'})

    def execute(self):
        parent,child_socket=socket.socketpair();token=str(uuid.uuid4());stream=None;protocol=None;complete=False
        receipt={'schemaVersion':1,'context':self.context,'deadline':self.work_deadline,'admissionDeadline':self.started+120,'token':token,'taskDirectory':str(self.task),'dataDirectory':str(self.data),
            'owner':self.owner,'output':str(self.output),'files':{key:row['path'] for key,row in self.snapshot['reportFiles'].items()},'frozenSources':self.frozen}
        path=self.output/'session.json';path.write_text(json.dumps(receipt,ensure_ascii=False)+'\n',encoding='utf-8')
        try:
            protocol=(self.output/'channel.jsonl').open('x',encoding='utf-8')
            with (self.output/'harness.stdout.log').open('xb') as stdout,(self.output/'harness.stderr.log').open('xb') as stderr:
                environment={**os.environ,'XRAY_M6_ROUNDTRIP_FD':str(child_socket.fileno())}
                self.child=subprocess.Popen(self.harness_command(path),cwd=ROOT,env=environment,
                    pass_fds=(child_socket.fileno(),),stdout=stdout,stderr=stderr,start_new_session=True)
                child_socket.close();self.harness=POLICY.process_identity(self.child.pid);stream=parent.makefile('rb',buffering=0);reader=P.JsonLines(stream);sequence=0;channel_open=True
                while self.child.poll() is None:
                    limit=self.cleanup_deadline or (self.order.current['deadline'] if self.order is not None and self.order.current else self.deadline if self.order is not None else self.started+120)
                    need(time.monotonic()<min(self.work_deadline,limit),'M6_BOUNDED_CONTROLLER_PHASE_TIMEOUT')
                    if not channel_open:time.sleep(.05);continue
                    ready,_,_=select.select([parent],[],[],.1)
                    if not ready:continue
                    message=reader.receive(min(self.deadline,time.monotonic()+90))
                    if message.get('op')=='eof':channel_open=False;continue
                    sequence+=1;need(sequence<=256 and message.get('seq')==sequence and message.get('token')==token,'M6_CHANNEL_TOKEN_OR_SEQUENCE')
                    protocol.write(json.dumps({**message,'token':'<task channel token>'},ensure_ascii=False)+'\n');protocol.flush()
                    try:value=self.operation(message)
                    except Exception as error:
                        try:parent.settimeout(2);parent.sendall((json.dumps({'seq':sequence,'token':token,'error':str(error)})+'\n').encode())
                        except Exception:pass
                        raise
                    parent.settimeout(2);parent.sendall((json.dumps({'seq':sequence,'token':token,'result':value})+'\n').encode())
                need(self.child.returncode==0 and self.order is not None and self.order.report()['status']=='PASS_LOGICAL_ACTOR_LEASE_ORDER','M6_HARNESS_OR_STAGE_ORDER_FAILED')
                raw=self.read_runtime_report()
                self.check_runtime_report(raw)
                complete=True
        except Exception as error:self.report['error']={'type':type(error).__name__,'reason':str(error)}
        finally:
            try:self.cleanup()
            except Exception as error:self.report['cleanupErrors'].append({'stage':'owned-cleanup','reason':str(error)})
            if self.policy:
                close_ok=False
                try:self.policy.close(complete=complete);close_ok=True
                except Exception as error:self.report['cleanupErrors'].append({'stage':'policy-close','reason':str(error)})
                self.report['policy']=self.policy.finished or {'status':'NO_FINAL_POLICY_RECEIPT','controllerCleanupErrors':self.policy.errors}
                proof=self.policy.finished
                self.report['policyCleanupConfirmed']=bool(close_ok and isinstance(proof,dict) and proof.get('workerExitCode') in (0,2) and proof.get('harnessStopped') is True and proof.get('cleanupErrors')==[]
                    and proof.get('controllerCleanupErrors')==[] and isinstance(proof.get('ledger'),dict)
                    and proof['ledger'].get('activeRoles')==[] and proof['ledger'].get('pending','missing') is None)
                if complete:
                    try:
                        need(proof['status']=='PASS_M6_LINUX_POLICY_COORDINATOR' and proof['workerExitCode']==0,'M6_FINAL_POLICY_NOT_PASSED')
                        self.validate_ledger(proof['ledger'])
                    except Exception as error:self.report['cleanupErrors'].append({'stage':'policy-proof','reason':str(error)})
            else:self.report['policyCleanupConfirmed']=self.context['strategy']=='native-userns'
            for resource in (stream,child_socket,parent,protocol):
                if resource is not None:
                    try:resource.close()
                    except Exception as error:self.report['cleanupErrors'].append({'stage':'channel-close','reason':str(error)})
            try:
                need(self.snapshot_inputs()==self.snapshot,'M6_INPUT_CHANGED_AFTER_ROUNDTRIP')
                need(all(hashlib.sha256((ROOT/name).read_bytes()).hexdigest()==checksum for name,checksum in self.frozen.items()),'M6_SOURCE_CHANGED_AFTER_ROUNDTRIP')
                self.report['inputsAndSourcesUnchanged']=True
            except Exception as error:self.report['cleanupErrors'].append({'stage':'input-final','reason':str(error)})
            if self.order:self.report['actorOrder']=self.order.report()
            self.report['sourceSha256']=self.frozen
            if complete and not self.report['cleanupErrors'] and self.report['policyCleanupConfirmed'] and self.report.get('fixtureCleanupConfirmed') is True and not self.report.get('forcedHarnessCleanup') and not self.report.get('forcedActorCleanup'):self.report['status']='PASS_M6_LINUX_CONTROLLER'
            self.save()
        return self.report


def run_in_session(runner):
    if not enabled():return 0
    controller=None
    try:
        controller=Coordinator(runner);report=controller.execute();passed=report['status']=='PASS_M6_LINUX_CONTROLLER'
        raw=POLICY.read_json(controller.output/'roundtrip.json') if (controller.output/'roundtrip.json').is_file() else {}
        gate={'schemaVersion':1,'kind':'M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE','status':'PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP' if passed else 'FAIL',
            'platformKey':runner.KEY,'sourceCommit':controller.context['sourceCommit'],'runId':controller.context['runId'],'runAttempt':controller.context['runAttempt'],
            'sessionId':controller.context['sessionId'],'checks':[{'name':'same-session runtime and complete exact actor/policy cleanup','passed':passed}],
            'sourceSha256':controller.frozen,'roundtripSha256':P.file_identity(controller.output/'roundtrip.json')['sha256'] if raw else None,
            'controllerSha256':P.file_identity(controller.output/'controller.json')['sha256'],'privateSessionClosure':'DEFERRED_TO_M5_OUTER_GATE',
            'compatibilityResult':raw.get('result','NOT_EXECUTED'),'cleanupErrors':report['cleanupErrors'],
            'fixtureReclamation':{'confirmed':report.get('fixtureCleanupConfirmed') is True,'source':'independent saved PID/start and port observation'},
            'policyCleanupConfirmed':report['policyCleanupConfirmed'],'inputsAndSourcesUnchanged':report.get('inputsAndSourcesUnchanged',False)}
        (controller.output/'gate.json').write_text(json.dumps(portable(gate),ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        return 0 if passed else 2
    except Exception as error:
        output=runner.OUT/'m6-roundtrip';output.mkdir(exist_ok=True)
        path=output/'admission-failure.json'
        with path.open('x',encoding='utf-8') as stream:json.dump({'status':'FAIL_M6_LINUX_ADMISSION','type':type(error).__name__,'reason':str(error)},stream)
        return 2
