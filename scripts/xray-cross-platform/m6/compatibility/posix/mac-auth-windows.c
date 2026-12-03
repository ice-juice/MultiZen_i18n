/* Read-only visible-window metadata. No images, AX calls or permission requests. */
#include <CoreGraphics/CoreGraphics.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <limits.h>

static void quoted(const char *text) {
  putchar('"');
  for (const unsigned char *p=(const unsigned char *)text;*p;p++) {
    if (*p=='"'||*p=='\\') {putchar('\\');putchar(*p);}
    else if (*p<32) printf("\\u%04x",*p);
    else putchar(*p);
  }
  putchar('"');
}
static int number(CFDictionaryRef row, CFStringRef key, int *value) {
  CFTypeRef found=CFDictionaryGetValue(row,key);
  return found && CFGetTypeID(found)==CFNumberGetTypeID() && CFNumberGetValue((CFNumberRef)found,kCFNumberIntType,value);
}
static int text(CFDictionaryRef row, CFStringRef key, char *output, size_t size) {
  output[0]=0;CFTypeRef found=CFDictionaryGetValue(row,key);
  return found && CFGetTypeID(found)==CFStringGetTypeID() && CFStringGetCString((CFStringRef)found,output,(CFIndex)size,kCFStringEncodingUTF8);
}
static int security_owner(const char *name) {
  return !strcmp(name,"SecurityAgent") || !strcmp(name,"CoreAuthUI") ||
    !strcmp(name,"authorizationhost") || !strcmp(name,"CoreServicesUIAgent");
}
int main(int argc,char **argv) {
  if(argc!=2)return 2;
  char *end=NULL;errno=0;long target=strtol(argv[1],&end,10);
  if(errno||!end||*end||target<0||target>INT_MAX)return 2;
  CFArrayRef windows=CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly|kCGWindowListExcludeDesktopElements,kCGNullWindowID);
  if(!windows)return 3;
  printf("{\"status\":\"OBSERVED_READ_ONLY_AUTH_WINDOW_METADATA\",\"targetPid\":%ld,\"screenshotsTaken\":false,\"authorizationRequested\":false,\"titlesMayBeUnavailable\":true,\"windows\":[",target);
  int count=0;
  for(CFIndex index=0;index<CFArrayGetCount(windows);index++) {
    CFTypeRef item=CFArrayGetValueAtIndex(windows,index);if(CFGetTypeID(item)!=CFDictionaryGetTypeID())continue;
    CFDictionaryRef row=(CFDictionaryRef)item;int pid=0,identifier=0,layer=0;char owner[256],title[1024];
    if(!number(row,kCGWindowOwnerPID,&pid)||!text(row,kCGWindowOwnerName,owner,sizeof(owner)))continue;
    if(!security_owner(owner)&&(target==0||pid!=target))continue;
    if(count==64){CFRelease(windows);return 4;}
    (void)number(row,kCGWindowNumber,&identifier);(void)number(row,kCGWindowLayer,&layer);
    int title_available=text(row,kCGWindowName,title,sizeof(title));
    printf("%s{\"pid\":%d,\"windowId\":%d,\"layer\":%d,\"owner\":",count?",":"",pid,identifier,layer);quoted(owner);
    printf(",\"titleAvailable\":%s,\"title\":",title_available?"true":"false");quoted(title_available?title:"");
    printf(",\"securityAgentOwner\":%s}",security_owner(owner)?"true":"false");count++;
  }
  printf("],\"matchedWindows\":%d}\n",count);CFRelease(windows);return 0;
}
