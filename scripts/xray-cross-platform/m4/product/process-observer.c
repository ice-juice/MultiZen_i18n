/* Read-only, exact-PID observer for packaged-product acceptance. No signals. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <limits.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <sys/proc_info.h>
#endif

static void quoted(const char *s) {
  putchar('"');
  for (const unsigned char *p=(const unsigned char *)s;*p;p++) {
    if (*p=='"'||*p=='\\') {putchar('\\');putchar(*p);}
    else if (*p<32) printf("\\u%04x",*p);
    else putchar(*p);
  }
  putchar('"');
}
int main(int argc,char **argv) {
  if(argc!=2)return 2;
  char *end=NULL;errno=0;long value=strtol(argv[1],&end,10);
  if(errno||!end||*end||value<=1||value>INT_MAX)return 2;
  pid_t pid=(pid_t)value,ppid=0;char path[4096]={0};
#ifdef __APPLE__
  struct proc_bsdinfo info;
  if(proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,sizeof(info))!=(int)sizeof(info))return 3;
  ppid=(pid_t)info.pbi_ppid;
  if(proc_pidpath(pid,path,sizeof(path))<=0)return 4;
#else
  char file[128],line[8192];snprintf(file,sizeof(file),"/proc/%d/stat",pid);
  FILE *f=fopen(file,"r");if(!f)return 3;
  if(!fgets(line,sizeof(line),f)){fclose(f);return 3;}fclose(f);
  char *tail=strrchr(line,')');char state=0;int parent=0;
  if(!tail||sscanf(tail+1," %c %d",&state,&parent)!=2)return 3;
  ppid=(pid_t)parent;snprintf(file,sizeof(file),"/proc/%d/exe",pid);
  ssize_t count=readlink(file,path,sizeof(path)-1);if(count<=0)return 4;path[count]=0;
#endif
  printf("{\"pid\":%d,\"ppid\":%d,\"executable\":",pid,ppid);quoted(path);printf(",\"children\":[");
  int separator=0;
#ifdef __APPLE__
  pid_t children[1024];int size=proc_listpids(PROC_PPID_ONLY,(uint32_t)pid,children,sizeof(children));
  if(size<0||size==(int)sizeof(children))return 5;
  for(int i=0;i<size/(int)sizeof(pid_t);i++)if(children[i]>1) {printf("%s%d",separator?",":"",children[i]);separator=1;}
#else
  snprintf(file,sizeof(file),"/proc/%d/task/%d/children",pid,pid);f=fopen(file,"r");if(!f)return 5;
  int child=0;while(fscanf(f,"%d",&child)==1){printf("%s%d",separator?",":"",child);separator=1;}fclose(f);
#endif
  puts("]}");return 0;
}
