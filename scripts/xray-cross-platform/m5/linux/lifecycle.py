"""The one supported Linux lifecycle for the shared native product runner."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
from pathlib import PurePosixPath
import re
import sys

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[3]
spec = importlib.util.spec_from_file_location('m5_lifecycle_helper', BASE / 'sandbox-helpers.py')
HELPERS = importlib.util.module_from_spec(spec); spec.loader.exec_module(HELPERS)
need = HELPERS.need


def private_snapshot(runtime_report):
    report = HELPERS.read(runtime_report)
    key = 'linux-' + report['buildNode']['arch']
    _report, _root, executable, helper = HELPERS.pinned_electron(runtime_report, key)
    sqlite = HELPERS.M0 / report['relativeSqliteModule'] / 'build/Release/better_sqlite3.node'
    meta = HELPERS.M0_GUARDS.metadata(helper, HELPERS.M0_GUARDS.regular_file(helper, helper.parent))
    need(meta['uid'] == meta['gid'] == 0 and meta['mode'] == '0o4755', 'REAL_PRIVATE_ROOT_SUID_HELPER_REQUIRED')
    return {'electronSha256': HELPERS.digest(executable), 'sqliteSha256': HELPERS.digest(sqlite), 'helper': meta,
            'runtimeReportSha256': HELPERS.digest(runtime_report), 'privateLockSha256': report['lockSha256']}


class LinuxLifecycle:
    def __init__(self, runner):
        self.runner = runner
        need(runner.PRODUCT_PHASE == 'm5' and runner.LINUX, 'EXPLICIT_LINUX_M5_LIFECYCLE_REQUIRED')
        self.prepared = None

    def verify_prepared(self, path, before):
        runner = self.runner
        HELPERS.M0_GUARDS.check_context(os.environ)
        need(path.resolve() == (runner.OUT / 'prepared-runtime.json').resolve(), 'EXACT_PREPARED_RUNTIME_PROOF_REQUIRED')
        proof = runner.read(path)
        need(proof['status'] == 'PASS_M5_PREPARED_RUNTIME' and proof['platformKey'] == runner.KEY
             and proof['sourceCommit'] == before['sourceCommit'] == os.environ['GITHUB_SHA']
             and proof['runId'] == os.environ['GITHUB_RUN_ID'] and proof['runAttempt'] == os.environ['GITHUB_RUN_ATTEMPT'], 'PREPARED_RUNTIME_RUN_OR_COMMIT_MISMATCH')
        need(proof['sourceSha256'] == before['sourceSha256'] and runner.sources() == before['sourceSha256'], 'PREPARED_RUNTIME_SOURCE_MISMATCH')
        for name, checksum in proof['preparationSources'].items():
            need(runner.digest(ROOT / name) == checksum, 'PREPARATION_SOURCE_CHANGED')
        need(private_snapshot(runner.OUT / 'electron-runtime.json') == proof['privateInputs'], 'PREPARED_NATIVE_INPUT_OR_HELPER_CHANGED')
        need(runner.digest(runner.OUT / 'private-helper.json') == proof['helperReceiptSha256'], 'PRIVATE_HELPER_RECEIPT_CHANGED')
        preflight = runner.read(runner.OUT / 'sandbox-preflight.json')
        need(preflight['status'] == 'PASS_LINUX_SANDBOX_PREFLIGHT' and preflight['platformKey'] == runner.KEY
             and preflight['sourceCommit'] == proof['sourceCommit'] and preflight['runId'] == proof['runId']
             and runner.digest(runner.OUT / 'sandbox-preflight.json') == proof['preflightSha256'], 'REAL_SANDBOX_PREFLIGHT_REQUIRED')
        session = runner.read(runner.OUT / 'session-context.json')
        need(session['status'] == 'READY_PRIVATE_DESKTOP_SESSION' and session['preparedProofSha256'] == runner.digest(path)
             and session['sessionId'] == os.environ.get('XRAY_M5_SESSION_ID')
             and session['dbusAddressSha256'] == hashlib.sha256(os.environ.get('DBUS_SESSION_BUS_ADDRESS', '').encode()).hexdigest()
             and session['display'] == os.environ.get('DISPLAY'), 'SAME_PRIVATE_DESKTOP_SESSION_REQUIRED')
        storage = session['storage']
        need(storage['result'] == 'PASS' and storage['safeStorage']['available'] is True
             and storage['safeStorage']['backend'] != 'basic_text' and storage['safeStorage']['roundTrip'] is True
             and storage['nativeSqlite']['result'] == 'PASS' and storage['runtime']['modules'] == '130', 'REAL_SESSION_KEYRING_AND_SQLITE_REQUIRED')
        self.prepared = proof
        os.environ.update(XRAY_LINUX_RUNTIME_REPORT=str(runner.OUT / 'electron-runtime.json'),
                          XRAY_LINUX_PREFLIGHT=str(runner.OUT / 'sandbox-preflight.json'),
                          XRAY_LINUX_PRODUCT_CANDIDATE=str(runner.OUT / 'candidate.json'))

    def after_package(self, candidate, files, phase):
        runner = self.runner
        passed = phase('configure-packaged-sandbox', [sys.executable, BASE / 'sandbox-helpers.py', '--role', 'packaged-electron',
            '--target', runner.KEY, '--electron-report', runner.OUT / 'electron-runtime.json',
            '--product-candidate', runner.OUT / 'candidate.json', '--apply', '--output', runner.OUT / 'packaged-helper.json'], 45)
        need(passed, 'PACKAGED_ELECTRON_HELPER_CONFIGURATION_FAILED')
        self.check_helper(runner.read(runner.OUT / 'packaged-helper.json'))

    @staticmethod
    def check_helper(report):
        need(report['status'] in ('PASS_EXACT_HELPER_CONFIGURATION', 'PASS_COPIED_PRODUCT_HELPER')
             and report['after']['uid'] == report['after']['gid'] == 0 and report['after']['mode'] == '0o4755'
             and all(report['before'][field] == report['after'][field] for field in ('sha256', 'device', 'inode', 'bytes')), 'REAL_UNCHANGED_ROOT_SUID_HELPER_REQUIRED')

    @staticmethod
    def check_chromium_inputs(report, preflight_sha, strategy, source_receipt_sha):
        contract = report['proofs']['helperContract']
        need(report['role'] == 'copied-chromium' and report['proofs']['sourceEngineReceiptSha256'] == source_receipt_sha,
             'COPIED_CHROMIUM_SOURCE_BINDING_MISMATCH')
        for name in ('sourceChromiumInventory', 'copiedChromiumInventory'):
            value = report['proofs'][name]
            need(value['complete'] is True and value['sha256'] == contract['inventorySha256']
                 and value['entries'] == contract['inventoryEntries'] > 0, 'COMPLETE_CHROMIUM_INVENTORY_REQUIRED')
        if contract['kind'] == 'shipped':
            LinuxLifecycle.check_helper(report)
            need(report['proofs']['sourceHelperSha256'] == report['after']['sha256'], 'SHIPPED_CHROMIUM_HELPER_BYTES_CHANGED')
        else:
            need(contract['kind'] == 'not-distributed' and report['status'] == 'VERIFIED_CHROMIUM_USERNS_INPUTS'
                 and report['helper'] is None and report['helperConfigured'] is False and report['privilegedTargetCount'] == 0
                 and report['sandboxRuntimeVerified'] is False and report['helperContract'] == contract,
                 'EXPLICIT_ASSET_ONLY_HELPER_ABSENCE_REQUIRED')
            need(report['usernsPreflight']['sha256'] == preflight_sha and report['usernsPreflight']['strategy'] == strategy
                 and re.fullmatch('[0-9a-f]{64}', report['publicArchiveSha256']), 'BOUND_USERNS_ASSET_INPUT_REQUIRED')

    @staticmethod
    def check_compiled_policy(report):
        worker = report['worker']; active = worker['active']; compiled = active['compiledPolicy']
        kernel = active['kernelIdentity']; policy = kernel['policy']
        need(compiled['status'] == 'PASS_SINGLE_COMPILED_POLICY' and compiled['profileName'] == 'multizen-cloakbrowser'
             and compiled == worker['compiledPolicy'] and kernel == worker['kernelAfterLoad']
             and compiled['sourceTextSha256'] == active['fileIdentity']['sha256']
             and compiled['kernelProfileSha256'] == policy['sha256']
             and all(re.fullmatch('[0-9a-f]{64}', compiled[key]) for key in ('sourceTextSha256', 'compiledSha256', 'kernelProfileSha256'))
             and type(compiled['compiledBytes']) is int and 0 < compiled['compiledBytes'] <= 2 * 1024 * 1024
             and type(compiled['interfaceVersion']) is int and 0 < compiled['interfaceVersion'] < 2 ** 32,
             'EXACT_COMPILED_KERNEL_POLICY_BINDING_REQUIRED')
        need(policy['name'] == compiled['profileName'] and policy['mode'] == 'unconfined'
             and policy['attach'] in (active['attachPath'], '<unknown>')
             and kernel['revision'] == worker['kernelBefore']['revision'] + 1, 'EXACT_NEW_KERNEL_PROFILE_REQUIRED')

    def validate_evidence(self, candidate, files, before):
        runner = self.runner
        need(self.prepared is not None and private_snapshot(runner.OUT / 'electron-runtime.json') == self.prepared['privateInputs'], 'PRIVATE_HELPER_OR_NATIVE_INPUT_REPLACED')
        packaged = runner.read(runner.OUT / 'packaged-helper.json'); self.check_helper(packaged)
        helper = files['executableSha256'].parent / 'chrome-sandbox'
        current = HELPERS.M0_GUARDS.metadata(helper, HELPERS.M0_GUARDS.regular_file(helper, helper.parent))
        need(current == packaged['after'], 'PACKAGED_HELPER_CHANGED_AFTER_PHASES')
        negatives = runner.read(runner.OUT / 'package-negatives.json')
        need(len(negatives['cases']) == 7, 'LINUX_FULL_NEGATIVE_PACKAGE_MATRIX_REQUIRED')
        for row in negatives['cases']:
            self.check_helper(row['linuxHelper'])
            need(row['linuxHelper']['executable'] == row['copy']['executable']
                 and row['linuxHelper']['officialHelperSha256'] == packaged['after']['sha256']
                 and row['linuxHelper']['sourceSha256'] == before['sourceSha256']['scripts/xray-cross-platform/m5/linux/copied-product-helper.py']
                 and row['linuxMain']['status'] == 'PASS_OWNED_MAIN_LAUNCH'
                 and (row['linuxMain']['pid'], row['linuxMain']['start']) == (row['linuxLaunch']['actor']['pid'], row['linuxLaunch']['actor']['start'])
                 and row['linuxMain']['sourceSha256'] == before['sourceSha256']['scripts/xray-cross-platform/m5/linux/sandbox-observer.py'], 'COPIED_PACKAGE_HELPER_BINDING_MISMATCH')
        for kind in ('product', 'shared'):
            self.validate_matrix(runner.read(runner.OUT / kind / (kind + '.json')), before, self.prepared['preflightSha256'])
        runner.write('linux-lifecycle.json', {'status': 'PASS_LINUX_LIFECYCLE_GATES', 'privateRuntimeReprepared': False,
            'globalPolicyChanged': False, 'uiRendererSandbox': 'Existing sandbox=false retained and explicitly outside accepted engine sandbox evidence',
            'scope': 'Exact helpers, same private keyring session, independent Electron spawn/CommandLine, supplementary main /proc observations, sampled content sandbox and owned profile cleanup'})

    def validate_matrix(self, report, before, preflight_sha, coordinated=None):
        runner = self.runner
        proof = report['linuxSandbox']
        expected_sources = {name: before['sourceSha256']['scripts/xray-cross-platform/m5/linux/' + name]
                            for name in ('engine-checkpoint.mjs', 'sandbox-observer.py', 'sandbox-helpers.py', 'apparmor-checkpoint.py', 'apparmor-policy.py')}
        need(proof['status'] == 'PASS_LINUX_ENGINE_SANDBOX' and proof['sourceSha256'] == expected_sources
             and proof['globalPolicyChanged'] is False and proof['preflightSha256'] == preflight_sha, 'LINUX_ENGINE_SANDBOX_PROOF_MISSING')
        self.check_chromium_inputs(proof['helper'], preflight_sha, proof['strategy'], report['engines']['sourceReceiptSha256'])
        # The original Chromium tree stays byte-identical after browser use;
        # this also proves an undeclared helper was not added mid-matrix.
        helper_proof = proof['helper']; contract = helper_proof['proofs']['helperContract']
        relative = PurePosixPath(contract['expectedRelative']).with_name('chrome')
        executable = runner.owned(helper_proof['executable'], runner.DESKTOP / 'release/network-acceptance/runs')
        data = executable.parents[len(relative.parts) - 1]
        need(data.name == 'userData' and executable.relative_to(data).as_posix() == relative.as_posix(), 'COPIED_CHROMIUM_CACHE_PATH_CHANGED')
        copied_receipt = data / 'engine-cache.json'
        need(runner.digest(copied_receipt) == helper_proof['proofs']['copiedEngineReceiptSha256'], 'COPIED_CHROMIUM_RECEIPT_CHANGED')
        inventory = HELPERS.POLICY.verify_chromium_tree(data, runner.read(copied_receipt))
        need(inventory['sha256'] == contract['inventorySha256'] and inventory['entries'] == contract['inventoryEntries'], 'COPIED_CHROMIUM_ASSETS_CHANGED_AFTER_USE')
        observed = {(row['pid'], row['start'], row['engine']) for row in proof['mains']}
        expected = {(row['pid'], row['start'], row['engine']) for row in report['browserProcesses']}
        need(observed == expected and all(row['status'] == 'PASS_OWNED_MAIN_LAUNCH' for row in proof['mains']), 'EVERY_REAL_BROWSER_MAIN_MUST_BE_OBSERVED')
        need({row['engine'] for row in proof['contentSamples'] if row['status'] == 'PASS_OWNED_CONTENT_SANDBOX'} == {'cloakbrowser', 'camoufox'}, 'BOTH_REAL_ENGINE_CONTENT_SANDBOXES_REQUIRED')
        need(len(proof['applications']) == len(report['linuxLaunches'])
             and all(row['status'] == 'PASS_OWNED_MAIN_LAUNCH' for row in proof['applications'])
             and {(row['pid'], row['start']) for row in proof['applications']} ==
                 {(row['actor']['pid'], row['actor']['start']) for row in report['linuxLaunches']}, 'APPLICATION_MAIN_FLAGS_UNOBSERVED')
        if coordinated is not None:
            need(proof['mountedSession'] == report['mountedSession']['receiptSha256']
                 and proof['coordinatedLease'] == coordinated['start'] and proof['coordinatedCleanup'] == coordinated['cleanup']
                 and coordinated['cleanup']['confirmed'] is True and proof['apparmor'] is None,
                 'COORDINATED_MATRIX_LEASE_BINDING_REQUIRED')
            need(proof['strategy'] in ('scoped-apparmor', 'native-userns') and coordinated['strategy'] == proof['strategy'], 'COORDINATED_STRATEGY_MISMATCH')
        elif proof['strategy'] == 'scoped-apparmor':
            need(proof['apparmor']['status'] == 'PASS_TASK_APPARMOR_LIFECYCLE'
                 and proof['apparmor']['cleanup']['confirmed'] is True and proof['apparmor']['worker']['observations'], 'REAL_SCOPED_APPARMOR_LIFECYCLE_REQUIRED')
            self.check_compiled_policy(proof['apparmor'])
        else:
            need(proof['strategy'] == 'native-userns' and proof['apparmor'] is None, 'UNEXPECTED_LINUX_SANDBOX_STRATEGY')
