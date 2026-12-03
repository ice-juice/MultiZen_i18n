// A controlled outer Job proves that native core JOB_LIST supports the CI nesting case.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
class NestedJob {
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security,string name);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static int Main(string[] args){
    if(args.Length!=2)return 2;
    IntPtr job=CreateJobObject(IntPtr.Zero,null);if(job==IntPtr.Zero)return 80;
    try {
      if(!AssignProcessToJobObject(job,Process.GetCurrentProcess().Handle))return 81;
      ProcessStartInfo options=new ProcessStartInfo(args[0],"--check \""+args[1]+"\" "+Process.GetCurrentProcess().Id);
      options.UseShellExecute=false;options.CreateNoWindow=true;options.RedirectStandardInput=true;options.RedirectStandardOutput=true;options.RedirectStandardError=true;
      using(Process host=Process.Start(options)){
        string started=host.StandardOutput.ReadLine();if(started==null)return 82;Console.WriteLine(started);Console.Out.Flush();
        host.StandardInput.Write(Console.ReadLine()+"\n");host.StandardInput.Flush();
        Console.Write(host.StandardOutput.ReadToEnd());Console.Error.Write(host.StandardError.ReadToEnd());
        if(!host.WaitForExit(7000)){host.Kill();return 83;}return host.ExitCode;
      }
    }finally{CloseHandle(job);}
  }
}
