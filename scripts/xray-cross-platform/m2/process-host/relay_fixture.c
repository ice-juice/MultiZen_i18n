#define _GNU_SOURCE
/* Controlled core-shaped test child, explicitly never treated as official Xray. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static char report_path[1024];
static pthread_mutex_t report_mutex=PTHREAD_MUTEX_INITIALIZER;
static int send_all(int fd,const void *bytes,size_t length) {
  const char *p=bytes;
  while(length) {
    ssize_t n=write(fd,p,length);
    if(n>0){p+=n;length-=(size_t)n;}
    else if(n==0||errno!=EINTR)return -1;
  }
  return 0;
}
static int extract_string(const char *json,const char *field,char *out,size_t capacity) {
  char key[80];snprintf(key,sizeof key,"\"%s\"",field);const char *p=strstr(json,key);if(!p)return -1;
  p+=strlen(key);while(*p==' '||*p==':'||*p=='\t')p++;if(*p++!='\"')return -1;
  size_t size=0;while(*p&&*p!='\"'){if(*p=='\\'||size+1>=capacity)return -1;out[size++]=*p++;}
  if(*p!='\"')return -1;
  out[size]=0;
  return 0;
}
static void record(char mode,size_t size,uint64_t digest) {
  pthread_mutex_lock(&report_mutex);
  FILE *file=fopen(report_path,"a");if(file){fprintf(file,"{\"mode\":\"%c\",\"bytes\":%zu,\"fnv64\":\"%016llx\",\"requestFin\":true}\n",mode,size,(unsigned long long)digest);fclose(file);}
  pthread_mutex_unlock(&report_mutex);
}
static void *connection(void *data) {
  int fd=(int)(intptr_t)data;unsigned char mode;
  if(read(fd,&mode,1)!=1){close(fd);return NULL;}
  if(mode=='G') {
    char header[8192];size_t size=0;header[size++]='G';
    while(size<sizeof header-1){ssize_t n=read(fd,header+size,1);if(n!=1)break;size++;header[size]=0;if(strstr(header,"\r\n\r\n"))break;}
    const char reply[]="HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    (void)send_all(fd,reply,sizeof reply-1);close(fd);return NULL;
  }
  if(mode!='C'&&mode!='S'&&mode!='B'){close(fd);return NULL;}
  if(mode=='S') {const char greeting[]="SERVER_FIN";uint32_t length=htonl(sizeof greeting-1);if(send_all(fd,&length,4)||send_all(fd,greeting,sizeof greeting-1)){close(fd);return NULL;}shutdown(fd,SHUT_WR);}
  if(mode=='B') {int small=1024;setsockopt(fd,SOL_SOCKET,SO_RCVBUF,&small,sizeof small);struct timespec delay={0,500000000};nanosleep(&delay,NULL);}
  const size_t capacity=8*1024*1024;unsigned char *payload=malloc(capacity);if(!payload){close(fd);return NULL;}
  size_t size=0;bool_eof:
  while(size<capacity) {ssize_t n=read(fd,payload+size,capacity-size);if(n>0)size+=(size_t)n;else if(n==0)break;else if(errno==EINTR)goto bool_eof;else {free(payload);close(fd);return NULL;}}
  uint64_t hash=UINT64_C(14695981039346656037);for(size_t i=0;i<size;i++){hash^=payload[i];hash*=UINT64_C(1099511628211);}
  record((char)mode,size,hash);
  if(mode!='S'){uint32_t length=htonl((uint32_t)size);if(send_all(fd,&length,4)==0)(void)send_all(fd,payload,size);shutdown(fd,SHUT_WR);}
  free(payload);close(fd);return NULL;
}
int main(int argc,char **argv) {
  signal(SIGPIPE,SIG_IGN);char config[65537];size_t used=0;
  while(used<sizeof config-1){ssize_t n=read(0,config+used,sizeof config-1-used);if(n>0)used+=(size_t)n;else if(n==0)break;else if(errno!=EINTR)return 2;}config[used]=0;
  for(int i=1;i<argc;i++)if(!strcmp(argv[i],"-test"))return 0;
  char path[108];if(extract_string(config,"listen",path,sizeof path)||extract_string(config,"fixtureReport",report_path,sizeof report_path))return 3;
  char *mode=strrchr(path,',');if(mode)*mode=0;
  int fd=socket(AF_UNIX,SOCK_STREAM,0);if(fd<0)return 4;
  struct sockaddr_un address={0};address.sun_family=AF_UNIX;memcpy(address.sun_path,path,strlen(path)+1);
  if(bind(fd,(struct sockaddr*)&address,sizeof address)||chmod(path,0600)||listen(fd,256))return 5;
  for(;;){int accepted=accept(fd,NULL,NULL);if(accepted<0){if(errno==EINTR)continue;return 6;}pthread_t thread;if(pthread_create(&thread,NULL,connection,(void*)(intptr_t)accepted)){close(accepted);continue;}pthread_detach(thread);}
}
