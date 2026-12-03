"""Read-only observations of saved owned browser identities and real content sandbox state."""
import argparse
import hashlib
import inspect
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[4]
DISABLED = {'--no-sandbox', '--disable-setuid-sandbox', '--disable-seccomp-filter-sandbox', '--disable-namespace-sandbox', '--disable-gpu-sandbox', '--no-zygote-sandbox'}


def classify_argv(args, executable=None, engine=None):
    """Recognize original argv or the upstream space-joined process title.

    Firefox 152 Unix launch appends ChildProcessType() last; only tab denotes
    web content. Chromium puts --type first in renderer command lines. Both
    browsers can replace /proc/cmdline with a single space-joined argv string.
    Exact executable-prefix binding is required before inspecting that form.
    """
    fields = args
    encoding = 'nul-separated' if len(args) > 1 else 'unrecognized-single-field'
    if len(args) == 1 and executable and engine in ('cloakbrowser', 'camoufox') and args[0].startswith(executable + ' '):
        fields = [executable, *args[0][len(executable) + 1:].split(' ')]
        encoding = 'verified-executable-space-joined-title'
    flags = sorted({name for arg in fields[1:] if arg.startswith('-')
                    for name in [arg.split('=', 1)[0]] if re.fullmatch(r'-{1,2}[A-Za-z0-9][A-Za-z0-9_-]{0,95}', name)})
    common = {'argvEncoding': encoding, 'argvFields': len(args), 'argv0Bytes': len(args[0].encode()) if args else 0,
              'flags': flags}
    chromium = [arg.split('=', 1)[1] for arg in fields[1:] if arg.startswith('--type=')]
    if encoding == 'verified-executable-space-joined-title' and (len(fields) < 2 or not fields[1].startswith('--type=')):
        chromium = []  # A marker inside an unrelated argument cannot establish the role.
    if chromium:
        role = chromium[0] if len(chromium) == 1 and chromium[0] in ('renderer', 'zygote', 'gpu-process', 'utility') else 'unknown'
        return {**common, 'type': role, 'roleSource': 'chromium-type-switch', 'firefoxProcessType': None}
    contentproc = '-contentproc' in fields[1:]
    if encoding == 'verified-executable-space-joined-title': contentproc = len(fields) > 1 and fields[1] == '-contentproc'
    if contentproc:
        role = fields[-1] if fields and fields[-1] in ('tab', 'gpu', 'rdd', 'socket', 'utility', 'forkserver', 'gmplugin', 'ipdlunittest', 'vr') else 'unknown'
        return {**common, 'type': 'firefox-content' if role == 'tab' else 'firefox-' + role,
                'roleSource': 'gecko-terminal-process-type', 'firefoxProcessType': role}
    return {**common, 'type': 'main', 'roleSource': 'no-content-role-marker', 'firefoxProcessType': None}


