/* Test-only legacy Keychain observer/provisioner. No private Security APIs. */
#define _DARWIN_C_SOURCE
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <Security/SecAccess.h>
#include <Security/SecACL.h>
#include <Security/SecTrustedApplication.h>
#include <Security/cssmapple.h>
#include <CommonCrypto/CommonDigest.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <sys/proc_info.h>
#include <libproc.h>
#include <unistd.h>
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <arpa/inet.h>
#include <signal.h>

static CFMutableDictionaryRef config;
static char root[PATH_MAX], kcpath[PATH_MAX], label[128];
static unsigned subject_nodes;
/* SDK-independent erasure: observable volatile stores cannot be optimized out. */
static void erase_secret(void *bytes,size_t length) { volatile unsigned char *p=bytes;while(length--)*p++=0; }
static void fail(const char *code, long status) { fprintf(stderr,"KEYCHAIN_FIXTURE:%s:%ld\n",code,status); exit(1); }
static void ok(OSStatus value,const char *code) { if(value!=errSecSuccess)fail(code,value); }
static void require(int value,const char *code) { if(!value)fail(code,0); }
static CFMutableDictionaryRef dict(void) { return CFDictionaryCreateMutable(NULL,0,&kCFTypeDictionaryKeyCallBacks,&kCFTypeDictionaryValueCallBacks); }
static CFMutableArrayRef array(void) { return CFArrayCreateMutable(NULL,0,&kCFTypeArrayCallBacks); }
static CFStringRef str(const char *s) { CFStringRef v=CFStringCreateWithCString(NULL,s,kCFStringEncodingUTF8);require(v!=NULL,"UTF8");return v; }
static void set(CFMutableDictionaryRef d,const char *key,CFTypeRef value) { require(value!=NULL,"NULL_VALUE");CFStringRef k=str(key);CFDictionarySetValue(d,k,value);CFRelease(k); }
static void textv(CFMutableDictionaryRef d,const char *key,const char *value) { CFStringRef s=str(value);set(d,key,s);CFRelease(s); }
static void number(CFMutableDictionaryRef d,const char *key,int64_t n) { CFNumberRef v=CFNumberCreate(NULL,kCFNumberSInt64Type,&n);set(d,key,v);CFRelease(v); }
static void boolean(CFMutableDictionaryRef d,const char *key,int yes) { set(d,key,yes?kCFBooleanTrue:kCFBooleanFalse); }
static CFTypeRef get(CFDictionaryRef d,const char *key) { CFStringRef k=str(key);CFTypeRef v=CFDictionaryGetValue(d,k);CFRelease(k);require(v!=NULL,"MANIFEST_FIELD");return v; }
static void stringbuf(CFTypeRef v,char *out,size_t size) { require(v&&CFGetTypeID(v)==CFStringGetTypeID(),"STRING_REQUIRED");require(CFStringGetCString(v,out,(CFIndex)size,kCFStringEncodingUTF8),"STRING_LIMIT"); }
static void quoted(const char *s) { putchar('"');for(const unsigned char *p=(const unsigned char*)s;*p;p++){if(*p=='"'||*p=='\\'){putchar('\\');putchar(*p);}else if(*p<32)printf("\\u%04x",*p);else putchar(*p);}putchar('"'); }
static void json(CFTypeRef v,unsigned depth) {
  require(depth<32,"JSON_DEPTH");CFTypeID t=CFGetTypeID(v);
  if(t==CFStringGetTypeID()){CFIndex size=CFStringGetMaximumSizeForEncoding(CFStringGetLength(v),kCFStringEncodingUTF8)+1;require(size<1048576,"JSON_STRING_LIMIT");char *b=calloc((size_t)size,1);require(b!=NULL,"ALLOC");stringbuf(v,b,(size_t)size);quoted(b);free(b);}
  else if(t==CFBooleanGetTypeID())fputs(CFBooleanGetValue(v)?"true":"false",stdout);
  else if(t==CFNumberGetTypeID()){int64_t n=0;require(CFNumberGetValue(v,kCFNumberSInt64Type,&n),"JSON_NUMBER");printf("%lld",(long long)n);}
  else if(t==CFArrayGetTypeID()){putchar('[');for(CFIndex i=0;i<CFArrayGetCount(v);i++){if(i)putchar(',');json(CFArrayGetValueAtIndex(v,i),depth+1);}putchar(']');}
  else if(t==CFDictionaryGetTypeID()){CFIndex n=CFDictionaryGetCount(v);require(n<1024,"JSON_DICT_LIMIT");const void **k=calloc((size_t)n+1,sizeof(void*)),**x=calloc((size_t)n+1,sizeof(void*));require(k&&x,"ALLOC");CFDictionaryGetKeysAndValues(v,k,x);putchar('{');for(CFIndex i=0;i<n;i++){if(i)putchar(',');json(k[i],depth+1);putchar(':');json(x[i],depth+1);}putchar('}');free(k);free(x);}
  else fail("JSON_UNSUPPORTED_TYPE",(long)t);
}
static CFStringRef hexstr(const void *bytes,size_t size) { require(size<=65536,"DATA_LIMIT");char *b=calloc(size*2+1,1);require(b!=NULL,"ALLOC");for(size_t i=0;i<size;i++)snprintf(b+i*2,3,"%02x",((const unsigned char*)bytes)[i]);CFStringRef s=str(b);free(b);return s; }
static CFStringRef digest(const void *bytes,size_t size) { unsigned char b[CC_SHA256_DIGEST_LENGTH];CC_SHA256(bytes,(CC_LONG)size,b);return hexstr(b,sizeof(b)); }
static CFDictionaryRef readplist(const char *path) {
  struct stat st;require(lstat(path,&st)==0&&S_ISREG(st.st_mode)&&st.st_nlink==1&&st.st_uid==getuid()&&(st.st_mode&077)==0,"PRIVATE_MANIFEST_REQUIRED");
  require(st.st_size>0&&st.st_size<1048576,"MANIFEST_LIMIT");int fd=open(path,O_RDONLY|O_NOFOLLOW);struct stat opened;require(fd>=0&&fstat(fd,&opened)==0&&opened.st_dev==st.st_dev&&opened.st_ino==st.st_ino&&opened.st_uid==st.st_uid&&opened.st_mode==st.st_mode&&opened.st_nlink==st.st_nlink&&opened.st_size==st.st_size,"MANIFEST_OPEN_IDENTITY");FILE *f=fdopen(fd,"rb");require(f!=NULL,"MANIFEST_OPEN");unsigned char *b=malloc((size_t)st.st_size);require(b!=NULL,"ALLOC");require(fread(b,1,(size_t)st.st_size,f)==(size_t)st.st_size&&fgetc(f)==EOF&&!ferror(f),"MANIFEST_READ");fclose(f);
  CFDataRef data=CFDataCreate(NULL,b,st.st_size);free(b);CFPropertyListRef p=CFPropertyListCreateWithData(NULL,data,kCFPropertyListImmutable,NULL,NULL);CFRelease(data);require(p&&CFGetTypeID(p)==CFDictionaryGetTypeID(),"MANIFEST_PLIST");return p;
}
static CFDictionaryRef fileid(const char *input) {
  char canonical[PATH_MAX];struct stat st;require(realpath(input,canonical)!=NULL,"KEYCHAIN_CANONICAL_PATH");require(lstat(canonical,&st)==0&&S_ISREG(st.st_mode)&&st.st_nlink==1,"KEYCHAIN_ORDINARY_FILE");
  CFMutableDictionaryRef d=dict();textv(d,"path",canonical);textv(d,"apiPath",input);char n[64];snprintf(n,sizeof(n),"%llu",(unsigned long long)st.st_dev);textv(d,"dev",n);snprintf(n,sizeof(n),"%llu",(unsigned long long)st.st_ino);textv(d,"ino",n);number(d,"uid",st.st_uid);number(d,"mode",st.st_mode&0777);return d;
}
static CFDictionaryRef kcid(SecKeychainRef kc) { char p[PATH_MAX];UInt32 size=sizeof(p);ok(SecKeychainGetPath(kc,&size,p),"KEYCHAIN_GET_PATH");require(size<sizeof(p),"KEYCHAIN_PATH_LIMIT");p[size]=0;return fileid(p); }
/* These records authorize only the exact file returned by this create call.
 * The API-return -> durable-created-record interval remains UNKNOWN. */
