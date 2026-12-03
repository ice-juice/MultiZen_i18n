"""Fixed D policy adapter over frozen, unchanged NativeOps and ABAB admission."""
import copy
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path,PurePosixPath
import re
import signal
import stat
import subprocess
import sys
import time
import zlib
from types import SimpleNamespace

if '_D_ABAB_POLICY_SOURCE' in globals():
    _base={'__name__':'m6_disabled_frozen_abab_policy','_M6_BASE_POLICY_SOURCE':_D_NATIVE_POLICY_SOURCE,
        '_M6_STATE_SOURCE':_D_ABAB_STATE_SOURCE,'_M6_ROUNDTRIP_CONTRACT':_D_ABAB_CONTRACT_SOURCE}
    exec(compile(_D_ABAB_POLICY_SOURCE,'<frozen-abab-policy>','exec'),_base);BASE=SimpleNamespace(**_base)
    _state={'__name__':'m6_disabled_frozen_state','_D_NATIVE_POLICY_SOURCE':_D_NATIVE_POLICY_SOURCE,'_D_CONTRACT_SOURCE':_D_CONTRACT_SOURCE}
    exec(compile(_D_STATE_SOURCE,'<frozen-disabled-state>','exec'),_state);S=SimpleNamespace(**_state)
else:
    HERE=Path(__file__).resolve().parent;ROOT=HERE.parents[4]
    def load(name,path):
        spec=importlib.util.spec_from_file_location(name,path);value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value
    BASE=load('m6_disabled_unchanged_policy',HERE.parent/'linux/roundtrip-policy.py');S=load('m6_disabled_six_step_state',HERE/'state.py')
P,need=S.P,S.need
read_json,canonical_file,process_identity,stopped=BASE.read_json,BASE.canonical_file,BASE.process_identity,BASE.stopped


def expand(value,root):
    if isinstance(value,str):return value.replace('<repo>',root)
    if isinstance(value,list):return [expand(row,root) for row in value]
    if isinstance(value,dict):return {key:expand(row,root) for key,row in value.items()}
    return value


def derive_d_path(context,preparation):
    source=preparation['source'];staging=source['staging'];directory=PurePosixPath(S.exact_path(staging['directory']))
    need(directory.parent==PurePosixPath(context['runnerTemp']) and re.fullmatch('m6-linux-d-[A-Za-z0-9_-]+',directory.name),'M6_D_EXACT_STAGING_REQUIRED')
    checkout=directory/'source';marker=directory/'owner.json'
    need(staging['checkout']==str(checkout) and staging['marker']==str(marker),'M6_D_EXACT_SOURCE_PATH_REQUIRED')
    need(source['kind']=='M6_DECLARED_LINUX_DISABLED_SOURCE' and source['status']=='PASS_DECLARED_LINUX_DISABLED_SOURCE'
         and source['baseCommit']==source['soleParent']==context['sourceCommit'] and source['target']==context['target']
         and re.fullmatch('[0-9a-f]{64}',source['disabledCommit']) and source['disabledCommit']!=source['baseCommit'],'M6_D_SOLE_CURRENT_PARENT_REQUIRED')
    policy=source['policy']
    need(policy['path']=='apps/desktop/src/main/xray/XrayReleasePolicy.ts' and policy['disabledPlatforms']==[context['target']]
         and policy['beforeSha256']!=policy['afterSha256'],'M6_D_ONE_DECLARED_POLICY_REQUIRED')
    name='linux-unpacked' if context['target']=='linux-x64' else 'linux-arm64-unpacked'
    package=checkout/'apps/desktop/release/disabled-output'/name;executable=package/'@multizendesktop'
    need(preparation['executable']==str(executable) and preparation['packageDirectory']==str(package),'M6_D_EXACT_EXECUTABLE_REQUIRED')
    return {'marker':str(marker),'checkout':str(checkout),'executable':str(executable),'policy':str(checkout/policy['path'])}


