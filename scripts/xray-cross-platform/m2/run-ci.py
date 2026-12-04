"""Five native M2 candidates; strict report gates, no product acceptance claim."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
KEY = os.environ['M2_PLATFORM']
OUT = ROOT / 'scripts/xray-cross-platform/evidence/m2/ci' / KEY
DESKTOP = ROOT / 'apps/desktop'
M2 = ROOT / 'scripts/xray-cross-platform/m2'
WINDOWS = KEY == 'win32-x64'
MAC = KEY.startswith('darwin-')
NODE = shutil.which('node')
STAGE = DESKTOP / 'release/xray-staging' / ('m2-ci-' + os.environ['GITHUB_RUN_ID'] + '-' + os.environ['GITHUB_RUN_ATTEMPT']) / KEY
SOURCE = 'apps/desktop/resources/xray/' + ('XrayHost.cs' if WINDOWS else 'host-posix/main.c')


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write(name, value):
    (OUT / name).write_text(json.dumps(value, indent=2) + '\n', encoding='utf-8')


def sources():
    paths = [
        '.github/workflows/xray-host.yml', 'apps/desktop/resources/xray/manifest.json',
        'apps/desktop/resources/xray/XrayHost.cs', 'apps/desktop/resources/xray/host-posix/main.c',
        'apps/desktop/scripts/build-xray-host.mjs', 'apps/desktop/scripts/prepare-xray.mjs',
        'apps/desktop/scripts/xray/assets.mjs', 'apps/desktop/scripts/xray/build-support.mjs',
        'apps/desktop/src/main/xray/XrayProcessAdapter.ts', 'apps/desktop/src/main/xray/XrayHostProtocol.ts',
        'apps/desktop/src/main/xray/XrayAssetVerifier.ts', 'apps/desktop/src/main/xray/XrayPlatform.ts',
        'apps/desktop/src/shared/xray/asset-contract.mjs', 'scripts/xray-cross-platform/m0/asset-lock.json',
        'apps/desktop/package.json', 'yarn.lock',
        'scripts/xray-cross-platform/m2/windows-host/.gitattributes',
    ]
    paths += [p.relative_to(ROOT).as_posix() for p in (DESKTOP / 'tests').glob('network-xray-process*.test.ts')]
    paths += [p.relative_to(ROOT).as_posix() for p in M2.rglob('*')
              if p.is_file() and p.suffix in ('.py', '.mjs', '.c', '.cs')
              and not any(part in ('.runtime', 'evidence', '__pycache__') for part in p.relative_to(M2).parts)]
    return {name: digest(ROOT / name) for name in sorted(set(paths))}


def record():
    OUT.mkdir(parents=True, exist_ok=False)
    node = json.loads(subprocess.check_output([NODE, '-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})']))
    assert node['version'] == 'v22.23.5' and node['platform'] + '-' + node['arch'] == KEY
    assert platform.machine() == os.environ['M2_MACHINE']
    assert platform.system() == ('Windows' if WINDOWS else 'Darwin' if MAC else 'Linux')
    write('environment.json', {
        'status': 'PASS_NATIVE_IDENTITY', 'platformKey': KEY,
        'sourceCommit': os.environ['GITHUB_SHA'], 'runId': os.environ['GITHUB_RUN_ID'],
        'runAttempt': os.environ['GITHUB_RUN_ATTEMPT'], 'system': platform.system(),
        'machine': platform.machine(), 'osRelease': platform.release(), 'node': node,
        'sourceSha256': sources(),
        'scope': 'Native host, adapter and build mechanisms; no packaged product or minimum-OS acceptance',
    })


commands = []


def run(name, argv, cwd=ROOT, timeout=600):
    began = time.monotonic()
    log = OUT / (name + '.log')
    row = {'name': name, 'passed': False}
    try:
        with log.open('wb') as stream:
            result = subprocess.run([str(arg) for arg in argv], cwd=cwd, stdout=stream,
                                    stderr=subprocess.STDOUT, timeout=timeout, check=False)
        row.update(exitCode=result.returncode, passed=result.returncode == 0)
    except Exception as error:
        row.update(errorType=type(error).__name__)
    finally:
        row['durationSeconds'] = round(time.monotonic() - began, 3)
        if log.exists() and log.stat().st_size > 1_000_000:
            log.write_bytes(log.read_bytes()[-1_000_000:])
            row['logTruncated'] = True
        commands.append(row)
        write('commands.json', commands)
        print(json.dumps(row), flush=True)
    return row['passed']


def copy_if_present(source, target):
    if source.is_file():
        shutil.copyfile(source, OUT / target)


def validate():
    before = read(OUT / 'environment.json')
    lock = read(ROOT / 'scripts/xray-cross-platform/m0/asset-lock.json')['assets'][KEY]
    core = STAGE / 'upstream' / ('xray.exe' if WINDOWS else 'xray')
    host = STAGE / 'host-build' / ('XrayHost.exe' if WINDOWS else 'xray-host')
    built = run('prepare', [NODE, DESKTOP / 'scripts/prepare-xray.mjs', 'prepare', '--target', KEY,
                            '--stage', STAGE, '--source-commit', os.environ['GITHUB_SHA']])
    copy_if_present(STAGE / 'prepare-receipt.json', 'prepare-receipt.json')
    if built:
        assert digest(core) == lock['upstreamExecutableSha256'], 'Official core differs from fixed M0 lock'
        receipt = read(STAGE / 'prepare-receipt.json')
        assert all(receipt['asset'][field] == lock[field] for field in ('url', 'archiveSha256', 'upstreamExecutableSha256'))
    if built and not WINDOWS:
        built = run('build-host', [NODE, DESKTOP / 'scripts/build-xray-host.mjs', '--platform', KEY.split('-')[0],
                                  '--arch', KEY.split('-')[1], '--output', host])
        copy_if_present(STAGE / 'host-build/host-build-receipt.json', 'host-build-receipt.json')
    run('builder-tests', [NODE, '--test', '--test-reporter=tap', M2 / 'build/cli.test.mjs', M2 / 'build/support.test.mjs'])
    run('adapter-unit-tests', [NODE, DESKTOP / 'node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.network.config.ts',
        'tests/network-xray-process-protocol.test.ts', 'tests/network-xray-process-adapter.test.ts',
        'tests/network-xray-process-cleanup.test.ts', '--pool=threads', '--maxWorkers=1',
        '--reporter=json', '--outputFile=' + str(OUT / 'adapter-unit-tests.json')], cwd=DESKTOP)
    if built:
        write('candidate.json', {'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'],
                                'hostSha256': digest(host), 'coreSha256': digest(core), 'sourceSha256': digest(ROOT / SOURCE)})
        if WINDOWS:
            fixture_dir = STAGE / 'windows-acceptance'
            run('windows-host', [NODE, M2 / 'windows-host/run.mjs', '--host', host, '--core', core,
                                 '--output', fixture_dir, '--repeats', '20'], timeout=900)
            copy_if_present(fixture_dir / 'report.json', 'windows-host.json')
            legacy_source = M2 / 'windows-host/LegacyHost.cs'
            legacy_host = STAGE / 'legacy-host/XrayHost.exe'
            legacy_host.parent.mkdir(exist_ok=False)
            assert digest(legacy_source) == 'e51f247b0002f69c6902f915137ea7b5979b9a14d872915dba19997b5fdb0a49', 'Historic legacy source changed'
            compiler = Path(os.environ['WINDIR']) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
            legacy_built = run('legacy-host-build', [compiler, '/nologo', '/target:exe', '/platform:x64',
                                                    '/optimize+', '/out:' + str(legacy_host), legacy_source])
            if legacy_built:
                write('legacy-host.json', {
                    'status': 'PASS_HISTORIC_LEGACY_BUILD',
                    'sourceCommit': 'fe2117eb7c098d8b76669cf8be5197055277b9d1',
                    'originalSourcePath': 'apps/desktop/resources/xray/XrayHost.cs',
                    'sourceSha256': digest(legacy_source), 'hostSha256': digest(legacy_host),
                    'compiler': 'Microsoft.NET/Framework64/v4.0.30319/csc.exe',
                    'scope': 'Unmodified historic compatibility fixture; never a production resource',
                })
        else:
            native = M2 / 'process-host'
            for name, script, iterations in [
                ('lifecycle', 'acceptance.py', True), ('parent-faults', 'parent_fault_acceptance.py', True),
                ('protocol', 'protocol_acceptance.py', False), ('topology', 'topology_acceptance.py', False),
            ]:
                argv = [sys.executable, native / script, '--host', host, '--core', core,
                        '--expected-core-sha256', lock['upstreamExecutableSha256'], '--output', OUT / (name + '.json')]
                if iterations:
                    argv += ['--iterations', '20']
                run(name, argv, timeout=900)
            fixture = STAGE / 'host-build/relay-fixture'
            compiler = ['cc']
            flags = []
            if MAC:
                compiler = [subprocess.check_output(['/usr/bin/xcrun', '--sdk', 'macosx', '--find', 'clang'], text=True).strip()]
                sdk = subprocess.check_output(['/usr/bin/xcrun', '--sdk', 'macosx', '--show-sdk-path'], text=True).strip()
                flags = ['-D_DARWIN_C_SOURCE', '-isysroot', sdk, '-mmacosx-version-min=13.0', '-arch', 'arm64' if KEY.endswith('arm64') else 'x86_64']
            if run('relay-fixture-build', compiler + ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-pthread'] + flags + [native / 'relay_fixture.c', '-o', fixture]):
                fixture.chmod(0o755)
                run('relay', [sys.executable, native / 'relay_acceptance.py', '--host', host,
                              '--fixture', fixture, '--output', OUT / 'relay.json'])
        argv = [NODE, M2 / 'adapter/run-native.mjs', '--host', host, '--core', core, '--output', OUT / 'adapter-native.json']
        if WINDOWS:
            argv += ['--legacy-host', legacy_host]
        run('adapter-native', argv)

    checks = []

    def gate(name, check):
        try:
            check()
            checks.append({'name': name, 'passed': True})
        except Exception as error:
            checks.append({'name': name, 'passed': False, 'errorType': type(error).__name__, 'error': str(error)[:600]})

    def need(value, message):
        assert value, message

    gate('frozen source unchanged', lambda: need(before['sourceSha256'] == sources(), 'Candidate changed during validation'))
    gate('all scheduled commands passed', lambda: need(bool(commands) and all(c['passed'] for c in commands), 'See commands.json'))
    candidate = read(OUT / 'candidate.json') if (OUT / 'candidate.json').is_file() else {}
    gate('native production candidate built', lambda: need(bool(candidate) and candidate['coreSha256'] == lock['upstreamExecutableSha256'], 'Missing verified native candidate'))

    def unit_gate():
        report = read(OUT / 'adapter-unit-tests.json')
        need(report['success'] is True and report['numFailedTests'] == 0, 'Adapter unit failure')
        need(report['numTotalTests'] == 44 and report['numPassedTests'] == (43 if WINDOWS else 44), 'Missing executed adapter tests')
        need(report['numPendingTests'] == (1 if WINDOWS else 0), 'POSIX socket test must execute')
    gate('adapter units and native socket boundary', unit_gate)

    def builder_gate():
        tap = (OUT / 'builder-tests.log').read_text(encoding='utf-8')
        expected_skip = 5 if WINDOWS else 2 if MAC else 0
        for key, expected in [('tests', 13), ('pass', 13 - expected_skip), ('fail', 0), ('skipped', expected_skip)]:
            need(re.search(r'^# ' + key + ' ' + str(expected) + r'\s*$', tap, re.M) is not None, 'Unexpected builder ' + key)
    gate('builder publication and timeout cases', builder_gate)

    def bound(report):
        need(report['hostSha256'] == candidate['hostSha256'] and report['coreSha256'] == candidate['coreSha256'], 'Report binary binding mismatch')

    def adapter_gate():
        report = read(OUT / 'adapter-native.json')
        bound(report)
        need(report['status'] == 'PASS_NATIVE_ADAPTER' and report['platformKey'] == KEY, 'Adapter target or status mismatch')
        need(len(report['checks']) == 6 and all(c['passed'] is True for c in report['checks']), 'Six real native adapter checks required')
        for field, path in [('adapter', 'apps/desktop/src/main/xray/XrayProcessAdapter.ts'),
                            ('protocol', 'apps/desktop/src/main/xray/XrayHostProtocol.ts'),
                            ('harness', 'scripts/xray-cross-platform/m2/adapter/run-native.mjs')]:
            need(report['sourceSha256'][field] == before['sourceSha256'][path], 'Adapter source binding mismatch')
        if WINDOWS:
            legacy = read(OUT / 'legacy-host.json')
            source_path = 'scripts/xray-cross-platform/m2/windows-host/LegacyHost.cs'
            need(legacy['status'] == 'PASS_HISTORIC_LEGACY_BUILD', 'Historic host was not built')
            need(legacy['sourceSha256'] == before['sourceSha256'][source_path] == 'e51f247b0002f69c6902f915137ea7b5979b9a14d872915dba19997b5fdb0a49', 'Legacy source binding mismatch')
            need(legacy['hostSha256'] == digest(STAGE / 'legacy-host/XrayHost.exe'), 'Legacy binary changed')
            legacy_check = next(c for c in report['checks'] if c['name'] == 'true legacy host remains explicitly limited and serves without bare-core check fallback')
            need(legacy_check['evidence']['hostSha256'] == legacy['hostSha256'], 'Adapter used a different legacy host')
    gate('real adapter and replaced directory or legacy compatibility', adapter_gate)

    if WINDOWS:
        def windows_gate():
            report = read(OUT / 'windows-host.json')
            bound(report)
            need(report['sourceSha256'] == candidate['sourceSha256'] and report['status'] == 'PASS', 'Windows source or status mismatch')
            need(report['repeats'] == 20 and len(report['checks']) == 16 and all(c['status'] == 'PASS' for c in report['checks']), 'Windows repeated matrix incomplete')
            by_name = {c['name']: c for c in report['checks']}
            need(by_name['atomic_job_creation_windows']['iterations'] == 80, 'Missing creation-window faults')
        gate('atomic Job and Windows fault matrix', windows_gate)
    else:
        for name, status, count, script in [
            ('lifecycle', 'PASS_INITIAL_NATIVE_HOST', 300 if MAC else 280, 'acceptance.py'),
            ('parent-faults', 'PASS_OBSERVABLE_PARENT_FAULTS', 100, 'parent_fault_acceptance.py'),
            ('protocol', 'PASS_NATIVE_PROTOCOL_BOUNDARIES', 12, 'protocol_acceptance.py'),
            ('topology', 'PASS_NATIVE_TOPOLOGY', 7, 'topology_acceptance.py'),
            ('relay', 'PASS_CONTROLLED_RELAY', 12 if MAC else 11, 'relay_acceptance.py'),
        ]:
            def native_gate(name=name, status=status, count=count, script=script):
                report = read(OUT / (name + '.json'))
                need(report['hostSha256'] == candidate['hostSha256'] and report['sourceSha256'] == candidate['sourceSha256'], 'Host source/binary binding mismatch')
                if name != 'relay':
                    bound(report)
                else:
                    need(report['fixtureSha256'] == digest(STAGE / 'host-build/relay-fixture'), 'Controlled relay fixture binding mismatch')
                need(report['scriptSha256'] == before['sourceSha256']['scripts/xray-cross-platform/m2/process-host/' + script], 'Harness binding mismatch')
                need(report['status'] == status and len(report['cases']) == count and all(c['passed'] is True for c in report['cases']), 'Native scenarios failed or missing')
            gate(name + ' complete native matrix', native_gate)
    result = {'status': 'PASS_M2_NATIVE_HOST_ADAPTER' if all(c['passed'] for c in checks) else 'FAIL',
              'platformKey': KEY, 'sourceCommit': os.environ['GITHUB_SHA'], 'checks': checks,
              'scope': 'Native supervisor and adapter; no package, browser routing, signing or minimum-OS product acceptance'}
    write('gate.json', result)
    print(json.dumps(result), flush=True)
    return 0 if result['status'].startswith('PASS') else 1


if __name__ == '__main__':
    if sys.argv[1:] == ['record']:
        record()
    elif sys.argv[1:] == ['validate']:
        raise SystemExit(validate())
    else:
        raise SystemExit('record or validate required')
