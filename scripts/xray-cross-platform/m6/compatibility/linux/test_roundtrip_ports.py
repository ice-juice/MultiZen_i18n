"""Targeted kernel parsing plus actual Linux loopback sockets, never product/root policy."""
from contextlib import contextmanager
import errno
import importlib.util
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import unittest
from unittest.mock import Mock,patch

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('tested_m6_ports',HERE/'roundtrip-ports.py')
M=importlib.util.module_from_spec(spec);spec.loader.exec_module(M)
NS={'device':4,'inode':42}
ACTOR={'pid':123,'start':'456','port':41000,'networkNamespace':NS}
HEADER='  sl  local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode'


def proc_row(port=41000,state='06',inode=0,timer='03',ticks='00000123',local='0100007F',remote='0100007F'):
    return f' 0: {local}:{port:04X} {remote}:9999 {state} 00000000:00000000 {timer}:{ticks} 00000000 1001 0 {inode}'


def tw():return M.rows(HEADER+'\n'+proc_row(),4,41000)[0]
def probe_row():return {**tw(),'state':10,'inode':999,'timerActive':0}


class FakeOps:
    def __init__(self,snapshots):
        self.snapshots=iter(snapshots);self.calls=0;self.closed=0
        self.observe_actor=Mock(return_value={'pid':123,'status':'missing'})
    def namespace(self):return NS
    def snapshot(self,_port):return next(self.snapshots)
    @contextmanager
    def listener(self,port,reuse_address):
        self.calls+=1
        try:yield {'inode':999,'uid':1001,'localAddress':'127.0.0.1','port':port,'reuseAddress':reuse_address,'reusePort':False,'listening':True}
        finally:self.closed+=1


