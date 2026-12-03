"""D provenance and frozen program tests; never invokes sudo or a policy mutation."""
import ast
import copy
import hashlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock,patch

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('tested_linux_d_policy',HERE/'policy.py');M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)


def fixture():
    ctx={'root':'/repo','runnerTemp':'/tmp/runner','target':'linux-arm64','sourceCommit':'b'*64}
    directory='/tmp/runner/m6-linux-d-owned';checkout=directory+'/source';package=checkout+'/apps/desktop/release/disabled-output/linux-arm64-unpacked'
    source={'kind':'M6_DECLARED_LINUX_DISABLED_SOURCE','status':'PASS_DECLARED_LINUX_DISABLED_SOURCE','baseCommit':ctx['sourceCommit'],'soleParent':ctx['sourceCommit'],
        'disabledCommit':'d'*64,'target':ctx['target'],'staging':{'directory':directory,'checkout':checkout,'marker':directory+'/owner.json'},
        'policy':{'path':'apps/desktop/src/main/xray/XrayReleasePolicy.ts','disabledPlatforms':['linux-arm64'],'beforeSha256':'a'*64,'afterSha256':'c'*64}}
    return ctx,{'source':source,'executable':package+'/@multizendesktop','packageDirectory':package}


class FrozenDPolicy(unittest.TestCase):
    def test_exact_original_D_path_rejects_foreign_parent_target_marker_and_source(self):
        context,report=fixture();self.assertEqual(M.derive_d_path(context,report)['executable'],report['executable'])
        for change in (lambda x:x['source'].update(soleParent='e'*64),lambda x:x['source']['staging'].update(directory='/other/m6-linux-d-owned'),
            lambda x:x['source']['staging'].update(checkout='/tmp/other/source'),lambda x:x['source']['policy'].update(disabledPlatforms=['linux-x64']),
            lambda x:x.update(executable='/repo/copied-b/@multizendesktop')):
            value=copy.deepcopy(report);change(value)
            with self.assertRaises(RuntimeError):M.derive_d_path(context,value)

    def files(self):
        return [M.ROOT/'scripts/xray-cross-platform/m5/linux/apparmor-policy.py',HERE.parent/'linux/roundtrip-state.py',
            HERE.parent/'linux/roundtrip-contract.json',HERE.parent/'linux/roundtrip-policy.py',HERE/'state.py',HERE/'contract.json',HERE/'policy.py']

    def test_frozen_program_decodes_exact_source_compiles_and_contains_only_fixed_six_steps(self):
        files=self.files();frozen={path.relative_to(M.ROOT).as_posix():hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
        with tempfile.TemporaryDirectory(prefix='m6-d-policy-') as directory,patch.object(M.subprocess,'Popen') as popen:
            popen.return_value=Mock(stdin=io.BytesIO(),stdout=io.BytesIO())
            controller=M.Controller({'root':'/repo'}, {}, {'pid':900,'start':'100'},Path(directory),1000,frozen)
            argv=popen.call_args.args[0];program=argv[argv.index('-c')+1];ast.parse(program)
            self.assertLess(len(program.encode()),120*1024);self.assertEqual(argv[-1],'--frozen-m6-disabled-worker')
            namespace={'__name__':'read_only_frozen_dependency_test'};exec(compile(program,'<frozen-D-test>','exec'),namespace)
            self.assertEqual(namespace['_D_NATIVE_POLICY_SOURCE'],files[0].read_bytes().decode('utf-8'))
            self.assertEqual(len(namespace['S'].RoundtripRevisionLedger.ORDER),6)
            self.assertEqual(len(namespace['BASE'].S.RoundtripRevisionLedger.ORDER),8)
            self.assertEqual([row['name'] for row in namespace['S'].STAGES],['B-create','D-disabled','B-restored'])
            controller.protocol.close();controller.stderr.close()
        self.assertIs(M.Controller.close,M.BASE.Controller.close);self.assertIs(M.Controller.call,M.BASE.Controller.call)

    def test_missing_or_changed_frozen_dependency_refuses_before_spawn_or_files(self):
        files=self.files();frozen={path.relative_to(M.ROOT).as_posix():hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
        for missing in (False,True):
            bad=dict(frozen)
            if missing:del bad[files[0].relative_to(M.ROOT).as_posix()]
            else:bad[files[0].relative_to(M.ROOT).as_posix()]='f'*64
            with tempfile.TemporaryDirectory(prefix='m6-d-refused-') as directory,patch.object(M.subprocess,'Popen') as popen:
                with self.assertRaises((RuntimeError,KeyError)):M.Controller({}, {}, {},Path(directory),1000,bad)
                popen.assert_not_called();self.assertEqual(list(Path(directory).iterdir()),[])

    def test_oversized_fixed_program_refuses_before_spawn(self):
        files=self.files();original=Path.read_bytes;own=files[-1];extra=original(own)+b'\n#'+b'x'*130000+b'\n'
        frozen={path.relative_to(M.ROOT).as_posix():hashlib.sha256(extra if path==own else original(path)).hexdigest() for path in files}
        def read(path):return extra if path==own else original(path)
        with tempfile.TemporaryDirectory(prefix='m6-d-large-') as directory,patch.object(Path,'read_bytes',read),patch.object(M.subprocess,'Popen') as popen:
            with self.assertRaisesRegex(RuntimeError,'ARGUMENT_LIMIT'):M.Controller({}, {}, {},Path(directory),1000,frozen)
            popen.assert_not_called()

    def test_local_worker_entry_is_refused_before_native_input(self):
        with patch.object(M.sys,'platform','win32'),patch.object(M.subprocess,'Popen') as popen:
            with self.assertRaisesRegex(RuntimeError,'ROOT_WORKER_ENTRY'):M.worker()
            popen.assert_not_called()


if __name__=='__main__':unittest.main(verbosity=2)
