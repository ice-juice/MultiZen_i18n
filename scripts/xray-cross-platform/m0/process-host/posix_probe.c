#define _GNU_SOURCE
/* M0 mechanism probe, not the production host. Run only its owned processes. */
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef __linux__
#include <sys/prctl.h>
#else
#include <libproc.h>
#include <sys/event.h>
#include <sys/proc_info.h>
#include <netinet/tcp_fsm.h>
#ifndef SOCK_CLOEXEC
#define SOCK_CLOEXEC 0
#endif
#endif
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t interrupted;
static int private_pipe(int pipes[2]) {
  if (pipe(pipes)) return -1;
  if (fcntl(pipes[0], F_SETFD, FD_CLOEXEC) || fcntl(pipes[1], F_SETFD, FD_CLOEXEC)) {
    close(pipes[0]); close(pipes[1]); return -1;
  }
  return 0;
}
static void on_signal(int sig) { (void)sig; interrupted = 1; }
static long long now_ms(void) {
  struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
static void nap(int ms) {
  struct timespec t = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&t, &t) && errno == EINTR && !interrupted) {}
}
static unsigned long long identity(pid_t pid, char *state) {
#ifdef __APPLE__
  struct proc_bsdinfo info = {0};
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != sizeof info) return 0;
  if (state) *state = info.pbi_status == 5 ? 'Z' : 'R';
  return info.pbi_start_tvsec * 1000000ULL + info.pbi_start_tvusec;
#else
  char name[64], data[4096]; snprintf(name, sizeof name, "/proc/%ld/stat", (long)pid);
  FILE *f = fopen(name, "r"); if (!f) return 0;
  size_t n = fread(data, 1, sizeof data - 1, f); fclose(f); data[n] = 0;
  char *p = strrchr(data, ')'); if (!p || p[1] != ' ') return 0;
  p += 2; if (state) *state = *p;
  /* fields 3..22 after parenthesized comm; starttime is field 22. */
  char *save = NULL, *token = strtok_r(p, " ", &save);
  for (int field = 3; token; field++, token = strtok_r(NULL, " ", &save))
    if (field == 22) return strtoull(token, NULL, 10);
  return 0;
