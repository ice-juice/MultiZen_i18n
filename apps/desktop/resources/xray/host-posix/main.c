#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#else
#include <libproc.h>
#include <sys/event.h>
#include <sys/proc_info.h>
#endif

/* Protocol 2: lifecycle and transparent byte transport only. No VLESS parser. */
enum { MAX_CONFIG=65536, MAX_CONNECTIONS=128, BUFFER_SIZE=65536, MAX_FDS=4096 };
typedef struct { pid_t pid; unsigned long long start; uid_t uid; } Identity;
typedef struct { unsigned char bytes[BUFFER_SIZE]; size_t offset, size; } Buffer;
typedef struct {
  int client, upstream; bool connecting, verified, client_eof, upstream_eof;
  bool client_shutdown, upstream_shutdown; long long connect_deadline;
  Buffer upload, download;
} Connection;
typedef struct {
  const char *core_path, *generation, *mode;
  Identity parent, host, core, guardian;
  int requested_port, actual_port, listener, config_fd, gate_fd, exec_fd, guardian_control, connection_limit;
  int directory_fd; char directory[PATH_MAX], uds[100]; struct stat directory_stat;
  struct stat uds_stat, lock_stat; bool uds_known,lock_known;
  bool core_reaped, core_exec_failed, guardian_reaped, prepared, ready; int core_status;
  long long spawned_at; Connection *connections;
} Host;
static volatile sig_atomic_t stopping;
static volatile sig_atomic_t child_event;
static void stop_signal(int value) { (void)value; stopping=1; }
static void child_signal(int value) { (void)value; child_event=1; }
static long long millis(void) {
  struct timespec value; if(clock_gettime(CLOCK_MONOTONIC,&value)) return 0;
  return (long long)value.tv_sec*1000 + value.tv_nsec/1000000;
}
static void pause_ms(int delay) {
  struct timespec value={delay/1000,(delay%1000)*1000000L};
  while(nanosleep(&value,&value)<0 && errno==EINTR) {}
}
static bool numeric(const char *value, unsigned long long *result) {
  if(!value || !*value) return false;
  for(const char *p=value;*p;p++) if(*p<'0'||*p>'9') return false;
  errno=0; char *end=NULL; *result=strtoull(value,&end,10);
  return errno==0 && end && !*end;
}
static bool generation_valid(const char *value) {
  if(!value || strlen(value)!=36) return false;
  for(int i=0;i<36;i++) {
    if(i==8||i==13||i==18||i==23) { if(value[i]!='-') return false; }
    else if(!((value[i]>='0'&&value[i]<='9')||(value[i]>='a'&&value[i]<='f'))) return false;
  }
  return true;
}
static int descriptor_flags(int fd, bool nonblocking) {
  if(fcntl(fd,F_SETFD,FD_CLOEXEC)<0) return -1;
  if(nonblocking) { int flags=fcntl(fd,F_GETFL); if(flags<0||fcntl(fd,F_SETFL,flags|O_NONBLOCK)<0) return -1; }
  return 0;
}
static int private_pipe(int p[2]) {
  if(pipe(p)<0) return -1;
  if(descriptor_flags(p[0],false)||descriptor_flags(p[1],false)) { close(p[0]);close(p[1]);p[0]=p[1]=-1;return -1; }
  return 0;
}
static void close_fd(int *fd) { if(*fd>=0) {close(*fd);*fd=-1;} }

/* Zero means unobservable; it is never substituted for a saved start identity. */
static Identity observe(pid_t pid, char *state) {
  Identity result={pid,0,0}; if(state) *state='?';
#ifdef __linux__
  char path[64], bytes[4096]; snprintf(path,sizeof path,"/proc/%ld/stat",(long)pid);
  int fd=open(path,O_RDONLY|O_CLOEXEC); if(fd<0) return result;
  ssize_t size=read(fd,bytes,sizeof bytes-1); close(fd); if(size<=0) return result;
  bytes[size]=0; char *p=strrchr(bytes,')'); if(!p||p[1]!=' ') return result; p+=2;
  if(state) *state=*p;
  char *save=NULL,*field=strtok_r(p," ",&save);
  for(int number=3;field;number++,field=strtok_r(NULL," ",&save)) if(number==22) {
    if(!numeric(field,&result.start)) result.start=0;
    break;
  }
  snprintf(path,sizeof path,"/proc/%ld",(long)pid); struct stat status;
  if(stat(path,&status)<0) result.start=0; else result.uid=status.st_uid;
#else
  struct proc_bsdinfo info;
  if(proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,sizeof info)!=(int)sizeof info) return result;
  result.start=info.pbi_start_tvsec*1000000ULL+info.pbi_start_tvusec;
  result.uid=info.pbi_uid; if(state) *state=info.pbi_status==5?'Z':'R';
