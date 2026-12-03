// Windows process owner. Job handle is never inherited: host death kills Xray.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
class XrayHost {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long a,b; public uint flags; public UIntPtr min,max; public uint active; public UIntPtr affinity; public uint priority,scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT basic; public IO_COUNTERS io; public UIntPtr a,b,c,d; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job,int cls,IntPtr data,uint size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table,ref int size,bool order,int family,int cls,uint reserved);
  static bool OwnsPort(int port,int pid) {
    int size=0; GetExtendedTcpTable(IntPtr.Zero,ref size,false,2,3,0);
    IntPtr mem=Marshal.AllocHGlobal(size);
    try { if(GetExtendedTcpTable(mem,ref size,false,2,3,0)!=0)return false;
      int count=Marshal.ReadInt32(mem); for(int i=0;i<count;i++) {
        IntPtr row=IntPtr.Add(mem,4+i*24); int p=Marshal.ReadInt32(row,8); p=((p&255)<<8)|((p>>8)&255);
        if(Marshal.ReadInt32(row)==2 && p==port && Marshal.ReadInt32(row,20)==pid && Marshal.ReadInt32(row,4)==0x0100007f)return true;
      } return false;
    } finally { Marshal.FreeHGlobal(mem); }
  }
  static int Main(string[] args) {
    if(args.Length!=3)return 2;
    IntPtr job=IntPtr.Zero; Process child=null;
    try {
      int parentId=int.Parse(args[1]), port=int.Parse(args[2]);
      Process parent=Process.GetProcessById(parentId);
      if(parent.HasExited || parent.StartTime.ToUniversalTime()>Process.GetCurrentProcess().StartTime.ToUniversalTime())return 3;
      job=CreateJobObject(IntPtr.Zero,null); if(job==IntPtr.Zero)return 4;
      EXT_LIMIT limit=new EXT_LIMIT();limit.basic.flags=0x2000;
      int size=Marshal.SizeOf(limit);IntPtr buffer=Marshal.AllocHGlobal(size);
      try{Marshal.StructureToPtr(limit,buffer,false);if(!SetInformationJobObject(job,9,buffer,(uint)size))return 5;}finally{Marshal.FreeHGlobal(buffer);}
      // No UUID on argv. Xray waits on its config pipe until assigned to the job.
      ProcessStartInfo si=new ProcessStartInfo(args[0],"run -format=json -c stdin:");
      si.UseShellExecute=false;si.CreateNoWindow=true;si.RedirectStandardInput=true;si.RedirectStandardOutput=true;si.RedirectStandardError=true;
      si.EnvironmentVariables.Clear(); foreach(string key in new[]{"SystemRoot","WINDIR","TEMP","TMP"}){string v=Environment.GetEnvironmentVariable(key);if(v!=null)si.EnvironmentVariables[key]=v;}
      si.WorkingDirectory=Path.GetDirectoryName(args[0]);
      child=new Process();child.StartInfo=si;child.OutputDataReceived+=(s,e)=>{};child.ErrorDataReceived+=(s,e)=>{};
      if(!child.Start())return 6;
      if(!AssignProcessToJobObject(job,child.Handle)){child.Kill();child.WaitForExit();return 7;}
      child.BeginOutputReadLine();child.BeginErrorReadLine();
      IntPtr ownedJob=job;
      Thread watcher=new Thread(()=>{try{parent.WaitForExit();}catch{} TerminateJobObject(ownedJob,1);});watcher.IsBackground=true;watcher.Start();
      string config=Console.ReadLine();if(config==null || config.Length>65536)return 8;
      child.StandardInput.Write(config);child.StandardInput.Close();
      Thread pipe=new Thread(()=>{try{while(Console.ReadLine()!=null){} }catch{} TerminateJobObject(ownedJob,0);});pipe.IsBackground=true;pipe.Start();
      var clock=Stopwatch.StartNew();
      while(clock.ElapsedMilliseconds<10000 && !child.HasExited){
        if(OwnsPort(port,child.Id)){Console.WriteLine("{\"ready\":true,\"pid\":"+child.Id+"}");Console.Out.Flush();child.WaitForExit();return child.ExitCode;}
        Thread.Sleep(25);
      }
      return 9;
    }catch { return 10; }
    finally{if(job!=IntPtr.Zero){TerminateJobObject(job,0);CloseHandle(job);}if(child!=null)child.Dispose();}
  }
}