static void markerpath(const char *name,char *out,size_t size) { int n=snprintf(out,size,"%s/%s",root,name);require(n>0&&(size_t)n<size,"MARKER_PATH_LIMIT"); }
static int64_t integer(CFDictionaryRef d,const char *key) { CFTypeRef v=get(d,key);int64_t n=0;require(CFGetTypeID(v)==CFNumberGetTypeID()&&CFNumberGetValue(v,kCFNumberSInt64Type,&n),"MARKER_INTEGER");return n; }
static void identity_diagnostic(const char *phase,const struct stat *st) {
  fprintf(stderr,"KEYCHAIN_FILE_IDENTITY:phase=%s uid=%llu mode=%04o nlink=%llu dev=%llu ino=%llu\n",phase,
    (unsigned long long)st->st_uid,(unsigned)(st->st_mode&07777),(unsigned long long)st->st_nlink,
    (unsigned long long)st->st_dev,(unsigned long long)st->st_ino);
}
static void same_file(const struct stat *a,const struct stat *b) {
  require(S_ISREG(b->st_mode)&&b->st_uid==getuid()&&b->st_nlink==1&&a->st_dev==b->st_dev&&a->st_ino==b->st_ino&&a->st_uid==b->st_uid,"CREATED_FILE_IDENTITY_CHANGED");
}
static void path_matches_fd(int fd,struct stat *out) {
  struct stat path;char canonical[PATH_MAX];require(fstat(fd,out)==0&&lstat(kcpath,&path)==0,"CREATED_FILE_STAT");same_file(out,&path);
  require(realpath(kcpath,canonical)&&!strcmp(canonical,kcpath),"CREATED_FILE_ALIAS");
}
static int created_fd(struct stat *out) {
  struct stat before;require(lstat(kcpath,&before)==0,"CREATED_FILE_LSTAT");identity_diagnostic("observed",&before);
  require(S_ISREG(before.st_mode)&&before.st_uid==getuid()&&before.st_nlink==1,"CREATED_FILE_OWNERSHIP");
  int fd=open(kcpath,O_RDONLY|O_NOFOLLOW);require(fd>=0,"CREATED_FILE_OPEN");path_matches_fd(fd,out);same_file(&before,out);return fd;
}
static CFDictionaryRef created_id(const struct stat *st) {
  CFMutableDictionaryRef id=dict();textv(id,"path",kcpath);textv(id,"apiPath",kcpath);char n[64];
  snprintf(n,sizeof(n),"%llu",(unsigned long long)st->st_dev);textv(id,"dev",n);snprintf(n,sizeof(n),"%llu",(unsigned long long)st->st_ino);textv(id,"ino",n);
  number(id,"uid",st->st_uid);number(id,"mode",st->st_mode&07777);number(id,"nlink",st->st_nlink);return id;
}
static CFMutableDictionaryRef marker_binding(const char *kind) {
  CFMutableDictionaryRef d=dict();number(d,"schemaVersion",1);textv(d,"kind",kind);textv(d,"keychainPath",kcpath);number(d,"uid",getuid());
  const char *keys[]={"configSha256ForHooks","helperSha256"};const char *names[]={"configSha256","helperSha256"};
  for(unsigned i=0;i<2;i++){char hash[65];stringbuf(get(config,keys[i]),hash,sizeof(hash));require(strlen(hash)==64&&strspn(hash,"0123456789abcdef")==64,"MARKER_BINDING_HASH");textv(d,names[i],hash);}
  char helper[PATH_MAX],actual[PROC_PIDPATHINFO_MAXSIZE];markerpath("mac-keychain-fixture",helper,sizeof(helper));require(proc_pidpath(getpid(),actual,sizeof(actual))>0&&!strcmp(actual,helper),"CREATION_EXACT_HELPER_IMAGE");
  int fd=open(helper,O_RDONLY|O_NOFOLLOW);struct stat st;require(fd>=0&&fstat(fd,&st)==0&&S_ISREG(st.st_mode)&&st.st_nlink==1&&st.st_uid==getuid()&&st.st_size>0&&st.st_size<67108864,"CREATION_HELPER_FILE");
  CC_SHA256_CTX ctx;CC_SHA256_Init(&ctx);unsigned char bytes[16384],hash[CC_SHA256_DIGEST_LENGTH];ssize_t size;off_t total=0;
  while((size=read(fd,bytes,sizeof(bytes)))>0){total+=size;require(total<=st.st_size,"CREATION_HELPER_SIZE_CHANGED");CC_SHA256_Update(&ctx,bytes,(CC_LONG)size);}
  require(size==0&&total==st.st_size,"CREATION_HELPER_READ");close(fd);CC_SHA256_Final(hash,&ctx);CFStringRef value=hexstr(hash,sizeof(hash));require(CFEqual(value,get(d,"helperSha256")),"CREATION_HELPER_CHANGED");CFRelease(value);return d;
}
static void write_marker(const char *name,CFDictionaryRef value) {
  char path[PATH_MAX];markerpath(name,path,sizeof(path));CFDataRef bytes=CFPropertyListCreateData(NULL,value,kCFPropertyListXMLFormat_v1_0,0,NULL);require(bytes&&CFDataGetLength(bytes)>0&&CFDataGetLength(bytes)<16384,"MARKER_SERIALIZATION");
  int fd=open(path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600);require(fd>=0,"MARKER_EXCLUSIVE_CREATE");struct stat st;require(fstat(fd,&st)==0&&S_ISREG(st.st_mode)&&st.st_uid==getuid()&&st.st_nlink==1&&(st.st_mode&07777)==0600,"MARKER_PRIVATE_FILE");
  CFIndex offset=0;while(offset<CFDataGetLength(bytes)){ssize_t n=write(fd,CFDataGetBytePtr(bytes)+offset,(size_t)(CFDataGetLength(bytes)-offset));if(n<0&&errno==EINTR)continue;require(n>0,"MARKER_WRITE");offset+=n;}
  require(fsync(fd)==0,"MARKER_FSYNC");require(close(fd)==0,"MARKER_CLOSE");CFRelease(bytes);int directory=open(root,O_RDONLY|O_DIRECTORY|O_NOFOLLOW);require(directory>=0,"MARKER_DIRECTORY_OPEN");require(fsync(directory)==0,"MARKER_DIRECTORY_FSYNC");close(directory);
}
static CFDictionaryRef bound_marker(const char *name,const char *kind) {
  char path[PATH_MAX];markerpath(name,path,sizeof(path));struct stat st;require(lstat(path,&st)==0&&st.st_size>0&&st.st_size<16384&&(st.st_mode&07777)==0600,"CREATION_MARKER_PRIVATE_FILE");CFDictionaryRef marker=readplist(path);CFMutableDictionaryRef expected=marker_binding(kind);
  const char *keys[]={"schemaVersion","kind","keychainPath","uid","configSha256","helperSha256"};for(unsigned i=0;i<6;i++)require(CFEqual(get(marker,keys[i]),get(expected,keys[i])),"CREATION_MARKER_BINDING_CHANGED");CFRelease(expected);return marker;
}
static void match_created_identity(CFDictionaryRef id,const struct stat *st) {
  require(id&&CFGetTypeID(id)==CFDictionaryGetTypeID(),"CREATED_IDENTITY_REQUIRED");
  CFDictionaryRef current=created_id(st);const char *keys[]={"path","apiPath","dev","ino","uid","nlink"};for(unsigned i=0;i<6;i++)require(CFEqual(get(id,keys[i]),get(current,keys[i])),"CREATION_MARKER_IDENTITY_CHANGED");
  require(integer(id,"mode")>=0&&integer(id,"mode")<=07777,"CREATION_MARKER_MODE");CFRelease(current);
}
static const char *transition_ops[]={"create-item","set-settings","partition"};
static void transition_name(unsigned step,int complete,char *name,size_t size) {
  require(step>=1&&step<=3,"TRANSITION_STEP");int n=snprintf(name,size,"keychain-%02u-%s-%s.plist",step,transition_ops[step-1],complete?"complete":"intent");require(n>0&&(size_t)n<size,"TRANSITION_NAME_LIMIT");
}
static int marker_exists(const char *name) {char p[PATH_MAX];markerpath(name,p,sizeof(p));struct stat st;if(lstat(p,&st)==0)return 1;require(errno==ENOENT,"TRANSITION_MARKER_STAT");return 0;}
static CFStringRef marker_hash(const char *name) {
  char p[PATH_MAX];markerpath(name,p,sizeof(p));int fd=open(p,O_RDONLY|O_NOFOLLOW);struct stat st;require(fd>=0&&fstat(fd,&st)==0&&S_ISREG(st.st_mode)&&st.st_uid==getuid()&&st.st_nlink==1&&(st.st_mode&07777)==0600&&st.st_size>0&&st.st_size<16384,"TRANSITION_HASH_FILE");
  unsigned char bytes[16384];ssize_t n=read(fd,bytes,(size_t)st.st_size);require(n==st.st_size,"TRANSITION_HASH_READ");unsigned char extra;require(read(fd,&extra,1)==0,"TRANSITION_HASH_SIZE");close(fd);return digest(bytes,(size_t)n);
}
static void item_metadata(CFDictionaryRef item) {
  require(CFGetTypeID(item)==CFDictionaryGetTypeID()&&integer(item,"itemCount")==1&&integer(item,"legacyItemCount")==0,"TRANSITION_UNIQUE_ITEM");char value[256];
  const char *keys[]={"service","account","label"},*expected[]={"MultiZen Safe Storage","MultiZen Key",label};for(unsigned i=0;i<3;i++){stringbuf(get(item,keys[i]),value,sizeof(value));require(!strcmp(value,expected[i]),"TRANSITION_ITEM_METADATA");}
  stringbuf(get(item,"persistentReferenceSha256"),value,sizeof(value));require(strlen(value)==64&&strspn(value,"0123456789abcdef")==64,"TRANSITION_ITEM_REFERENCE");require(CFGetTypeID(get(item,"acl"))==CFDictionaryGetTypeID(),"TRANSITION_ITEM_ACL");
}
static void transition_identity(CFDictionaryRef before,CFDictionaryRef after,CFTypeRef state) {
  require(CFGetTypeID(after)==CFDictionaryGetTypeID()&&integer(after,"mode")==0600&&integer(after,"nlink")==1,"TRANSITION_NEW_FILE_PERMISSIONS");
  const char *keys[]={"path","apiPath","dev","uid"};for(unsigned i=0;i<4;i++)require(CFEqual(get(before,keys[i]),get(after,keys[i])),"TRANSITION_FILE_BINDING_CHANGED");
  char disposition[32];stringbuf(state,disposition,sizeof(disposition));int same=CFEqual(get(before,"ino"),get(after,"ino"));require(!strcmp(disposition,same?"same-inode":"unlinked"),"TRANSITION_OLD_FILE_STATE");
}
static void partition_continuity(CFDictionaryRef before,CFDictionaryRef after,CFArrayRef expected) {
  require(CFGetTypeID(expected)==CFArrayGetTypeID()&&CFArrayGetCount(expected)==3,"TRANSITION_THREE_PARTITIONS");
  for(CFIndex i=0;i<3;i++){char value[64];stringbuf(CFArrayGetValueAtIndex(expected,i),value,sizeof(value));require(strlen(value)==47&&!strncmp(value,"cdhash:",7)&&strspn(value+7,"0123456789abcdef")==40,"TRANSITION_EXACT_PARTITION");for(CFIndex j=0;j<i;j++)require(!CFEqual(CFArrayGetValueAtIndex(expected,i),CFArrayGetValueAtIndex(expected,j)),"TRANSITION_UNIQUE_PARTITIONS");}
  CFDictionaryRef old=get(before,"acl"),next=get(after,"acl");require(CFEqual(get(old,"owner"),get(next,"owner")),"PARTITION_OWNER_CHANGED");CFDictionaryRef previousDecrypt=NULL;CFDictionaryRef sides[]={old,next};
  for(unsigned side=0;side<2;side++){CFArrayRef entries=get(sides[side],"entries");require(CFGetTypeID(entries)==CFArrayGetTypeID()&&CFArrayGetCount(entries)>=2&&CFArrayGetCount(entries)<=3,"PARTITION_ACL_SHAPE");unsigned decrypt=0,partition=0,integrity=0;
  for(CFIndex i=0;i<CFArrayGetCount(entries);i++){CFDictionaryRef e=CFArrayGetValueAtIndex(entries,i);CFArrayRef rights=get(e,"authorizations");require(CFEqual(get(e,"delegate"),kCFBooleanFalse)&&CFGetTypeID(rights)==CFArrayGetTypeID()&&CFArrayGetCount(rights)==1,"PARTITION_ENTRY_SHAPE");char name[32];stringbuf(CFArrayGetValueAtIndex(rights,0),name,sizeof(name));CFDictionaryRef subject=get(e,"subject");
    if(!strcmp(name,"DECRYPT")){if(side==0)previousDecrypt=e;else require(previousDecrypt&&CFEqual(e,previousDecrypt),"PARTITION_DECRYPT_CHANGED");decrypt++;}
    else if(!strcmp(name,"PARTITION_ID")){partition++;char kind[32];stringbuf(get(subject,"kind"),kind,sizeof(kind));require(!strcmp(kind,"PARTITION"),"PARTITION_SUBJECT_CHANGED");CFDictionaryRef payload=get(subject,"payload");require(CFGetTypeID(payload)==CFDictionaryGetTypeID()&&CFDictionaryGetCount(payload)==1,"PARTITION_PAYLOAD_CHANGED");CFArrayRef actual=get(payload,"Partitions");require(CFGetTypeID(actual)==CFArrayGetTypeID()&&CFArrayGetCount(actual)==3,"PARTITION_COUNT_CHANGED");for(CFIndex j=0;j<3;j++){unsigned found=0;for(CFIndex k=0;k<3;k++)if(CFEqual(CFArrayGetValueAtIndex(actual,k),CFArrayGetValueAtIndex(expected,j)))found++;require(found==1,"PARTITION_VALUE_CHANGED");}}
    else{require(!strcmp(name,"INTEGRITY"),"PARTITION_UNKNOWN_RIGHT");char kind[32];stringbuf(get(subject,"kind"),kind,sizeof(kind));require(!strcmp(kind,"INTEGRITY"),"PARTITION_INTEGRITY_SUBJECT");integrity++;}}
  require(decrypt==1&&partition==1&&integrity<=1,"PARTITION_EXACT_ENTRIES");}
}
static CFDictionaryRef creation_record(void) {
  CFDictionaryRef intent=bound_marker("keychain-create-intent.plist","M6_PRIVATE_KEYCHAIN_CREATE_INTENT");CFRelease(intent);
  CFDictionaryRef initial=bound_marker("created-keychain.plist","M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY");require(CFEqual(get(initial,"apiReturnedSuccess"),kCFBooleanTrue),"CREATE_API_SUCCESS_REQUIRED");CFMutableDictionaryRef marker=CFDictionaryCreateMutableCopy(NULL,0,initial);CFRelease(initial);
  CFMutableDictionaryRef previous=CFDictionaryCreateMutableCopy(NULL,0,get(marker,"identity"));number(previous,"mode",0600);CFStringRef parentHash=marker_hash("created-keychain.plist");unsigned count=0;int ended=0;CFDictionaryRef previousItem=NULL;
  for(unsigned step=1;step<=3;step++){
    char iname[96],cname[96];transition_name(step,0,iname,sizeof(iname));transition_name(step,1,cname,sizeof(cname));int hasIntent=marker_exists(iname),hasComplete=marker_exists(cname);
    if(!hasIntent&&!hasComplete){ended=1;continue;}require(!ended&&hasIntent&&hasComplete,"PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN");
    CFDictionaryRef start=bound_marker(iname,"M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT"),finish=bound_marker(cname,"M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE");CFStringRef ihash=marker_hash(iname),op=str(transition_ops[step-1]);
    CFDictionaryRef records[]={start,finish};for(unsigned j=0;j<2;j++)require(integer(records[j],"step")==step&&CFEqual(get(records[j],"operation"),op)&&CFEqual(get(records[j],"previousRecordSha256"),parentHash)&&CFEqual(get(records[j],"previousIdentity"),previous),"TRANSITION_CHAIN_CHANGED");
    require(CFEqual(get(finish,"intentSha256"),ihash)&&CFEqual(get(finish,"apiSucceeded"),kCFBooleanTrue)&&CFEqual(get(finish,"semanticChecksPassed"),kCFBooleanTrue),"TRANSITION_COMPLETION_UNVERIFIED");CFRelease(op);CFRelease(ihash);
    CFDictionaryRef after=get(finish,"identity"),item=get(finish,"itemAfter");transition_identity(previous,after,get(finish,"previousFileState"));item_metadata(item);
    if(step==1)require(CFEqual(get(item,"acl"),get(start,"expectedAcl")),"CREATED_ITEM_ACL_CHANGED");
    else{require(previousItem&&CFEqual(get(start,"itemBefore"),previousItem)&&CFEqual(get(item,"persistentReferenceSha256"),get(previousItem,"persistentReferenceSha256")),"TRANSITION_ITEM_IDENTITY_CHANGED");if(step==2){require(CFEqual(item,previousItem),"SETTINGS_CHANGED_ITEM");CFDictionaryRef settings=get(finish,"settingsAfter");require(CFEqual(get(settings,"noTimeout"),kCFBooleanTrue)&&CFEqual(get(settings,"lockOnSleep"),kCFBooleanFalse),"TRANSITION_TIMEOUT_CHANGED");}else partition_continuity(previousItem,item,get(start,"expectedPartitions"));}
    if(previousItem)CFRelease(previousItem);previousItem=item;CFRetain(previousItem);CFRelease(previous);previous=CFDictionaryCreateMutableCopy(NULL,0,after);set(marker,"identity",previous);CFRelease(parentHash);parentHash=marker_hash(cname);CFRelease(start);CFRelease(finish);count=step;
  }
  if(previousItem)CFRelease(previousItem);CFRelease(previous);CFRelease(parentHash);number(marker,"chainCount",count);return marker;
}
static CFDictionaryRef secure_created(void) {
  CFDictionaryRef marker=creation_record();
  CFDictionaryRef id=get(marker,"identity");require(CFGetTypeID(id)==CFDictionaryGetTypeID(),"CREATED_IDENTITY_REQUIRED");struct stat before,after;int fd=created_fd(&before);match_created_identity(id,&before);
  require((before.st_mode&07777)==0600||(int64_t)(before.st_mode&07777)==integer(id,"mode"),"PRIVATE_CREATED_MODE_DRIFT");
  /* No path chmod, and no repair in privatekc/audit. The marker is durable first. */
  require(fchmod(fd,0600)==0,"CREATED_FILE_CHMOD");path_matches_fd(fd,&after);same_file(&before,&after);require((after.st_mode&07777)==0600,"PRIVATE_KEYCHAIN_PERMISSIONS");require(fsync(fd)==0,"CREATED_FILE_FSYNC");identity_diagnostic("secured",&after);close(fd);
  CFMutableDictionaryRef result=dict();textv(result,"status","PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS");set(result,"createdIdentity",id);number(result,"observedMode",integer(id,"mode"));number(result,"securedMode",after.st_mode&07777);
  CFDictionaryRef current=fileid(kcpath);require(CFEqual(get(current,"dev"),get(id,"dev"))&&CFEqual(get(current,"ino"),get(id,"ino"))&&integer(current,"mode")==0600,"SECURED_FILE_IDENTITY_CHANGED");set(result,"keychain",current);CFRelease(current);CFRelease(marker);return result;
}
static CFArrayRef listid(CFArrayRef refs) { CFMutableArrayRef a=array();require(CFArrayGetCount(refs)<=64,"KEYCHAIN_LIST_LIMIT");for(CFIndex i=0;i<CFArrayGetCount(refs);i++){CFDictionaryRef d=kcid((SecKeychainRef)CFArrayGetValueAtIndex(refs,i));CFArrayAppendValue(a,d);CFRelease(d);}return a; }
static CFDictionaryRef snapshot(void) {
  CFMutableDictionaryRef d=dict();SecKeychainRef kc=NULL;ok(SecKeychainCopyDomainDefault(kSecPreferencesDomainUser,&kc),"USER_DEFAULT");CFDictionaryRef x=kcid(kc);set(d,"userDefault",x);CFRelease(x);CFRelease(kc);
  ok(SecKeychainCopyDefault(&kc),"EFFECTIVE_DEFAULT");x=kcid(kc);set(d,"effectiveDefault",x);CFRelease(x);CFRelease(kc);
  SecPreferencesDomain domains[]={kSecPreferencesDomainUser,kSecPreferencesDomainCommon,kSecPreferencesDomainSystem,kSecPreferencesDomainDynamic};const char *names[]={"user","common","system","dynamic"};
  for(int i=0;i<4;i++){CFArrayRef refs=NULL;ok(SecKeychainCopyDomainSearchList(domains[i],&refs),"DOMAIN_SEARCH_LIST");CFArrayRef a=listid(refs);set(d,names[i],a);CFRelease(a);CFRelease(refs);}
  CFArrayRef refs=NULL;ok(SecKeychainCopySearchList(&refs),"EFFECTIVE_SEARCH_LIST");CFArrayRef a=listid(refs);set(d,"effective",a);CFRelease(a);CFRelease(refs);return d;
}
static SecKeychainRef privatekc(void) { CFDictionaryRef id=fileid(kcpath);char p[PATH_MAX];stringbuf(get(id,"path"),p,sizeof(p));require(!strcmp(p,kcpath),"PRIVATE_KEYCHAIN_ALIAS");CFRelease(id);struct stat st;require(!lstat(kcpath,&st),"PRIVATE_KEYCHAIN_STAT");identity_diagnostic("audit",&st);require(st.st_uid==getuid()&&(st.st_mode&07777)==0600,"PRIVATE_KEYCHAIN_PERMISSIONS");SecKeychainRef kc=NULL;ok(SecKeychainOpen(kcpath,&kc),"OPEN_PRIVATE_KEYCHAIN");return kc; }
static CFArrayRef identities(void) {
  CFArrayRef bundles=get(config,"bundles");require(CFGetTypeID(bundles)==CFArrayGetTypeID()&&CFArrayGetCount(bundles)==3,"THREE_BUNDLES_REQUIRED");CFMutableArrayRef result=array();
  for(CFIndex i=0;i<3;i++){
    CFDictionaryRef row=CFArrayGetValueAtIndex(bundles,i);char path[PATH_MAX];stringbuf(get(row,"bundle"),path,sizeof(path));char rp[PATH_MAX];require(realpath(path,rp)&&!strcmp(path,rp),"BUNDLE_ALIAS");
    CFURLRef url=CFURLCreateFromFileSystemRepresentation(NULL,(const UInt8*)path,(CFIndex)strlen(path),true);SecStaticCodeRef code=NULL;ok(SecStaticCodeCreateWithPath(url,kSecCSDefaultFlags,&code),"STATIC_CODE");CFRelease(url);
    ok(SecStaticCodeCheckValidity(code,kSecCSStrictValidate|kSecCSCheckAllArchitectures|kSecCSCheckNestedCode,NULL),"STRICT_SIGNATURE");CFDictionaryRef info=NULL;ok(SecCodeCopySigningInformation(code,kSecCSSigningInformation,&info),"SIGNING_INFO");
    CFNumberRef flags=CFDictionaryGetValue(info,kSecCodeInfoFlags);int64_t flag=0;require(flags&&CFNumberGetValue(flags,kCFNumberSInt64Type,&flag),"SIGNING_FLAGS");
    CFDataRef cd=CFDictionaryGetValue(info,kSecCodeInfoUnique);require(cd&&CFGetTypeID(cd)==CFDataGetTypeID()&&CFDataGetLength(cd)==20,"NATIVE_CDHASH");SecRequirementRef req=NULL;ok(SecCodeCopyDesignatedRequirement(code,kSecCSDefaultFlags,&req),"DESIGNATED_REQUIREMENT");CFDataRef data=NULL;CFStringRef reqtext=NULL;ok(SecRequirementCopyData(req,0,&data),"DR_DATA");ok(SecRequirementCopyString(req,0,&reqtext),"DR_TEXT");
    CFMutableDictionaryRef out=dict();set(out,"role",get(row,"role"));textv(out,"bundle",path);boolean(out,"signatureValid",1);boolean(out,"adHoc",(flag&2)!=0);number(out,"signatureFlags",flag);set(out,"identifier",CFDictionaryGetValue(info,kSecCodeInfoIdentifier));
    CFStringRef h=hexstr(CFDataGetBytePtr(cd),(size_t)CFDataGetLength(cd));set(out,"cdhash",h);CFRelease(h);h=hexstr(CFDataGetBytePtr(data),(size_t)CFDataGetLength(data));set(out,"requirementHex",h);CFRelease(h);h=digest(CFDataGetBytePtr(data),(size_t)CFDataGetLength(data));set(out,"requirementSha256",h);CFRelease(h);set(out,"requirementText",reqtext);CFArrayAppendValue(result,out);
    CFRelease(out);CFRelease(reqtext);CFRelease(data);CFRelease(req);CFRelease(info);CFRelease(code);
  }return result;
}
static const char *subjectname(uint32 t) { switch(t){case CSSM_ACL_SUBJECT_TYPE_THRESHOLD:return "THRESHOLD";case CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE:return "CODE_SIGNATURE";case CSSM_ACL_SUBJECT_TYPE_KEYCHAIN_PROMPT:return "PROMPT";case CSSM_ACL_SUBJECT_TYPE_PARTITION:return "PARTITION";case CSSM_ACL_SUBJECT_TYPE_ANY:return "ANY";default:return "UNKNOWN";} }
static CFDictionaryRef subject(const CSSM_LIST *list,unsigned depth,int integrity) {
  require(depth<8&&++subject_nodes<256,"ACL_STRUCTURE_LIMIT");require(list&&list->Head,"ACL_EMPTY_LIST");CFMutableDictionaryRef d=dict();CFMutableArrayRef slots=array();unsigned count=0;CSSM_LIST_ELEMENT *head=list->Head;
  require(head->ElementType==CSSM_LIST_ELEMENT_WORDID,"ACL_TYPE_WORD_REQUIRED");textv(d,"kind",integrity?"INTEGRITY":subjectname(head->WordID));number(d,"type",head->WordID);
  if(head->WordID==CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE)boolean(d,"signatureTypeSupported",head->NextElement&&head->NextElement->ElementType==CSSM_LIST_ELEMENT_WORDID&&head->NextElement->WordID==CSSM_ACL_CODE_SIGNATURE_OSX);
  for(CSSM_LIST_ELEMENT *p=head;p;p=p->NextElement){require(++count<=32,"ACL_LIST_LIMIT");CFMutableDictionaryRef v=dict();if(p->ElementType==CSSM_LIST_ELEMENT_WORDID)number(v,"word",p->WordID);
    else if(p->ElementType==CSSM_LIST_ELEMENT_DATUM){CFStringRef h=hexstr(p->Element.Word.Data,(size_t)p->Element.Word.Length);set(v,"data",h);CFRelease(h);
      if(head->WordID==CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE&&count==5){CFDataRef b=CFDataCreate(NULL,p->Element.Word.Data,(CFIndex)p->Element.Word.Length);SecRequirementRef req=NULL;OSStatus status=SecRequirementCreateWithData(b,0,&req);boolean(d,"requirementValid",status==0);if(req)CFRelease(req);CFRelease(b);}
      if(head->WordID==CSSM_ACL_SUBJECT_TYPE_PARTITION&&count==2&&!integrity){CFDataRef b=CFDataCreate(NULL,p->Element.Word.Data,(CFIndex)p->Element.Word.Length);CFPropertyListRef payload=CFPropertyListCreateWithData(NULL,b,kCFPropertyListImmutable,NULL,NULL);CFRelease(b);require(payload&&CFGetTypeID(payload)==CFDictionaryGetTypeID(),"PARTITION_PAYLOAD");set(d,"payload",payload);CFRelease(payload);}}
    else if(p->ElementType==CSSM_LIST_ELEMENT_SUBLIST){CFDictionaryRef s=subject(&p->Element.Sublist,depth+1,0);set(v,"list",s);CFRelease(s);}else fail("UNKNOWN_ACL_ELEMENT",p->ElementType);
    CFArrayAppendValue(slots,v);CFRelease(v);
  }set(d,"slots",slots);CFRelease(slots);return d;
}
static const char *rightname(uint32 t) { switch(t){case CSSM_ACL_AUTHORIZATION_DECRYPT:return "DECRYPT";case CSSM_ACL_AUTHORIZATION_ENCRYPT:return "ENCRYPT";case CSSM_ACL_AUTHORIZATION_ANY:return "ANY";case CSSM_ACL_AUTHORIZATION_PARTITION_ID:return "PARTITION_ID";case CSSM_ACL_AUTHORIZATION_INTEGRITY:return "INTEGRITY";case CSSM_ACL_AUTHORIZATION_CHANGE_ACL:return "CHANGE_ACL";default:return "UNKNOWN";} }
static CFDictionaryRef access_acl(SecAccessRef access) {
  CSSM_ACL_OWNER_PROTOTYPE *owner=NULL;CSSM_ACL_ENTRY_INFO *entries=NULL;uint32 count=0;ok(SecAccessGetOwnerAndACL(access,&owner,&count,&entries),"COPY_RAW_ACL");require(owner&&count<=16,"ACL_COUNT_LIMIT");subject_nodes=0;
  CFMutableDictionaryRef d=dict(),o=dict();boolean(o,"delegate",owner->Delegate!=0);CFDictionaryRef s=subject(&owner->TypedSubject,0,0);set(o,"subject",s);CFRelease(s);set(d,"owner",o);CFRelease(o);CFMutableArrayRef a=array();
  for(uint32 i=0;i<count;i++){CSSM_ACL_ENTRY_PROTOTYPE *entry=&entries[i].EntryPublicInfo;CFMutableDictionaryRef e=dict();boolean(e,"delegate",entry->Delegate!=0);CFMutableArrayRef rights=array();require(entry->Authorization.NumberOfAuthTags<=16,"ACL_RIGHT_LIMIT");int integrity=0;
    for(uint32 j=0;j<entry->Authorization.NumberOfAuthTags;j++){uint32 tag=entry->Authorization.AuthTags[j];CFStringRef name=str(rightname(tag));CFArrayAppendValue(rights,name);CFRelease(name);if(tag==CSSM_ACL_AUTHORIZATION_INTEGRITY)integrity=1;}
    set(e,"authorizations",rights);CFRelease(rights);s=subject(&entry->TypedSubject,0,integrity);set(e,"subject",s);CFRelease(s);CFArrayAppendValue(a,e);CFRelease(e);}
  set(d,"entries",a);CFRelease(a);
  /* Public legacy getter allocates owner and ACL arrays as independent chunks. */
  free(owner);free(entries);return d;
}
static CFDictionaryRef aclof(SecKeychainItemRef item) {
  SecAccessRef access=NULL;ok(SecKeychainItemCopyAccess(item,&access),"COPY_ACCESS");CFDictionaryRef result=access_acl(access);CFRelease(access);return result;
}
/* Access::copySecACLs includes its owner component. A non-null empty app list
 * is prompt-only, whereas NULL means allow-all. Never conflate those forms. */