def snapshot_inputs(context):
    # This intentionally reuses all complete same-job M5/old-A guards. D is only
    # admitted after that ABAB execution has closed, never from summary flags.
    prior=BASE.snapshot_inputs(context);root=Path(context['root']);owner=context['requestingUid'];target=context['target']
    base=root/'scripts/xray-cross-platform';d=base/'m6/compatibility/disabled-linux/evidence/ci'/target;m5=base/'evidence/m5/product-ci'/target
    paths={'preparation':d/'preparation.json','disabledEnvironment':d/'environment.json','disabledInventory':d/'disabled-package-inventory.json',
        'originalBSource':d/'original-b-source.json','ababGate':m5/'m6-roundtrip/gate.json','ababController':m5/'m6-roundtrip/controller.json','ababRaw':m5/'m6-roundtrip/roundtrip.json'}
    identities={key:canonical_file(path,owner) for key,path in paths.items()};reports={key:read_json(path) for key,path in paths.items()}
    prep=reports['preparation'];gate=reports['ababGate'];controller=reports['ababController'];raw=reports['ababRaw']
    for key in ('preparation','disabledEnvironment','ababGate','ababController','ababRaw'):
        value=reports[key]
        need(all(value[name]==context[field] for name,field in [('sourceCommit','sourceCommit'),('platformKey','target'),('runId','runId'),('runAttempt','runAttempt')]),'M6_D_REPORT_CONTEXT_CHANGED:'+key)
    need(prep['kind']=='M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION' and prep['status']=='PASS_DECLARED_DISABLED_PACKAGE_PREPARATION'
         and prep['candidateBPackage']=='NOT_REQUIRED_BEFORE_M5_SESSION' and prep['compatibilityResult']==prep['runtimeResult']=='NOT_EXECUTED'
         and prep['sessionBound'] is False and prep['guiApplicationLaunched'] is False and prep['nativeAbiVerified'] is True,'M6_D_REAL_PRE_SESSION_PACKAGE_REQUIRED')
    need([row['name'] for row in prep['steps']]==S.CONTRACT['preparationSteps'] and all(row['status']=='PASS' and row['cleanupConfirmed'] is True for row in prep['steps']), 'M6_D_COMPLETE_PREPARATION_REQUIRED')
    need(prep['m5PreparedRuntimeSha256']==prior['reportFiles']['prepared']['identity']['sha256']
         and identities['disabledInventory']['sha256']==prep['inventoryFileSha256'] and identities['originalBSource']['sha256']==prep['originalBeforeSha256'],'M6_D_SEALED_PREPARATION_CHANGED')
    need(gate['kind']=='M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE' and gate['status']=='PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP'
         and gate['roundtripSha256']==identities['ababRaw']['sha256'] and gate['controllerSha256']==identities['ababController']['sha256']
         and gate['cleanupErrors']==[] and gate['checks'] and all(row['passed'] is True for row in gate['checks']),'M6_D_PREVIOUS_ABAB_GATE_REQUIRED')
    need(controller['status']=='PASS_M6_LINUX_CONTROLLER' and controller['cleanupErrors']==[] and controller['harnessStopped'] is True
         and controller['harnessExitCode']==0 and controller['fixtureCleanupConfirmed'] is True and controller['policyCleanupConfirmed'] is True
         and controller['inputsAndSourcesUnchanged'] is True and not controller.get('forcedHarnessCleanup') and not controller.get('forcedActorCleanup')
         and controller['actorOrder']['status']=='PASS_LOGICAL_ACTOR_LEASE_ORDER' and len(controller['actorOrder']['completed'])==4
         and controller['actorOrder']['current'] is None,'M6_D_PREVIOUS_ACTORS_MUST_BE_RELEASED')
    need(raw['result']=='PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP' and len(raw['stages'])==4 and raw['cleanupErrors']==[]
         and all(row['result']=='PASS_LINUX_APPLICATION_STAGE' and row['leaseReleaseStatus']=='CONFIRMED' and row['leaseCleanup']['confirmed'] is True for row in raw['stages']), 'M6_D_PREVIOUS_RUNTIME_REQUIRED')
    for value in (gate,controller,raw):need(value['sessionId']==context['sessionId'],'M6_D_SAME_PRIVATE_SESSION_REQUIRED')
    previous_task=S.task_uuid(controller['taskRunId'])
    if context['strategy']=='scoped-apparmor':
        proof=expand(controller['policy'],str(root));need(proof['status']=='PASS_M6_LINUX_POLICY_COORDINATOR' and proof['workerExitCode']==0,'M6_D_PREVIOUS_POLICY_NOT_PASSED')
        BASE.S.validate_ledger(proof['ledger'],previous_task,prior['bindings'])
    derived=derive_d_path(context,prep);marker_path=Path(derived['marker']);marker_identity=canonical_file(marker_path,owner);marker=read_json(marker_path)
    image=prep['appImage'];image_path=Path(S.exact_path(image['path']))
    need(image_path.parent==Path(derived['executable']).parent.parent and image_path.name.endswith('.AppImage')
         and image['normalPackageEntry'] is True and image['mounted'] is False,'M6_D_NORMAL_APPIMAGE_REQUIRED')
    image_identity=canonical_file(image_path,owner);need(image_identity['sha256']==image['sha256'],'M6_D_ORIGINAL_APPIMAGE_CHANGED')
    source=prep['source'];S.task_uuid(marker['nonce'])
    need(marker_identity['sha256']==source['staging']['markerSha256'] and marker['kind']=='M6_LINUX_DECLARED_DISABLED_PRIVATE_SOURCE'
         and marker['baseCommit']==context['sourceCommit'] and marker['target']==target and marker['runId']==context['runId']
         and marker['runAttempt']==context['runAttempt'] and marker['checkout']==derived['checkout'],'M6_D_OWNER_MARKER_CHANGED')
    policy_identity=canonical_file(Path(derived['policy']),owner);need(policy_identity['sha256']==source['policy']['afterSha256'],'M6_D_POLICY_SOURCE_CHANGED')
    package=Path(derived['executable']).parent
    names={'executable':package/'@multizendesktop','helper':package/'chrome-sandbox','asar':package/'resources/app.asar',
        'updater':package/'resources/app-update.yml',
        'sqlite':package/'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
        'manifest':package/'resources/xray/manifest.runtime.json','core':package/'resources/xray/xray','host':package/'resources/xray/xray-host'}
    payload={key:{'path':str(path),'identity':canonical_file(path,owner,root_owned=key=='helper')} for key,path in names.items()}
    for key,field in [('executable','executableSha256'),('helper','helperSha256'),('asar','appAsarSha256'),('updater','updaterConfigSha256'),('sqlite','packagedSqliteSha256'),('manifest','runtimeManifestSha256'),('core','coreSha256'),('host','hostSha256')]:
        need(payload[key]['identity']['sha256']==prep['package'][field],'M6_D_PACKAGE_PAYLOAD_CHANGED:'+key)
    b_updater=Path(prior['bindings']['candidate']['executable']).parent/'resources/app-update.yml'
    b_updater_identity=canonical_file(b_updater,owner)
    need(b_updater_identity['sha256']==payload['updater']['identity']['sha256'],'M6_D_ORIGINAL_UPDATER_CONFIG_DIFFERS')
    official=read_json(Path(prior['reportFiles']['prepared']['path']))['privateInputs'];helper=payload['helper']['identity']
    need(helper['uid']==helper['gid']==0 and helper['mode']==0o4755 and helper['sha256']==official['helper']['sha256']
         and payload['executable']['identity']['sha256']==official['electronSha256'],'M6_D_OFFICIAL_ELECTRON_AND_HELPER_REQUIRED')
    manifest=read_json(names['manifest']);need(manifest['sourceCommit']==source['disabledCommit'] and manifest['schemaVersion']==2 and manifest['platformKey']==target,'M6_D_MANIFEST_SOURCE_CHANGED')
    for key in ('executable','helper','core','host','sqlite'):
        with names[key].open('rb') as stream:header=stream.read(64)
        need(header[:7]==b'\x7fELF\x02\x01\x01' and int.from_bytes(header[18:20],'little')==(62 if target=='linux-x64' else 183),'M6_D_NATIVE_ELF_REQUIRED')
    binding={'executable':derived['executable'],'receiptSha256':identities['preparation']['sha256'],'host':str(names['host']),'core':str(names['core'])}
    crashpad=package/'chrome_crashpad_handler'
    if crashpad.exists():payload['crashpad']={'path':str(crashpad),'identity':canonical_file(crashpad,owner)};binding['childExecutables']=[str(crashpad)]
    need(payload['asar']['identity']['sha256']!=prior['payloads']['candidate']['asar']['identity']['sha256'],'M6_D_DISTINCT_REAL_APPLICATION_REQUIRED')
    result=copy.deepcopy(prior);result['priorBaselineBinding']=prior['bindings']['baseline'];result['previousAbabTask']=previous_task
    result['bindings']['baseline']=binding;result['payloads']['baseline']=payload;result['disabledCommit']=source['disabledCommit']
    result['payloads']['candidate']['updater']={'path':str(b_updater),'identity':b_updater_identity}
    result['disabledMarker']={'path':str(marker_path),'identity':marker_identity};result['disabledPolicy']={'path':derived['policy'],'identity':policy_identity}
    result['disabledAppImage']={'path':str(image_path),'identity':image_identity}
    result['reportFiles'].update({key:{'path':str(paths[key]),'identity':value} for key,value in identities.items()})
    return result


