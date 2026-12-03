/* Independent M0 risk probe. Do not change the lifecycle probe's bind policy. */
#define main lifecycle_probe_main
#include "posix_probe.c"
#undef main

static unsigned long long listener_inode(pid_t pid, int port) {
#ifdef __linux__
  char table[80], line[1024], directory[80];
  snprintf(table, sizeof table, "/proc/%ld/net/tcp", (long)pid);
  snprintf(directory, sizeof directory, "/proc/%ld/fd", (long)pid);
  FILE *f = fopen(table, "r"); if (!f) return 0;
  unsigned long long found = 0;
  while (fgets(line, sizeof line, f) && !found) {
    unsigned address, p, state; unsigned long long inode;
    if (sscanf(line, " %*u: %x:%x %*x:%*x %x %*x:%*x %*x:%*x %*x %*u %*u %llu", &address, &p, &state, &inode) != 4) continue;
    if (address != 0x0100007f || p != (unsigned)port || state != 0x0a) continue;
    DIR *fds = opendir(directory); if (!fds) break;
    struct dirent *entry;
    while ((entry = readdir(fds))) {
      char path[128], target[128];
      snprintf(path, sizeof path, "%s/%.32s", directory, entry->d_name);
      ssize_t len = readlink(path, target, sizeof target - 1); if (len < 0) continue;
      target[len] = 0; unsigned long long candidate = 0;
      if (sscanf(target, "socket:[%llu]", &candidate) == 1 && candidate == inode) { found = inode; break; }
    }
    closedir(fds);
  }
  fclose(f); return found;
#else
  (void)pid; (void)port; return 0;
#endif
}

static bool fixture_responds(int fixture, int port) {
  int client = socket(AF_INET, SOCK_STREAM, 0); if (client < 0) return false;
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons((uint16_t)port)};
  if (connect(client, (struct sockaddr *)&address, sizeof address)) { close(client); return false; }
  struct pollfd p = {.fd = fixture, .events = POLLIN};
  if (poll(&p, 1, 1000) <= 0) { close(client); return false; }
  int accepted = accept(fixture, NULL, NULL); if (accepted < 0) { close(client); return false; }
  const char marker[] = "foreign-fixture-alive"; char got[sizeof marker] = {0};
  bool okay = write(accepted, marker, sizeof marker) == sizeof marker && read(client, got, sizeof got) == sizeof got && !memcmp(got, marker, sizeof got);
  close(accepted); close(client); return okay;
}