#endif
  return result;
}
static bool identity_running(Identity expected) {
  if(expected.pid<=1||!expected.start) return false;
  char state=0; Identity actual=observe(expected.pid,&state);
  return actual.start==expected.start && actual.uid==expected.uid && state!='Z' && state!='X';
}
static bool identity_stopped(Identity expected) {
  if(expected.pid==0) return true;
  if(expected.pid<=1||!expected.start) return false;
  char state=0; Identity actual=observe(expected.pid,&state);
  if(actual.start) return actual.start!=expected.start || actual.uid!=expected.uid || state=='Z'||state=='X';
  return kill(expected.pid,0)<0 && errno==ESRCH;
}
static void kill_owned(Identity expected, bool group) {
  Identity actual=observe(expected.pid,NULL);
  if(expected.pid>1 && expected.start && actual.start==expected.start && actual.uid==expected.uid) {
    if(group && getpgid(expected.pid)==expected.pid) (void)kill(-expected.pid,SIGKILL);
    (void)kill(expected.pid,SIGKILL);
  }
}
static int close_unneeded(const int *keep,size_t count) {
  DIR *directory=opendir(
#ifdef __linux__
    "/proc/self/fd"
#else
    "/dev/fd"
#endif
  );
  if(!directory) return -1;
  int descriptors[MAX_FDS];size_t used=0;struct dirent *entry;
  while((entry=readdir(directory))) {
    unsigned long long number;
    if(!numeric(entry->d_name,&number)||number>INT_MAX||(int)number==dirfd(directory)) continue;
    bool retain=false;for(size_t i=0;i<count;i++) if(keep[i]==(int)number) retain=true;
    if(!retain) { if(used==MAX_FDS) {closedir(directory);return -1;} descriptors[used++]=(int)number; }
  }
  closedir(directory);for(size_t i=0;i<used;i++) close(descriptors[i]);return 0;
}
static const char *platform_key(void) {
#if defined(__APPLE__) && (defined(__aarch64__) || defined(__arm64__))
  return "darwin-arm64";
#elif defined(__APPLE__) && defined(__x86_64__)
  return "darwin-x64";
#elif defined(__linux__) && defined(__aarch64__)
  return "linux-arm64";
#elif defined(__linux__) && defined(__x86_64__)
  return "linux-x64";
#else
  return "unsupported";
#endif
}
static void identity_json(Identity value) {
  if(!value.pid) printf("null");
  else printf("{\"pid\":%ld,\"start\":\"%llu\"}",(long)value.pid,value.start);
}
static void message(Host *h,const char *type) {
  printf("{\"protocolVersion\":2,\"type\":\"%s\",\"mode\":\"%s\",\"generation\":\"%s\",\"host\":",type,h->mode,h->generation);
  identity_json(h->host);printf(",\"core\":");identity_json(h->core);printf(",\"guardian\":");identity_json(h->guardian);
  if(!strcmp(type,"prepared")) printf(",\"udsPath\":\"%s\"",h->uds);
  else if(!strcmp(type,"ready")) printf(",\"pid\":%ld,\"entryProtocol\":\"http\",\"listenHost\":\"127.0.0.1\",\"port\":%d,\"listenerOwnerPid\":%ld",(long)h->core.pid,h->actual_port,(long)h->host.pid);
  else printf(",\"valid\":true,\"pid\":%ld",(long)h->core.pid);
  printf("}\n");fflush(stdout);
}
static void terminated(Host *h,const char *reason,int code,bool cleaned,bool retryable) {
  printf("{\"protocolVersion\":2,\"type\":\"terminated\",\"mode\":\"%s\",\"generation\":\"%s\",\"reason\":\"%s\",\"exitCode\":%d,\"retryable\":%s,\"cleanupConfirmed\":%s}\n",h->mode,h->generation,reason,code,retryable?"true":"false",cleaned?"true":"false");fflush(stdout);
}
static bool directory_same(Host *h) {
  struct stat path,opened;
  return h->directory_fd>=0 && fstat(h->directory_fd,&opened)==0 && lstat(h->directory,&path)==0
    && S_ISDIR(path.st_mode) && path.st_dev==h->directory_stat.st_dev && path.st_ino==h->directory_stat.st_ino
    && opened.st_dev==path.st_dev && opened.st_ino==path.st_ino && path.st_uid==geteuid() && (path.st_mode&0777)==0700;
}
static bool same_node(const struct stat *a,const struct stat *b) {
  return a->st_dev==b->st_dev&&a->st_ino==b->st_ino&&a->st_uid==b->st_uid&&a->st_mode==b->st_mode&&a->st_nlink==b->st_nlink;
}
static bool remove_directory(Host *h) {
  if(!h->directory[0]) return true;
  struct stat current;
  if(lstat(h->directory,&current)<0 && errno==ENOENT) return true;
  if(!directory_same(h)) return false;
  const char *names[]={"core.sock","core.sock.lock"};
  for(size_t i=0;i<2;i++) {
    struct stat item;
    if(fstatat(h->directory_fd,names[i],&item,AT_SYMLINK_NOFOLLOW)<0) {if(errno==ENOENT)continue;return false;}
    if(item.st_uid!=geteuid() || item.st_nlink!=1 || (i==0?!S_ISSOCK(item.st_mode):!S_ISREG(item.st_mode))) return false;
    if(i==0?(!h->uds_known||!same_node(&item,&h->uds_stat)):(!h->lock_known||!same_node(&item,&h->lock_stat)))return false;
    if(unlinkat(h->directory_fd,names[i],0)<0 && errno!=ENOENT) return false;
  }
  return rmdir(h->directory)==0 || errno==ENOENT;
}
static bool prepare_directory(Host *h) {
  char candidate[]="/tmp/mzx-XXXXXX";if(!mkdtemp(candidate))return false;
  if(!realpath(candidate,h->directory)) {rmdir(candidate);return false;}
  if(chmod(h->directory,0700)<0 || lstat(h->directory,&h->directory_stat)<0) return false;
  h->directory_fd=open(h->directory,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);
  size_t length=strlen(h->directory);
  if(h->directory_fd<0 || length+sizeof "/core.sock">sizeof h->uds || strchr(h->directory,',')) return false;
  memcpy(h->uds,h->directory,length);memcpy(h->uds+length,"/core.sock",sizeof "/core.sock");
  return directory_same(h);
}
static void reap_core(Host *h) {
  if(h->exec_fd>=0) {
    unsigned char value;ssize_t count=read(h->exec_fd,&value,1);
    if(count==1&&value=='E')h->core_exec_failed=true;
    if(count==0||count==1)close_fd(&h->exec_fd);
  }
  if(h->core.pid>1 && !h->core_reaped) {
    pid_t result=waitpid(h->core.pid,&h->core_status,WNOHANG);
    if(result==h->core.pid) h->core_reaped=true;
  }
}
static bool guard_alive(Host *h) {
  if(!h->guardian.pid) return true;
  if(h->guardian_reaped) return false;
  int status;pid_t result=waitpid(h->guardian.pid,&status,WNOHANG);
  if(result==h->guardian.pid) h->guardian_reaped=true;
  return !h->guardian_reaped && identity_running(h->guardian);
}
static bool parent_alive(Host *h) {return !stopping && getppid()==h->parent.pid && identity_running(h->parent);}
static bool stdin_open(void) {
  unsigned char byte;ssize_t size=read(STDIN_FILENO,&byte,1);
  if(size==0) return false;
  if(size>0) {stopping=2;return false;}
  return errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR;
}
static int owned_listener(Host *h) {
  int fd=socket(AF_INET,SOCK_STREAM,0);if(fd<0)return -1;
  int one=1,zero=0,observed=1;socklen_t length=sizeof observed;
  if(descriptor_flags(fd,true) || setsockopt(fd,SOL_SOCKET,SO_REUSEADDR,&one,sizeof one)<0
    || setsockopt(fd,SOL_SOCKET,SO_REUSEPORT,&zero,sizeof zero)<0
    || getsockopt(fd,SOL_SOCKET,SO_REUSEPORT,&observed,&length)<0 || observed!=0) {close(fd);errno=EINVAL;return -1;}
  struct sockaddr_in address={0};address.sin_family=AF_INET;address.sin_addr.s_addr=htonl(INADDR_LOOPBACK);address.sin_port=htons((uint16_t)h->requested_port);
  if(bind(fd,(struct sockaddr*)&address,sizeof address)<0 || listen(fd,128)<0) {int saved=errno;close(fd);errno=saved;return -1;}
  length=sizeof address;
  if(getsockname(fd,(struct sockaddr*)&address,&length)<0 || address.sin_addr.s_addr!=htonl(INADDR_LOOPBACK)) {close(fd);return -1;}
  h->actual_port=ntohs(address.sin_port);return fd;
}
static bool verified_peer(Host *h,int fd) {
  if(h->core_reaped || !identity_running(h->core)) return false;
  bool matched=false;
#ifdef __linux__
  struct ucred peer;socklen_t length=sizeof peer;
  matched=getsockopt(fd,SOL_SOCKET,SO_PEERCRED,&peer,&length)==0 && length==sizeof peer && peer.pid==h->core.pid && peer.uid==geteuid();
#else
  pid_t pid=0;uid_t uid;gid_t gid;socklen_t length=sizeof pid;
  matched=getsockopt(fd,SOL_LOCAL,LOCAL_PEERPID,&pid,&length)==0 && length==sizeof pid
    && getpeereid(fd,&uid,&gid)==0 && pid==h->core.pid && uid==geteuid();
#endif
  struct stat socket_node,lock_node;
  if(!matched||!directory_same(h)||fstatat(h->directory_fd,"core.sock",&socket_node,AT_SYMLINK_NOFOLLOW)<0
     ||!S_ISSOCK(socket_node.st_mode)||socket_node.st_uid!=geteuid()||(socket_node.st_mode&0777)!=0600)return false;
  if(h->uds_known&&!same_node(&socket_node,&h->uds_stat))return false;
  h->uds_stat=socket_node;h->uds_known=true;
  if(fstatat(h->directory_fd,"core.sock.lock",&lock_node,AT_SYMLINK_NOFOLLOW)==0) {
    if(!S_ISREG(lock_node.st_mode)||lock_node.st_uid!=geteuid()||lock_node.st_nlink!=1||(lock_node.st_mode&0022))return false;
    if(h->lock_known&&!same_node(&lock_node,&h->lock_stat))return false;
    h->lock_stat=lock_node;h->lock_known=true;
  } else if(errno!=ENOENT)return false;
  return true;
}
static int uds_connect(Host *h,bool *connecting) {
  struct stat value;
  if(!directory_same(h) || lstat(h->uds,&value)<0 || !S_ISSOCK(value.st_mode) || value.st_uid!=geteuid() || (value.st_mode&0777)!=0600) {errno=ENOENT;return -1;}
  int fd=socket(AF_UNIX,SOCK_STREAM,0);if(fd<0)return -1;
  if(descriptor_flags(fd,true)<0) {close(fd);return -1;}
#ifdef __APPLE__
  /* Darwin checks the peer's receive space against this send low-water mark.
     Its default can exceed a small peer buffer and suppress POLLOUT forever. */
  int low_water=1,observed=0;socklen_t option_size=sizeof observed;
  if(setsockopt(fd,SOL_SOCKET,SO_SNDLOWAT,&low_water,sizeof low_water)<0
    ||getsockopt(fd,SOL_SOCKET,SO_SNDLOWAT,&observed,&option_size)<0
    ||option_size!=sizeof observed||observed!=low_water) {
    close(fd);errno=EINVAL;return -1;
  }
#endif
  struct sockaddr_un address={0};address.sun_family=AF_UNIX;memcpy(address.sun_path,h->uds,strlen(h->uds)+1);
  int result=connect(fd,(struct sockaddr*)&address,sizeof address);
  if(result<0 && errno!=EINPROGRESS && errno!=EAGAIN) {int saved=errno;close(fd);errno=saved;return -1;}
  *connecting=result<0;return fd;
}
static bool connect_done(int fd) {int value=0;socklen_t size=sizeof value;return getsockopt(fd,SOL_SOCKET,SO_ERROR,&value,&size)==0 && value==0;}
static void connection_close(Connection *c) {close_fd(&c->client);close_fd(&c->upstream);memset(&c->upload,0,sizeof c->upload);memset(&c->download,0,sizeof c->download);}
static void close_entry(Host *h) {
  close_fd(&h->listener);
  if(h->connections) for(int i=0;i<h->connection_limit;i++)connection_close(&h->connections[i]);
}

