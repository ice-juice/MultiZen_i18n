"""Read-only fake D owner/source/ELF checks; never executes sudo or a package."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('tested_declared_d_helper',HERE/'helper.py');M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)
def elf(machine):
    raw=bytearray(64);raw[:6]=b'\x7fELF\x02\x01';raw[18:20]=machine.to_bytes(2,'little');return raw

class ExactDHelper(unittest.TestCase):
    def setUp(self):
        temporary=tempfile.TemporaryDirectory(prefix='.fixture-',dir=HERE);self.addCleanup(temporary.cleanup);self.temp=Path(temporary.name).resolve()
        self.directory=self.temp/'m6-linux-d-fixture';self.source=self.directory/'source';self.package=self.source/'apps/desktop/release/disabled-output/linux-arm64-unpacked'
        (self.package/'resources/xray').mkdir(parents=True);self.exe=self.package/'@multizendesktop';self.exe.write_bytes(elf(183))
        (self.package/'chrome-sandbox').write_bytes(elf(183));(self.package/'resources/app.asar').write_bytes(b'actual D fixture')
        self.policy='apps/desktop/src/main/xray/XrayReleasePolicy.ts';path=self.source/self.policy;path.parent.mkdir(parents=True);path.write_bytes(b'declared linux-arm64 policy')
        self.environment={'GITHUB_SHA':'b'*64,'GITHUB_RUN_ID':'123','GITHUB_RUN_ATTEMPT':'1'}
        self.owner={'kind':'M6_LINUX_DECLARED_DISABLED_PRIVATE_SOURCE','baseCommit':'b'*64,'target':'linux-arm64','runId':'123','runAttempt':'1','checkout':str(self.source)}
        self.marker=self.directory/'owner.json';self.marker.write_text(json.dumps(self.owner))
        (self.package/'resources/xray/manifest.runtime.json').write_text(json.dumps({'sourceCommit':'d'*64}))
        source={'disabledCommit':'d'*64,'baseCommit':'b'*64,'soleParent':'b'*64,'target':'linux-arm64',
            'policy':{'path':self.policy,'disabledPlatforms':['linux-arm64'],'afterSha256':M.HELPERS.digest(path)}}
        self.receipt={'kind':'M6_DECLARED_LINUX_DISABLED_BEFORE_HELPER','baseCommit':'b'*64,'verificationSourceCommit':'b'*64,'disabledCommit':'d'*64,
            'source':source,'ownerMarker':str(self.marker),'executable':str(self.exe),'package':{'executableSha256':M.HELPERS.digest(self.exe),'appAsarSha256':M.HELPERS.digest(self.package/'resources/app.asar')}}
    def inspect(self):
        with patch.dict(os.environ,self.environment),patch.object(M.subprocess,'run',side_effect=AssertionError('No native command allowed')):
            return M.owned_package(self.receipt,'linux-arm64',self.temp)
    def test_exact_D_guard_is_read_only_and_returns_only_one_helper_leaf(self):
        before={p:p.read_bytes() for p in self.directory.rglob('*') if p.is_file()}
        package,exe,helper,_info=self.inspect();self.assertEqual((package,exe,helper),(self.package,self.exe,self.package/'chrome-sandbox'))
        self.assertEqual({p:p.read_bytes() for p in before},before)
    def test_foreign_source_parent_manifest_or_helper_hardlink_is_refused(self):
        for field,value in [('baseCommit','f'*64),('target','linux-x64'),('checkout',str(self.temp)),('runAttempt','2')]:
            changed={**self.owner,field:value};self.marker.write_text(json.dumps(changed))
            with self.assertRaises(RuntimeError):self.inspect()
        self.marker.write_text(json.dumps(self.owner));self.receipt['source']['soleParent']='e'*64
        with self.assertRaises(RuntimeError):self.inspect()
        self.receipt['source']['soleParent']='b'*64
        (self.package/'resources/xray/manifest.runtime.json').write_text(json.dumps({'sourceCommit':'b'*64}))
        with self.assertRaises(RuntimeError):self.inspect()
        (self.package/'resources/xray/manifest.runtime.json').write_text(json.dumps({'sourceCommit':'d'*64}))
        os.link(self.package/'chrome-sandbox',self.package/'alias')
        with self.assertRaises(RuntimeError):self.inspect()
    def test_changed_policy_asar_or_elf_cannot_borrow_a_valid_receipt(self):
        (self.source/self.policy).write_bytes(b'changed policy')
        with self.assertRaises(RuntimeError):self.inspect()
        self.receipt['source']['policy']['afterSha256']=M.HELPERS.digest(self.source/self.policy)
        (self.package/'resources/app.asar').write_bytes(b'changed ASAR')
        with self.assertRaises(RuntimeError):self.inspect()
        self.receipt['package']['appAsarSha256']=M.HELPERS.digest(self.package/'resources/app.asar')
        self.exe.write_bytes(elf(62));self.receipt['package']['executableSha256']=hashlib.sha256(elf(62)).hexdigest()
        with self.assertRaises(RuntimeError):self.inspect()

if __name__=='__main__':unittest.main(verbosity=2)
