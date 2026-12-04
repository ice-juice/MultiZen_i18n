"""Read-only metadata and fake pipe checks; no sudo/profile/process execution."""
import ast
import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock,patch

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('tested_m6_linux_policy',HERE/'roundtrip-policy.py')
M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)
TASK='119f997f-98f3-411c-9d63-583f23cf1383'


def fixture(target='linux-arm64'):
    context={'root':'/repo','runnerTemp':'/tmp/runner','target':target,'sourceCommit':'a'*64,'runId':'123','runAttempt':'1','taskRunId':TASK,'requestingUid':1001}
    name='linux-unpacked' if target=='linux-x64' else 'linux-arm64-unpacked';directory='/tmp/runner/m6-linux-a-owned';source=directory+'/source'
    package=source+'/apps/desktop/release/m6-native-a/'+name
    a={'staging':{'directory':directory,'marker':directory+'/owner.json','value':{'kind':'M6_PRIVATE_LINUX_BASELINE','nonce':TASK,
       'baselineSourceCommit':M.S.CONTRACT['baselineSourceCommit'],'verificationSourceCommit':context['sourceCommit'],'target':target,
       'runId':'123','runAttempt':'1','sourceDirectory':source}},'executable':package+'/@multizendesktop','packageDirectory':package}
    b={'platformKey':target,'sourceCommit':context['sourceCommit'],'executable':'apps/desktop/release/xray-product-ci/product-ci-123-1/'+target+'/'+name+'/@multizendesktop'}
    return context,a,b


class PolicyBoundary(unittest.TestCase):
    def test_derived_paths_are_only_this_owner_markers_original_A_and_current_B(self):
        for target in ('linux-x64','linux-arm64'):
            context,a,b=fixture(target);paths=M.derive_paths(context,a,b)
            self.assertEqual(paths['baseline'],a['executable']);self.assertEqual(paths['candidate'],'/repo/'+b['executable'])
            for kind in ('foreign-temp','wrong-attempt','foreign-b','wildcard','marker-alias'):
                c,d,e=copy.deepcopy((context,a,b))
                if kind=='foreign-temp':d['staging']['directory']='/foreign/m6-linux-a-owned'
                elif kind=='wrong-attempt':d['staging']['value']['runAttempt']='2'
                elif kind=='foreign-b':e['executable']=e['executable'].replace('123-1','123-2')
                elif kind=='wildcard':d['staging']['directory']='/tmp/runner/m6-linux-a-*'
                else:d['staging']['marker']='/tmp/runner/another-owner.json'
                with self.subTest(target=target,kind=kind),self.assertRaises(RuntimeError):M.derive_paths(c,d,e)

    def test_real_preparation_A_path_metadata_matches_exact_guard_without_claiming_live_files(self):
        base=HERE.parents[2]/'evidence/m6/linux-baseline-ci-runs/47161264086'
        if not (base/'linux-arm64/baseline-build.json').is_file():self.skipTest('real A artifacts not included in this checkout')
        for target in ('linux-arm64','linux-x64'):
            a=json.loads((base/target/'baseline-build.json').read_text(encoding='utf-8'))
            context,bogus_a,b=fixture(target);context.update(sourceCommit=a['sourceCommit'],runId=a['runId'],runAttempt=a['runAttempt'],runnerTemp='/home/runner/work/_temp')
            b.update(sourceCommit=context['sourceCommit'],executable=b['executable'].replace('123-1',a['runId']+'-'+a['runAttempt']))
            self.assertEqual(M.derive_paths(context,a,b)['baseline'],a['executable'])
            self.assertFalse(a['applicationLaunched']);self.assertFalse(a['safeStorageVerified'])

    def test_worker_entry_is_refused_without_explicit_native_root_context(self):
        with patch.object(M.sys,'platform','win32'),patch.object(M.subprocess,'Popen',side_effect=AssertionError('no process expected')):
            with self.assertRaisesRegex(RuntimeError,'ROOT_WORKER_ENTRY'):M.worker()

    def test_frozen_program_is_bounded_and_compiles_without_importing_mutable_workspace_at_root(self):
        files=[M.ROOT/'scripts/xray-cross-platform/m5/linux/apparmor-policy.py',HERE/'roundtrip-state.py',HERE/'roundtrip-contract.json',HERE/'roundtrip-policy.py']
        frozen={path.relative_to(M.ROOT).as_posix():hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
        with tempfile.TemporaryDirectory(prefix='m6-frozen-policy-') as temporary,patch.object(M.subprocess,'Popen') as popen:
            child=Mock(stdin=io.BytesIO(),stdout=io.BytesIO());popen.return_value=child
            controller=M.Controller({'root':'/repo'}, {}, {'pid':900,'start':'123'},Path(temporary),1000,frozen)
            command=popen.call_args.args[0];program=command[command.index('-c')+1]
            self.assertLess(len(program.encode()),120*1024);ast.parse(program)
            self.assertIn('_M6_FIXED_HARNESS=',program);self.assertIn('_M6_BASE_POLICY_SOURCE=',program)
            controller.protocol.close();controller.stderr.close()
        broken=dict(frozen);broken[files[0].relative_to(M.ROOT).as_posix()]='f'*64
        with tempfile.TemporaryDirectory(prefix='m6-refused-policy-') as temporary,patch.object(M.subprocess,'Popen') as popen:
            with self.assertRaisesRegex(RuntimeError,'WORKER_SOURCE_CHANGED'):M.Controller({}, {}, {},Path(temporary),1000,broken)
            popen.assert_not_called();self.assertEqual(list(Path(temporary).iterdir()),[])

    def controller(self,replies):
        value=M.Controller.__new__(M.Controller);value.finished=None;value.active=None;value.sequence=0;value.errors=[]
        value.protocol=io.StringIO();value.stderr=io.BytesIO();value.child=Mock(stdin=io.BytesIO(),stdout=io.BytesIO());value.child.poll.return_value=2
        value.reader=Mock();value.reader.receive.side_effect=replies
        return value
    def test_eof_and_unknown_exit_are_bounded_and_keep_the_original_failure(self):
        value=self.controller([{'op':'eof'}]);value.child.wait.side_effect=subprocess.TimeoutExpired('owned worker',10)
        with self.assertRaisesRegex(RuntimeError,'EOF_WITHOUT_FINAL_RECEIPT'):value.close()
        value.reader.receive.assert_called_once();value.child.wait.assert_called_once_with(timeout=10)
        self.assertEqual(value.errors[0]['stage'],'worker-exit');self.assertTrue(value.protocol.closed and value.stderr.closed)
    def test_delayed_replies_do_not_reset_the_final_deadline(self):
        value=self.controller([{'event':'reply'},{'event':'reply'},{'event':'finished','status':'FAIL'}])
        with patch.object(M.time,'monotonic',return_value=100):result=value.close()
        self.assertEqual([call.args[0] for call in value.reader.receive.call_args_list],[160,160,160])
        self.assertEqual(result['workerExitCode'],2);self.assertEqual(result['controllerCleanupErrors'],[])
    def test_broken_finish_input_preserves_buffered_final_and_original_error(self):
        value=self.controller([{'event':'finished','status':'FAIL','reasonCode':'original worker refusal'}])
        value.send=Mock(side_effect=BrokenPipeError('finish channel closed'))
        with self.assertRaisesRegex(BrokenPipeError,'finish channel closed'):value.close(complete=True)
        self.assertEqual(value.finished['reasonCode'],'original worker refusal')
        self.assertEqual(value.finished['workerExitCode'],2)
        value.reader.receive.assert_called_once()


if __name__=='__main__':unittest.main(verbosity=2)
