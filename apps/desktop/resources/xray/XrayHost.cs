// Windows process owner. The non-inherited Job handle kills owned Xray on host death.
// Legacy three-argument serve keeps its original ready message. Explicit modes expose identities.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

class XrayHost {
  sealed class HostFailure : Exception { public readonly int Code; public HostFailure(int code){Code=code;} }
#if XRAY_HOST_TEST_HOOKS
  // Compiled only into the isolated fault-injection fixture, never the shipped host.
  static void TestWindow(string window,uint pid){
    if(Environment.GetEnvironmentVariable("XRAY_HOST_TEST_WINDOW")!=window)return;
    Emit("{\"testWindow\":\""+window+"\",\"pid\":"+pid+"}");
    Thread.Sleep(60000);throw new HostFailure(10);
  }
#endif
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long a,b; public uint flags; public UIntPtr min,max; public uint active; public UIntPtr affinity; public uint priority,scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT basic; public IO_COUNTERS io; public UIntPtr a,b,c,d; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_ACCOUNTING { public long a,b,c,d; public uint faults,total,active,terminated; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_BASIC_INFORMATION { public IntPtr reserved1,peb,reserved2a,reserved2b,pid,parentPid; }
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int length; public IntPtr descriptor; [MarshalAs(UnmanagedType.Bool)] public bool inherit; }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct STARTUPINFO { public int cb; public string reserved,desktop,title; public uint x,y,xSize,ySize,xChars,yChars,fill,flags; public ushort show,reservedSize; public IntPtr reservedBytes,input,output,error; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO basic; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process,thread; public uint pid,tid; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job,int cls,IntPtr data,uint size);
  [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job,int cls,out BASIC_ACCOUNTING data,uint size,IntPtr returned);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool CreatePipe(out IntPtr read,out IntPtr write,ref SECURITY_ATTRIBUTES attributes,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,uint flags,ref UIntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,UIntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string application,StringBuilder command,IntPtr processAttributes,IntPtr threadAttributes,bool inherit,uint flags,IntPtr environment,string directory,ref STARTUPINFOEX startup,out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
#if XRAY_HOST_TEST_HOOKS
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateEventW(ref SECURITY_ATTRIBUTES security,bool manual,bool initial,string name);
#endif
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process,int cls,out PROCESS_BASIC_INFORMATION data,int size,out int returned);
  [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table,ref int size,bool order,int family,int cls,uint reserved);