static bool cleanup(Host *h) {
  long long deadline=millis()+5000;close_entry(h);close_fd(&h->config_fd);close_fd(&h->gate_fd);
  if(h->core.pid>1&&!h->core_reaped) {
    Identity actual=observe(h->core.pid,NULL);
    if(actual.start==h->core.start&&actual.uid==h->core.uid) {
      if(getpgid(h->core.pid)==h->core.pid)(void)kill(-h->core.pid,SIGTERM);
      else (void)kill(h->core.pid,SIGTERM);
    }
    long long cooperative=millis()+2000;
    while(!h->core_reaped&&millis()<cooperative){reap_core(h);if(!h->core_reaped)pause_ms(10);}
    if(!h->core_reaped)kill_owned(h->core,true);
  }
  while(h->core.pid>1&&!h->core_reaped&&millis()<deadline) {reap_core(h);if(!h->core_reaped)pause_ms(10);}
  /* EOF is the guardian's stop event, including when the guardian already died. */
  close_fd(&h->guardian_control);
  while(h->guardian.pid>1&&!h->guardian_reaped&&millis()<deadline) { (void)guard_alive(h);if(!h->guardian_reaped)pause_ms(10); }
  if(h->guardian.pid>1&&!h->guardian_reaped)kill_owned(h->guardian,false);
  if(h->guardian.pid>1&&!h->guardian_reaped) {int status;if(waitpid(h->guardian.pid,&status,WNOHANG)==h->guardian.pid)h->guardian_reaped=true;}
  bool cleaned=(!h->core.pid||h->core_reaped) && (!h->guardian.pid||h->guardian_reaped)
    && identity_stopped(h->core) && identity_stopped(h->guardian);
  if(cleaned)cleaned=remove_directory(h);
  close_fd(&h->exec_fd);close_fd(&h->directory_fd);free(h->connections);h->connections=NULL;return cleaned;
}

