"""Linux loopback reclamation: stopped actor + kernel rows + exclusive listener.

SO_REUSEADDR alone is never evidence. A socket is held listening without
SO_REUSEPORT while /proc independently proves it is the only target listener.
Only inode-zero kernel TIME_WAIT rows may remain; unknown/active rows fail.
"""
from contextlib import contextmanager
import hashlib
import ipaddress
import os
from pathlib import Path
import re
import socket
import sys
import time

LIMIT=4*1024*1024
MAX_SECONDS=5.0
STOPPED={'missing','different','same-stopped'}


def need(value,code):
    if not value:raise RuntimeError(code)


def network_namespace(pid):
    need(type(pid) is int and pid>0,'M6_PORT_NAMESPACE_PID_INVALID')
    value=(Path('/proc')/str(pid)/'ns/net').stat()
    return {'device':value.st_dev,'inode':value.st_ino}


def bounded_text(path):
    with Path(path).open('rb') as stream:raw=stream.read(LIMIT+1)
    need(len(raw)<=LIMIT,'M6_PORT_TABLE_TOO_LARGE')
    return raw.decode('ascii','strict')


def endpoint(value,family):
    address,port=value.split(':')
    need(re.fullmatch('[0-9A-Fa-f]{8}' if family==4 else '[0-9A-Fa-f]{32}',address)
         and re.fullmatch('[0-9A-Fa-f]{4}',port),'M6_PORT_TABLE_ENDPOINT_INVALID')
    packed=b''.join(bytes.fromhex(address[index:index+8])[::-1] for index in range(0,len(address),8))
    return str(ipaddress.ip_address(packed)),int(port,16)


def rows(text,family,port):
    """Compare only the target IPv4 loopback bind domain, excluding timer ticks."""
    lines=text.splitlines()
    need(lines and all(key in lines[0].split() for key in ('sl','local_address','st','inode')),'M6_PORT_TABLE_HEADER_INVALID')
    result=[]
    for line in lines[1:]:
        if not line.strip():continue
        fields=line.split();need(len(fields)>=10,'M6_PORT_TABLE_ROW_INVALID')
        local,local_port=endpoint(fields[1],family)
        if local_port!=port:continue
        address=ipaddress.ip_address(local)
        relevant=(local in ('0.0.0.0','127.0.0.1','::') or isinstance(address,ipaddress.IPv6Address)
                  and address.ipv4_mapped is not None and str(address.ipv4_mapped) in ('0.0.0.0','127.0.0.1'))
        if not relevant:continue
        remote,remote_port=endpoint(fields[2],family)
        need(re.fullmatch('[0-9A-Fa-f]{2}',fields[3]) and re.fullmatch('[0-9A-Fa-f]{2}:[0-9A-Fa-f]+',fields[5])
             and fields[7].isdigit() and fields[9].isdigit(),'M6_PORT_TABLE_STATE_INVALID')
        result.append({'family':family,'localAddress':local,'port':local_port,'state':int(fields[3],16),
            'remoteAddressSha256':hashlib.sha256(remote.encode()).hexdigest(),'remotePort':remote_port,
            'uid':int(fields[7]),'inode':int(fields[9]),'timerActive':int(fields[5].split(':')[0],16)})
    return sorted(result,key=lambda row:(row['family'],row['localAddress'],row['remoteAddressSha256'],row['remotePort'],row['state'],row['inode']))


def time_wait_only(observed):
    for row in observed:
        need(row['state']==6 and row['inode']==0 and row['timerActive']==3,'M6_PORT_ACTIVE_OR_UNKNOWN_SOCKET')


def signature(observed):
    return {tuple(sorted(row.items())) for row in observed}