class ProofGuards(unittest.TestCase):
    def test_parser_ignores_other_ports_and_timer_ticks_but_keeps_wildcard_and_mapped_overlap(self):
        a=M.rows(HEADER+'\n'+proc_row()+'\n'+proc_row(port=41001,state='01'),4,41000)
        b=M.rows(HEADER+'\n'+proc_row(ticks='00000001')+'\n'+proc_row(port=41001,state='0A',inode=21),4,41000)
        self.assertEqual(a,b)
        wildcard=M.rows(HEADER+'\n'+proc_row(local='00000000000000000000000000000000',remote='00000000000000000000000000000000',state='0A',inode=20,timer='00'),6,41000)
        self.assertEqual(wildcard[0]['localAddress'],'::')
        mapped=M.rows(HEADER+'\n'+proc_row(local='0000000000000000FFFF00000100007F',remote='00000000000000000000000000000000'),6,41000)
        self.assertEqual(M.ipaddress.ip_address(mapped[0]['localAddress']).ipv4_mapped,M.ipaddress.ip_address('127.0.0.1'))
        with self.assertRaisesRegex(RuntimeError,'HEADER'):M.rows('unreadable',4,41000)

    def test_only_stable_time_wait_or_absence_can_pass_and_probe_closes(self):
        for remaining in ([],[tw()]):
            ops=FakeOps([remaining,[probe_row(),*remaining],remaining]);proof=M.reclaimed(ACTOR,None,10,ops=ops,clock=lambda:0)
            self.assertTrue(proof['confirmed']);self.assertEqual(ops.closed,1)
            self.assertEqual(proof['classification'],'TIME_WAIT_ONLY' if remaining else 'ABSENT')
            self.assertEqual(proof['samples'][0]['probe']['reuseAddress'],bool(remaining))

    def test_active_socket_or_unknown_ownership_fails_before_any_bind(self):
        for state,inode in [(10,20),(1,21),(8,22),(6,23),(6,0)]:
            row={**tw(),'state':state,'inode':inode,'timerActive':0}
            ops=FakeOps([[row]]);proof={}
            with self.subTest(state=state,inode=inode),self.assertRaisesRegex(RuntimeError,'ACTIVE_OR_UNKNOWN'):
                M.reclaimed(ACTOR,None,10,proof,ops=ops,clock=lambda:0)
            self.assertFalse(proof['confirmed']);self.assertEqual(ops.calls,0)
        ops=FakeOps([]);ops.observe_actor.side_effect=PermissionError('identity not observable');proof={}
        with self.assertRaises(PermissionError):M.reclaimed(ACTOR,None,10,proof,ops=ops,clock=lambda:0)
        self.assertEqual(ops.calls,0);self.assertEqual(proof['error']['type'],'PermissionError')

    def test_competing_listener_during_probe_or_namespace_change_is_never_ignored(self):
        foreign={**probe_row(),'inode':222}
        ops=FakeOps([[],[probe_row(),foreign]])
        with self.assertRaisesRegex(RuntimeError,'ACTIVE_OR_UNKNOWN'):M.reclaimed(ACTOR,None,10,ops=ops,clock=lambda:0)
        self.assertEqual(ops.closed,1)
        ops=FakeOps([[],[probe_row()],[]]);ops.namespace=Mock(side_effect=[NS,{'device':4,'inode':99}])
        with self.assertRaisesRegex(RuntimeError,'IDENTITY_CHANGED'):M.reclaimed(ACTOR,None,10,ops=ops,clock=lambda:0)

    def test_time_wait_expiry_rechecks_only_target_rows_with_one_original_deadline(self):
        ops=FakeOps([[tw()],[probe_row()],[],[],[probe_row()],[]]);clock=[0.0]
        proof=M.reclaimed(ACTOR,None,1,ops=ops,clock=lambda:clock[0],pause=lambda dt:clock.__setitem__(0,clock[0]+dt))
        self.assertEqual(len(proof['samples']),2);self.assertEqual(proof['deadline'],1);self.assertEqual(ops.closed,2)
        self.assertEqual(proof['samples'][0]['retryReason'],'TIME_WAIT_EXPIRED_DURING_OBSERVATION')

    def test_bounded_wait_does_not_reset_deadline_and_always_closes_probe(self):
        ops=FakeOps([[tw()],[probe_row()],[]]);clock=[0.0];original=ops.snapshot
        def snapshot(port):clock[0]+=.1;return original(port)
        ops.snapshot=snapshot;proof={}
        with self.assertRaisesRegex(RuntimeError,'DEADLINE'):
            M.reclaimed(ACTOR,None,.25,proof,ops=ops,clock=lambda:clock[0],pause=lambda _dt:None)
        self.assertEqual(proof['deadline'],.25);self.assertEqual(ops.closed,1);self.assertFalse(proof['confirmed'])

    def test_missing_table_or_unobserved_probe_is_not_absence(self):
        ops=FakeOps([]);ops.snapshot=Mock(side_effect=PermissionError('tcp6 unavailable'))
        with self.assertRaises(PermissionError):M.reclaimed(ACTOR,None,10,ops=ops,clock=lambda:0)
        self.assertEqual(ops.calls,0)
        ops=FakeOps([[],[]])
        with self.assertRaisesRegex(RuntimeError,'LISTENER_UNOBSERVED'):M.reclaimed(ACTOR,None,10,ops=ops,clock=lambda:0)
        self.assertEqual(ops.closed,1)