#ifdef __APPLE__
static int guardian_main(Host *h,int control,int armed) {
  int keep[]={h->directory_fd,control,armed};if(close_unneeded(keep,3)<0)return 4;
  signal(SIGTERM,SIG_DFL);signal(SIGINT,SIG_DFL);signal(SIGHUP,SIG_DFL);
  int queue=kqueue();if(queue<0)return 4;
  struct kevent changes[3];
  EV_SET(&changes[0],(uintptr_t)h->parent.pid,EVFILT_PROC,EV_ADD|EV_ENABLE|EV_ONESHOT,NOTE_EXIT,0,NULL);
  EV_SET(&changes[1],(uintptr_t)h->host.pid,EVFILT_PROC,EV_ADD|EV_ENABLE|EV_ONESHOT,NOTE_EXIT,0,NULL);
  EV_SET(&changes[2],(uintptr_t)control,EVFILT_READ,EV_ADD|EV_ENABLE,0,0,NULL);
  bool active=getppid()==h->host.pid && identity_running(h->parent)
    && kevent(queue,changes,3,NULL,0,NULL)==0 && write(armed,"A",1)==1;
  close(armed);
  if(active) {
    struct kevent event;struct timespec wait={0,100000000};
    while(identity_running(h->core)) {
      bool pending=false;int peer=uds_connect(h,&pending);
      if(peer>=0){if(!pending||connect_done(peer))(void)verified_peer(h,peer);close(peer);}
      int count=kevent(queue,NULL,0,&event,1,&wait);
      if(count>0 || !identity_running(h->host) || !identity_running(h->parent)) break;
      if(count<0 && errno!=EINTR) break;
    }
  }
  bool pending=false;int peer=uds_connect(h,&pending);
  if(peer>=0){if(!pending||connect_done(peer))(void)verified_peer(h,peer);close(peer);}
  kill_owned(h->core,true);
  long long deadline=millis()+4500;
  while(!identity_stopped(h->core)&&millis()<deadline)pause_ms(10);
  bool stopped=identity_stopped(h->core);
  bool removed=stopped&&remove_directory(h);
  close(control);close(queue);close(h->directory_fd);return removed?0:11;
}
#endif
static bool actors_prepare(Host *h) {
  int config[2]={-1,-1},gate[2]={-1,-1},armed[2]={-1,-1};
  if(private_pipe(config)||private_pipe(gate)||private_pipe(armed)) {
    close_fd(&config[0]);close_fd(&config[1]);close_fd(&gate[0]);close_fd(&gate[1]);close_fd(&armed[0]);close_fd(&armed[1]);return false;
  }
  pid_t expected_host=getpid();pid_t core=fork();
  if(core<0) {close(config[0]);close(config[1]);close(gate[0]);close(gate[1]);close(armed[0]);close(armed[1]);return false;}
  if(core==0) {
    signal(SIGTERM,SIG_DFL);signal(SIGINT,SIG_DFL);signal(SIGHUP,SIG_DFL);signal(SIGCHLD,SIG_DFL);signal(SIGPIPE,SIG_DFL);
#ifdef __linux__
    if(prctl(PR_SET_PDEATHSIG,SIGKILL)<0 || prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)<0)_exit(4);
#endif
    if(getppid()!=expected_host||setsid()<0)_exit(3);
    int keep[]={config[0],gate[0],armed[1]};if(close_unneeded(keep,3)<0)_exit(4);
    if(write(armed[1],"A",1)!=1)_exit(4);
    unsigned char permission=0;
    if(read(gate[0],&permission,1)!=1||permission!='G'||getppid()!=expected_host)_exit(3);
    close(gate[0]);
    if(dup2(config[0],STDIN_FILENO)<0)_exit(6);
    if(config[0]!=STDIN_FILENO)close(config[0]);
    int null=open("/dev/null",O_WRONLY|O_CLOEXEC);if(null<0)_exit(6);
    if(dup2(null,STDOUT_FILENO)<0||dup2(null,STDERR_FILENO)<0
      ||fcntl(STDOUT_FILENO,F_SETFD,0)<0||fcntl(STDERR_FILENO,F_SETFD,0)<0)_exit(6);
    if(null>STDERR_FILENO)close(null);
    char *serve_args[]={(char*)h->core_path,"run","-format=json","-c","stdin:",NULL};
    char *check_args[]={(char*)h->core_path,"run","-test","-format=json","-c","stdin:",NULL};
    char *environment[]={NULL};execve(h->core_path,!strcmp(h->mode,"check")?check_args:serve_args,environment);
    ssize_t notified;
    do {notified=write(armed[1],"E",1);} while(notified<0&&errno==EINTR);
    if(notified!=1)_exit(4);
    _exit(6);
  }
  h->core=observe(core,NULL);close(config[0]);close(gate[0]);close(armed[1]);
  h->config_fd=config[1];h->gate_fd=gate[1];
  if(!h->core.start) { /* unreaped direct child: PID cannot be reused */ kill(core,SIGKILL);waitpid(core,NULL,0);h->core.pid=0;close(armed[0]);return false; }
  if(descriptor_flags(armed[0],true)<0){close(armed[0]);return false;}bool ready=false;
  while(parent_alive(h)&&millis()<h->spawned_at+3000) {
    unsigned char value;ssize_t count=read(armed[0],&value,1);
    if(count==1) {ready=value=='A';break;}if(count==0)break;
    if(errno!=EAGAIN&&errno!=EINTR)break;
    struct pollfd p={armed[0],POLLIN,0};(void)poll(&p,1,25);
  }
  if(!ready){close(armed[0]);return false;}h->exec_fd=armed[0];
