"""Exact genuine-A/current-B policy worker; no mutation at import time."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import stat
import subprocess
import sys
import time
from types import SimpleNamespace

if '_M6_STATE_SOURCE' in globals():
    _state = {'__name__':'m6_frozen_state', '_M6_BASE_POLICY_SOURCE':_M6_BASE_POLICY_SOURCE, '_M6_ROUNDTRIP_CONTRACT':_M6_ROUNDTRIP_CONTRACT}
    exec(compile(_M6_STATE_SOURCE,'<frozen-m6-state>','exec'),_state); S=SimpleNamespace(**_state)
else:
    HERE=Path(__file__).resolve().parent; ROOT=HERE.parents[4]
    _spec=importlib.util.spec_from_file_location('m6_native_state',HERE/'roundtrip-state.py')
    S=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(S)
P,need=S.P,S.need


def read_json(path,limit=8*1024*1024):
    def unique(pairs):
        result={}
        for key,value in pairs:
            need(key not in result,'M6_DUPLICATE_JSON_KEY');result[key]=value
        return result
    return json.loads(P.read_bounded(path,limit),object_pairs_hook=unique)


def canonical_file(path,owner,root_owned=False):
    path=Path(path);need(path.is_absolute() and path.resolve(strict=True)==path,'M6_CANONICAL_INPUT_REQUIRED')
    value=P.file_identity(path)
    need(value['uid'] in ((0,) if root_owned else (0,owner)) and not value['mode']&0o022,'M6_INPUT_OWNER_OR_MODE_CHANGED')
    return value


def file_set(context):
    root=Path(context['root']);target=context['target']
    base=root/'scripts/xray-cross-platform';m5=base/'evidence/m5/product-ci'/target
    old=base/'m6/compatibility/linux/evidence/ci'/target
    return {'baseline':old/'baseline-build.json','baselineEnvironment':old/'environment.json','baselineInventory':old/'bundle-after-helper.json',
        'candidate':m5/'candidate.json','environment':m5/'environment.json','unpacked':m5/'gate.json','prepared':m5/'prepared-runtime.json',
        'preflight':m5/'sandbox-preflight.json','session':m5/'session-context.json','appimage':m5/'appimage/mounted-smoke.json',
        'appimageStage':m5/'appimage-stage.json','mountedMatrices':m5/'appimage/product-matrices.json'}


def derive_paths(context,a,b):
    """Pure exact-path guard; run before opening any claimed runner-temp path."""
    target=context['target'];need(target in S.CONTRACT['targets'],'M6_NATIVE_TARGET_REQUIRED')
    root=PurePosixPath(S.exact_path(context['root']));temp=PurePosixPath(S.exact_path(context['runnerTemp']))
    owned=a['staging'];directory=PurePosixPath(S.exact_path(owned['directory']));marker=owned['value']
    need(directory.parent==temp and re.fullmatch(r'm6-linux-a-[A-Za-z0-9_-]+',directory.name),'M6_EXACT_BASELINE_STAGING_REQUIRED')
    marker_path=directory/'owner.json';need(owned['marker']==str(marker_path),'M6_EXACT_BASELINE_MARKER_REQUIRED')
    need(marker['kind']=='M6_PRIVATE_LINUX_BASELINE' and marker['baselineSourceCommit']==S.CONTRACT['baselineSourceCommit']
         and marker['verificationSourceCommit']==context['sourceCommit'] and marker['target']==target
         and marker['runId']==context['runId'] and marker['runAttempt']==context['runAttempt'],'M6_BASELINE_MARKER_CHANGED')
    S.task_uuid(marker['nonce']);source=directory/'source';need(marker['sourceDirectory']==str(source),'M6_BASELINE_SOURCE_PATH_CHANGED')
    directory_name='linux-unpacked' if target=='linux-x64' else 'linux-arm64-unpacked'
    package=source/'apps/desktop/release/m6-native-a'/directory_name;exe=package/'@multizendesktop'
    relative=f"apps/desktop/release/xray-product-ci/product-ci-{context['runId']}-{context['runAttempt']}/{target}/{directory_name}/@multizendesktop"
    need(a['executable']==str(exe) and a['packageDirectory']==str(package) and b['executable']==relative
         and b['sourceCommit']==context['sourceCommit'] and b['platformKey']==target,'M6_EXACT_A_B_EXECUTABLES_REQUIRED')
    return {'marker':str(marker_path),'baseline':str(exe),'candidate':str(root/relative)}


def snapshot_inputs(context):
    """Re-derive every path from fixed reports; never accept arbitrary file lists."""
    root=Path(S.exact_path(context['root']));target=context['target'];owner=context['requestingUid']
    need(target in S.CONTRACT['targets'] and type(owner) is int and owner>0,'M6_NATIVE_TARGET_AND_OWNER_REQUIRED')
    S.task_uuid(context['taskRunId']);need(re.fullmatch('[0-9a-f]{64}',context['sourceCommit']),'M6_EXACT_VERIFICATION_COMMIT_REQUIRED')
    need(all(re.fullmatch('[1-9][0-9]*',context[key]) for key in ('runId','runAttempt')),'M6_EXACT_NATIVE_RUN_REQUIRED')
    paths=file_set(context);identities={key:canonical_file(path,owner) for key,path in paths.items()}
    reports={key:read_json(path) for key,path in paths.items()};a=reports['baseline'];b=reports['candidate'];prepared=reports['prepared']
    for name in ('baseline','baselineEnvironment','environment','unpacked','prepared','preflight','appimage','appimageStage','mountedMatrices'):
        row=reports[name]
        need(row['sourceCommit']==context['sourceCommit'] and row['platformKey']==target and row['runId']==context['runId']
             and row['runAttempt']==context['runAttempt'],'M6_REPORT_RUN_OR_SOURCE_CHANGED:'+name)
    need(a['status']=='PASS_GENUINE_LINUX_BASELINE_PACKAGE' and a['kind']=='M6_GENUINE_LINUX_BASELINE_SOURCE_BUILD'
         and a['baselineSourceCommit']==S.CONTRACT['baselineSourceCommit'] and a['verificationSourceCommit']==context['sourceCommit']
         and a['sourceCodeChanged'] is False and a['verificationCheckoutUnchanged'] is True
         and a['helperConfigured'] is True and a['package']['xrayNativeAssetsPresent'] is False,'M6_GENUINE_A_REQUIRED')
    need(a['m5PreparedRuntimeSha256']==identities['prepared']['sha256'] and prepared['status']=='PASS_M5_PREPARED_RUNTIME','M6_SAME_PREPARED_RUNTIME_REQUIRED')
    need(reports['unpacked']['status']=='PASS_LINUX_UNPACKED_PRODUCT' and reports['unpacked']['checks']
         and all(row['passed'] is True for row in reports['unpacked']['checks']),'M6_COMPLETE_UNPACKED_REQUIRED')
    mount=reports['appimage'];matrices=reports['mountedMatrices'];stage=reports['appimageStage'];session=reports['session']
    S.task_uuid(mount['taskRunId'])
    need(mount['status']=='PASS_APPIMAGE_MOUNTED_DUAL_BROWSER' and mount['appImageDualBrowserAcceptance'] is True
         and mount['cleanupErrors']==[] and mount['sourcePackageUnchanged'] is True
         and all(mount[key]['confirmed'] is True for key in ('mountCleanup','productCleanup','harnessCleanup'))
         and mount['mountCleanup']['forcedUnmount'] is False and not mount['productCleanup'].get('forced'),'M6_COMPLETELY_RELEASED_MOUNT_REQUIRED')
    need(matrices['status']=='PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES' and matrices['cleanupConfirmed'] is True
         and matrices['policyCleanupConfirmed'] is True and matrices['cleanupErrors']==[]
         and mount['matrixReport']['sha256']==identities['mountedMatrices']['sha256'],'M6_MOUNTED_MATRIX_CLEANUP_REQUIRED')
    need(stage['status']=='PASS_APPIMAGE_MOUNTED_DUAL_BROWSER_STAGE' and stage['mountedSmokeSha256']==identities['appimage']['sha256']
         and stage['unpackedGateSha256']==identities['unpacked']['sha256'] and stage['controllerCleanupConfirmed'] is True
         and stage['controllerExitCode']==0,'M6_CLOSED_APPIMAGE_STAGE_REQUIRED')
    need(session['status']=='READY_PRIVATE_DESKTOP_SESSION' and session['sessionId']==context['sessionId']
         and session['preparedProofSha256']==identities['prepared']['sha256'] and mount['sessionId']==stage['sessionId']==context['sessionId']
         and session['dbusAddressSha256']==context['dbusAddressSha256'] and session['display']==context['display'],'M6_SAME_PRIVATE_SESSION_REQUIRED')
    need(session['storage']['result']=='PASS' and session['storage']['safeStorage']['available'] is True
         and session['storage']['safeStorage']['backend'] not in ('basic_text','unknown'),'M6_EXISTING_SECRET_SERVICE_REQUIRED')
    derived=derive_paths(context,a,b);owned=a['staging'];marker_path=Path(derived['marker'])
    marker_identity=canonical_file(marker_path,owner);marker=read_json(marker_path)
    need(marker==owned['value'],'M6_BASELINE_MARKER_CHANGED')
    exe_a,exe_b=Path(derived['baseline']),Path(derived['candidate']);official=prepared['privateInputs'];payloads={};bindings={}
    for role,executable in (('baseline',exe_a),('candidate',exe_b)):
        package=executable.parent;names={'executable':executable,'helper':package/'chrome-sandbox','asar':package/'resources/app.asar',
            'sqlite':package/'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node'}
        if role=='candidate':
            names.update(manifest=package/'resources/xray/manifest.runtime.json',core=package/'resources/xray/xray',host=package/'resources/xray/xray-host')
        else:names['manifest']=package/'resources/xray/manifest.json'
        observed={key:{'path':str(path),'identity':canonical_file(path,owner,root_owned=key=='helper')} for key,path in names.items()}
        row=a['package'] if role=='baseline' else b
        mapping={'executable':'executableSha256','asar':'appAsarSha256','sqlite':'packagedSqliteSha256','manifest':'legacyXrayManifestSha256' if role=='baseline' else 'runtimeManifestSha256'}
        if role=='candidate':mapping.update(core='coreSha256',host='hostSha256')
        need(all(observed[key]['identity']['sha256']==row[name] for key,name in mapping.items()),'M6_PACKAGE_PAYLOAD_CHANGED:'+role)
        helper=observed['helper']['identity'];need(helper['uid']==helper['gid']==0 and helper['mode']==0o4755
            and helper['sha256']==official['helper']['sha256'] and observed['executable']['identity']['sha256']==official['electronSha256'],'M6_OFFICIAL_ELECTRON_AND_HELPER_REQUIRED')
        for key in ('executable','helper'):
            with names[key].open('rb') as stream:header=stream.read(64)
            need(header[:7]==b'\x7fELF\x02\x01\x01' and int.from_bytes(header[18:20],'little')==(62 if target=='linux-x64' else 183),'M6_NATIVE_ELF_REQUIRED')
        payloads[role]=observed;bindings[role]={'executable':str(executable),'receiptSha256':identities['baseline' if role=='baseline' else 'candidate']['sha256']}
        if role=='candidate':bindings[role].update(host=str(names['host']),core=str(names['core']))
        crashpad=package/'chrome_crashpad_handler'
        if crashpad.exists():
            observed['crashpad']={'path':str(crashpad),'identity':canonical_file(crashpad,owner)};bindings[role]['childExecutables']=[str(crashpad)]
    need(payloads['baseline']['asar']['identity']['sha256']!=payloads['candidate']['asar']['identity']['sha256'],'M6_DISTINCT_REAL_PACKAGES_REQUIRED')
    need(reports['preflight']['status']=='PASS_LINUX_SANDBOX_PREFLIGHT' and reports['preflight']['engineStrategy']==context['strategy'],'M6_VERIFIED_SANDBOX_STRATEGY_REQUIRED')
    need(identities['baselineInventory']['sha256']==a['bundleAfterHelperSha256'],'M6_SEALED_A_INVENTORY_CHANGED')
    return {'reportFiles':{key:{'path':str(paths[key]),'identity':value} for key,value in identities.items()},'marker':{'path':str(marker_path),'identity':marker_identity},
        'bindings':bindings,'payloads':payloads,'previousMountTask':mount['taskRunId'],'sessionId':context['sessionId'],'dbusAddressSha256':context['dbusAddressSha256']}


def no_loaded_profile(name):
    need(not os.path.lexists(Path('/etc/apparmor.d')/name),'M6_PREEXISTING_PROFILE_FILE')
    need(not P.matching_loaded(P.read_text(P.SECURITY/'profiles',1024*1024),name),'M6_PREEXISTING_KERNEL_PROFILE')


class RoundtripOps(P.NativeOps):
    def __init__(self,context,snapshot,role):
        self.context,self.snapshot,self.package_role=context,snapshot,role
        self.root=Path(context['root']);self.chrome=Path(snapshot['bindings'][role]['executable']);self.attach=str(self.chrome);self.data=self.chrome.parent
        self._profile_spec=S.ExactRoundtripSpec(context['taskRunId'],role,self.attach)
        self.request={'root':str(self.root),'requestingUid':context['requestingUid'],'files':[snapshot['payloads'][role]['executable']]}
        self.lock_fd=self.profile_fd=None;self.parser=Path('/usr/sbin/apparmor_parser')
    def verify_inputs(self):
        self.verify_lock()
        need(sys.platform=='linux' and os.geteuid()==0 and self.context['requestingUid']==int(os.environ.get('SUDO_UID','-1')),'M6_EXPLICIT_ROOT_OWNER_REQUIRED')
        need(os.uname().machine=={'linux-x64':'x86_64','linux-arm64':'aarch64'}[self.context['target']],'M6_NATIVE_ARCH_REQUIRED')
        release=dict(line.split('=',1) for line in P.read_text('/etc/os-release').splitlines() if '=' in line)
        need(release.get('ID','').strip('"')=='ubuntu' and release.get('VERSION_ID','').strip('"')==('22.04' if self.context['target']=='linux-x64' else '24.04'),'M6_DECLARED_UBUNTU_REQUIRED')
        clone=Path('/proc/sys/kernel/unprivileged_userns_clone');need(not clone.exists() or P.read_text(clone)=='1','M6_USERNS_CLONE_DISABLED')
        need(self.context['strategy']=='scoped-apparmor' and P.read_text('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')=='1'
             and P.read_text('/sys/module/apparmor/parameters/enabled')=='Y' and P.read_text('/sys/module/apparmor/parameters/hash_policy')=='Y'
             and P.read_text('/proc/self/attr/current')=='unconfined','M6_OBSERVABLE_RESTRICTED_NAMESPACE_REQUIRED')
        need(snapshot_inputs(self.context)==self.snapshot,'M6_FROZEN_INPUT_CHANGED')
        for name in ('multizen-cloakbrowser','multizen-xray-appimage-'+self.snapshot['previousMountTask'],
                     S.ExactRoundtripSpec(self.context['taskRunId'],'baseline',self.snapshot['bindings']['baseline']['executable']).name,
                     S.ExactRoundtripSpec(self.context['taskRunId'],'candidate',self.snapshot['bindings']['candidate']['executable']).name):no_loaded_profile(name)
        parser=self.parser.resolve(strict=True);mode=parser.stat()
        need(stat.S_ISREG(mode.st_mode) and mode.st_uid==0 and not mode.st_mode&0o022,'M6_ROOT_OWNED_PARSER_REQUIRED')
        directory=self.profile_spec.path.parent;mode=directory.stat()
        need(directory.resolve(strict=True)==directory and mode.st_uid==0 and not mode.st_mode&0o022,'M6_ROOT_PROFILE_DIRECTORY_REQUIRED')


def process_identity(pid):
    raw=P.read_text(Path('/proc')/str(pid)/'stat');value=P.stat_identity(raw);fields=raw[raw.rfind(')')+2:].split()
    return {'pid':pid,'start':value['start'],'uid':(Path('/proc')/str(pid)).stat().st_uid,
            'parentPid':int(fields[1]),'group':int(fields[2]),'session':int(fields[3])}


def stopped(identity):
    try:value=P.stat_identity(P.read_text(Path('/proc')/str(identity['pid'])/'stat'))
    except (FileNotFoundError,ProcessLookupError):return True
    return value['start']!=identity['start'] or value['state'] in ('Z','X')


def worker():
    need(sys.platform=='linux' and os.geteuid()==0 and sys.argv[1:]==['--frozen-m6-worker'],'M6_ROOT_WORKER_ENTRY_REQUIRED')
    reader=P.JsonLines(sys.stdin);request=reader.receive(time.monotonic()+15)
    context=request['context'];need(context==_M6_FIXED_CONTEXT,'M6_FROZEN_CONTEXT_CHANGED')
    need(type(request['deadline']) in (int,float) and 0<request['deadline']-time.monotonic()<=1240,'M6_BOUNDED_WORKER_DEADLINE_REQUIRED')
    snapshot=request['snapshot'];need(snapshot_inputs(context)==snapshot,'M6_INITIAL_INPUT_CHANGED')
    harness=request['harness'];need(harness==_M6_FIXED_HARNESS and process_identity(harness['pid'])==harness
        and harness['uid']==context['requestingUid'] and harness['parentPid']==context['controllerIdentity']['pid'],'M6_SAVED_HARNESS_CHANGED')
    authority=S.RoundtripRevisionLedger(context['taskRunId'],snapshot['bindings'])
    lock=RoundtripOps(context,snapshot,'baseline');current=None;closed=[];sequence=0;finished=False
    report={'status':'FAIL_M6_LINUX_POLICY_COORDINATOR','workerIdentity':process_identity(os.getpid()),'sourceCommit':context['sourceCommit'],
        'platformKey':context['target'],'taskRunId':context['taskRunId'],'runId':context['runId'],'runAttempt':context['runAttempt'],
        'sessionId':context['sessionId'],'cleanupErrors':[],'stages':[],'observations':[]}
    def emit(value):print(json.dumps(value,ensure_ascii=False,separators=(',',':')),flush=True)
    def interrupted(_signal,_frame):raise RuntimeError('M6_POLICY_INTERRUPTED')
    signal.signal(signal.SIGTERM,interrupted);signal.signal(signal.SIGINT,interrupted)
    try:
        lock.acquire_lock();lock.verify_inputs();emit({'event':'ready','workerIdentity':report['workerIdentity'],'status':'ACTIVE_M6_LINUX_COORDINATOR'})
        while True:
            message=reader.receive(request['deadline']);sequence+=1
            need(message.get('op')!='eof','M6_POLICY_CHANNEL_EOF');need(message.get('seq')==sequence and sequence<=256,'M6_POLICY_SEQUENCE')
            op=message['op'];result=None
            if op=='begin-stage':
                index=len(report['stages']);need(current is None and index<4 and message['stage']==S.STAGES[index]['name'],'M6_POLICY_STAGE_ORDER')
                ops=RoundtripOps(context,snapshot,S.STAGES[index]['role']);ops.lock_fd=os.dup(lock.lock_fd)
                lease=P.PolicyLease(ops,ops.attach,authority,'electron');current={'stage':message['stage'],'lease':lease,'observed':False}
                result=lease.start();report['stages'].append({'stage':message['stage'],'active':result})
            elif op=='observe-main':
                need(current is not None and message['stage']==current['stage'] and not current['observed'],'M6_POLICY_OBSERVATION_ORDER')
                result=current['lease'].observe(message['pid'],message['start']);current['observed']=True
                report['observations'].append({'stage':current['stage'],**result})
            elif op=='end-stage':
                need(current is not None and current['observed'] and message['stage']==current['stage'],'M6_POLICY_RELEASE_ORDER')
                result=current['lease'].cleanup();report['stages'][-1]['cleanup']=result
                current['lease'].ops.close();closed.append(current['stage']);current=None
            elif op=='finish':
                need(current is None and len(closed)==4 and stopped(harness),'M6_COMPLETE_STOPPED_HARNESS_REQUIRED');finished=True;break
            else:raise RuntimeError('M6_POLICY_OPERATION_REFUSED')
            emit({'event':'reply','seq':sequence,'result':result})
    except Exception as error:report['reasonCode']=str(error)
    finally:
        if not finished:authority.aborting=True
        if current is not None:
            try:
                need(stopped(harness),'M6_UNKNOWN_HARNESS_EXIT_PRESERVE_PROFILE')
                report['abortCleanup']=current['lease'].cleanup()
            except Exception as error:report['cleanupErrors'].append({'reasonCode':str(error),'unknownStatePreserved':True})
            finally:
                try:current['lease'].ops.close()
                except Exception as error:report['cleanupErrors'].append({'reasonCode':str(error)})
        try:lock.close()
        except Exception as error:report['cleanupErrors'].append({'reasonCode':str(error)})
        report['ledger']=authority.report();report['harnessStopped']=stopped(harness)
    if finished and not report['cleanupErrors'] and len(report['observations'])==4:
        S.validate_ledger(report['ledger'],context['taskRunId'],snapshot['bindings']);report['status']='PASS_M6_LINUX_POLICY_COORDINATOR'
    emit({'event':'finished',**report});return 0 if report['status']=='PASS_M6_LINUX_POLICY_COORDINATOR' else 2


class Controller:
    def __init__(self,context,snapshot,harness,directory,deadline,frozen):
        sources={'_M6_BASE_POLICY_SOURCE':ROOT/'scripts/xray-cross-platform/m5/linux/apparmor-policy.py',
            '_M6_STATE_SOURCE':HERE/'roundtrip-state.py','_M6_ROUNDTRIP_CONTRACT':HERE/'roundtrip-contract.json'}
        program=''
        for name,path in sources.items():
            raw=path.read_bytes();need(hashlib.sha256(raw).hexdigest()==frozen[path.relative_to(ROOT).as_posix()],'M6_WORKER_SOURCE_CHANGED')
            program+=name+'='+repr(raw.decode('utf-8'))+'\n'
        own=Path(__file__).read_bytes();need(hashlib.sha256(own).hexdigest()==frozen[Path(__file__).relative_to(ROOT).as_posix()],'M6_WORKER_SOURCE_CHANGED')
        program+='_M6_FIXED_CONTEXT='+repr(context)+'\n_M6_FIXED_HARNESS='+repr(harness)+'\n'+own.decode('utf-8')
        need(len(program.encode())<120*1024,'M6_FROZEN_WORKER_ARGUMENT_LIMIT')
        self.request={'context':context,'snapshot':snapshot,'harness':harness,'deadline':deadline}
        self.finished=None;self.active=None;self.sequence=0;self.errors=[];self.child=None
        self.protocol=(directory/'policy.jsonl').open('x',encoding='utf-8');self.stderr=None
        try:
            self.stderr=(directory/'policy.stderr.log').open('xb')
            self.child=subprocess.Popen(['/usr/bin/sudo','-n','--','/usr/bin/python3','-I','-u','-c',program,'--frozen-m6-worker'],
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=self.stderr,start_new_session=True)
        except Exception:
            self.protocol.close()
            if self.stderr:self.stderr.close()
            raise
        self.reader=P.JsonLines(self.child.stdout)
    def send(self,value):
        raw=(json.dumps(value)+'\n').encode();need(len(raw)<=65536,'M6_POLICY_REQUEST_LIMIT')
        self.child.stdin.write(raw);self.child.stdin.flush()
    def receive(self,deadline):
        value=self.reader.receive(deadline);self.protocol.write(json.dumps(value,ensure_ascii=False)+'\n');self.protocol.flush()
        need(value.get('op')!='eof','M6_POLICY_EOF_WITHOUT_FINAL_RECEIPT')
        if value.get('event')=='finished':
            self.finished=value
            if self.active is not None:need(value['workerIdentity']==self.active['workerIdentity'],'M6_WORKER_FINAL_IDENTITY_CHANGED')
        return value
    def start(self):
        self.send(self.request);value=self.receive(min(self.request['deadline'],time.monotonic()+90))
        need(value.get('event')=='ready' and value.get('status')=='ACTIVE_M6_LINUX_COORDINATOR','M6_ROOT_WORKER_NOT_READY')
        need(value['workerIdentity']['uid']==0 and process_identity(value['workerIdentity']['pid'])==value['workerIdentity'],'M6_ROOT_WORKER_IDENTITY_CHANGED')
        self.active=value
    def call(self,operation,deadline,**values):
        self.sequence+=1;self.send({'op':operation,'seq':self.sequence,**values})
        value=self.receive(min(self.request['deadline'],deadline,time.monotonic()+(90 if operation=='begin-stage' else 45)))
        need(value.get('event')=='reply' and value.get('seq')==self.sequence,'M6_POLICY_REPLY_SEQUENCE')
        return value['result']
    def close(self,complete=False):
        primary=None
        try:
            if self.finished is None:
                try:
                    if complete:self.sequence+=1;self.send({'op':'finish','seq':self.sequence})
                    else:self.child.stdin.close()
                except Exception as error:
                    # The worker may have exited after buffering its final report.
                    # A broken input must not discard that independent evidence.
                    primary=error
                deadline=time.monotonic()+60;messages=0
                while self.finished is None:
                    self.receive(deadline);messages+=1;need(messages<=256,'M6_FINAL_REPLY_LIMIT')
        except Exception as error:
            if primary is None:primary=error
            else:self.errors.append({'stage':'final-receipt','reasonCode':str(error)})
        finally:
            actions=[('input',lambda:self.child.stdin.close() if not self.child.stdin.closed else None),
                ('worker-exit',lambda:self.child.wait(timeout=10)),('stdout',self.child.stdout.close),('protocol',self.protocol.close),('stderr',self.stderr.close)]
            for name,action in actions:
                try:action()
                except Exception as error:
                    self.errors.append({'stage':name,'reasonCode':str(error)})
                    if primary is None:primary=error
            if self.finished is not None:self.finished={**self.finished,'workerExitCode':self.child.poll(),'controllerCleanupErrors':self.errors}
        if primary is not None:raise primary
        return self.finished


if __name__=='__main__':raise SystemExit(worker())