enum { R_CHANGE=1,R_ENCRYPT=2,R_DECRYPT=4,R_SIGN=8,R_MAC=16,R_DERIVE=32,R_CLEAR=64,R_WRAPPED=128,R_UNKNOWN=256 };
static unsigned rights_mask(const CSSM_ACL_AUTHORIZATION_TAG *tags,uint32 count) {
  require(count>0&&count<=16,"TEMPLATE_RIGHT_COUNT");unsigned mask=0;
  for(uint32 i=0;i<count;i++){unsigned bit;
    switch(tags[i]){case CSSM_ACL_AUTHORIZATION_CHANGE_ACL:bit=R_CHANGE;break;case CSSM_ACL_AUTHORIZATION_ENCRYPT:bit=R_ENCRYPT;break;
      case CSSM_ACL_AUTHORIZATION_DECRYPT:bit=R_DECRYPT;break;case CSSM_ACL_AUTHORIZATION_SIGN:bit=R_SIGN;break;case CSSM_ACL_AUTHORIZATION_MAC:bit=R_MAC;break;
      case CSSM_ACL_AUTHORIZATION_DERIVE:bit=R_DERIVE;break;case CSSM_ACL_AUTHORIZATION_EXPORT_CLEAR:bit=R_CLEAR;break;case CSSM_ACL_AUTHORIZATION_EXPORT_WRAPPED:bit=R_WRAPPED;break;
      default:bit=R_UNKNOWN;break;}
    require(!(mask&bit),"TEMPLATE_DUPLICATE_RIGHT");mask|=bit;
  }return mask;
}
static CSSM_LIST_ELEMENT *list_slot(const CSSM_LIST *list,unsigned index) {
  CSSM_LIST_ELEMENT *node=list?list->Head:NULL;for(unsigned i=0;node&&i<index;i++)node=node->NextElement;require(node!=NULL,"TEMPLATE_SUBJECT_SLOT");return node;
}
static unsigned list_count(const CSSM_LIST *list) {
  unsigned count=0;for(CSSM_LIST_ELEMENT *node=list->Head;node;node=node->NextElement)require(++count<=16,"TEMPLATE_SUBJECT_BOUND");return count;
}
static void subject_word(const CSSM_LIST *list,unsigned index,CSSM_WORDID_TYPE value) {
  CSSM_LIST_ELEMENT *node=list_slot(list,index);require(node->ElementType==CSSM_LIST_ELEMENT_WORDID&&node->WordID==value,"TEMPLATE_SUBJECT_WORD");
}
static void template_subject(const CSSM_LIST *list,CFArrayRef expected) {
  CFIndex n=CFArrayGetCount(expected);require(n==0||n==3,"TEMPLATE_EXACT_APPLICATION_COUNT");
  require(list_count(list)==(unsigned)n+4,"TEMPLATE_SUBJECT_SHAPE");subject_word(list,0,CSSM_ACL_SUBJECT_TYPE_THRESHOLD);subject_word(list,1,1);subject_word(list,2,n==0?1:4);
  int matched[3]={0,0,0};
  for(CFIndex i=0;i<n;i++){
    CSSM_LIST_ELEMENT *slot=list_slot(list,(unsigned)i+3);require(slot->ElementType==CSSM_LIST_ELEMENT_SUBLIST,"TEMPLATE_SIGNED_APP_REQUIRED");CSSM_LIST *code=&slot->Element.Sublist;
    require(list_count(code)==5,"TEMPLATE_CODE_SHAPE");subject_word(code,0,CSSM_ACL_SUBJECT_TYPE_CODE_SIGNATURE);subject_word(code,1,CSSM_ACL_CODE_SIGNATURE_OSX);
    CSSM_LIST_ELEMENT *legacy=list_slot(code,2),*path=list_slot(code,3),*requirement=list_slot(code,4);
    require(legacy->ElementType==CSSM_LIST_ELEMENT_DATUM&&legacy->Element.Word.Length==20&&path->ElementType==CSSM_LIST_ELEMENT_DATUM&&path->Element.Word.Length>0&&path->Element.Word.Length<=4096,
      "TEMPLATE_CODE_METADATA");
    require(requirement->ElementType==CSSM_LIST_ELEMENT_DATUM&&requirement->Element.Word.Length>0&&requirement->Element.Word.Length<=32768,"TEMPLATE_CODE_REQUIREMENT");
    CFDataRef bytes=CFDataCreate(NULL,requirement->Element.Word.Data,(CFIndex)requirement->Element.Word.Length);SecRequirementRef req=NULL;ok(SecRequirementCreateWithData(bytes,0,&req),"TEMPLATE_VALID_REQUIREMENT");CFRelease(req);CFRelease(bytes);
    CFStringRef actual=hexstr(requirement->Element.Word.Data,(size_t)requirement->Element.Word.Length);int found=0;
    for(CFIndex j=0;j<n;j++)if(!matched[j]&&CFEqual(actual,CFArrayGetValueAtIndex(expected,j))){matched[j]=1;found=1;break;}
    CFRelease(actual);require(found,"TEMPLATE_EXACT_DESIGNATED_REQUIREMENTS");
  }
  CSSM_LIST_ELEMENT *last=list_slot(list,(unsigned)n+3);require(last->ElementType==CSSM_LIST_ELEMENT_SUBLIST,"TEMPLATE_PROMPT_REQUIRED");CSSM_LIST *prompt=&last->Element.Sublist;
  require(list_count(prompt)==3,"TEMPLATE_PROMPT_SHAPE");subject_word(prompt,0,CSSM_ACL_SUBJECT_TYPE_KEYCHAIN_PROMPT);
  CSSM_LIST_ELEMENT *flags=list_slot(prompt,1),*description=list_slot(prompt,2);require(flags->ElementType==CSSM_LIST_ELEMENT_DATUM&&flags->Element.Word.Length==sizeof(CSSM_ACL_KEYCHAIN_PROMPT_SELECTOR),"TEMPLATE_PROMPT_SELECTOR");
  CSSM_ACL_KEYCHAIN_PROMPT_SELECTOR selector;memcpy(&selector,flags->Element.Word.Data,sizeof(selector));require(selector.version==CSSM_ACL_KEYCHAIN_PROMPT_CURRENT_VERSION&&selector.flags==0,"TEMPLATE_DEFAULT_PROMPT_ONLY");
  require(description->ElementType==CSSM_LIST_ELEMENT_DATUM&&description->Element.Word.Length>0&&description->Element.Word.Length<=4096,"TEMPLATE_PROMPT_DESCRIPTION");
}
static void template_partition(const CSSM_LIST *list,CFDictionaryRef expected) {
  require(list_count(list)==2,"TEMPLATE_PARTITION_SHAPE");subject_word(list,0,CSSM_ACL_SUBJECT_TYPE_PARTITION);CSSM_LIST_ELEMENT *payload=list_slot(list,1);
  require(payload->ElementType==CSSM_LIST_ELEMENT_DATUM&&payload->Element.Word.Length>0&&payload->Element.Word.Length<4096,"TEMPLATE_PARTITION_PAYLOAD");
  CFDataRef data=CFDataCreate(NULL,payload->Element.Word.Data,(CFIndex)payload->Element.Word.Length);CFPropertyListRef actual=CFPropertyListCreateWithData(NULL,data,kCFPropertyListImmutable,NULL,NULL);CFRelease(data);
  require(actual&&CFGetTypeID(actual)==CFDictionaryGetTypeID()&&CFEqual(actual,expected),"TEMPLATE_EXACT_PARTITION_PAYLOAD");CFRelease(actual);
}
static SecAccessRef narrow_template(CFArrayRef trusted,CFArrayRef expected,CFArrayRef partitions,int probe,CFDictionaryRef *evidence) {
  const unsigned limitedMask=R_DECRYPT|R_SIGN|R_MAC|R_DERIVE|R_CLEAR|R_WRAPPED;
  require(trusted&&CFArrayGetCount(trusted)==3&&CFArrayGetCount(expected)==3,"TEMPLATE_THREE_EXPLICIT_APPLICATIONS");
  require(partitions&&CFArrayGetCount(partitions)==(probe?1:3),"TEMPLATE_EXACT_PARTITION_COUNT");
  for(CFIndex i=0;i<CFArrayGetCount(partitions);i++){char value[64];stringbuf(CFArrayGetValueAtIndex(partitions,i),value,sizeof(value));require(strlen(value)==47&&!strncmp(value,"cdhash:",7)&&strspn(value+7,"0123456789abcdef")==40,"TEMPLATE_PARTITION_CDHASH");for(CFIndex j=0;j<i;j++)require(!CFEqual(CFArrayGetValueAtIndex(partitions,i),CFArrayGetValueAtIndex(partitions,j)),"TEMPLATE_DISTINCT_PARTITIONS");}
  if(!probe)for(CFIndex i=0;i<3;i++)for(CFIndex j=i+1;j<3;j++)require(!CFEqual(CFArrayGetValueAtIndex(expected,i),CFArrayGetValueAtIndex(expected,j)),"TEMPLATE_THREE_DISTINCT_REQUIREMENTS");
  SecAccessRef access=NULL;CFStringRef descriptor=str(label);ok(SecAccessCreate(descriptor,trusted,&access),"CREATE_ACCESS");
  CFArrayRef acls=NULL;ok(SecAccessCopyACLList(access,&acls),"LIST_INITIAL_ACL");require(acls!=NULL,"INITIAL_COMPONENT_LIST_REQUIRED");
  fprintf(stderr,"KEYCHAIN_ACL_TEMPLATE:componentCount=%ld\n",(long)CFArrayGetCount(acls));require(CFArrayGetCount(acls)==3,"INITIAL_THREE_COMPONENTS_REQUIRED");
  unsigned ownerCount=0,encryptCount=0,limitedCount=0;CFMutableArrayRef observed=array();
  for(CFIndex i=0;i<CFArrayGetCount(acls);i++){
    SecACLRef acl=(SecACLRef)CFArrayGetValueAtIndex(acls,i);CSSM_ACL_AUTHORIZATION_TAG tags[16];uint32 count=16;ok(SecACLGetAuthorizations(acl,tags,&count),"INITIAL_RIGHTS");unsigned mask=rights_mask(tags,count);
    CFArrayRef apps=NULL;CFStringRef desc=NULL;SecKeychainPromptSelector selector=0;ok(SecACLCopyContents(acl,&apps,&desc,&selector),"INITIAL_ACL_CONTENTS");CFIndex appCount=apps?CFArrayGetCount(apps):0;
    fprintf(stderr,"KEYCHAIN_ACL_OBSERVATION:index=%ld appsNull=%d appCount=%ld rightsMask=%u promptFlags=%u\n",(long)i,apps==NULL,(long)appCount,mask,(unsigned)selector);
    CFMutableDictionaryRef row=dict();number(row,"index",i);boolean(row,"appsNull",apps==NULL);number(row,"appCount",appCount);number(row,"rightsMask",mask);number(row,"promptFlags",selector);
    require(selector==0&&desc&&CFEqual(desc,descriptor),"INITIAL_DEFAULT_PROMPT_REQUIRED");
    if(mask==R_CHANGE){require(apps&&appCount==0,"INITIAL_OWNER_MUST_BE_PROMPT_ONLY");ownerCount++;textv(row,"role","owner");}
    else if(mask==R_ENCRYPT){require(apps==NULL,"INITIAL_ENCRYPT_MUST_BE_ALLOW_ALL");encryptCount++;textv(row,"role","remove-encrypt");}
    else{require(mask==limitedMask&&apps&&appCount==3,"INITIAL_EXACT_LIMITED_APPLICATIONS");limitedCount++;textv(row,"role","limited");}
    CFArrayAppendValue(observed,row);CFRelease(row);if(apps)CFRelease(apps);CFRelease(desc);
  }
  require(ownerCount==1&&encryptCount==1&&limitedCount==1,"INITIAL_EXACT_COMPONENT_SET");CFRelease(acls);CFRelease(descriptor);
  CSSM_ACL_OWNER_PROTOTYPE *owner=NULL;CSSM_ACL_ENTRY_INFO *entries=NULL;uint32 entryCount=0;ok(SecAccessGetOwnerAndACL(access,&owner,&entryCount,&entries),"INITIAL_RAW_OWNER_AND_ACL");
  require(owner&&entries&&!owner->Delegate&&entryCount==2,"INITIAL_RAW_COMPONENT_SET");CFArrayRef empty=array();template_subject(&owner->TypedSubject,empty);CFRelease(empty);
  CSSM_ACL_ENTRY_INFO *limited=NULL,*encrypt=NULL;unsigned rawEncrypt=0;
  for(uint32 i=0;i<entryCount;i++){CSSM_ACL_ENTRY_PROTOTYPE *entry=&entries[i].EntryPublicInfo;require(!entry->Delegate,"INITIAL_NO_DELEGATION");unsigned mask=rights_mask(entry->Authorization.AuthTags,entry->Authorization.NumberOfAuthTags);
    if(mask==limitedMask){require(limited==NULL,"INITIAL_DUPLICATE_LIMITED");limited=&entries[i];template_subject(&entry->TypedSubject,expected);}else{require(mask==R_ENCRYPT,"INITIAL_UNKNOWN_RAW_AUTHORIZATION");encrypt=&entries[i];rawEncrypt++;}}
  require(limited&&encrypt&&rawEncrypt==1&&limited->EntryHandle!=encrypt->EntryHandle,"INITIAL_RAW_LIMITED_AND_ENCRYPT_REQUIRED");
  /* security set-*-partition-list only edits an existing partition ACL. Seed
   * its exact IDs in memory using the public raw-owner/ACL constructor. The
   * removed ENCRYPT entry supplies a distinct handle, never its old subject. */
  CFMutableDictionaryRef partitionPayload=dict();set(partitionPayload,"Partitions",partitions);CFDataRef partitionBytes=CFPropertyListCreateData(NULL,partitionPayload,kCFPropertyListXMLFormat_v1_0,0,NULL);require(partitionBytes&&CFDataGetLength(partitionBytes)>0&&CFDataGetLength(partitionBytes)<4096,"TEMPLATE_PARTITION_XML");
  CSSM_LIST_ELEMENT head={0},tail={0};head.ElementType=CSSM_LIST_ELEMENT_WORDID;head.WordID=CSSM_ACL_SUBJECT_TYPE_PARTITION;head.NextElement=&tail;tail.ElementType=CSSM_LIST_ELEMENT_DATUM;tail.Element.Word.Data=(uint8*)CFDataGetBytePtr(partitionBytes);tail.Element.Word.Length=(uint32)CFDataGetLength(partitionBytes);
  CSSM_ACL_ENTRY_INFO exact[2]={*limited,*encrypt};CSSM_ACL_AUTHORIZATION_TAG decrypt=CSSM_ACL_AUTHORIZATION_DECRYPT,partition=CSSM_ACL_AUTHORIZATION_PARTITION_ID;
  exact[0].EntryPublicInfo.Authorization.NumberOfAuthTags=1;exact[0].EntryPublicInfo.Authorization.AuthTags=&decrypt;
  exact[1].EntryPublicInfo.TypedSubject=(CSSM_LIST){.ListType=CSSM_LIST_TYPE_SEXPR,.Head=&head,.Tail=&tail};exact[1].EntryPublicInfo.Delegate=CSSM_FALSE;exact[1].EntryPublicInfo.Authorization.NumberOfAuthTags=1;exact[1].EntryPublicInfo.Authorization.AuthTags=&partition;
  SecAccessRef narrowed=NULL;ok(SecAccessCreateFromOwnerAndACL(owner,2,exact,&narrowed),"CREATE_NARROW_OWNER_DECRYPT_PARTITION");CFRelease(partitionBytes);
  subject_nodes=0;CFDictionaryRef originalOwner=subject(&owner->TypedSubject,0,0);free(owner);free(entries);CFRelease(access);
  owner=NULL;entries=NULL;entryCount=0;ok(SecAccessGetOwnerAndACL(narrowed,&owner,&entryCount,&entries),"VERIFY_NARROW_OWNER_AND_ACL");require(owner&&entries&&!owner->Delegate&&entryCount==2,"NARROW_NO_EXTRA_ACL");
  empty=array();template_subject(&owner->TypedSubject,empty);CFRelease(empty);subject_nodes=0;CFDictionaryRef finalOwner=subject(&owner->TypedSubject,0,0);require(CFEqual(originalOwner,finalOwner),"NARROW_OWNER_CHANGED");CFRelease(originalOwner);CFRelease(finalOwner);
  unsigned decryptCount=0,partitionCount=0;for(uint32 i=0;i<entryCount;i++){CSSM_ACL_ENTRY_PROTOTYPE *entry=&entries[i].EntryPublicInfo;require(!entry->Delegate&&entry->Authorization.NumberOfAuthTags==1,"NARROW_SINGLE_AUTHORIZATION");
    if(entry->Authorization.AuthTags[0]==CSSM_ACL_AUTHORIZATION_DECRYPT){template_subject(&entry->TypedSubject,expected);decryptCount++;}
    else{require(entry->Authorization.AuthTags[0]==CSSM_ACL_AUTHORIZATION_PARTITION_ID,"NARROW_DECRYPT_AND_PARTITION_ONLY");template_partition(&entry->TypedSubject,partitionPayload);partitionCount++;}}
  require(decryptCount==1&&partitionCount==1,"NARROW_EXACT_AUTHORIZATION_SET");CFRelease(partitionPayload);free(owner);free(entries);
  CFMutableDictionaryRef result=dict();textv(result,"status",probe?"PASS_MEMORY_ACCESS_TEMPLATE_ONLY":"PASS_EXACT_NATIVE_ACCESS_TEMPLATE");set(result,"initialComponents",observed);CFRelease(observed);
  boolean(result,"ownerUnchanged",1);boolean(result,"unlimitedEncryptRemoved",1);boolean(result,"decryptOnly",1);boolean(result,"exactPartitionList",1);set(result,"partitionIds",partitions);boolean(result,"keychainCreated",0);boolean(result,"productIdentitiesTested",!probe);
  CFDictionaryRef raw=access_acl(narrowed);set(result,"acl",raw);CFRelease(raw);*evidence=result;return narrowed;
}
static CFDictionaryRef memory_template(void) {
  char path[PATH_MAX];snprintf(path,sizeof(path),"%s/mac-keychain-fixture",root);char current[PROC_PIDPATHINFO_MAXSIZE];require(proc_pidpath(getpid(),current,sizeof(current))>0&&!strcmp(path,current),"PROBE_EXACT_SELF_IMAGE");
  CFURLRef url=CFURLCreateFromFileSystemRepresentation(NULL,(const UInt8*)path,(CFIndex)strlen(path),false);SecStaticCodeRef code=NULL;ok(SecStaticCodeCreateWithPath(url,kSecCSDefaultFlags,&code),"PROBE_SELF_CODE");CFRelease(url);
  ok(SecStaticCodeCheckValidity(code,kSecCSStrictValidate|kSecCSCheckAllArchitectures,NULL),"PROBE_SELF_SIGNATURE");SecRequirementRef req=NULL;ok(SecCodeCopyDesignatedRequirement(code,0,&req),"PROBE_SELF_REQUIREMENT");CFDataRef bytes=NULL;ok(SecRequirementCopyData(req,0,&bytes),"PROBE_SELF_REQUIREMENT_BYTES");
  CFStringRef hex=hexstr(CFDataGetBytePtr(bytes),(size_t)CFDataGetLength(bytes));CFMutableArrayRef trusted=array(),expected=array(),partitions=array();
  CFDictionaryRef info=NULL;ok(SecCodeCopySigningInformation(code,kSecCSSigningInformation,&info),"PROBE_SELF_SIGNING_INFO");CFDataRef cd=CFDictionaryGetValue(info,kSecCodeInfoUnique);require(cd&&CFGetTypeID(cd)==CFDataGetTypeID()&&CFDataGetLength(cd)==20,"PROBE_SELF_CDHASH");CFStringRef cdhex=hexstr(CFDataGetBytePtr(cd),20);char cdbuf[41],partitionText[64];stringbuf(cdhex,cdbuf,sizeof(cdbuf));snprintf(partitionText,sizeof(partitionText),"cdhash:%s",cdbuf);CFStringRef part=str(partitionText);CFArrayAppendValue(partitions,part);CFRelease(part);CFRelease(info);
  for(int i=0;i<3;i++){SecTrustedApplicationRef app=NULL;ok(SecTrustedApplicationCreateFromPath(path,&app),"PROBE_SELF_TRUSTED_REFERENCE");CFArrayAppendValue(trusted,app);CFArrayAppendValue(expected,hex);CFRelease(app);}
  CFDictionaryRef evidence=NULL;SecAccessRef access=narrow_template(trusted,expected,partitions,1,&evidence);CFMutableDictionaryRef result=CFDictionaryCreateMutableCopy(NULL,0,evidence);set(result,"selfCdhash",cdhex);CFRelease(cdhex);CFRelease(evidence);CFRelease(access);CFRelease(trusted);CFRelease(expected);CFRelease(partitions);CFRelease(hex);CFRelease(bytes);CFRelease(req);CFRelease(code);return result;
}
static unsigned items(SecKeychainRef kc,const char *account,int with_label,SecKeychainItemRef *first) {
  char service[]="MultiZen Safe Storage";SecKeychainAttribute attrs[]={{kSecServiceItemAttr,(UInt32)strlen(service),service},{kSecAccountItemAttr,(UInt32)strlen(account),(void*)account},{kSecLabelItemAttr,(UInt32)strlen(label),label}};
  SecKeychainAttributeList list={(UInt32)(with_label?3:2),attrs};SecKeychainSearchRef search=NULL;ok(SecKeychainSearchCreateFromAttributes(kc,kSecGenericPasswordItemClass,&list,&search),"ITEM_METADATA_SEARCH");unsigned count=0;SecKeychainItemRef item=NULL;OSStatus status;
  while((status=SecKeychainSearchCopyNext(search,&item))==0){require(++count<=4,"TOO_MANY_ITEMS");if(first&&count==1)*first=item;else CFRelease(item);}require(status==errSecItemNotFound,"ITEM_SEARCH_INCOMPLETE");CFRelease(search);return count;
}
static CFDictionaryRef item_proof(SecKeychainRef kc) {
  SecKeychainItemRef item=NULL;require(items(kc,"MultiZen Key",0,&item)==1&&items(kc,"MultiZen Key",1,NULL)==1&&items(kc,"MultiZen",0,NULL)==0,"TRANSITION_UNIQUE_ITEM_REQUIRED");
  SecKeychainRef owner=NULL;ok(SecKeychainItemCopyKeychain(item,&owner),"TRANSITION_ITEM_KEYCHAIN");CFDictionaryRef id=kcid(owner);char p[PATH_MAX];stringbuf(get(id,"path"),p,sizeof(p));require(!strcmp(p,kcpath),"TRANSITION_ITEM_KEYCHAIN_PATH");CFRelease(id);CFRelease(owner);
  CFDataRef persistent=NULL;ok(SecKeychainItemCreatePersistentReference(item,&persistent),"TRANSITION_PERSISTENT_ITEM_REFERENCE");require(persistent&&CFDataGetLength(persistent)>0&&CFDataGetLength(persistent)<32768,"TRANSITION_ITEM_REFERENCE_LIMIT");CFStringRef hash=digest(CFDataGetBytePtr(persistent),(size_t)CFDataGetLength(persistent));CFRelease(persistent);
  CFMutableDictionaryRef d=dict();textv(d,"service","MultiZen Safe Storage");textv(d,"account","MultiZen Key");textv(d,"label",label);number(d,"itemCount",1);number(d,"legacyItemCount",0);set(d,"persistentReferenceSha256",hash);CFRelease(hash);CFDictionaryRef acl=aclof(item);set(d,"acl",acl);CFRelease(acl);CFRelease(item);return d;
}
typedef struct {int fd;unsigned step;struct stat before;CFDictionaryRef intent;} IdentityTransition;
static IdentityTransition begin_transition(unsigned step,SecKeychainRef kc,CFDictionaryRef expectedAcl) {
  require(step==1||step==2,"FIXED_NATIVE_TRANSITION_ONLY");CFDictionaryRef current=creation_record();require(integer(current,"chainCount")==step-1,"TRANSITION_ORDER");
  IdentityTransition t={.fd=-1,.step=step};t.fd=created_fd(&t.before);match_created_identity(get(current,"identity"),&t.before);require((t.before.st_mode&07777)==0600,"TRANSITION_PRIVATE_MODE");
  CFDictionaryRef previous=created_id(&t.before);CFMutableDictionaryRef start=marker_binding("M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT");number(start,"step",step);textv(start,"operation",transition_ops[step-1]);set(start,"previousIdentity",previous);CFRelease(previous);
  char parent[96],name[96];if(step==1)strcpy(parent,"created-keychain.plist");else transition_name(step-1,1,parent,sizeof(parent));CFStringRef hash=marker_hash(parent);set(start,"previousRecordSha256",hash);CFRelease(hash);
  if(step==1){require(items(kc,"MultiZen Key",0,NULL)==0&&items(kc,"MultiZen",0,NULL)==0,"TRANSITION_ITEM_MUST_BE_NEW");set(start,"expectedAcl",expectedAcl);}
  else{CFDictionaryRef proof=item_proof(kc);set(start,"itemBefore",proof);CFRelease(proof);}
  transition_name(step,0,name,sizeof(name));write_marker(name,start);t.intent=start;CFRelease(current);return t;
}
static void finish_transition(IdentityTransition *t,SecKeychainRef kc) {
  char apiPath[PATH_MAX];UInt32 size=sizeof(apiPath);ok(SecKeychainGetPath(kc,&size,apiPath),"TRANSITION_API_PATH");require(size<sizeof(apiPath),"TRANSITION_API_PATH_LIMIT");apiPath[size]=0;require(!strcmp(apiPath,kcpath),"TRANSITION_API_PATH_CHANGED");
  struct stat next,old;int fd=created_fd(&next);require(fstat(t->fd,&old)==0&&old.st_dev==t->before.st_dev&&old.st_ino==t->before.st_ino&&old.st_uid==getuid()&&S_ISREG(old.st_mode)&&(old.st_mode&07777)==0600,"TRANSITION_OLD_FD_CHANGED");
  int same=next.st_ino==old.st_ino;require(next.st_dev==old.st_dev&&next.st_uid==old.st_uid&&(next.st_mode&07777)==0600&&old.st_nlink==(same?1:0),"TRANSITION_REPLACEMENT_UNPROVEN");
  CFDictionaryRef proof=item_proof(kc);if(t->step==1)require(CFEqual(get(proof,"acl"),get(t->intent,"expectedAcl")),"CREATED_ITEM_ACL_CHANGED");else require(CFEqual(proof,get(t->intent,"itemBefore")),"SETTINGS_CHANGED_ITEM");
  CFMutableDictionaryRef finish=marker_binding("M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE");const char *bound[]={"step","operation","previousRecordSha256","previousIdentity"};for(unsigned i=0;i<4;i++)set(finish,bound[i],get(t->intent,bound[i]));char name[96];transition_name(t->step,0,name,sizeof(name));CFStringRef hash=marker_hash(name);set(finish,"intentSha256",hash);CFRelease(hash);
  CFDictionaryRef id=created_id(&next);set(finish,"identity",id);CFRelease(id);set(finish,"itemAfter",proof);CFRelease(proof);boolean(finish,"apiSucceeded",1);boolean(finish,"semanticChecksPassed",1);textv(finish,"previousFileState",same?"same-inode":"unlinked");
  /* CopySettings requires an input version and only writes lockInterval and
   * lockOnSleep. useLockInterval is not an output observation. */
  if(t->step==2){SecKeychainSettings settings={SEC_KEYCHAIN_SETTINGS_VERS1,true,true,0};ok(SecKeychainCopySettings(kc,&settings),"TRANSITION_READ_TIMEOUT");require(settings.version==SEC_KEYCHAIN_SETTINGS_VERS1&&!settings.lockOnSleep&&settings.lockInterval==INT_MAX,"TRANSITION_TIMEOUT_CHANGED");CFMutableDictionaryRef setting=dict();boolean(setting,"noTimeout",settings.lockInterval==INT_MAX);boolean(setting,"lockOnSleep",settings.lockOnSleep);set(finish,"settingsAfter",setting);CFRelease(setting);}
  struct stat verified;path_matches_fd(fd,&verified);same_file(&next,&verified);require((verified.st_mode&07777)==0600,"TRANSITION_FINAL_MODE");transition_name(t->step,1,name,sizeof(name));write_marker(name,finish);identity_diagnostic(transition_ops[t->step-1],&verified);
  CFRelease(finish);CFRelease(t->intent);t->intent=NULL;close(t->fd);t->fd=-1;close(fd);
}
static CFDictionaryRef audit_private(int lookup) {
  SecKeychainRef kc=privatekc();SecKeychainItemRef item=NULL;unsigned count=items(kc,"MultiZen Key",0,&item);require(count==1&&items(kc,"MultiZen Key",1,NULL)==1,"UNIQUE_PRIVATE_ITEM_REQUIRED");CFMutableDictionaryRef d=dict();number(d,"itemCount",count);number(d,"legacyItemCount",items(kc,"MultiZen",0,NULL));textv(d,"service","MultiZen Safe Storage");textv(d,"account","MultiZen Key");textv(d,"label",label);boolean(d,"passwordDataRead",0);CFDictionaryRef id=kcid(kc);set(d,"keychain",id);CFRelease(id);
  CFDictionaryRef acl=aclof(item);set(d,"acl",acl);CFRelease(acl);CFRelease(item);if(lookup){item=NULL;ok(SecKeychainFindGenericPassword(NULL,21,"MultiZen Safe Storage",12,"MultiZen Key",NULL,NULL,&item),"NULL_METADATA_FIRST_MATCH");SecKeychainRef found=NULL;ok(SecKeychainItemCopyKeychain(item,&found),"ITEM_KEYCHAIN");id=kcid(found);set(d,"firstMatchKeychain",id);CFRelease(id);CFRelease(found);CFRelease(item);}
  CFDictionaryRef proof=item_proof(kc);set(d,"persistentReferenceSha256",get(proof,"persistentReferenceSha256"));CFRelease(proof);CFDictionaryRef state=snapshot();set(d,"snapshot",state);CFRelease(state);CFRelease(kc);return d;
}
static void secret(unsigned char *b,uint32_t *length) { uint32_t n=0;require(fread(&n,1,4,stdin)==4,"SECRET_FRAME");n=ntohl(n);require(n>=16&&n<=128,"SECRET_LENGTH");require(fread(b,1,n,stdin)==n,"SECRET_READ");for(uint32_t i=0;i<n;i++)require(b[i]>=32&&b[i]<127,"SECRET_CHAR");*length=n; }
static CFDictionaryRef create(void) {
  struct stat st;require(lstat(kcpath,&st)!=0&&errno==ENOENT,"KEYCHAIN_MUST_BE_NEW");unsigned char password[129]={0},key[129]={0};uint32_t plen=0,klen=0;secret(password,&plen);secret(key,&klen);require(getchar()==EOF,"SECRET_EXTRA_BYTES");require(klen==24,"SYNTHETIC_KEY_FORMAT");
  CFArrayRef ids=identities();CFArrayRef bundles=get(config,"bundles");CFMutableArrayRef trusted=array(),expected=array(),partitions=array();for(CFIndex i=0;i<3;i++){char path[PATH_MAX];stringbuf(get(CFArrayGetValueAtIndex(bundles,i),"bundle"),path,sizeof(path));SecTrustedApplicationRef app=NULL;ok(SecTrustedApplicationCreateFromPath(path,&app),"TRUSTED_APPLICATION");CFArrayAppendValue(trusted,app);CFRelease(app);CFArrayAppendValue(expected,get(CFArrayGetValueAtIndex(ids,i),"requirementHex"));char cd[41],part[64];stringbuf(get(CFArrayGetValueAtIndex(ids,i),"cdhash"),cd,sizeof(cd));snprintf(part,sizeof(part),"cdhash:%s",cd);CFStringRef value=str(part);CFArrayAppendValue(partitions,value);CFRelease(value);}
  CFDictionaryRef templateEvidence=NULL;SecAccessRef access=narrow_template(trusted,expected,partitions,0,&templateEvidence);CFRelease(trusted);CFRelease(expected);CFRelease(partitions);CFRelease(ids);
  CFMutableDictionaryRef intent=marker_binding("M6_PRIVATE_KEYCHAIN_CREATE_INTENT");write_marker("keychain-create-intent.plist",intent);CFRelease(intent);
  SecKeychainRef kc=NULL;ok(SecKeychainCreate(kcpath,plen,password,false,NULL,&kc),"CREATE_PRIVATE_KEYCHAIN");
  char actual[PATH_MAX];UInt32 pathSize=sizeof(actual);ok(SecKeychainGetPath(kc,&pathSize,actual),"CREATED_API_PATH");require(pathSize<sizeof(actual),"CREATED_API_PATH_LIMIT");actual[pathSize]=0;require(!strcmp(actual,kcpath),"CREATED_API_PATH_CHANGED");
  int fd=created_fd(&st);CFDictionaryRef id=created_id(&st);CFMutableDictionaryRef marker=marker_binding("M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY");boolean(marker,"apiReturnedSuccess",1);set(marker,"identity",id);CFRelease(id);write_marker("created-keychain.plist",marker);CFRelease(marker);close(fd);
  CFDictionaryRef permissions=secure_created();int unlockfd=created_fd(&st);ok(SecKeychainUnlock(kc,plen,password,true),"UNLOCK_PRIVATE_KEYCHAIN");struct stat unlocked;path_matches_fd(unlockfd,&unlocked);same_file(&st,&unlocked);close(unlockfd);
  /* Establish the unique item/ACL continuity before the settings write. The
   * same no-timeout policy is still completed before any business worker. */
  IdentityTransition itemTransition=begin_transition(1,kc,get(templateEvidence,"acl"));
  char service[]="MultiZen Safe Storage",account[]="MultiZen Key";SecKeychainAttribute attrs[]={{kSecServiceItemAttr,(UInt32)strlen(service),service},{kSecAccountItemAttr,(UInt32)strlen(account),account},{kSecLabelItemAttr,(UInt32)strlen(label),label}};SecKeychainAttributeList list={3,attrs};SecKeychainItemRef item=NULL;ok(SecKeychainItemCreateFromContent(kSecGenericPasswordItemClass,&list,klen,key,kc,access,&item),"CREATE_PRIVATE_ITEM");finish_transition(&itemTransition,kc);CFRelease(item);
  IdentityTransition settingsTransition=begin_transition(2,kc,NULL);SecKeychainSettings settings={SEC_KEYCHAIN_SETTINGS_VERS1,false,false,INT_MAX};ok(SecKeychainSetSettings(kc,&settings),"PRIVATE_KEYCHAIN_TIMEOUT");finish_transition(&settingsTransition,kc);erase_secret(password,sizeof(password));erase_secret(key,sizeof(key));CFRelease(access);CFRelease(kc);
  CFDictionaryRef audit=audit_private(0);CFMutableDictionaryRef result=CFDictionaryCreateMutableCopy(NULL,0,audit);CFRelease(audit);set(result,"accessTemplate",templateEvidence);CFRelease(templateEvidence);set(result,"creationPermissions",permissions);CFRelease(permissions);return result;
}
static void load(const char *path) {config=(CFMutableDictionaryRef)readplist(path);stringbuf(get(config,"runDirectory"),root,sizeof(root));char actual[PATH_MAX];require(realpath(root,actual)&&!strcmp(actual,root),"RUN_DIRECTORY_ALIAS");struct stat st;require(!lstat(root,&st)&&S_ISDIR(st.st_mode)&&st.st_uid==getuid()&&(st.st_mode&077)==0,"RUN_DIRECTORY_PERMISSIONS");char expected[PATH_MAX];snprintf(expected,sizeof(expected),"%s/config.plist",root);require(!strcmp(path,expected),"CONFIG_PATH");stringbuf(get(config,"keychainPath"),kcpath,sizeof(kcpath));snprintf(expected,sizeof(expected),"%s/private.keychain-db",root);require(!strcmp(kcpath,expected),"KEYCHAIN_PATH");stringbuf(get(config,"label"),label,sizeof(label));require(!strncmp(label,"m6-keychain-",12),"LABEL");int64_t uid=-1;require(CFNumberGetValue(get(config,"uid"),kCFNumberSInt64Type,&uid)&&uid==(int64_t)getuid()&&getuid()==geteuid()&&getuid()!=0,"UID_CHANGED");}
static CFDictionaryRef original(void) {char p[PATH_MAX];snprintf(p,sizeof(p),"%s/original.plist",root);return readplist(p);}
static SecKeychainRef fromid(CFDictionaryRef id) {char p[PATH_MAX];stringbuf(get(id,"apiPath"),p,sizeof(p));CFDictionaryRef current=fileid(p);require(CFEqual(id,current),"ORIGINAL_KEYCHAIN_IDENTITY_CHANGED");CFRelease(current);SecKeychainRef kc=NULL;ok(SecKeychainOpen(p,&kc),"OPEN_ORIGINAL_REFERENCE");return kc;}
static void process_diagnostic(const char *phase,pid_t pid,int bytes,int saved_errno,int expected,int exists,int exists_errno) {
  /* Fixed non-secret fields. -2 means kill(0) was not called, not an errno. */
  fprintf(stderr,"KEYCHAIN_PROCESS_OBSERVATION:phase=%s pid=%ld bytes=%d errno=%d expected=%d killResult=%d killErrno=%d\n",
          phase,(long)pid,bytes,saved_errno,expected,exists,exists_errno);
}
static CFDictionaryRef processinfo(pid_t pid) {
  struct proc_bsdinfo info;CFMutableDictionaryRef d=dict();number(d,"pid",pid);
  errno=0;int size=proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,sizeof(info)),saved_errno=errno;
  if(size!=(int)sizeof(info)){
    errno=0;int exists=kill(pid,0),exists_errno=errno;
    process_diagnostic("bsd",pid,size,saved_errno,(int)sizeof(info),exists,exists_errno);
    require(exists<0&&exists_errno==ESRCH,"PROCESS_IDENTITY_UNKNOWN");textv(d,"status","absent");return d;
  }
  char path[PROC_PIDPATHINFO_MAXSIZE];errno=0;size=proc_pidpath(pid,path,sizeof(path));saved_errno=errno;
  if(size<=0){process_diagnostic("path",pid,size,saved_errno,(int)sizeof(path),-2,0);fail("PROCESS_PATH",0);}
  textv(d,"status","running");number(d,"ppid",info.pbi_ppid);number(d,"uid",info.pbi_uid);number(d,"pgid",info.pbi_pgid);
  char start[64];snprintf(start,sizeof(start),"%llu",(unsigned long long)info.pbi_start_tvsec*1000000ULL+info.pbi_start_tvusec);textv(d,"start",start);textv(d,"executable",path);
  pid_t children[256];errno=0;size=proc_listpids(PROC_PPID_ONLY,(uint32_t)pid,children,sizeof(children));saved_errno=errno;
  if(size<0||size>=(int)sizeof(children)){process_diagnostic("children",pid,size,saved_errno,(int)sizeof(children),-2,0);fail("PROCESS_CHILD_LIMIT",0);}
  CFMutableArrayRef a=array();for(int i=0;i<size/(int)sizeof(pid_t);i++)if(children[i]>1){int64_t n=children[i];CFNumberRef v=CFNumberCreate(NULL,kCFNumberSInt64Type,&n);CFArrayAppendValue(a,v);CFRelease(v);}set(d,"children",a);CFRelease(a);return d;
}
int main(int argc,char **argv) {
  require(argc==3,"ARGUMENTS");if(!strcmp(argv[1],"process")){char *end=NULL;long pid=strtol(argv[2],&end,10);require(end&&!*end&&pid>1&&pid<=INT_MAX,"PID");CFDictionaryRef d=processinfo((pid_t)pid);json(d,0);puts("");CFRelease(d);return 0;}
  load(argv[2]);ok(SecKeychainSetUserInteractionAllowed(false),"DISABLE_HELPER_INTERACTION");CFTypeRef result=NULL;
  if(!strcmp(argv[1],"snapshot"))result=snapshot();
  else if(!strcmp(argv[1],"identities"))result=identities();
  else if(!strcmp(argv[1],"memory-access-template"))result=memory_template();
  else if(!strcmp(argv[1],"create"))result=create();
  else if(!strcmp(argv[1],"secure-created"))result=secure_created();
  else if(!strcmp(argv[1],"audit"))result=audit_private(1);
  else if(!strcmp(argv[1],"inspect-item"))result=audit_private(0);
  else if(!strcmp(argv[1],"select-default")){SecKeychainRef kc=privatekc();ok(SecKeychainSetDomainDefault(kSecPreferencesDomainUser,kc),"SELECT_DEFAULT");CFRelease(kc);result=snapshot();}
  else if(!strcmp(argv[1],"select-search")){SecKeychainRef kc=privatekc();const void *v[]={kc};CFArrayRef a=CFArrayCreate(NULL,v,1,&kCFTypeArrayCallBacks);ok(SecKeychainSetDomainSearchList(kSecPreferencesDomainUser,a),"SELECT_SEARCH");CFRelease(a);CFRelease(kc);result=snapshot();}
  else if(!strcmp(argv[1],"restore-default")){CFDictionaryRef saved=original();SecKeychainRef kc=fromid(get(saved,"userDefault"));ok(SecKeychainSetDomainDefault(kSecPreferencesDomainUser,kc),"RESTORE_DEFAULT");CFRelease(kc);CFRelease(saved);result=snapshot();}
  else if(!strcmp(argv[1],"restore-search")){CFDictionaryRef saved=original();CFArrayRef list=get(saved,"user");CFMutableArrayRef a=array();for(CFIndex i=0;i<CFArrayGetCount(list);i++){SecKeychainRef kc=fromid(CFArrayGetValueAtIndex(list,i));CFArrayAppendValue(a,kc);CFRelease(kc);}ok(SecKeychainSetDomainSearchList(kSecPreferencesDomainUser,a),"RESTORE_SEARCH");CFRelease(a);CFRelease(saved);result=snapshot();}
  else if(!strcmp(argv[1],"delete")){CFDictionaryRef marker=creation_record();struct stat st;int fd=created_fd(&st);match_created_identity(get(marker,"identity"),&st);require((st.st_mode&07777)==0600,"PRIVATE_KEYCHAIN_PERMISSIONS");SecKeychainRef kc=privatekc();CFDictionaryRef opened=kcid(kc);require(CFEqual(get(opened,"dev"),get(get(marker,"identity"),"dev"))&&CFEqual(get(opened,"ino"),get(get(marker,"identity"),"ino")),"DELETE_OPENED_IDENTITY_CHANGED");CFRelease(opened);path_matches_fd(fd,&st);match_created_identity(get(marker,"identity"),&st);ok(SecKeychainDelete(kc),"DELETE_PRIVATE_KEYCHAIN");CFRelease(kc);close(fd);CFRelease(marker);result=snapshot();}
  else if(!strcmp(argv[1],"deny")){SecKeychainRef kc=privatekc();void *data=NULL;UInt32 length=0;OSStatus status=SecKeychainFindGenericPassword(kc,21,"MultiZen Safe Storage",12,"MultiZen Key",&length,&data,NULL);CFMutableDictionaryRef d=dict();textv(d,"status",(status==errSecAuthFailed||status==errSecInteractionNotAllowed)&&!data&&!length?"PASS_UNAUTHORIZED_READ_DENIED":"FAIL_UNAUTHORIZED_READ");number(d,"osStatus",status);number(d,"returnedBytes",length);if(data)SecKeychainItemFreeContent(NULL,data);CFRelease(kc);result=d;}
  else fail("OPERATION_REFUSED",0);
  json(result,0);puts("");CFRelease(result);CFRelease(config);return 0;
}