#ifdef __APPLE__
  int control[2]={-1,-1},guard_armed[2]={-1,-1};
  if(private_pipe(control)||private_pipe(guard_armed)) {
    close_fd(&control[0]);close_fd(&control[1]);close_fd(&guard_armed[0]);close_fd(&guard_armed[1]);return false;
  }
  pid_t guardian=fork();
  if(guardian==0) _exit(guardian_main(h,control[0],guard_armed[1]));
  close(control[0]);close(guard_armed[1]);
  if(guardian<0){close(control[1]);close(guard_armed[0]);return false;}
  h->guardian=observe(guardian,NULL);h->guardian_control=control[1];
  if(!h->guardian.start){kill(guardian,SIGKILL);waitpid(guardian,NULL,0);h->guardian.pid=0;close(guard_armed[0]);return false;}
  if(descriptor_flags(guard_armed[0],true)<0){close(guard_armed[0]);return false;}ready=false;
  while(parent_alive(h)&&guard_alive(h)&&millis()<h->spawned_at+3000) {
    unsigned char value;ssize_t count=read(guard_armed[0],&value,1);
    if(count==1){ready=value=='A';break;}if(count==0)break;
    if(errno!=EAGAIN&&errno!=EINTR)break;
    struct pollfd p={guard_armed[0],POLLIN,0};(void)poll(&p,1,25);
  }
  close(guard_armed[0]);if(!ready)return false;
