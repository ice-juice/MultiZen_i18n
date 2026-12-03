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
  require(st.st_size>0&&st.st_size<1048576,"MANIFEST_LIMIT");FILE *f=fopen(path,"rb");require(f!=NULL,"MANIFEST_OPEN");unsigned char *b=malloc((size_t)st.st_size);require(b!=NULL,"ALLOC");require(fread(b,1,(size_t)st.st_size,f)==(size_t)st.st_size,"MANIFEST_READ");fclose(f);
  CFDataRef data=CFDataCreate(NULL,b,st.st_size);free(b);CFPropertyListRef p=CFPropertyListCreateWithData(NULL,data,kCFPropertyListImmutable,NULL,NULL);CFRelease(data);require(p&&CFGetTypeID(p)==CFDictionaryGetTypeID(),"MANIFEST_PLIST");return p;
}
static CFDictionaryRef fileid(const char *input) {
  char canonical[PATH_MAX];struct stat st;require(realpath(input,canonical)!=NULL,"KEYCHAIN_CANONICAL_PATH");require(lstat(canonical,&st)==0&&S_ISREG(st.st_mode)&&st.st_nlink==1,"KEYCHAIN_ORDINARY_FILE");
  CFMutableDictionaryRef d=dict();textv(d,"path",canonical);textv(d,"apiPath",input);char n[64];snprintf(n,sizeof(n),"%llu",(unsigned long long)st.st_dev);textv(d,"dev",n);snprintf(n,sizeof(n),"%llu",(unsigned long long)st.st_ino);textv(d,"ino",n);number(d,"uid",st.st_uid);number(d,"mode",st.st_mode&0777);return d;
}
static CFDictionaryRef kcid(SecKeychainRef kc) { char p[PATH_MAX];UInt32 size=sizeof(p);ok(SecKeychainGetPath(kc,&size,p),"KEYCHAIN_GET_PATH");require(size<sizeof(p),"KEYCHAIN_PATH_LIMIT");p[size]=0;return fileid(p); }
static CFArrayRef listid(CFArrayRef refs) { CFMutableArrayRef a=array();require(CFArrayGetCount(refs)<=64,"KEYCHAIN_LIST_LIMIT");for(CFIndex i=0;i<CFArrayGetCount(refs);i++){CFDictionaryRef d=kcid((SecKeychainRef)CFArrayGetValueAtIndex(refs,i));CFArrayAppendValue(a,d);CFRelease(d);}return a; }
static CFDictionaryRef snapshot(void) {
  CFMutableDictionaryRef d=dict();SecKeychainRef kc=NULL;ok(SecKeychainCopyDomainDefault(kSecPreferencesDomainUser,&kc),"USER_DEFAULT");CFDictionaryRef x=kcid(kc);set(d,"userDefault",x);CFRelease(x);CFRelease(kc);
  ok(SecKeychainCopyDefault(&kc),"EFFECTIVE_DEFAULT");x=kcid(kc);set(d,"effectiveDefault",x);CFRelease(x);CFRelease(kc);
  SecPreferencesDomain domains[]={kSecPreferencesDomainUser,kSecPreferencesDomainCommon,kSecPreferencesDomainSystem,kSecPreferencesDomainDynamic};const char *names[]={"user","common","system","dynamic"};
  for(int i=0;i<4;i++){CFArrayRef refs=NULL;ok(SecKeychainCopyDomainSearchList(domains[i],&refs),"DOMAIN_SEARCH_LIST");CFArrayRef a=listid(refs);set(d,names[i],a);CFRelease(a);CFRelease(refs);}
  CFArrayRef refs=NULL;ok(SecKeychainCopySearchList(&refs),"EFFECTIVE_SEARCH_LIST");CFArrayRef a=listid(refs);set(d,"effective",a);CFRelease(a);CFRelease(refs);return d;
}
static SecKeychainRef privatekc(void) { CFDictionaryRef id=fileid(kcpath);char p[PATH_MAX];stringbuf(get(id,"path"),p,sizeof(p));require(!strcmp(p,kcpath),"PRIVATE_KEYCHAIN_ALIAS");CFRelease(id);struct stat st;require(!lstat(kcpath,&st)&&st.st_uid==getuid()&&(st.st_mode&077)==0,"PRIVATE_KEYCHAIN_PERMISSIONS");SecKeychainRef kc=NULL;ok(SecKeychainOpen(kcpath,&kc),"OPEN_PRIVATE_KEYCHAIN");return kc; }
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
static CFDictionaryRef aclof(SecKeychainItemRef item) {
  SecAccessRef access=NULL;ok(SecKeychainItemCopyAccess(item,&access),"COPY_ACCESS");CSSM_ACL_OWNER_PROTOTYPE *owner=NULL;CSSM_ACL_ENTRY_INFO *entries=NULL;uint32 count=0;ok(SecAccessGetOwnerAndACL(access,&owner,&count,&entries),"COPY_RAW_ACL");require(owner&&count<=16,"ACL_COUNT_LIMIT");subject_nodes=0;
  CFMutableDictionaryRef d=dict(),o=dict();boolean(o,"delegate",owner->Delegate!=0);CFDictionaryRef s=subject(&owner->TypedSubject,0,0);set(o,"subject",s);CFRelease(s);set(d,"owner",o);CFRelease(o);CFMutableArrayRef a=array();
  for(uint32 i=0;i<count;i++){CSSM_ACL_ENTRY_PROTOTYPE *entry=&entries[i].EntryPublicInfo;CFMutableDictionaryRef e=dict();boolean(e,"delegate",entry->Delegate!=0);CFMutableArrayRef rights=array();require(entry->Authorization.NumberOfAuthTags<=16,"ACL_RIGHT_LIMIT");int integrity=0;
    for(uint32 j=0;j<entry->Authorization.NumberOfAuthTags;j++){uint32 tag=entry->Authorization.AuthTags[j];CFStringRef name=str(rightname(tag));CFArrayAppendValue(rights,name);CFRelease(name);if(tag==CSSM_ACL_AUTHORIZATION_INTEGRITY)integrity=1;}
    set(e,"authorizations",rights);CFRelease(rights);s=subject(&entry->TypedSubject,0,integrity);set(e,"subject",s);CFRelease(s);CFArrayAppendValue(a,e);CFRelease(e);}
  set(d,"entries",a);CFRelease(a);CFRelease(access);
  /* Public legacy getter allocates owner and ACL arrays as independent chunks. */
  free(owner);free(entries);return d;
}
static unsigned items(SecKeychainRef kc,const char *account,int with_label,SecKeychainItemRef *first) {
  char service[]="MultiZen Safe Storage";SecKeychainAttribute attrs[]={{kSecServiceItemAttr,(UInt32)strlen(service),service},{kSecAccountItemAttr,(UInt32)strlen(account),(void*)account},{kSecLabelItemAttr,(UInt32)strlen(label),label}};
  SecKeychainAttributeList list={(UInt32)(with_label?3:2),attrs};SecKeychainSearchRef search=NULL;ok(SecKeychainSearchCreateFromAttributes(kc,kSecGenericPasswordItemClass,&list,&search),"ITEM_METADATA_SEARCH");unsigned count=0;SecKeychainItemRef item=NULL;OSStatus status;
  while((status=SecKeychainSearchCopyNext(search,&item))==0){require(++count<=4,"TOO_MANY_ITEMS");if(first&&count==1)*first=item;else CFRelease(item);}require(status==errSecItemNotFound,"ITEM_SEARCH_INCOMPLETE");CFRelease(search);return count;
}
static CFDictionaryRef audit_private(int lookup) {
  SecKeychainRef kc=privatekc();SecKeychainItemRef item=NULL;unsigned count=items(kc,"MultiZen Key",0,&item);require(count==1&&items(kc,"MultiZen Key",1,NULL)==1,"UNIQUE_PRIVATE_ITEM_REQUIRED");CFMutableDictionaryRef d=dict();number(d,"itemCount",count);number(d,"legacyItemCount",items(kc,"MultiZen",0,NULL));textv(d,"service","MultiZen Safe Storage");textv(d,"account","MultiZen Key");textv(d,"label",label);boolean(d,"passwordDataRead",0);CFDictionaryRef id=kcid(kc);set(d,"keychain",id);CFRelease(id);
  CFDictionaryRef acl=aclof(item);set(d,"acl",acl);CFRelease(acl);CFRelease(item);if(lookup){item=NULL;ok(SecKeychainFindGenericPassword(NULL,21,"MultiZen Safe Storage",12,"MultiZen Key",NULL,NULL,&item),"NULL_METADATA_FIRST_MATCH");SecKeychainRef found=NULL;ok(SecKeychainItemCopyKeychain(item,&found),"ITEM_KEYCHAIN");id=kcid(found);set(d,"firstMatchKeychain",id);CFRelease(id);CFRelease(found);CFRelease(item);}
  CFDictionaryRef state=snapshot();set(d,"snapshot",state);CFRelease(state);CFRelease(kc);return d;
}
static void secret(unsigned char *b,uint32_t *length) { uint32_t n=0;require(fread(&n,1,4,stdin)==4,"SECRET_FRAME");n=ntohl(n);require(n>=16&&n<=128,"SECRET_LENGTH");require(fread(b,1,n,stdin)==n,"SECRET_READ");for(uint32_t i=0;i<n;i++)require(b[i]>=32&&b[i]<127,"SECRET_CHAR");*length=n; }
static CFDictionaryRef create(void) {
  struct stat st;require(lstat(kcpath,&st)!=0&&errno==ENOENT,"KEYCHAIN_MUST_BE_NEW");unsigned char password[129]={0},key[129]={0};uint32_t plen=0,klen=0;secret(password,&plen);secret(key,&klen);require(getchar()==EOF,"SECRET_EXTRA_BYTES");require(klen==24,"SYNTHETIC_KEY_FORMAT");
  CFArrayRef ids=identities();CFRelease(ids);CFArrayRef bundles=get(config,"bundles");CFMutableArrayRef trusted=array();for(CFIndex i=0;i<3;i++){char path[PATH_MAX];stringbuf(get(CFArrayGetValueAtIndex(bundles,i),"bundle"),path,sizeof(path));SecTrustedApplicationRef app=NULL;ok(SecTrustedApplicationCreateFromPath(path,&app),"TRUSTED_APPLICATION");CFArrayAppendValue(trusted,app);CFRelease(app);}
  SecAccessRef access=NULL;CFStringRef descriptor=str(label);ok(SecAccessCreate(descriptor,trusted,&access),"CREATE_ACCESS");CFRelease(descriptor);CFRelease(trusted);CFArrayRef acls=NULL;ok(SecAccessCopyACLList(access,&acls),"LIST_INITIAL_ACL");unsigned limited=0,removed=0;
  for(CFIndex i=0;i<CFArrayGetCount(acls);i++){SecACLRef acl=(SecACLRef)CFArrayGetValueAtIndex(acls,i);CFArrayRef rights=SecACLCopyAuthorizations(acl);require(rights!=NULL,"INITIAL_RIGHTS");CFArrayRef apps=NULL;CFStringRef desc=NULL;SecKeychainPromptSelector selector=0;ok(SecACLCopyContents(acl,&apps,&desc,&selector),"INITIAL_ACL_CONTENTS");
    if(!apps){require(CFArrayGetCount(rights)==1&&CFEqual(CFArrayGetValueAtIndex(rights,0),kSecACLAuthorizationEncrypt),"UNEXPECTED_INITIAL_UNLIMITED");ok(SecACLRemove(acl),"REMOVE_UNLIMITED_ENCRYPT");removed++;}
    else{require(CFArrayGetCount(apps)==3,"INITIAL_APP_COUNT");const void *v[]={kSecACLAuthorizationDecrypt};CFArrayRef only=CFArrayCreate(NULL,v,1,&kCFTypeArrayCallBacks);ok(SecACLUpdateAuthorizations(acl,only),"NARROW_DECRYPT");CFRelease(only);limited++;CFRelease(apps);}if(desc)CFRelease(desc);CFRelease(rights);}
  require(limited==1&&removed==1,"INITIAL_ACL_SHAPE");CFRelease(acls);SecKeychainRef kc=NULL;ok(SecKeychainCreate(kcpath,plen,password,false,NULL,&kc),"CREATE_PRIVATE_KEYCHAIN");ok(SecKeychainUnlock(kc,plen,password,true),"UNLOCK_PRIVATE_KEYCHAIN");SecKeychainSettings settings={SEC_KEYCHAIN_SETTINGS_VERS1,false,false,INT_MAX};ok(SecKeychainSetSettings(kc,&settings),"PRIVATE_KEYCHAIN_TIMEOUT");
  char service[]="MultiZen Safe Storage",account[]="MultiZen Key";SecKeychainAttribute attrs[]={{kSecServiceItemAttr,(UInt32)strlen(service),service},{kSecAccountItemAttr,(UInt32)strlen(account),account},{kSecLabelItemAttr,(UInt32)strlen(label),label}};SecKeychainAttributeList list={3,attrs};SecKeychainItemRef item=NULL;ok(SecKeychainItemCreateFromContent(kSecGenericPasswordItemClass,&list,klen,key,kc,access,&item),"CREATE_PRIVATE_ITEM");erase_secret(password,sizeof(password));erase_secret(key,sizeof(key));CFRelease(item);CFRelease(access);CFRelease(kc);return audit_private(0);
}
static void load(const char *path) {config=(CFMutableDictionaryRef)readplist(path);stringbuf(get(config,"runDirectory"),root,sizeof(root));char actual[PATH_MAX];require(realpath(root,actual)&&!strcmp(actual,root),"RUN_DIRECTORY_ALIAS");struct stat st;require(!lstat(root,&st)&&S_ISDIR(st.st_mode)&&st.st_uid==getuid()&&(st.st_mode&077)==0,"RUN_DIRECTORY_PERMISSIONS");char expected[PATH_MAX];snprintf(expected,sizeof(expected),"%s/config.plist",root);require(!strcmp(path,expected),"CONFIG_PATH");stringbuf(get(config,"keychainPath"),kcpath,sizeof(kcpath));snprintf(expected,sizeof(expected),"%s/private.keychain-db",root);require(!strcmp(kcpath,expected),"KEYCHAIN_PATH");stringbuf(get(config,"label"),label,sizeof(label));require(!strncmp(label,"m6-keychain-",12),"LABEL");int64_t uid=-1;require(CFNumberGetValue(get(config,"uid"),kCFNumberSInt64Type,&uid)&&uid==(int64_t)getuid()&&getuid()==geteuid()&&getuid()!=0,"UID_CHANGED");}
static CFDictionaryRef original(void) {char p[PATH_MAX];snprintf(p,sizeof(p),"%s/original.plist",root);return readplist(p);}
static SecKeychainRef fromid(CFDictionaryRef id) {char p[PATH_MAX];stringbuf(get(id,"apiPath"),p,sizeof(p));CFDictionaryRef current=fileid(p);require(CFEqual(id,current),"ORIGINAL_KEYCHAIN_IDENTITY_CHANGED");CFRelease(current);SecKeychainRef kc=NULL;ok(SecKeychainOpen(p,&kc),"OPEN_ORIGINAL_REFERENCE");return kc;}
static CFDictionaryRef processinfo(pid_t pid) {struct proc_bsdinfo info;CFMutableDictionaryRef d=dict();number(d,"pid",pid);if(proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,sizeof(info))!=(int)sizeof(info)){require(kill(pid,0)<0&&errno==ESRCH,"PROCESS_IDENTITY_UNKNOWN");textv(d,"status","absent");return d;}char path[PROC_PIDPATHINFO_MAXSIZE];require(proc_pidpath(pid,path,sizeof(path))>0,"PROCESS_PATH");textv(d,"status","running");number(d,"ppid",info.pbi_ppid);number(d,"uid",info.pbi_uid);number(d,"pgid",info.pbi_pgid);char start[64];snprintf(start,sizeof(start),"%llu",(unsigned long long)info.pbi_start_tvsec*1000000ULL+info.pbi_start_tvusec);textv(d,"start",start);textv(d,"executable",path);pid_t children[256];int size=proc_listpids(PROC_PPID_ONLY,(uint32_t)pid,children,sizeof(children));require(size>=0&&size<(int)sizeof(children),"PROCESS_CHILD_LIMIT");CFMutableArrayRef a=array();for(int i=0;i<size/(int)sizeof(pid_t);i++)if(children[i]>1){int64_t n=children[i];CFNumberRef v=CFNumberCreate(NULL,kCFNumberSInt64Type,&n);CFArrayAppendValue(a,v);CFRelease(v);}set(d,"children",a);CFRelease(a);return d;}
int main(int argc,char **argv) {
  require(argc==3,"ARGUMENTS");if(!strcmp(argv[1],"process")){char *end=NULL;long pid=strtol(argv[2],&end,10);require(end&&!*end&&pid>1&&pid<=INT_MAX,"PID");CFDictionaryRef d=processinfo((pid_t)pid);json(d,0);puts("");CFRelease(d);return 0;}
  load(argv[2]);ok(SecKeychainSetUserInteractionAllowed(false),"DISABLE_HELPER_INTERACTION");CFTypeRef result=NULL;
  if(!strcmp(argv[1],"snapshot"))result=snapshot();
  else if(!strcmp(argv[1],"identities"))result=identities();
  else if(!strcmp(argv[1],"create"))result=create();
  else if(!strcmp(argv[1],"audit"))result=audit_private(1);
  else if(!strcmp(argv[1],"inspect-item"))result=audit_private(0);
  else if(!strcmp(argv[1],"select-default")){SecKeychainRef kc=privatekc();ok(SecKeychainSetDomainDefault(kSecPreferencesDomainUser,kc),"SELECT_DEFAULT");CFRelease(kc);result=snapshot();}
  else if(!strcmp(argv[1],"select-search")){SecKeychainRef kc=privatekc();const void *v[]={kc};CFArrayRef a=CFArrayCreate(NULL,v,1,&kCFTypeArrayCallBacks);ok(SecKeychainSetDomainSearchList(kSecPreferencesDomainUser,a),"SELECT_SEARCH");CFRelease(a);CFRelease(kc);result=snapshot();}
  else if(!strcmp(argv[1],"restore-default")){CFDictionaryRef saved=original();SecKeychainRef kc=fromid(get(saved,"userDefault"));ok(SecKeychainSetDomainDefault(kSecPreferencesDomainUser,kc),"RESTORE_DEFAULT");CFRelease(kc);CFRelease(saved);result=snapshot();}
  else if(!strcmp(argv[1],"restore-search")){CFDictionaryRef saved=original();CFArrayRef list=get(saved,"user");CFMutableArrayRef a=array();for(CFIndex i=0;i<CFArrayGetCount(list);i++){SecKeychainRef kc=fromid(CFArrayGetValueAtIndex(list,i));CFArrayAppendValue(a,kc);CFRelease(kc);}ok(SecKeychainSetDomainSearchList(kSecPreferencesDomainUser,a),"RESTORE_SEARCH");CFRelease(a);CFRelease(saved);result=snapshot();}
  else if(!strcmp(argv[1],"delete")){SecKeychainRef kc=privatekc();ok(SecKeychainDelete(kc),"DELETE_PRIVATE_KEYCHAIN");CFRelease(kc);result=snapshot();}
  else if(!strcmp(argv[1],"deny")){SecKeychainRef kc=privatekc();void *data=NULL;UInt32 length=0;OSStatus status=SecKeychainFindGenericPassword(kc,21,"MultiZen Safe Storage",12,"MultiZen Key",&length,&data,NULL);CFMutableDictionaryRef d=dict();textv(d,"status",(status==errSecAuthFailed||status==errSecInteractionNotAllowed)&&!data&&!length?"PASS_UNAUTHORIZED_READ_DENIED":"FAIL_UNAUTHORIZED_READ");number(d,"osStatus",status);number(d,"returnedBytes",length);if(data)SecKeychainItemFreeContent(NULL,data);CFRelease(kc);result=d;}
  else fail("OPERATION_REFUSED",0);
  json(result,0);puts("");CFRelease(result);CFRelease(config);return 0;
}