@unittest.skipUnless(sys.platform=='linux','Actual /proc/socket regression requires Linux, not Windows socket semantics')
class NativeSockets(unittest.TestCase):
    proofs=[]
    @classmethod
    def setUpClass(cls):
        spec=importlib.util.spec_from_file_location('m6_ports_real_actor_observer',HERE/'roundtrip-ci.py')
        cls.CI=importlib.util.module_from_spec(spec);spec.loader.exec_module(cls.CI)

    def saved(self,child,port):
        value=self.CI.PROCESS.process_identity(child.pid)
        return {**value,'port':port,'networkNamespace':M.network_namespace(child.pid)}

    def stopped_actor(self,port):
        child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(10)'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:return self.saved(child,port)
        finally:child.terminate();child.wait(timeout=2)

    def test_actual_live_listener_with_and_without_reuse_is_rejected_and_untouched(self):
        for reuse,share in [(False,False),(True,False),(True,True)]:
            with self.subTest(reuse=reuse,reusePort=share),socket.socket() as server:
                if reuse:server.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
                if share:server.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEPORT,1)
                server.bind(('127.0.0.1',0));server.listen(2);port=server.getsockname()[1]
                actor=self.stopped_actor(port);proof={};ops=M.NativePortOps(self.CI.observe_actor)
                with patch.object(ops,'listener',side_effect=AssertionError('active socket must prevent any probe')):
                    with self.assertRaisesRegex(RuntimeError,'ACTIVE_OR_UNKNOWN'):
                        M.reclaimed(actor,self.CI.observe_actor,time.monotonic()+2,proof,ops=ops)
                self.assertFalse(proof['confirmed']);self.assertTrue(any(row['inode']==os.fstat(server.fileno()).st_ino and row['state']==10 for row in proof['samples'][0]['before']))
                self.proofs.append({'case':'live-listener','reuseAddress':reuse,'reusePort':share,'savedActor':actor,'proof':proof})
                with socket.create_connection(('127.0.0.1',port),timeout=1) as client:
                    accepted,_=server.accept()
                    with accepted:accepted.sendall(b'owned fixture survives');self.assertEqual(client.recv(64),b'owned fixture survives')

    def test_actual_time_wait_bare_bind_fails_but_kernel_proven_service_reclamation_passes(self):
        code='''import socket
s=socket.socket();s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1);s.bind(("127.0.0.1",0));s.listen(1)
print(s.getsockname()[1],flush=True)
c,_=s.accept();c.sendall(b"x");c.shutdown(socket.SHUT_WR);c.close();s.close()
'''
        child=subprocess.Popen([sys.executable,'-c',code],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            port=int(child.stdout.readline());actor=self.saved(child,port)
            with socket.create_connection(('127.0.0.1',port),timeout=2) as client:
                self.assertEqual(client.recv(1),b'x');self.assertEqual(client.recv(1),b'');child.wait(timeout=2)
            self.assertEqual(child.returncode,0)
            ops=M.NativePortOps(self.CI.observe_actor);until=time.monotonic()+2
            while not any(row['state']==6 for row in ops.snapshot(port)) and time.monotonic()<until:time.sleep(.01)
            with socket.socket() as bare:
                with self.assertRaises(OSError) as failed:bare.bind(('127.0.0.1',port))
                self.assertEqual(failed.exception.errno,errno.EADDRINUSE)
            proof=M.reclaimed(actor,self.CI.observe_actor,time.monotonic()+2)
            self.assertTrue(proof['confirmed']);self.assertEqual(proof['classification'],'TIME_WAIT_ONLY')
            self.assertTrue(all(row['inode']==0 and row['state']==6 for row in proof['samples'][0]['before']))
            self.assertIn(proof['samples'][0]['actorBefore']['status'],M.STOPPED)
            self.assertFalse(proof['samples'][0]['probe']['reusePort'])
            self.proofs.append({'case':'time-wait','plainBindErrno':failed.exception.errno,'savedActor':actor,'proof':proof})
        finally:
            if child.poll() is None:child.kill();child.wait(timeout=2)
            child.stdout.close();child.stderr.close()

    def test_actual_absent_port_uses_stopped_identity_and_rejects_unknown_identity(self):
        with socket.socket() as reserve:reserve.bind(('127.0.0.1',0));port=reserve.getsockname()[1]
        actor=self.stopped_actor(port)
        passed=M.reclaimed(actor,self.CI.observe_actor,time.monotonic()+2)
        self.assertEqual(passed['classification'],'ABSENT');self.proofs.append({'case':'absent','savedActor':actor,'proof':passed})
        proof={}
        with self.assertRaises(PermissionError):
            M.reclaimed(actor,Mock(side_effect=PermissionError('saved PID/start unobservable')),time.monotonic()+2,proof)
        self.assertFalse(proof['confirmed']);self.assertNotIn('probe',proof['samples'][0])
        self.proofs.append({'case':'unknown-actor','savedActor':actor,'proof':proof})

    def test_actual_bound_only_reuse_socket_is_unknown_occupancy_not_absence(self):
        with socket.socket() as reservation:
            reservation.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            reservation.bind(('127.0.0.1',0));port=reservation.getsockname()[1]
            actor=self.stopped_actor(port);proof={}
            with self.assertRaises((OSError,RuntimeError)):
                M.reclaimed(actor,self.CI.observe_actor,time.monotonic()+2,proof)
            self.assertFalse(proof['confirmed'])
            self.proofs.append({'case':'bound-only','savedActor':actor,'proof':proof})
            reservation.listen(1)  # Failed proof did not remove/replace the foreign reservation.


if __name__=='__main__':unittest.main(verbosity=2)