#endif
  return descriptor_flags(h->config_fd,true)==0;
}
static bool utf8_valid(const unsigned char *bytes,size_t size) {
  size_t i=0;
  while(i<size) {
    unsigned char c=bytes[i++];if(c<0x80){if(c==0||c=='\r'||c=='\n')return false;continue;}
    unsigned value;int extra;
    if(c>=0xc2&&c<=0xdf){value=c&31;extra=1;}
    else if(c>=0xe0&&c<=0xef){value=c&15;extra=2;}
    else if(c>=0xf0&&c<=0xf4){value=c&7;extra=3;}
    else return false;
    int length=extra;if(i+(size_t)extra>size)return false;
    while(extra--){c=bytes[i++];if((c&0xc0)!=0x80)return false;value=(value<<6)|(c&63);}
    if((length==2&&value<0x800)||(length==3&&value<0x10000)||value>0x10ffff||(value>=0xd800&&value<=0xdfff))return false;
  }
  return true;
}
static int read_config(Host *h,unsigned char *bytes,size_t *length) {
  *length=0;
  while(parent_alive(h)&&guard_alive(h)&&millis()<h->spawned_at+5000) {
    reap_core(h);if(h->core_reaped)return 10;
    unsigned char next;ssize_t count=read(STDIN_FILENO,&next,1);
    if(count==1) {
      if(next=='\n')return *length&&utf8_valid(bytes,*length)?0:8;
      if(*length==MAX_CONFIG)return 8;
      bytes[(*length)++]=next;
      continue;
    }
    if(count==0)return 3;
    if(errno!=EAGAIN&&errno!=EWOULDBLOCK&&errno!=EINTR)return 2;
    struct pollfd p={STDIN_FILENO,POLLIN,0};(void)poll(&p,1,25);
  }
  if(!parent_alive(h))return 3;
  if(!guard_alive(h))return 10;
  return 8;
}
static int send_config(Host *h,const unsigned char *bytes,size_t length,long long deadline) {
  if(write(h->gate_fd,"G",1)!=1)return 6;
  close_fd(&h->gate_fd);
  size_t position=0;
  while(position<length && parent_alive(h)&&guard_alive(h)&&millis()<deadline) {
    reap_core(h);if(h->core_reaped)return h->core_exec_failed?6:8;
    if(!stdin_open())return stopping==2?2:3;
    ssize_t written=write(h->config_fd,bytes+position,length-position);
    if(written>0){position+=(size_t)written;continue;}
    if(written<0&&errno!=EAGAIN&&errno!=EWOULDBLOCK&&errno!=EINTR)return 8;
    struct pollfd p={h->config_fd,POLLOUT,0};(void)poll(&p,1,25);
  }
  close_fd(&h->config_fd);
  if(!parent_alive(h))return 3;
  if(!guard_alive(h))return 10;
  return position==length?0:!strcmp(h->mode,"check")?12:9;
}
static int local_ready(Host *h) {
  int fd=-1;bool connecting=false,authenticated=false;size_t sent=0,received=0;
  const char request[]="GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
  char response[8193]={0};long long deadline=h->spawned_at+10000,connected_at=0;
  while(parent_alive(h)&&guard_alive(h)&&millis()<deadline) {
    reap_core(h);if(h->core_reaped){close_fd(&fd);return h->core_exec_failed?6:10;}
    if(!stdin_open()){close_fd(&fd);return stopping==2?2:3;}
    if(fd<0) {fd=uds_connect(h,&connecting);if(fd<0){pause_ms(10);continue;}connected_at=millis();}
    if(millis()>connected_at+2000){close_fd(&fd);return 9;}
    struct pollfd p={fd,connecting||sent<sizeof request-1?POLLOUT:POLLIN,0};int count=poll(&p,1,25);
    if(count<0&&errno==EINTR)continue;
    if(count<0){close_fd(&fd);return 7;}
    if(count==0)continue;
    if(connecting){if(!connect_done(fd)){close_fd(&fd);return 7;}connecting=false;}
    /* Authenticate this connection before sending bytes. Darwin may discard
       peer credentials after the core closes while its response is buffered. */
    if(!authenticated) {
      if(!verified_peer(h,fd)){close_fd(&fd);return 7;}
      authenticated=true;
    }
    if(sent<sizeof request-1) {
      ssize_t size=write(fd,request+sent,sizeof request-1-sent);
      if(size>0)sent+=(size_t)size;else if(size<0&&errno!=EAGAIN&&errno!=EINTR){close_fd(&fd);return 7;}
      continue;
    }
    ssize_t size=read(fd,response+received,sizeof response-1-received);
    if(size>0) {
      received+=(size_t)size;response[received]=0;
      if(strstr(response,"\r\n\r\n")) {
        bool okay=(!strncmp(response,"HTTP/1.1 400 ",13)||!strncmp(response,"HTTP/1.0 400 ",13))
          && (strstr(response,"\r\nContent-Length: 0\r\n")||strstr(response,"\r\ncontent-length: 0\r\n"));
        close_fd(&fd);return okay?0:7;
      }
      if(received==sizeof response-1){close_fd(&fd);return 7;}
    } else if(size==0||(errno!=EAGAIN&&errno!=EINTR)){close_fd(&fd);return 7;}
  }
  close_fd(&fd);return !parent_alive(h)?3:!guard_alive(h)?10:9;
}
static bool buffer_read(int fd,Buffer *buffer,bool *eof) {
  if(buffer->offset && buffer->offset+buffer->size==BUFFER_SIZE) {memmove(buffer->bytes,buffer->bytes+buffer->offset,buffer->size);buffer->offset=0;}
  size_t available=BUFFER_SIZE-buffer->offset-buffer->size;if(!available)return true;
  ssize_t count=read(fd,buffer->bytes+buffer->offset+buffer->size,available);
  if(count>0){buffer->size+=(size_t)count;return true;}if(count==0){*eof=true;return true;}
  return errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR;
}
static bool buffer_write(int fd,Buffer *buffer) {
  if(!buffer->size)return true;
  ssize_t count=write(fd,buffer->bytes+buffer->offset,buffer->size);
  if(count>0){buffer->offset+=(size_t)count;buffer->size-=(size_t)count;if(!buffer->size)buffer->offset=0;return true;}
  return count<0&&(errno==EAGAIN||errno==EWOULDBLOCK||errno==EINTR);
}
static void accept_connections(Host *h) {
  for(int batch=0;batch<16;batch++) {
    int client=accept(h->listener,NULL,NULL);if(client<0)return;
    int slot=-1;for(int i=0;i<h->connection_limit;i++)if(h->connections[i].client<0){slot=i;break;}
    if(slot<0||descriptor_flags(client,true)<0){close(client);continue;}
    Connection *c=&h->connections[slot];memset(c,0,sizeof *c);c->client=client;c->upstream=-1;
    c->upstream=uds_connect(h,&c->connecting);c->connect_deadline=millis()+2000;
    if(c->upstream<0){connection_close(c);continue;}
    if(!c->connecting){c->verified=verified_peer(h,c->upstream);if(!c->verified)connection_close(c);}
  }
}
static int relay_run(Host *h) {
  while(parent_alive(h)) {
    child_event=0;reap_core(h);if(h->core_reaped)return 10;if(!guard_alive(h))return 10;
    struct pollfd descriptors[2+MAX_CONNECTIONS*2];int slots[MAX_CONNECTIONS*2];bool upstream[MAX_CONNECTIONS*2];
    int used=2;descriptors[0]=(struct pollfd){STDIN_FILENO,POLLIN,0};descriptors[1]=(struct pollfd){h->listener,POLLIN,0};
    for(int i=0;i<h->connection_limit;i++) {
      Connection *c=&h->connections[i];if(c->client<0)continue;
      if(c->connecting&&millis()>c->connect_deadline){connection_close(c);continue;}
      short client_events=c->verified&&!c->client_eof&&c->upload.size<BUFFER_SIZE?POLLIN:0;
      if(c->download.size)client_events|=POLLOUT;
      descriptors[used]=(struct pollfd){client_events?c->client:-1,client_events,0};slots[used-2]=i;upstream[used-2]=false;used++;
      short events=c->connecting?POLLOUT:0;
      if(c->verified&&!c->upstream_eof&&c->download.size<BUFFER_SIZE)events|=POLLIN;
      if(c->upload.size)events|=POLLOUT;
      descriptors[used]=(struct pollfd){events?c->upstream:-1,events,0};slots[used-2]=i;upstream[used-2]=true;used++;
    }
    int result=poll(descriptors,(nfds_t)used,100);if(result<0){if(errno==EINTR)continue;return 10;}
    reap_core(h);if(!parent_alive(h))return 3;if(h->core_reaped||!guard_alive(h))return 10;
    if(descriptors[0].revents && !stdin_open())return stopping==2?2:0;
    for(int j=2;j<used;j++) {
      Connection *c=&h->connections[slots[j-2]];if(c->client<0)continue;
      short event=descriptors[j].revents;if(!event)continue;
      bool is_upstream=upstream[j-2],okay=true;
      if(event&(POLLERR|POLLNVAL)){connection_close(c);continue;}
      if(is_upstream&&c->connecting) {
        c->connecting=false;c->verified=connect_done(c->upstream)&&verified_peer(h,c->upstream);
        if(!c->verified){connection_close(c);continue;}
      }
      if(!c->verified)continue;
      if(event&POLLOUT)okay=buffer_write(is_upstream?c->upstream:c->client,is_upstream?&c->upload:&c->download);
      if(okay&&(event&(POLLIN|POLLHUP)))okay=buffer_read(is_upstream?c->upstream:c->client,is_upstream?&c->download:&c->upload,is_upstream?&c->upstream_eof:&c->client_eof);
      if(!okay){connection_close(c);continue;}
      if(c->client_eof&&!c->upload.size&&!c->upstream_shutdown){(void)shutdown(c->upstream,SHUT_WR);c->upstream_shutdown=true;}
      if(c->upstream_eof&&!c->download.size&&!c->client_shutdown){(void)shutdown(c->client,SHUT_WR);c->client_shutdown=true;}
      if(c->client_eof&&c->upstream_eof&&!c->upload.size&&!c->download.size)connection_close(c);
    }
    if(descriptors[1].revents&POLLIN)accept_connections(h);
  }
  return 3;
}
static int inspection(int argc,char **argv) {
  if(argc!=6||strcmp(argv[2],"--pid")||strcmp(argv[4],"--start"))return 2;
  unsigned long long pid,start;if(!numeric(argv[3],&pid)||pid<=1||pid>INT_MAX||!numeric(argv[5],&start)||!start)return 2;
  char state;Identity actual=observe((pid_t)pid,&state);const char *status="unknown";
  if(actual.start&&actual.uid==geteuid())status=actual.start!=start?"different":(state=='Z'||state=='X')?"same-stopped":"same-running";
  else if(!actual.start&&kill((pid_t)pid,0)<0&&errno==ESRCH)status="missing";
  printf("{\"pid\":%llu,\"start\":",pid);
  if(actual.start&&actual.uid==geteuid())printf("\"%llu\"",actual.start);else printf("null");
  printf(",\"status\":\"%s\"}\n",status);return 0;
}
int main(int argc,char **argv) {
  if(argc==3&&!strcmp(argv[1],"--version")&&!strcmp(argv[2],"--json")) {
    printf("{\"hostProtocolVersion\":2,\"entryProtocol\":\"http\",\"platformKey\":\"%s\",\"modes\":[\"serve\",\"check\"],\"capabilities\":[\"prepared-identities\",\"inspect\"]}\n",platform_key());return 0;
  }
  if(argc>1&&!strcmp(argv[1],"inspect"))return inspection(argc,argv);
  if(argc<2||(strcmp(argv[1],"serve")&&strcmp(argv[1],"check")))return 2;
  Host h={0};h.mode=argv[1];h.listener=h.config_fd=h.gate_fd=h.exec_fd=h.guardian_control=h.directory_fd=-1;
  bool port_set=false;unsigned long long parent_pid=0;
  for(int i=2;i<argc;i+=2) {
    if(i+1>=argc)return 2;
    if(!strcmp(argv[i],"--core")&&!h.core_path)h.core_path=argv[i+1];
    else if(!strcmp(argv[i],"--generation")&&!h.generation)h.generation=argv[i+1];
    else if(!strcmp(argv[i],"--parent")&&!parent_pid){if(!numeric(argv[i+1],&parent_pid)||parent_pid<=1||parent_pid>INT_MAX)return 2;}
    else if(!strcmp(argv[i],"--port")&&!port_set&&!strcmp(h.mode,"serve")){unsigned long long port;if(!numeric(argv[i+1],&port)||port>65535)return 2;h.requested_port=(int)port;port_set=true;}
    else return 2;
  }
  if(!h.core_path||h.core_path[0]!='/'||!generation_valid(h.generation)||!parent_pid)return 2;
  if(getuid()!=geteuid()||getgid()!=getegid())return 4;
  struct stat core_file;if(lstat(h.core_path,&core_file)<0||!S_ISREG(core_file.st_mode)||(core_file.st_mode&06022)||!(core_file.st_mode&0111)||access(h.core_path,X_OK)<0)return 6;
  h.host=observe(getpid(),NULL);h.parent=observe((pid_t)parent_pid,NULL);h.spawned_at=millis();
  if(!h.host.start||!h.parent.start||h.parent.uid!=geteuid()||getppid()!=h.parent.pid)return 3;
  signal(SIGPIPE,SIG_IGN);signal(SIGTERM,stop_signal);signal(SIGINT,stop_signal);signal(SIGHUP,stop_signal);signal(SIGCHLD,child_signal);
#ifdef __linux__
  if(prctl(PR_SET_PDEATHSIG,SIGTERM)<0||prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)<0||getppid()!=h.parent.pid)return 3;