class RoundtripOps(BASE.RoundtripOps):
    def __init__(self,context,snapshot,role):
        super().__init__(context,snapshot,role);self._profile_spec=S.ExactRoundtripSpec(context['taskRunId'],role,self.attach)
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
        need(snapshot_inputs(self.context)==self.snapshot,'M6_D_FROZEN_INPUT_CHANGED')
        for name in ('multizen-cloakbrowser','multizen-xray-appimage-'+self.snapshot['previousMountTask'],
            'multizen-xray-m6-'+self.snapshot['previousAbabTask']+'-a','multizen-xray-m6-'+self.snapshot['previousAbabTask']+'-b',
            S.ExactRoundtripSpec(self.context['taskRunId'],'baseline',self.snapshot['bindings']['baseline']['executable']).name,
            S.ExactRoundtripSpec(self.context['taskRunId'],'candidate',self.snapshot['bindings']['candidate']['executable']).name):BASE.no_loaded_profile(name)
        parser=self.parser.resolve(strict=True);mode=parser.stat()
        need(stat.S_ISREG(mode.st_mode) and mode.st_uid==0 and not mode.st_mode&0o022,'M6_ROOT_OWNED_PARSER_REQUIRED')
        directory=self.profile_spec.path.parent;mode=directory.stat()
        need(directory.resolve(strict=True)==directory and mode.st_uid==0 and not mode.st_mode&0o022,'M6_ROOT_PROFILE_DIRECTORY_REQUIRED')