int main(int argc, char **argv) {
  if (argc != 2 && argc != 3) { fprintf(stderr, "usage: reuse-port-probe /absolute/verified-xray [inbound-json-fragment]\n"); return 2; }
  const char *fragment = argc == 3 ? argv[2] : "";
  setvbuf(stdout, NULL, _IOLBF, 0);
  signal(SIGPIPE, SIG_IGN); signal(SIGTERM, on_signal); signal(SIGINT, on_signal); signal(SIGHUP, on_signal);
  int fixture = socket(AF_INET, SOCK_STREAM, 0), enabled = 1;
  if (fixture < 0 || fcntl(fixture, F_SETFD, FD_CLOEXEC) ||
      setsockopt(fixture, SOL_SOCKET, SO_REUSEADDR, &enabled, sizeof enabled) ||
      setsockopt(fixture, SOL_SOCKET, SO_REUSEPORT, &enabled, sizeof enabled)) return 3;
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  if (bind(fixture, (struct sockaddr *)&address, sizeof address) || listen(fixture, 8)) return 3;
  socklen_t length = sizeof address; if (getsockname(fixture, (struct sockaddr *)&address, &length)) return 3;
  int port = ntohs(address.sin_port); unsigned long long fixture_inode_before = listener_inode(getpid(), port);
  bool foreign_before = owns_listener(getpid(), port), fixture_cloexec = (fcntl(fixture, F_GETFD) & FD_CLOEXEC) != 0;
  int config[2], acknowledged[2]; if (private_pipe(config) || private_pipe(acknowledged)) return 4;
  pid_t controller = getpid(), core = fork(); if (core < 0) return 4;
  if (!core) {
    signal(SIGTERM, SIG_DFL); signal(SIGINT, SIG_DFL); signal(SIGHUP, SIG_DFL);
    close(config[1]); close(acknowledged[0]);
    if (close(fixture)) _exit(20);
    /* Acknowledge that the original listener is not inherited by Xray. */
    if (fcntl(fixture, F_GETFD) != -1 || errno != EBADF || write(acknowledged[1], "C", 1) != 1) _exit(21);
    close(acknowledged[1]);
#ifdef __linux__
    if (prctl(PR_SET_PDEATHSIG, SIGKILL)) _exit(22);
#endif
    if (getppid() != controller || setsid() < 0 || dup2(config[0], STDIN_FILENO) < 0) _exit(23);
    close(config[0]); int null = open("/dev/null", O_WRONLY | O_CLOEXEC);
    if (null < 0 || dup2(null, STDOUT_FILENO) < 0 || dup2(null, STDERR_FILENO) < 0) _exit(24);
    close(null); char *const args[] = {argv[1], "run", "-format=json", "-c", "stdin:", NULL}; char *const environment[] = {NULL};
    execve(argv[1], args, environment); _exit(25);
  }
  close(config[0]); close(acknowledged[1]);
  unsigned long long core_start = identity(core, NULL); char ack = 0;
  struct pollfd handshake_pipe = {.fd = acknowledged[0], .events = POLLIN};
  bool child_closed_fixture = poll(&handshake_pipe, 1, 1000) > 0 && read(acknowledged[0], &ack, 1) == 1 && ack == 'C';
  close(acknowledged[0]);
  char configuration[4096]; int size = snprintf(configuration, sizeof configuration,
      "{\"log\":{\"loglevel\":\"none\",\"access\":\"none\",\"error\":\"none\"},\"inbounds\":[{\"listen\":\"127.0.0.1\",\"port\":%d,\"protocol\":\"socks\",\"settings\":{\"auth\":\"noauth\",\"udp\":false}%s}],\"outbounds\":[{\"protocol\":\"blackhole\"}]}", port, fragment);
  bool configured = size > 0 && size < (int)sizeof configuration && write(config[1], configuration, (size_t)size) == size; close(config[1]);
  bool core_listens = false; long long deadline = now_ms() + 5000;
  while (!interrupted && core_start && executing(core, core_start) && now_ms() < deadline) {
    if (owns_listener(core, port)) { core_listens = true; break; } nap(10);
  }
  bool foreign_during = owns_listener(getpid(), port);
  unsigned long long fixture_inode_during = listener_inode(getpid(), port), core_inode = listener_inode(core, port);
  bool co_bind = core_listens && foreign_during && fixture_cloexec && child_closed_fixture;
#ifdef __linux__
  co_bind = co_bind && core_inode && fixture_inode_before == fixture_inode_during && core_inode != fixture_inode_during;
#endif
  /* core is still our unreaped direct child, so its PID cannot have been reused. */
  if (core_start && identity(core, NULL) == core_start && getpgid(core) == core) kill(-core, SIGKILL);
  kill(core, SIGKILL); int status = 0; while (waitpid(core, &status, 0) < 0 && errno == EINTR) {}
  bool core_stopped = !executing(core, core_start), foreign_after = owns_listener(getpid(), port);
  unsigned long long fixture_inode_after = listener_inode(getpid(), port);
  bool responds = fixture_responds(fixture, port);
  bool measurement_complete = configured && fixture_cloexec && child_closed_fixture && foreign_before && foreign_during && foreign_after && core_stopped && responds && !interrupted;
  printf("{\"measurementComplete\":%s,\"coBindObserved\":%s,\"address\":\"127.0.0.1\",\"port\":%d,\"fixturePid\":%ld,\"corePid\":%ld,\"coreStartIdentity\":%llu,\"fixtureCloexec\":%s,\"childClosedFixtureBeforeExec\":%s,\"fixtureListenerBefore\":%s,\"fixtureListenerDuring\":%s,\"coreListenerDuring\":%s,\"fixtureInodeBefore\":%llu,\"fixtureInodeDuring\":%llu,\"coreListenerInode\":%llu,\"fixtureInodeAfter\":%llu,\"coreStopped\":%s,\"fixtureListenerAfterCoreStop\":%s,\"fixtureRespondsAfterCoreStop\":%s,\"foreignFixtureSignalled\":false,\"rebindPolicyChanged\":false}\n",
      measurement_complete ? "true" : "false", co_bind ? "true" : "false", port, (long)getpid(), (long)core, core_start,
      fixture_cloexec ? "true" : "false", child_closed_fixture ? "true" : "false", foreign_before ? "true" : "false", foreign_during ? "true" : "false", core_listens ? "true" : "false", fixture_inode_before, fixture_inode_during, core_inode, fixture_inode_after, core_stopped ? "true" : "false", foreign_after ? "true" : "false", responds ? "true" : "false");
  /* The fixture owner closes its own resource only after all preservation checks. */
  close(fixture); return measurement_complete ? 0 : 1;
}
