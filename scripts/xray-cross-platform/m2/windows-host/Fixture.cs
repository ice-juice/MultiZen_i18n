// Controlled child for host-boundary tests. No public network or configuration files.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

class Fixture {
  [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle,int cls,IntPtr info,int length,out int returned);
  static int Main(string[] args) {
    if(args.Length==1 && args[0]=="--descendant"){Thread.Sleep(600000);return 0;}
    if(String.Join(" ",args)!="run -test -format=json -c stdin:")return 75;
    string path=Process.GetCurrentProcess().MainModule.FileName;
    string kind=Path.GetFileNameWithoutExtension(path);
    foreach(System.Collections.DictionaryEntry pair in Environment.GetEnvironmentVariables())
      if(((string)pair.Value).StartsWith("m2-secret-"))return 71;
    if(kind=="blocked"){Thread.Sleep(60000);return 0;}
    MemoryStream buffer=new MemoryStream();Console.OpenStandardInput().CopyTo(buffer);
    byte[] bytes=buffer.ToArray();
    // Deliberately echo the input: production host must discard both streams.
    Console.Out.Write(Encoding.UTF8.GetString(bytes));Console.Error.Write(Encoding.UTF8.GetString(bytes));
    if(kind=="handles"){
      long value;if(!long.TryParse(Encoding.UTF8.GetString(bytes),out value))return 74;
      IntPtr info=Marshal.AllocHGlobal(65536);
      try{int returned;if(NtQueryObject(new IntPtr(value),1,info,65536,out returned)==0){string name=Marshal.PtrToStringUni(Marshal.ReadIntPtr(info,8),(ushort)Marshal.ReadInt16(info)/2);if(name!=null&&name.Contains("m2-inheritance-canary-"))return 73;}}
      finally{Marshal.FreeHGlobal(info);}
    }
    if(kind=="hanging"){Thread.Sleep(60000);return 0;}
    if(kind=="tree"){
      Process child=Process.Start(new ProcessStartInfo(path,"--descendant"){UseShellExecute=false,CreateNoWindow=true});
      File.WriteAllText(Path.Combine(Path.GetDirectoryName(path),"child-"+Process.GetCurrentProcess().Id+".pid"),child.Id.ToString());
    }
    if(bytes.Length==0)return 72;
    return 0;
  }
}