  sealed class OwnedJob : IDisposable {
    readonly object sync = new object();
    IntPtr handle;
    public bool Create() {
      handle=CreateJobObject(IntPtr.Zero,null); if(handle==IntPtr.Zero)return false;
      EXT_LIMIT limit=new EXT_LIMIT(); limit.basic.flags=0x2000;
      int size=Marshal.SizeOf(limit); IntPtr buffer=Marshal.AllocHGlobal(size);
      try { Marshal.StructureToPtr(limit,buffer,false); return SetInformationJobObject(handle,9,buffer,(uint)size); }
      finally { Marshal.FreeHGlobal(buffer); }
    }
    public IntPtr CreationHandle { get { lock(sync){return handle;} } }
    public void Stop() { lock(sync){if(handle!=IntPtr.Zero)TerminateJobObject(handle,0);} }
    public bool Empty() { lock(sync){if(handle==IntPtr.Zero)return false; BASIC_ACCOUNTING info;return QueryInformationJobObject(handle,1,out info,(uint)Marshal.SizeOf(typeof(BASIC_ACCOUNTING)),IntPtr.Zero)&&info.active==0;} }
    public void Dispose() { lock(sync){if(handle!=IntPtr.Zero){TerminateJobObject(handle,0);CloseHandle(handle);handle=IntPtr.Zero;}} }
  }
  // Windows 10+ creates the core inside its Job in the kernel. Suspended creation
  // alone would leave a stranded child if the host died before AssignProcessToJobObject.
  // HANDLE_LIST restricts inheritance to exactly the child's three pipe ends.
  sealed class CoreChild : IDisposable {
    public Process Process;
    public Stream Input,Output,Error;
    static void Close(ref IntPtr handle){if(handle!=IntPtr.Zero){CloseHandle(handle);handle=IntPtr.Zero;}}
    static Stream Take(ref IntPtr handle,FileAccess access){SafeFileHandle safe=new SafeFileHandle(handle,true);handle=IntPtr.Zero;try{return new FileStream(safe,access,4096,false);}catch{safe.Dispose();throw;}}
    public static CoreChild Start(OwnedJob job,string core,bool check){
      IntPtr inputRead=IntPtr.Zero,inputWrite=IntPtr.Zero,outputRead=IntPtr.Zero,outputWrite=IntPtr.Zero,errorRead=IntPtr.Zero,errorWrite=IntPtr.Zero;
      IntPtr attributes=IntPtr.Zero,handles=IntPtr.Zero,jobs=IntPtr.Zero,environment=IntPtr.Zero;bool initialized=false;
#if XRAY_HOST_TEST_HOOKS
      IntPtr inheritanceCanary=IntPtr.Zero;
#endif
      PROCESS_INFORMATION native=new PROCESS_INFORMATION();CoreChild child=new CoreChild();
      try {
        SECURITY_ATTRIBUTES security=new SECURITY_ATTRIBUTES();security.length=Marshal.SizeOf(security);security.inherit=true;
        if(!CreatePipe(out inputRead,out inputWrite,ref security,0)||!CreatePipe(out outputRead,out outputWrite,ref security,0)||!CreatePipe(out errorRead,out errorWrite,ref security,0))throw new HostFailure(4);
        if(!SetHandleInformation(inputWrite,1,0)||!SetHandleInformation(outputRead,1,0)||!SetHandleInformation(errorRead,1,0))throw new HostFailure(4);
        UIntPtr size=UIntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);
        if(size.ToUInt64()==0||size.ToUInt64()>65536)throw new HostFailure(4);
        attributes=Marshal.AllocHGlobal((int)size.ToUInt64());if(!InitializeProcThreadAttributeList(attributes,2,0,ref size))throw new HostFailure(4);initialized=true;
        handles=Marshal.AllocHGlobal(3*IntPtr.Size);Marshal.WriteIntPtr(handles,0,inputRead);Marshal.WriteIntPtr(handles,IntPtr.Size,outputWrite);Marshal.WriteIntPtr(handles,2*IntPtr.Size,errorWrite);
        jobs=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(jobs,job.CreationHandle);
#if XRAY_HOST_TEST_HOOKS
        if(Environment.GetEnvironmentVariable("XRAY_HOST_TEST_WINDOW")=="job-list-unavailable")throw new HostFailure(4);
        if(Environment.GetEnvironmentVariable("XRAY_HOST_TEST_WINDOW")=="handle-list"){
          inheritanceCanary=CreateEventW(ref security,true,false,"Local\\m2-inheritance-canary-"+Guid.NewGuid());
          if(inheritanceCanary==IntPtr.Zero)throw new HostFailure(4);
          Emit("{\"testInheritedHandle\":"+inheritanceCanary.ToInt64()+"}");
        }
#endif
        if(!UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),handles,new UIntPtr((uint)(3*IntPtr.Size)),IntPtr.Zero,IntPtr.Zero)||
           !UpdateProcThreadAttribute(attributes,0,new IntPtr(0x2000D),jobs,new UIntPtr((uint)IntPtr.Size),IntPtr.Zero,IntPtr.Zero))throw new HostFailure(4);
#if XRAY_HOST_TEST_HOOKS
        TestWindow("before-create",0);
#endif
        StringBuilder block=new StringBuilder();foreach(string key in new[]{"SystemRoot","TEMP","TMP","WINDIR"}){string value=Environment.GetEnvironmentVariable(key);if(value!=null)block.Append(key).Append('=').Append(value).Append('\0');}block.Append('\0');
        environment=Marshal.StringToHGlobalUni(block.ToString());
        STARTUPINFOEX startup=new STARTUPINFOEX();startup.basic.cb=Marshal.SizeOf(startup);startup.basic.flags=0x100;startup.basic.input=inputRead;startup.basic.output=outputWrite;startup.basic.error=errorWrite;startup.attributes=attributes;
        StringBuilder command=new StringBuilder("\""+core+"\" "+(check?"run -test -format=json -c stdin:":"run -format=json -c stdin:"));
        // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW.
        if(!CreateProcessW(core,command,IntPtr.Zero,IntPtr.Zero,true,0x08080404,environment,Path.GetDirectoryName(core),ref startup,out native)){
          int error=Marshal.GetLastWin32Error();throw new HostFailure(error==2||error==3||error==193||error==216?6:4);
        }
#if XRAY_HOST_TEST_HOOKS
        TestWindow("created-in-job",native.pid);
#endif
        child.Process=Process.GetProcessById((int)native.pid);
        // Hold the process object before resuming, including an immediate check exit.
        IntPtr retainedProcess=child.Process.Handle;
        child.Input=Take(ref inputWrite,FileAccess.Write);child.Output=Take(ref outputRead,FileAccess.Read);child.Error=Take(ref errorRead,FileAccess.Read);
        Close(ref inputRead);Close(ref outputWrite);Close(ref errorWrite);
#if XRAY_HOST_TEST_HOOKS
        TestWindow("before-resume",native.pid);
#endif
        if(ResumeThread(native.thread)==UInt32.MaxValue)throw new HostFailure(4);
#if XRAY_HOST_TEST_HOOKS
        TestWindow("after-resume",native.pid);
#endif
        return child;
      }catch(EntryPointNotFoundException){child.Dispose();throw new HostFailure(4);}catch{child.Dispose();throw;}
      finally {
        Close(ref native.thread);Close(ref native.process);
#if XRAY_HOST_TEST_HOOKS
        Close(ref inheritanceCanary);
#endif
        Close(ref inputRead);Close(ref inputWrite);Close(ref outputRead);Close(ref outputWrite);Close(ref errorRead);Close(ref errorWrite);
        if(initialized)DeleteProcThreadAttributeList(attributes);
        if(attributes!=IntPtr.Zero)Marshal.FreeHGlobal(attributes);if(handles!=IntPtr.Zero)Marshal.FreeHGlobal(handles);if(jobs!=IntPtr.Zero)Marshal.FreeHGlobal(jobs);if(environment!=IntPtr.Zero)Marshal.FreeHGlobal(environment);
      }
    }
    public void Dispose(){if(Input!=null)Input.Dispose();if(Output!=null)Output.Dispose();if(Error!=null)Error.Dispose();if(Process!=null)Process.Dispose();}
  }
  sealed class InputPump {
    public readonly ManualResetEvent ConfigReady=new ManualResetEvent(false);
    public byte[] Config;
    // 0=open, 1=life EOF, 2=invalid input. The main thread never blocks on stdin.
    public int EndState;
    readonly OwnedJob job;
    public InputPump(OwnedJob owned){job=owned;}
    void End(int value){Interlocked.Exchange(ref EndState,value);job.Stop();}
    public void Start(){Thread thread=new Thread(Read);thread.IsBackground=true;thread.Start();}
    void Read(){
      byte[] storage=new byte[65536], chunk=new byte[4096];int used=0;bool complete=false;
      try {
        Stream input=Console.OpenStandardInput();
        for(;;){
          int size=input.Read(chunk,0,chunk.Length);bool publish=false;
          if(size==0){End(complete?1:2);return;}
          for(int i=0;i<size;i++){
            byte next=chunk[i];
            if(complete){End(2);return;}
            if(next==10){
              if(used==0){End(2);return;}
              new UTF8Encoding(false,true).GetCharCount(storage,0,used);
              byte[] value=new byte[used];Buffer.BlockCopy(storage,0,value,0,used);Array.Clear(storage,0,storage.Length);
              Config=value;complete=true;publish=true;
            } else {
              if(next==13 || next==0 || used==storage.Length){End(2);return;}
              storage[used++]=next;
            }
          }
          Array.Clear(chunk,0,chunk.Length);
          if(publish)ConfigReady.Set();
        }
      }catch{End(2);}finally{Array.Clear(storage,0,storage.Length);Array.Clear(chunk,0,chunk.Length);}
    }
  }
  static string StartIdentity(Process process){return process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(System.Globalization.CultureInfo.InvariantCulture);}
  static string Role(int pid,string start){return "{\"pid\":"+pid+",\"start\":\""+start+"\"}";}
  static void Emit(string value){Console.Out.WriteLine(value);Console.Out.Flush();}
  static bool Alive(Process process){try{return !process.HasExited;}catch{return false;}}
  static void Discard(Stream stream){Thread drain=new Thread(()=>{byte[] bytes=new byte[4096];try{while(stream.Read(bytes,0,bytes.Length)>0)Array.Clear(bytes,0,bytes.Length);}catch{}finally{Array.Clear(bytes,0,bytes.Length);}});drain.IsBackground=true;drain.Start();}
  static bool DirectParent(int parent){PROCESS_BASIC_INFORMATION info;int returned;using(Process current=Process.GetCurrentProcess()){return NtQueryInformationProcess(current.Handle,0,out info,Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)),out returned)==0 && info.parentPid.ToInt64()==parent;}}
  static int Inspect(string pidRaw,string expected){
    int pid;long start;
    if(!int.TryParse(pidRaw,out pid)||pid<=1||!long.TryParse(expected,out start)||start<=0)return 2;
    string actual=null,status="unknown";
    try {using(Process process=Process.GetProcessById(pid)){actual=StartIdentity(process);status=actual!=expected?"different":(process.HasExited?"same-stopped":"same-running");}}
    catch(ArgumentException){status="missing";}
    catch(InvalidOperationException){status="missing";}
    catch(Win32Exception){status="unknown";}
    catch{status="unknown";}
    Emit("{\"pid\":"+pid+",\"start\":"+(actual==null?"null":"\""+actual+"\"")+",\"status\":\""+status+"\"}");return 0;
  }
  static bool OwnsPort(int port,int pid){
    int size=0;GetExtendedTcpTable(IntPtr.Zero,ref size,false,2,3,0);if(size<4||size>64*1024*1024)return false;
    IntPtr mem=Marshal.AllocHGlobal(size);
    try {if(GetExtendedTcpTable(mem,ref size,false,2,3,0)!=0)return false;int count=Marshal.ReadInt32(mem);
      if(count<0||count>(size-4)/24)return false;
      for(int i=0;i<count;i++){IntPtr row=IntPtr.Add(mem,4+i*24);int p=Marshal.ReadInt32(row,8);p=((p&255)<<8)|((p>>8)&255);
        if(Marshal.ReadInt32(row)==2&&p==port&&Marshal.ReadInt32(row,20)==pid&&Marshal.ReadInt32(row,4)==0x0100007f)return true;}
      return false;
    }finally{Marshal.FreeHGlobal(mem);}
  }
  static bool Cleanup(OwnedJob job,Process child,bool started){
    job.Stop();Stopwatch deadline=Stopwatch.StartNew();
    while(deadline.ElapsedMilliseconds<2000){
      bool stopped=!started || !Alive(child);
      if(stopped && job.Empty())return true;
      if(started){try{child.WaitForExit(20);}catch{}}
      else Thread.Sleep(20);
    }
    return (!started||!Alive(child))&&job.Empty();
  }
  static int Run(string core,int parentPid,int port,bool check,bool events){
    OwnedJob job=new OwnedJob();CoreChild ownedChild=null;Process child=null,parent=null;bool started=false,created=false,passed=false;int result=10,corePid=0;string coreStart=null,hostStart=null;
    InputPump input=null;
    try {
      if(!Path.IsPathRooted(core)||!File.Exists(core))throw new HostFailure(2);
      try {parent=Process.GetProcessById(parentPid);if(!DirectParent(parentPid)||!Alive(parent))throw new HostFailure(3);}
      catch{throw new HostFailure(3);}
      using(Process current=Process.GetCurrentProcess()){hostStart=StartIdentity(current);if(parent.StartTime.ToUniversalTime()>current.StartTime.ToUniversalTime())throw new HostFailure(3);}
      if(!job.Create())throw new HostFailure(4);created=true;
      ownedChild=CoreChild.Start(job,core,check);child=ownedChild.Process;started=true;corePid=child.Id;coreStart=StartIdentity(child);
      Discard(ownedChild.Output);Discard(ownedChild.Error);
      Thread parentWatch=new Thread(()=>{try{parent.WaitForExit();}catch{}job.Stop();});parentWatch.IsBackground=true;parentWatch.Start();
      if(events)Emit("{\"started\":true,\"host\":"+Role(Process.GetCurrentProcess().Id,hostStart)+",\"core\":"+Role(corePid,coreStart)+"}");
      input=new InputPump(job);input.Start();
      Stopwatch inputClock=Stopwatch.StartNew();
      while(!input.ConfigReady.WaitOne(10)){
        if(!Alive(parent)){result=3;break;}
        if(input.EndState!=0||!Alive(child)){result=8;break;}
        if(inputClock.ElapsedMilliseconds>=5000){result=check?12:8;break;}
      }
      if(!input.ConfigReady.WaitOne(0)){if(result==10)result=8;}
      else if(input.EndState!=0){result=8;}
      else {
        int writeState=0;byte[] payload=input.Config;
        Thread writer=new Thread(()=>{try{Stream stream=ownedChild.Input;stream.Write(payload,0,payload.Length);stream.Flush();stream.Close();Interlocked.Exchange(ref writeState,1);}catch{Interlocked.Exchange(ref writeState,2);}finally{Array.Clear(payload,0,payload.Length);}});
        writer.IsBackground=true;writer.Start();Stopwatch clock=Stopwatch.StartNew();
        int budget=check?5000:10000;bool ready=false;
        while(clock.ElapsedMilliseconds<budget){
          if(!Alive(parent)){result=3;break;}
          if(input.EndState!=0){result=check||input.EndState==2?8:0;break;}
          if(Thread.VolatileRead(ref writeState)==2){result=8;break;}
          if(!Alive(child)){
            // An immediate successful core can exit between pipe-close and the writer's
            // completion store. Join the bounded writer before judging that exit.
            writer.Join(200);
            result=check&&Thread.VolatileRead(ref writeState)==1&&child.ExitCode==0?0:check?8:9;passed=check&&result==0;break;
          }
          if(!check&&Thread.VolatileRead(ref writeState)==1&&OwnsPort(port,corePid)){
            Emit(events?"{\"ready\":true,\"pid\":"+corePid+",\"host\":"+Role(Process.GetCurrentProcess().Id,hostStart)+",\"core\":"+Role(corePid,coreStart)+"}":"{\"ready\":true,\"pid\":"+corePid+"}");ready=true;result=0;break;
          }
          Thread.Sleep(10);
        }
        if(check&&!passed&&result==10)result=12;
        else if(!check&&!ready&&result==10)result=9;
        if(ready){
          while(Alive(child)&&Alive(parent)&&input.EndState==0)Thread.Sleep(20);
          result=!Alive(parent)?3:input.EndState==2?8:input.EndState==1?0:child.ExitCode;
        }
      }
    }catch(HostFailure failure){result=failure.Code;}catch{result=10;}
    finally{
      if(created){if(!Cleanup(job,child,started))result=11;}
      else if(started&&Alive(child)){try{child.Kill();if(!child.WaitForExit(2000))result=11;}catch{result=11;}}
      job.Dispose();
      if(input!=null && input.Config!=null)Array.Clear(input.Config,0,input.Config.Length);
      if(ownedChild!=null)ownedChild.Dispose();
      // Parent watcher has a captured process handle; do not close it while it waits.
    }
    if(check&&passed&&result==0)Emit("{\"checked\":true,\"pid\":"+corePid+",\"host\":"+Role(Process.GetCurrentProcess().Id,hostStart)+",\"core\":"+Role(corePid,coreStart)+"}");
    return result;
  }
  static int Main(string[] args){
    if(args.Length==2&&args[0]=="--version"&&args[1]=="--json"){
      Emit("{\"hostProtocolVersion\":1,\"entryProtocol\":\"socks5\",\"platformKey\":\"win32-x64\",\"modes\":[\"serve\",\"check\"],\"capabilities\":[\"started-identities\",\"inspect\"]}");return 0;
    }
    if(args.Length==3&&args[0]=="--inspect")return Inspect(args[1],args[2]);
    bool check=args.Length==3&&args[0]=="--check",events=check||(args.Length==4&&args[0]=="--serve");
    if(!check && !(args.Length==3&&!args[0].StartsWith("--")) && !(args.Length==4&&args[0]=="--serve"))return 2;
    int offset=events?1:0,parent,port=0;
    if(!int.TryParse(args[offset+1],out parent)||parent<=1)return 2;
    if(!check&&(!int.TryParse(args[offset+2],out port)||port<1||port>65535))return 2;
    return Run(args[offset],parent,port,check,events);
  }
}