READ_OWNED = inspect.getsource(classify_argv) + r'''
import hashlib,json,os,pathlib,re,stat,sys,time
r=json.loads(sys.stdin.buffer.readline(65537)); assert sys.platform=='linux' and os.geteuid()==0
assert int(os.environ['SUDO_UID'])==r['uid']>0 and type(r['pid']) is int and r['pid']>1 and re.fullmatch('[1-9][0-9]*',r['start'])
root=pathlib.Path(r['root']); exe=pathlib.Path(r['executable']); assert root.resolve()==root and exe.resolve(strict=True)==exe
assert exe.is_relative_to(root/'apps/desktop/release') or exe.is_relative_to(root/'scripts/xray-cross-platform')
actual=exe.stat(); assert stat.S_ISREG(actual.st_mode) and actual.st_uid in (0,r['uid']) and not (actual.st_mode&0o022)
h=hashlib.sha256()
with exe.open('rb') as f:
 while True:
  b=f.read(1024*1024)
  if not b: break
  h.update(b)
assert h.hexdigest()==r['sha256']
def read(path,limit=131072):
 with open(path,'rb') as f: value=f.read(limit+1)
 assert len(value)<=limit
 return value
def process(pid):
 p=pathlib.Path('/proc')/str(pid); raw=read(p/'stat').decode(); fields=raw[raw.rfind(')')+2:].split()
 assert len(fields)>=20 and fields[19].isdigit()
 raw_args=read(p/'cmdline'); args=[a.decode('utf-8') for a in raw_args.rstrip(b'\0').split(b'\0')]
 comm=read(p/'comm',64).decode('utf-8',errors='replace').rstrip('\n')
 known_comm=('chrome','camoufox','camoufox-bin','forkserver','Web Content','Isolated Web Co','WebCOOP+COEP Co','WebExtensions','Privileged Cont','Socket Process','RDD Process','Utility Process','CrRendererMain','CrGpuMain','CrUtilityMain')
 values={line.split(':',1)[0]:line.split(':',1)[1].strip() for line in read(p/'status').decode().splitlines() if ':' in line}
 env={part.split(b'=',1)[0].decode():part.split(b'=',1)[1] for part in read(p/'environ').split(b'\0') if b'=' in part}
 names=('MOZ_DISABLE_CONTENT_SANDBOX','MOZ_DISABLE_RDD_SANDBOX','MOZ_DISABLE_GMP_SANDBOX','MOZ_DISABLE_GPU_SANDBOX')
 disabled=[name for name in names if env.get(name,b'') not in (b'',b'0')]
 observed=(p/'exe').stat(); namespaces={name:os.readlink(p/'ns'/name) for name in ('user','pid','net','mnt')}
 return {'pid':pid,'start':fields[19],'state':fields[0],'ppid':int(fields[1]),'uid':p.stat().st_uid,
  'statusUids':[int(value) for value in values.get('Uid','').split()],
  'sameExecutable':(observed.st_dev,observed.st_ino)==(actual.st_dev,actual.st_ino),
  **classify_argv(args,str(exe),r['engine']), 'cmdlineBytes':len(raw_args),
  'comm':comm if comm in known_comm else '<unrecognized>', 'commSha256':hashlib.sha256(comm.encode()).hexdigest(),
  'disabledSandboxEnvironment':disabled,'seccomp':values.get('Seccomp'),'noNewPrivs':values.get('NoNewPrivs'),
  'namespaces':namespaces,'apparmorLabel':read(p/'attr/current',8192).decode().strip()}
main=process(r['pid']); assert main['start']==r['start'] and main['sameExecutable'] and main['uid']==r['uid'] and main['state'] not in ('Z','X')
found=[]; descendants=[]; scans=0; started=time.monotonic(); deadline=started+(5 if r['mode']=='content' else 0)
while r['mode']=='content':
 queue=[main]; seen={main['pid']}; found=[]; descendants=[]; scans+=1
 while queue:
  parent=queue.pop(0)
  try:
   current=process(parent['pid'])
   if current['start']!=parent['start'] or current['uid']!=r['uid']: continue
   tasks=list((pathlib.Path('/proc')/str(parent['pid'])/'task').iterdir()); assert len(tasks)<=4096
   children=set()
   for task in tasks:
    if not task.name.isdigit(): continue
    try: children.update(read(task/'children').decode().split())
    except (FileNotFoundError,ProcessLookupError): continue
   current=process(parent['pid'])
   if current['start']!=parent['start'] or current['uid']!=r['uid']: continue
  except (FileNotFoundError,ProcessLookupError): continue
  assert len(seen)+len(children)<=512
  for child in children:
   pid=int(child)
   if pid in seen: continue
   seen.add(pid)
   try: item=process(pid)
   except (FileNotFoundError,ProcessLookupError): continue
   reason='parent-changed' if item['ppid']!=parent['pid'] else 'proc-owner-mismatch' if item['uid']!=r['uid'] else 'stopped' if item['state'] in ('Z','X') else 'accepted'
   descendants.append({**item,'treeEligibility':reason})
   if reason!='accepted': continue
   queue.append(item)
   if item['sameExecutable'] and item['type'] in ('renderer','firefox-content'): found.append(item)
 if found or time.monotonic()>=deadline: break
 time.sleep(.05)
end=process(r['pid']); assert end['start']==main['start'] and end['sameExecutable']
print(json.dumps({'readOnly':True,'main':main,'content':found,'descendants':descendants,'executableSha256':h.hexdigest(),
 'scan':{'iterations':scans,'elapsedMs':round((time.monotonic()-started)*1000),'descendantLimit':512,'allThreadChildren':True}}))
'''


def bounded_observation(value):
    """Retain only bounded kernel/identity/role fields, including on rejection."""
    if not isinstance(value, dict): raise RuntimeError('OWNED_OBSERVATION_INVALID')
    fields = ('pid', 'start', 'state', 'ppid', 'uid', 'statusUids', 'treeEligibility', 'sameExecutable', 'flags', 'type', 'roleSource', 'firefoxProcessType',
              'argvEncoding', 'argvFields', 'argv0Bytes', 'cmdlineBytes', 'comm', 'commSha256',
              'disabledSandboxEnvironment', 'seccomp', 'noNewPrivs', 'namespaces', 'apparmorLabel')
    def actor(row):
        if not isinstance(row, dict): raise RuntimeError('OWNED_OBSERVATION_ACTOR_INVALID')
        result = {key: row[key] for key in fields if key in row}
        if len(json.dumps(result).encode()) > 16384: raise RuntimeError('OWNED_OBSERVATION_ACTOR_TOO_LARGE')
        return result
    result = {'readOnly': value.get('readOnly'), 'main': actor(value.get('main')),
              'executableSha256': value.get('executableSha256')}
    for group in ('content', 'descendants'):
        rows = value.get(group, [])
        if not isinstance(rows, list) or len(rows) > 512: raise RuntimeError('OWNED_OBSERVATION_ACTOR_LIMIT')
        result[group] = [actor(row) for row in rows]
    if isinstance(value.get('scan'), dict):
        result['scan'] = {key: value['scan'][key] for key in ('iterations', 'elapsedMs', 'descendantLimit', 'allThreadChildren') if key in value['scan']}
    if len(json.dumps(result).encode()) > 1024 * 1024: raise RuntimeError('OWNED_OBSERVATION_TOO_LARGE')
    return result