#endif
}
static bool executing(pid_t pid, unsigned long long start) {
  char state = 0; unsigned long long actual = identity(pid, &state);
  return actual && actual == start && state != 'Z' && state != 'X';
}
static bool owned_kill(pid_t pid, unsigned long long start, int sig) {
  return pid > 1 && start && executing(pid, start) && kill(pid, sig) == 0;
}
static void emit_known(const char *event, pid_t child, unsigned long long child_start) {
  printf("%s %ld %llu %ld %llu\n", event, (long)getpid(), identity(getpid(), NULL),
         (long)child, child_start);
  fflush(stdout);
}
static void emit(const char *event, pid_t child) { emit_known(event, child, child > 0 ? identity(child, NULL) : 0); }
static int bind_socket(int port, int *actual, bool reuse_address) {
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0); if (fd < 0) return -1;
  if (reuse_address) {
    int enabled = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &enabled, sizeof enabled)) { int saved = errno; close(fd); errno = saved; return -1; }
  }
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons((uint16_t)port)};
  if (bind(fd, (struct sockaddr *)&a, sizeof a) || listen(fd, 8)) { int saved = errno; close(fd); errno = saved; return -1; }
  socklen_t len = sizeof a;
  if (getsockname(fd, (struct sockaddr *)&a, &len)) { close(fd); return -1; }
  *actual = ntohs(a.sin_port); return fd;
}
static int loopback_socket(int port, int *actual) { return bind_socket(port, actual, true); }
static int local_tcp_state(int port) {
#ifdef __linux__
  FILE *f = fopen("/proc/net/tcp", "r"); if (!f) return -1;
  char line[1024]; int found = 0;
  while (fgets(line, sizeof line, f)) {
    unsigned address, p, state;
    if (sscanf(line, " %*u: %x:%x %*x:%*x %x", &address, &p, &state) == 3 && address == 0x0100007f && p == (unsigned)port) found = (int)state;
  }
  fclose(f); return found;
#else
  (void)port; return -1;
#endif
}
static bool calibrate_port_reuse(void) {
  int port = 0, listener = loopback_socket(0, &port); if (listener < 0) return false;
  pid_t client = fork(); if (client < 0) { close(listener); return false; }
  if (!client) {
    close(listener); int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons((uint16_t)port)};
    if (fd < 0 || connect(fd, (struct sockaddr *)&a, sizeof a)) _exit(1);
    char byte; while (read(fd, &byte, 1) > 0) {} close(fd); _exit(0);
  }
  int accepted = accept(listener, NULL, NULL); if (accepted < 0) { kill(client, SIGKILL); waitpid(client, NULL, 0); close(listener); return false; }
  shutdown(accepted, SHUT_WR); char byte; while (read(accepted, &byte, 1) > 0) {}
  close(accepted); close(listener); waitpid(client, NULL, 0);
  int observed = 0, strict = bind_socket(port, &observed, false), strict_error = strict < 0 ? errno : 0;
  if (strict >= 0) close(strict);
  int state = local_tcp_state(port), reusable = loopback_socket(port, &observed);
  bool okay = reusable >= 0; if (reusable >= 0) close(reusable);
  printf("{\"portReuseCalibration\":true,\"port\":%d,\"strictBindSucceeded\":%s,\"strictBindErrno\":%d,\"tcpState\":%d,\"reuseAddressBindSucceeded\":%s}\n", port, strict >= 0 ? "true" : "false", strict_error, state, okay ? "true" : "false");
  return okay;
}
static bool owns_listener(pid_t pid, int port) {
#ifdef __APPLE__
  int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
  if (size <= 0 || size > 1024 * 1024) return false;
  struct proc_fdinfo *fds = calloc(1, (size_t)size + sizeof(*fds) * 32);
  if (!fds) return false;
  int got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, size + (int)sizeof(*fds) * 32);
  bool found = false;
  for (int i = 0; got > 0 && i < got / (int)sizeof(*fds); i++) {
    if (fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
    struct socket_fdinfo info = {0};
    if (proc_pidfdinfo(pid, fds[i].proc_fd, PROC_PIDFDSOCKETINFO, &info, sizeof info) != sizeof info) continue;
    if (info.psi.soi_kind != SOCKINFO_TCP || info.psi.soi_family != AF_INET) continue;
    struct tcp_sockinfo *tcp = &info.psi.soi_proto.pri_tcp;
    if (tcp->tcpsi_state == TCPS_LISTEN && ntohs((uint16_t)tcp->tcpsi_ini.insi_lport) == port &&
        tcp->tcpsi_ini.insi_laddr.ina_46.i46a_addr4.s_addr == htonl(INADDR_LOOPBACK)) found = true;
  }
  free(fds); return found;
#else
  char directory[64], name[128], link[128], table[80], line[1024];
  snprintf(directory, sizeof directory, "/proc/%ld/fd", (long)pid);
  DIR *d = opendir(directory); if (!d) return false;
  unsigned long long inodes[2048]; size_t count = 0; struct dirent *entry;
  while ((entry = readdir(d)) && count < 2048) {
    if (entry->d_name[0] == '.') continue;
    snprintf(name, sizeof name, "%s/%.32s", directory, entry->d_name);
    ssize_t len = readlink(name, link, sizeof link - 1); if (len < 0) continue;
    link[len] = 0;
    if (sscanf(link, "socket:[%llu]", &inodes[count]) == 1) count++;
  }
  closedir(d);
  snprintf(table, sizeof table, "/proc/%ld/net/tcp", (long)pid);
  FILE *f = fopen(table, "r"); if (!f) return false;
  bool owned = false;
  while (fgets(line, sizeof line, f)) {
    unsigned address, p, state; unsigned long long inode;
    if (sscanf(line, " %*u: %x:%x %*x:%*x %x %*x:%*x %*x:%*x %*x %*u %*u %llu", &address, &p, &state, &inode) != 4) continue;
    if (address != 0x0100007f || p != (unsigned)port || state != 0x0a) continue;
    for (size_t i = 0; i < count; i++) if (inodes[i] == inode) owned = true;
  }
  fclose(f); return owned;
#endif
}
static bool handshake(int port) {
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0); if (fd < 0) return false;
  struct timeval timeout = {.tv_sec = 1}; setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout);
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons((uint16_t)port)};
  unsigned char request[] = {5, 1, 0}, response[2] = {0};
  bool ok = connect(fd, (struct sockaddr *)&a, sizeof a) == 0 && write(fd, request, 3) == 3 && recv(fd, response, 2, MSG_WAITALL) == 2 && response[0] == 5 && response[1] == 0;
  close(fd); return ok;
}
static void phase(const char *selected, const char *at, pid_t child) {
  emit(at, child); if (!strcmp(selected, at)) nap(200);
}
static void terminate_child(pid_t child, unsigned long long start) {
  /* Child is our unreaped direct child: it cannot have its PID reused. */
  if (child > 1 && identity(child, NULL) == start) {
    kill(-child, SIGKILL); kill(child, SIGKILL);
  }
  while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
}
#ifdef __APPLE__
static int guardian(pid_t application, pid_t supervisor, pid_t core,
                    unsigned long long core_start, int armed_fd, const char *selected) {
  emit_known("guardian", core, core_start);
  int queue = kqueue();
  if (queue < 0) return 30;
  struct kevent changes[2];
  EV_SET(&changes[0], (uintptr_t)application, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0, NULL);
  EV_SET(&changes[1], (uintptr_t)supervisor, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0, NULL);
  if (getppid() != supervisor || kevent(queue, changes, 2, NULL, 0, NULL) < 0) goto cleanup;
  phase(selected, "guardian_waiting", core);
  if (getppid() != supervisor || write(armed_fd, "A", 1) != 1) goto cleanup;
  close(armed_fd); armed_fd = -1;
  struct kevent event;
  while (kevent(queue, NULL, 0, &event, 1, NULL) < 0 && errno == EINTR) {}
cleanup:
  if (core_start && identity(core, NULL) == core_start) { kill(-core, SIGKILL); kill(core, SIGKILL); }
  if (armed_fd >= 0) close(armed_fd);
  close(queue); return 0;
}
#endif
static int host(const char *core, pid_t parent, int port, const char *selected) {
  signal(SIGTERM, on_signal); signal(SIGINT, on_signal); signal(SIGHUP, on_signal); signal(SIGPIPE, SIG_IGN);
  phase(selected, "parent_watch", 0);
#ifdef __linux__
  if (prctl(PR_SET_PDEATHSIG, SIGTERM)) return 3;
#endif
  if (getppid() != parent || interrupted) return 3;
  int configuration[2], gate[2], setup[2];
  if (private_pipe(configuration) || private_pipe(gate) || private_pipe(setup)) return 10;
  pid_t expected_host = getpid(), child = fork();
  if (child < 0) return 10;
  if (child == 0) {
    signal(SIGTERM, SIG_DFL); signal(SIGINT, SIG_DFL); signal(SIGHUP, SIG_DFL); signal(SIGPIPE, SIG_DFL);
    close(configuration[1]); close(gate[1]); close(setup[0]);
    phase(selected, "before_pdeath", getpid());
#ifdef __linux__
    if (prctl(PR_SET_PDEATHSIG, SIGKILL)) _exit(20);
#endif
    if (getppid() != expected_host || setsid() < 0) _exit(20);
    if (write(setup[1], "S", 1) != 1) _exit(21); close(setup[1]);
    char permitted = 0;
    if (read(gate[0], &permitted, 1) != 1 || permitted != 'G' || getppid() != expected_host) _exit(22);
    close(gate[0]);
    if (dup2(configuration[0], STDIN_FILENO) < 0) _exit(23); close(configuration[0]);
    int discard = open("/dev/null", O_WRONLY | O_CLOEXEC);
    if (discard < 0 || dup2(discard, STDOUT_FILENO) < 0 || dup2(discard, STDERR_FILENO) < 0) _exit(24);
    close(discard);
    char *const args[] = {(char *)core, "run", "-format=json", "-c", "stdin:", NULL};
    char *const environment[] = {NULL}; execve(core, args, environment); _exit(25);
  }
  unsigned long long child_start = identity(child, NULL);
  if (!child_start) {
    kill(child, SIGKILL); while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
    close(configuration[0]); close(configuration[1]); close(gate[0]); close(gate[1]); close(setup[0]); close(setup[1]);
    return 10;
  }
  pid_t guard = 0; unsigned long long guard_start = 0;
  close(configuration[0]); close(gate[0]); close(setup[1]); emit_known("spawned", child, child_start);
  char armed = 0;
  while (!interrupted && getppid() == parent) {
    struct pollfd p = {.fd = setup[0], .events = POLLIN};
    int result = poll(&p, 1, 25);
    if (result > 0) { if (read(setup[0], &armed, 1) != 1) armed = 0; break; }
  }
  close(setup[0]);
  int code = 10;
  if (armed != 'S' || interrupted || getppid() != parent) goto cleanup;
#ifdef __APPLE__
  int guard_armed[2];
  if (private_pipe(guard_armed)) goto cleanup;
  guard = fork();
  if (guard == 0) {
    close(guard_armed[0]); close(configuration[1]); close(gate[1]); close(STDIN_FILENO);
    _exit(guardian(parent, expected_host, child, child_start, guard_armed[1], selected));
  }
  close(guard_armed[1]);
  if (guard < 0) { close(guard_armed[0]); goto cleanup; }
  guard_start = identity(guard, NULL); char guard_ready = 0;
  if (!guard_start) {
    kill(guard, SIGKILL); while (waitpid(guard, NULL, 0) < 0 && errno == EINTR) {}
    close(guard_armed[0]); guard = 0; goto cleanup;
  }
  while (!interrupted && getppid() == parent && executing(guard, guard_start)) {
    struct pollfd p = {.fd = guard_armed[0], .events = POLLIN};
    if (poll(&p, 1, 25) > 0) { if (read(guard_armed[0], &guard_ready, 1) != 1) guard_ready = 0; break; }
  }
  close(guard_armed[0]);
  if (guard_ready != 'A' || interrupted || getppid() != parent) goto cleanup;
#endif
  phase(selected, "gate_waiting", child);
  if (interrupted || getppid() != parent || write(gate[1], "G", 1) != 1) goto cleanup;
  close(gate[1]); gate[1] = -1;
  emit_known("config_waiting", child, child_start);
  char config[65536]; size_t used = 0; long long deadline = now_ms() + 5000; bool newline = false;
  while (!interrupted && getppid() == parent && (!guard || executing(guard, guard_start)) && now_ms() < deadline && used < sizeof config) {
    struct pollfd p = {.fd = STDIN_FILENO, .events = POLLIN};
    if (poll(&p, 1, 25) <= 0) continue;
    char next; if (read(STDIN_FILENO, &next, 1) != 1) break;
    if (next == '\n') { newline = true; break; } config[used++] = next;
  }
  if (!newline || interrupted || getppid() != parent) { code = 8; goto cleanup; }
  if (write(configuration[1], config, used) != (ssize_t)used) goto cleanup;
  memset(config, 0, sizeof config); close(configuration[1]); configuration[1] = -1;
  emit_known("config_forwarded", child, child_start);
  deadline = now_ms() + 10000;
  while (!interrupted && getppid() == parent && (!guard || executing(guard, guard_start)) && executing(child, child_start) && now_ms() < deadline) {
    if (owns_listener(child, port)) { emit_known("ready", child, child_start); code = 0; break; }
    nap(10);
  }
  if (code != 0) { code = 9; emit_known("not_ready", child, child_start); goto cleanup; }
  while (!interrupted && getppid() == parent && (!guard || executing(guard, guard_start)) && executing(child, child_start)) {
    struct pollfd p = {.fd = STDIN_FILENO, .events = POLLIN};
    if (poll(&p, 1, 25) > 0) { char extra; if (read(STDIN_FILENO, &extra, 1) <= 0) break; code = 8; break; }
  }
cleanup:
  if (configuration[1] >= 0) close(configuration[1]); if (gate[1] >= 0) close(gate[1]);
  terminate_child(child, child_start);
  if (guard) { owned_kill(guard, guard_start, SIGKILL); while (waitpid(guard, NULL, 0) < 0 && errno == EINTR) {} }
  return code;
}
static int app(const char *core, int port, const char *selected) {
  emit("application", 0); pid_t parent = getpid(), p = fork(); if (p < 0) return 10;
  if (p == 0) { emit("host", 0); return host(core, parent, port, selected); }
  int status = 0; while (waitpid(p, &status, 0) < 0 && errno == EINTR) {}
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
typedef struct { pid_t pid; unsigned long long start; } process_id;
static void reap(void) { while (waitpid(-1, NULL, WNOHANG) > 0) {} }
static bool stopped(process_id p) {
  if (p.pid <= 1) return true;
  if (!p.start) return false;
  char state = 0; unsigned long long observed = identity(p.pid, &state);
  if (observed) return observed != p.start || state == 'Z' || state == 'X';
  /* Failure to inspect a live PID is not evidence that our process exited. */
  return kill(p.pid, 0) < 0 && errno == ESRCH;
}
static pid_t known_listener_holder(process_id p, int port) {
  return p.pid > 1 && p.start && identity(p.pid, NULL) == p.start && owns_listener(p.pid, port) ? p.pid : 0;
}
static int suite(const char *core, int repetitions) {
  pid_t controller_pid = getpid();
#ifdef __linux__
  if (prctl(PR_SET_CHILD_SUBREAPER, 1)) return 1;
#endif
  signal(SIGPIPE, SIG_IGN);
  signal(SIGTERM, on_signal); signal(SIGINT, on_signal); signal(SIGHUP, on_signal);
  printf("{\"controller\":{\"pid\":%ld,\"startTicks\":%llu}}\n", (long)controller_pid, identity(controller_pid, NULL));
  if (!calibrate_port_reuse()) return 1;
  int foreign_port = 0; int foreign_fd = loopback_socket(0, &foreign_port); if (foreign_fd < 0) return 1;
  const struct { const char *mode, *phase; } cases[] = {
    {"app-kill","parent_watch"},{"host-kill","parent_watch"},
    {"app-kill","before_pdeath"},{"host-kill","before_pdeath"},
    {"app-kill","gate_waiting"},{"host-kill","gate_waiting"},
    {"app-kill","config_waiting"},{"host-kill","config_waiting"},
    {"app-kill","ready"},{"host-kill","ready"},
    {"stdin-eof","ready"},{"host-term","ready"},{"foreign-port","ready"},
#ifdef __APPLE__
    {"app-kill","guardian_waiting"},{"host-kill","guardian_waiting"},
    {"guardian-kill","guardian_waiting"},{"guardian-kill","gate_waiting"},
    {"guardian-kill","config_waiting"},{"guardian-kill","ready"},
#endif
  };
  int passed = 0, failed = 0; long long maximum = 0;
  for (size_t scenario = 0; scenario < sizeof(cases) / sizeof(cases[0]); scenario++) {
    if (interrupted) break;
    const char *at = cases[scenario].phase, *mode = cases[scenario].mode;
    bool occupied = !strcmp(mode, "foreign-port");
    for (int iteration = 0; iteration < repetitions; iteration++) {
      if (interrupted) break;
      int port = 0, temporary = loopback_socket(0, &port); if (temporary < 0) return 1; close(temporary);
      if (occupied) port = foreign_port;
      int events[2], input[2]; if (private_pipe(events) || private_pipe(input)) return 1;
      pid_t p = fork(); if (p < 0) return 1;
      if (p == 0) {
        interrupted = 0; signal(SIGTERM, SIG_DFL); signal(SIGINT, SIG_DFL); signal(SIGHUP, SIG_DFL);
#ifdef __linux__
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != controller_pid) _exit(31);
#endif
        close(foreign_fd); close(events[0]); close(input[1]);
        dup2(events[1], STDOUT_FILENO); dup2(input[0], STDIN_FILENO); close(events[1]); close(input[0]);
        _exit(app(core, port, at));
      }
      close(events[1]); close(input[0]); fcntl(events[0], F_SETFL, O_NONBLOCK);
      char config[512]; int len = snprintf(config, sizeof config, "{\"log\":{\"loglevel\":\"none\",\"access\":\"none\",\"error\":\"none\"},\"inbounds\":[{\"listen\":\"127.0.0.1\",\"port\":%d,\"protocol\":\"socks\",\"settings\":{\"auth\":\"noauth\",\"udp\":false}}],\"outbounds\":[{\"protocol\":\"blackhole\"}]}\n", port);
      if (!strcmp(at, "config_waiting")) write(input[1], "{\"log\":", 7); else write(input[1], config, (size_t)len);
      process_id application = {p, identity(p, NULL)}, supervisor = {0}, child = {0}, guard = {0};
      bool injected = false, delivered = false, ready = false, owned = false, socks = false, okay = application.start > 0, configured = false, rejected = false;
      bool port_released = false, known_listener_after_stop = false;
      int port_checks = 0, first_bind_error = 0, last_bind_error = 0;
      pid_t last_known_holder = 0;
      long long processes_stopped_at = 0, port_bindable_at = 0;
      long long started = now_ms(), fault_at = 0, finished = 0; char accumulated[4096] = {0}; size_t used = 0;
      while (!interrupted && now_ms() - started < 15000) {
        struct pollfd poller = {.fd = events[0], .events = POLLIN}; poll(&poller, 1, 5);
        ssize_t got = read(events[0], accumulated + used, sizeof accumulated - 1 - used);
        if (got > 0) used += (size_t)got; accumulated[used] = 0;
        char *newline;
        while ((newline = memchr(accumulated, '\n', used))) {
          *newline = 0; char event[32]; long pid, child_pid; unsigned long long start, child_time;
          if (sscanf(accumulated, "%31s %ld %llu %ld %llu", event, &pid, &start, &child_pid, &child_time) == 5) {
            if (!strcmp(event, "host")) supervisor = (process_id){(pid_t)pid, start};
            if (!strcmp(event, "guardian")) guard = (process_id){(pid_t)pid, start};
            if (child_pid > 0) {
              if (!child.pid) child = (process_id){(pid_t)child_pid, child_time};
              else if (child.pid != (pid_t)child_pid || (child.start && child_time && child.start != child_time)) okay = false;
              else if (!child.start && child_time) child.start = child_time;
              /* A later lookup can fail after core exit. Never discard its
                 already established identity or silently accept a new one. */
            }
            if (!strcmp(event, "config_forwarded")) configured = true;
            if (!strcmp(event, "not_ready")) rejected = true;
            if (!strcmp(event, "ready")) { ready = true; owned = owns_listener(child.pid, port); socks = handshake(port); }
            if (!injected && !occupied && !strcmp(event, at)) {
              fault_at = now_ms(); injected = true;
              if (!strcmp(mode, "stdin-eof")) { delivered = close(input[1]) == 0; input[1] = -1; }
              else { process_id victim = !strcmp(mode, "app-kill") ? application : !strcmp(mode, "guardian-kill") ? guard : supervisor;
                delivered = owned_kill(victim.pid, victim.start, !strcmp(mode, "host-term") ? SIGTERM : SIGKILL); }
            }
          } else okay = false;
          size_t consumed = (size_t)(newline - accumulated) + 1; memmove(accumulated, accumulated + consumed, used - consumed); used -= consumed;
        }
        reap();
        if ((occupied || injected) && stopped(application) && stopped(supervisor) && stopped(child) && stopped(guard)) {
          if (!processes_stopped_at) processes_stopped_at = now_ms();
          if (occupied) { port_released = true; finished = now_ms(); break; }
          last_known_holder = known_listener_holder(application, port);
          if (!last_known_holder) last_known_holder = known_listener_holder(supervisor, port);
          if (!last_known_holder) last_known_holder = known_listener_holder(child, port);
          if (!last_known_holder) last_known_holder = known_listener_holder(guard, port);
          known_listener_after_stop = known_listener_after_stop || last_known_holder > 0;
          int observed = 0, fd = loopback_socket(port, &observed);
          last_bind_error = fd < 0 ? errno : last_known_holder ? EBUSY : 0;
          port_checks++;
          if (last_bind_error && !first_bind_error) first_bind_error = last_bind_error;
          if (fd >= 0) close(fd);
          if (!last_bind_error) {
            port_released = true; port_bindable_at = now_ms(); finished = now_ms(); break;
          }
          /* A process can be non-executing before its socket is reclaimable.
             This wait shares the original five-second fault budget. */
          nap(5);
        }
        if (injected && now_ms() - fault_at >= 5000) break;
      }
      long long elapsed = finished && fault_at ? finished - fault_at : -1;
      bool foreign_intact = owns_listener(getpid(), foreign_port);
      char core_state = '?'; unsigned long long core_identity = child.pid > 1 ? identity(child.pid, &core_state) : 0;
      bool core_pid_exists = child.pid > 1 && (kill(child.pid, 0) == 0 || errno == EPERM);
      bool expect_ready = !strcmp(at, "ready") && !occupied;
      okay = okay && finished && foreign_intact && port_released && (occupied ? !ready && configured && rejected && child.pid > 1 : injected && delivered && elapsed >= 0 && elapsed < 5000 && (expect_ready ? ready && owned && socks : !ready));
      if (okay) passed++; else failed++;
      if (elapsed > maximum) maximum = elapsed;
      printf("{\"scenario\":\"%s\",\"phase\":\"%s\",\"iteration\":%d,\"pass\":%s,\"app\":{\"pid\":%ld,\"startTicks\":%llu},\"host\":{\"pid\":%ld,\"startTicks\":%llu},\"core\":{\"pid\":%ld,\"startTicks\":%llu},\"port\":%d,\"ready\":%s,\"ownedListener\":%s,\"socksHandshake\":%s,\"cleanupMs\":%lld,\"portReleased\":%s,\"foreignListenerPreserved\":%s,\"faultDelivered\":%s,\"configForwarded\":%s,\"readyRejected\":%s,\"processesStoppedMs\":%lld,\"portBindableMs\":%lld,\"portBindChecks\":%d,\"firstPortBindErrno\":%d,\"lastPortBindErrno\":%d,\"knownListenerSeenAfterStop\":%s,\"lastKnownListenerHolderPid\":%ld,\"coreIdentityAtEnd\":%llu,\"coreStateAtEnd\":\"%c\",\"corePidExistsAtEnd\":%s}\n", mode, at, iteration + 1, okay ? "true" : "false", (long)application.pid, application.start, (long)supervisor.pid, supervisor.start, (long)child.pid, child.start, port, ready ? "true" : "false", owned ? "true" : "false", socks ? "true" : "false", elapsed, port_released ? "true" : "false", foreign_intact ? "true" : "false", delivered ? "true" : "false", configured ? "true" : "false", rejected ? "true" : "false", processes_stopped_at && fault_at ? processes_stopped_at - fault_at : -1, port_bindable_at && fault_at ? port_bindable_at - fault_at : -1, port_checks, first_bind_error, last_bind_error, known_listener_after_stop ? "true" : "false", (long)last_known_holder, core_identity, core_state, core_pid_exists ? "true" : "false");
      fflush(stdout);
      if (guard.pid) { printf("{\"guardianIdentity\":true,\"scenario\":\"%s\",\"phase\":\"%s\",\"iteration\":%d,\"pid\":%ld,\"startTicks\":%llu,\"stopped\":%s}\n", mode, at, iteration + 1, (long)guard.pid, guard.start, stopped(guard) ? "true" : "false"); fflush(stdout); }
      if (input[1] >= 0) close(input[1]); close(events[0]);
      owned_kill(application.pid, application.start, SIGKILL); owned_kill(supervisor.pid, supervisor.start, SIGKILL); owned_kill(child.pid, child.start, SIGKILL);
      owned_kill(guard.pid, guard.start, SIGKILL);
      for (int i = 0; i < 100 && (!stopped(application) || !stopped(supervisor) || !stopped(child) || !stopped(guard)); i++) { nap(5); reap(); }
      reap();
      printf("{\"caseCleanup\":true,\"scenario\":\"%s\",\"phase\":\"%s\",\"iteration\":%d,\"confirmed\":%s}\n", mode, at, iteration + 1,
             application.start && supervisor.start && stopped(application) && stopped(supervisor) && stopped(child) && stopped(guard) ? "true" : "false");
    }
  }
  close(foreign_fd); reap();
  printf("{\"summary\":true,\"passed\":%d,\"failed\":%d,\"maximumCleanupMs\":%lld}\n", passed, failed, maximum);
  return failed || interrupted ? 1 : 0;
}
int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (argc == 4 && !strcmp(argv[1], "terminate")) {
    char *end = NULL; long pid = strtol(argv[2], &end, 10); if (!end || *end || pid <= 1) return 2;
    unsigned long long start = strtoull(argv[3], &end, 10); if (!end || *end || !start) return 2;
    return owned_kill((pid_t)pid, start, SIGTERM) ? 0 : 1;
  }
  if (argc != 4 || strcmp(argv[1], "suite")) { fprintf(stderr, "usage: posix-probe suite /absolute/xray repetitions\n"); return 2; }
  int repetitions = atoi(argv[3]); if (repetitions < 1 || repetitions > 100) return 2;
  return suite(argv[2], repetitions);
}