#endif
  int code=4;const char *reason="SUPERVISION_UNAVAILABLE";bool retryable=false;
  unsigned char *configuration=NULL;size_t length=0;
  if(descriptor_flags(STDIN_FILENO,true)<0||!prepare_directory(&h)||!actors_prepare(&h))goto finish;
  message(&h,"prepared");h.prepared=true;
  configuration=calloc(MAX_CONFIG+1,1);if(!configuration){code=6;reason="RESOURCE_UNAVAILABLE";goto finish;}
  code=read_config(&h,configuration,&length);
  if(code){reason=code==3?"PARENT_EXITED":code==8?"CONFIG_INPUT_LIMIT":code==10?(!guard_alive(&h)?"GUARDIAN_EXITED":"CORE_EXITED"):"PROTOCOL_INVALID";goto finish;}
  if(!strcmp(h.mode,"serve")) {
    h.listener=owned_listener(&h);
    if(h.listener<0){code=errno==EADDRINUSE?9:6;reason=code==9?"PORT_BIND_CONFLICT":"RESOURCE_UNAVAILABLE";retryable=code==9&&h.requested_port==0;goto finish;}
  }
  long long execution_deadline=!strcmp(h.mode,"check")?millis()+5000:h.spawned_at+10000;
  code=send_config(&h,configuration,length,execution_deadline);memset(configuration,0,MAX_CONFIG+1);free(configuration);configuration=NULL;
  if(code){reason=code==3?"PARENT_EXITED":code==2?"PROTOCOL_INVALID":code==6?"CORE_EXEC_FAILED":code==12?"CHECK_TIMEOUT":code==9?"STARTUP_TIMEOUT":code==10?"GUARDIAN_EXITED":"CONFIG_INVALID";goto finish;}
  if(!strcmp(h.mode,"check")) {
    while(parent_alive(&h)&&guard_alive(&h)&&millis()<execution_deadline) {
      if(!stdin_open()){code=stopping==2?2:3;reason=code==2?"PROTOCOL_INVALID":"PARENT_EXITED";goto finish;}
      reap_core(&h);if(h.core_reaped)break;
      struct pollfd p={STDIN_FILENO,POLLIN,0};(void)poll(&p,1,25);
    }
    reap_core(&h);
    if(!h.core_reaped){code=!parent_alive(&h)?3:!guard_alive(&h)?10:12;reason=code==12?"CHECK_TIMEOUT":code==10?"GUARDIAN_EXITED":"PARENT_EXITED";goto finish;}
    if(!WIFEXITED(h.core_status)||WEXITSTATUS(h.core_status)!=0){code=h.core_exec_failed?6:8;reason=code==6?"CORE_EXEC_FAILED":"CONFIG_INVALID";goto finish;}
    code=0;reason="CHECK_PASSED";
  } else {
    code=local_ready(&h);
    if(code){reason=code==9?"STARTUP_TIMEOUT":code==7?"PRIVATE_PEER_MISMATCH":code==3?"PARENT_EXITED":code==2?"PROTOCOL_INVALID":code==6?"CORE_EXEC_FAILED":!guard_alive(&h)?"GUARDIAN_EXITED":"CORE_EXITED";goto finish;}
    struct rlimit descriptor_limit;
    if(getrlimit(RLIMIT_NOFILE,&descriptor_limit)<0||descriptor_limit.rlim_cur<32){code=6;reason="RESOURCE_UNAVAILABLE";goto finish;}
    /* Reserve control/inspection/accept descriptors even at the soft limit. */
    h.connection_limit=descriptor_limit.rlim_cur>=MAX_CONNECTIONS*2+16?MAX_CONNECTIONS:(int)((descriptor_limit.rlim_cur-16)/2);
    h.connections=calloc((size_t)h.connection_limit,sizeof *h.connections);
    if(!h.connections){code=6;reason="RESOURCE_UNAVAILABLE";goto finish;}
    for(int i=0;i<h.connection_limit;i++){h.connections[i].client=-1;h.connections[i].upstream=-1;}
    message(&h,"ready");h.ready=true;code=relay_run(&h);
    reason=code==0?"STOP_REQUESTED":code==3?"PARENT_EXITED":code==2?"PROTOCOL_INVALID":code==6?"RESOURCE_UNAVAILABLE":!guard_alive(&h)?"GUARDIAN_EXITED":"CORE_EXITED";
  }
finish:
  if(configuration){memset(configuration,0,MAX_CONFIG+1);free(configuration);}
  bool cleaned=cleanup(&h);if(!cleaned){code=11;reason="CLEANUP_FAILED";retryable=false;}
  if(cleaned&&code==0&&!strcmp(h.mode,"check"))message(&h,"checked");
  terminated(&h,reason,code,cleaned,retryable&&cleaned&&!h.ready);return code;
}