def validate(value, engine, mode):
    def require(test, code):
        if not test: raise RuntimeError(code)
    main = value['main']
    require(value['readOnly'] is True and main['sameExecutable'], 'OWNED_PROCESS_IDENTITY_REQUIRED')
    require(not (set(main['flags']) & DISABLED) and not main['disabledSandboxEnvironment'], 'REAL_MAIN_SANDBOX_DISABLED')
    result = {'status': 'PASS_OWNED_MAIN_LAUNCH', 'engine': engine, 'pid': main['pid'], 'start': main['start'],
              'main': main, 'executableSha256': value['executableSha256']}
    if mode == 'content':
        selected = []
        for item in value['content']:
            require(item['sameExecutable'] is True and item['type'] == ('renderer' if engine == 'cloakbrowser' else 'firefox-content')
                    and (engine != 'camoufox' or item.get('firefoxProcessType') == 'tab'), 'REAL_WEB_CONTENT_ROLE_REQUIRED')
            require(not (set(item['flags']) & DISABLED) and not item['disabledSandboxEnvironment'], 'REAL_CONTENT_SANDBOX_DISABLED')
            require(item['seccomp'] == '2' and item['noNewPrivs'] == '1', 'REAL_CONTENT_SECCOMP_OR_NO_NEW_PRIVS_MISSING')
            separated = any(item['namespaces'][name] != main['namespaces'][name] for name in ('user', 'pid'))
            if engine == 'cloakbrowser': require(separated, 'CHROMIUM_CONTENT_NAMESPACE_NOT_SEPARATED')
            selected.append({**item, 'userOrPidNamespaceSeparated': separated})
        require(bool(selected), 'OWNED_CONTENT_SANDBOX_UNOBSERVABLE')
        result.update(status='PASS_OWNED_CONTENT_SANDBOX', content=selected,
                      scope='Observed live content processes: Seccomp filter and NoNewPrivs; Chromium additionally requires user/pid namespace separation. No all-descendant claim.')
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pid', type=int, required=True); parser.add_argument('--start', required=True)
    parser.add_argument('--executable', type=Path, required=True); parser.add_argument('--sha256', required=True)
    parser.add_argument('--engine', choices=['application', 'cloakbrowser', 'camoufox'], required=True)
    parser.add_argument('--mode', choices=['main', 'content'], default='main'); parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv); output = args.output.resolve()
    if not output.is_relative_to(ROOT / 'scripts/xray-cross-platform'): raise RuntimeError('TASK_OBSERVATION_OUTPUT_REQUIRED')
    report = {'status': 'FAIL', 'engine': args.engine, 'scope': 'Read-only exact saved Linux process identity; no policy mutation'}
    try:
        if not (sys.platform == 'linux' and os.geteuid() != 0 and os.environ.get('PRODUCT_PHASE') == 'm5'
                and os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'):
            raise RuntimeError('EXPLICIT_NATIVE_M5_HOSTED_JOB_REQUIRED')
        if not re.fullmatch('[0-9a-f]{64}', args.sha256): raise RuntimeError('EXACT_EXECUTABLE_SHA_REQUIRED')
        request = {'root': str(ROOT), 'uid': os.geteuid(), 'pid': args.pid, 'start': args.start,
                   'executable': str(args.executable.resolve(strict=True)), 'sha256': args.sha256, 'mode': args.mode, 'engine': args.engine}
        child = subprocess.run(['/usr/bin/sudo', '-n', '--', '/usr/bin/python3', '-I', '-c', READ_OWNED],
                               input=(json.dumps(request)+'\n').encode(), capture_output=True, timeout=12, check=False)
        if child.returncode != 0 or len(child.stdout) > 1024 * 1024: raise RuntimeError('READ_ONLY_OWNED_PROCESS_OBSERVATION_FAILED')
        observed = bounded_observation(json.loads(child.stdout))
        # Assign before validation so failed sandbox claims retain the actual
        # whitelisted observation. Raw argv/environ/credentials are not emitted.
        report['observation'] = observed
        report = {**validate(observed, args.engine, args.mode), 'observation': observed}
    except Exception as error: report['reasonCode'] = str(error) if isinstance(error, RuntimeError) else type(error).__name__
    report['sourceSha256'] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    output.parent.mkdir(parents=True, exist_ok=True); output.write_text(json.dumps(report, indent=2)+'\n', encoding='utf-8')
    print(json.dumps({'status':report['status'],'reasonCode':report.get('reasonCode')}))
    return 0 if report['status'].startswith('PASS_') else 2


if __name__ == '__main__': raise SystemExit(main())