class NativePortOps:
    def __init__(self,observe_actor):
        need(sys.platform=='linux','M6_NATIVE_LINUX_PORT_PROOF_REQUIRED')
        self.observe_actor=observe_actor
    def namespace(self):return network_namespace(os.getpid())
    def snapshot(self,port):
        return rows(bounded_text('/proc/self/net/tcp'),4,port)+rows(bounded_text('/proc/self/net/tcp6'),6,port)
    @contextmanager
    def listener(self,port,reuse_address):
        with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as probe:
            if reuse_address:probe.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            # Do not use REUSEPORT: a second live listener must never pass.
            need(probe.getsockopt(socket.SOL_SOCKET,socket.SO_REUSEPORT)==0
                 and bool(probe.getsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR))==reuse_address,'M6_PROBE_SOCKET_MODE_CHANGED')
            probe.bind(('127.0.0.1',port));probe.listen(1)
            inode=os.fstat(probe.fileno()).st_ino
            need(inode>0 and os.readlink('/proc/self/fd/'+str(probe.fileno()))=='socket:['+str(inode)+']','M6_PROBE_SOCKET_IDENTITY_UNKNOWN')
            yield {'inode':inode,'uid':os.geteuid(),'localAddress':'127.0.0.1','port':port,
                'reuseAddress':reuse_address,'reusePort':False,'listening':True}


def reclaimed(actor,observe_actor,deadline,record=None,*,ops=None,clock=time.monotonic,pause=time.sleep):
    """Fail closed, bounded by both the stage deadline and five seconds total."""
    proof=record if record is not None else {}
    proof.update(status='FAIL_LINUX_PORT_RECLAMATION',confirmed=False,pid=actor.get('pid'),start=actor.get('start'),
        port=actor.get('port'),samples=[],scope='Saved actor stopped; same namespace target TCP rows and one exclusive probe listener')
    try:
        need(type(actor.get('port')) is int and 1024<=actor['port']<=65535 and isinstance(actor.get('networkNamespace'),dict)
             and set(actor['networkNamespace'])=={'device','inode'},'M6_PORT_SAVED_NAMESPACE_REQUIRED')
        wanted=actor['networkNamespace'];port=actor['port'];ops=ops or NativePortOps(observe_actor)
        end=min(deadline,clock()+MAX_SECONDS);proof['deadline']=end
        for attempt in range(128):
            need(clock()<end,'M6_PORT_RECLAMATION_DEADLINE')
            sample={'attempt':attempt+1};proof['samples'].append(sample)
            need(ops.namespace()==wanted,'M6_PORT_NETWORK_NAMESPACE_CHANGED')
            sample['actorBefore']=ops.observe_actor(actor)
            need(sample['actorBefore']['status'] in STOPPED,'M6_PORT_OWNER_STILL_RUNNING')
            before=ops.snapshot(port);sample['before']=before;time_wait_only(before)
            # Absence uses a plain exclusive bind, so an invisible bound-only
            # foreign socket cannot be treated as a reclaimed empty port.
            with ops.listener(port,reuse_address=bool(before)) as probe:
                sample['probe']=probe
                during=ops.snapshot(port);sample['during']=during
                own=[row for row in during if row['inode']==probe['inode']]
                need(len(own)==1 and own[0]['state']==10 and own[0]['uid']==probe['uid'] and own[0]['family']==4
                     and own[0]['localAddress']=='127.0.0.1' and own[0]['port']==port,'M6_PORT_PROBE_LISTENER_UNOBSERVED')
                remainder=[row for row in during if row['inode']!=probe['inode']];time_wait_only(remainder)
            after=ops.snapshot(port);sample['after']=after;time_wait_only(after)
            sample['actorAfter']=ops.observe_actor(actor)
            need(sample['actorAfter']['status'] in STOPPED and ops.namespace()==wanted,'M6_PORT_IDENTITY_CHANGED_DURING_PROBE')
            need(clock()<end,'M6_PORT_RECLAMATION_DEADLINE')
            first,middle,last=signature(before),signature(remainder),signature(after)
            if first==middle==last:
                proof.update(status='PASS_LINUX_PORT_RECLAMATION',confirmed=True,classification='TIME_WAIT_ONLY' if before else 'ABSENT',
                    activeSocketCount=0,networkNamespace=wanted,probeClosed=True)
                return proof
            # Kernel-owned TIME_WAIT expiry may remove rows while observing.
            # Re-read only inside the original deadline; no policy mutation is retried.
            need(last<=middle<=first,'M6_PORT_TARGET_STATE_CHANGED')
            sample['retryReason']='TIME_WAIT_EXPIRED_DURING_OBSERVATION'
            pause(min(.02,max(0,end-clock())))
        raise RuntimeError('M6_PORT_OBSERVATION_LIMIT')
    except Exception as error:
        proof['error']={'type':type(error).__name__,'reason':str(error)}
        raise