def worker():
    need(sys.platform=='linux' and os.geteuid()==0 and sys.argv[1:]==['--frozen-m6-disabled-worker'],'M6_ROOT_WORKER_ENTRY_REQUIRED')
    reader=P.JsonLines(sys.stdin);request=reader.receive(time.monotonic()+15)
    context=request['context'];need(context==_D_FIXED_CONTEXT,'M6_FROZEN_CONTEXT_CHANGED')
    need(type(request['deadline']) in (int,float) and 0<request['deadline']-time.monotonic()<=1000,'M6_BOUNDED_WORKER_DEADLINE_REQUIRED')
    snapshot=request['snapshot'];need(snapshot_inputs(context)==snapshot,'M6_INITIAL_INPUT_CHANGED')
    harness=request['harness'];need(harness==_D_FIXED_HARNESS and process_identity(harness['pid'])==harness
        and harness['uid']==context['requestingUid'] and harness['parentPid']==context['controllerIdentity']['pid'],'M6_SAVED_HARNESS_CHANGED')
    authority=S.RoundtripRevisionLedger(context['taskRunId'],snapshot['bindings'])
    lock=RoundtripOps(context,snapshot,'candidate');current=None;closed=[];sequence=0;finished=False
    report={'status':'FAIL_M6_LINUX_POLICY_COORDINATOR','workerIdentity':process_identity(os.getpid()),'sourceCommit':context['sourceCommit'],
        'platformKey':context['target'],'taskRunId':context['taskRunId'],'runId':context['runId'],'runAttempt':context['runAttempt'],
        'sessionId':context['sessionId'],'scenario':'B-D-B','disabledCommit':snapshot['disabledCommit'],'cleanupErrors':[],'stages':[],'observations':[]}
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
                index=len(report['stages']);need(current is None and index<3 and message['stage']==S.STAGES[index]['name'],'M6_POLICY_STAGE_ORDER')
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
                need(current is None and len(closed)==3 and stopped(harness),'M6_COMPLETE_STOPPED_HARNESS_REQUIRED');finished=True;break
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
    if finished and not report['cleanupErrors'] and len(report['observations'])==3:
        S.validate_ledger(report['ledger'],context['taskRunId'],snapshot['bindings']);report['status']='PASS_M6_LINUX_POLICY_COORDINATOR'
    emit({'event':'finished',**report});return 0 if report['status']=='PASS_M6_LINUX_POLICY_COORDINATOR' else 2


class Controller(BASE.Controller):
    """Inherit the proven bounded pipe/reply/close implementation unchanged."""
    def __init__(self,context,snapshot,harness,directory,deadline,frozen):
        sources={'_D_NATIVE_POLICY_SOURCE':ROOT/'scripts/xray-cross-platform/m5/linux/apparmor-policy.py',
            '_D_ABAB_STATE_SOURCE':HERE.parent/'linux/roundtrip-state.py',
            '_D_ABAB_CONTRACT_SOURCE':HERE.parent/'linux/roundtrip-contract.json',
            '_D_ABAB_POLICY_SOURCE':HERE.parent/'linux/roundtrip-policy.py',
            '_D_CONTRACT_SOURCE':HERE/'contract.json','_D_STATE_SOURCE':HERE/'state.py'}
        program='import base64 as _b64,zlib as _zl,hashlib as _hash\n'
        for name,path in sources.items():
            raw=path.read_bytes();checksum=hashlib.sha256(raw).hexdigest()
            need(checksum==frozen[path.relative_to(ROOT).as_posix()],'M6_D_WORKER_SOURCE_CHANGED')
            if name=='_D_NATIVE_POLICY_SOURCE':
                # This is a fixed, hash-verified source constant, never request data.
                # Compression keeps the Linux single-argument limit unchanged.
                encoded=base64.b64encode(zlib.compress(raw,9)).decode('ascii')
                program+=name+'=_zl.decompress(_b64.b64decode('+repr(encoded)+')).decode("utf-8")\n'
                program+='assert _hash.sha256('+name+'.encode()).hexdigest()=='+repr(checksum)+'\n'
            else:program+=name+'='+repr(raw.decode('utf-8'))+'\n'
        own=Path(__file__).read_bytes();need(hashlib.sha256(own).hexdigest()==frozen[Path(__file__).relative_to(ROOT).as_posix()],'M6_D_WORKER_SOURCE_CHANGED')
        program+='_D_FIXED_CONTEXT='+repr(context)+'\n_D_FIXED_HARNESS='+repr(harness)+'\n'+own.decode('utf-8')
        need(len(program.encode())<120*1024,'M6_FROZEN_WORKER_ARGUMENT_LIMIT')
        self.request={'context':context,'snapshot':snapshot,'harness':harness,'deadline':deadline}
        self.finished=None;self.active=None;self.sequence=0;self.errors=[];self.child=None
        self.protocol=(directory/'policy.jsonl').open('x',encoding='utf-8');self.stderr=None
        try:
            self.stderr=(directory/'policy.stderr.log').open('xb')
            self.child=subprocess.Popen(['/usr/bin/sudo','-n','--','/usr/bin/python3','-I','-u','-c',program,'--frozen-m6-disabled-worker'],
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=self.stderr,start_new_session=True)
        except Exception:
            self.protocol.close()
            if self.stderr:self.stderr.close()
            raise
        self.reader=P.JsonLines(self.child.stdout)


if __name__=='__main__':raise SystemExit(worker())
