"""Launch only an owned --version probe on a private, noninteractive desktop."""
import argparse
import ctypes as c
from ctypes import wintypes as w
import json
from pathlib import Path
import uuid

parser = argparse.ArgumentParser()
parser.add_argument('--executable', required=True)
parser.add_argument('--output', required=True)
parser.add_argument('--timeout-ms', type=int, default=12000)
args = parser.parse_args()
exe = str(Path(args.executable).absolute())
output = Path(args.output).absolute()
output.parent.mkdir(parents=True, exist_ok=True)
k = c.WinDLL('kernel32', use_last_error=True)
u = c.WinDLL('user32', use_last_error=True)
k.SetErrorMode(0x0001 | 0x0002 | 0x8000)

class SA(c.Structure):
    _fields_ = [('nLength', w.DWORD), ('lpSecurityDescriptor', w.LPVOID), ('bInheritHandle', w.BOOL)]
class SI(c.Structure):
    _fields_ = [('cb', w.DWORD), ('lpReserved', w.LPWSTR), ('lpDesktop', w.LPWSTR), ('lpTitle', w.LPWSTR),
                ('dwX', w.DWORD), ('dwY', w.DWORD), ('dwXSize', w.DWORD), ('dwYSize', w.DWORD),
                ('dwXCountChars', w.DWORD), ('dwYCountChars', w.DWORD), ('dwFillAttribute', w.DWORD),
                ('dwFlags', w.DWORD), ('wShowWindow', w.WORD), ('cbReserved2', w.WORD), ('lpReserved2', c.POINTER(c.c_byte)),
                ('hStdInput', w.HANDLE), ('hStdOutput', w.HANDLE), ('hStdError', w.HANDLE)]
class PI(c.Structure):
    _fields_ = [('hProcess', w.HANDLE), ('hThread', w.HANDLE), ('dwProcessId', w.DWORD), ('dwThreadId', w.DWORD)]
k.CreateFileW.argtypes = [w.LPCWSTR,w.DWORD,w.DWORD,c.POINTER(SA),w.DWORD,w.DWORD,w.HANDLE]
k.CreateFileW.restype = w.HANDLE
k.CreateProcessW.argtypes = [w.LPCWSTR,w.LPWSTR,w.LPVOID,w.LPVOID,w.BOOL,w.DWORD,w.LPVOID,w.LPCWSTR,c.POINTER(SI),c.POINTER(PI)]
k.CreateProcessW.restype = w.BOOL
k.WaitForSingleObject.argtypes = [w.HANDLE,w.DWORD]
k.GetExitCodeProcess.argtypes = [w.HANDLE,c.POINTER(w.DWORD)]
k.TerminateProcess.argtypes = [w.HANDLE,w.UINT]
k.CloseHandle.argtypes = [w.HANDLE]
u.CreateDesktopW.argtypes = [w.LPCWSTR,w.LPCWSTR,w.LPVOID,w.DWORD,w.DWORD,w.LPVOID]
u.CreateDesktopW.restype = w.HANDLE
u.CloseDesktop.argtypes = [w.HANDLE]
CALLBACK = c.WINFUNCTYPE(w.BOOL,w.HWND,w.LPARAM)
u.EnumDesktopWindows.argtypes = [w.HANDLE,CALLBACK,w.LPARAM]
u.EnumChildWindows.argtypes = [w.HWND,CALLBACK,w.LPARAM]
u.GetWindowTextW.argtypes = [w.HWND,w.LPWSTR,c.c_int]
u.GetWindowThreadProcessId.argtypes = [w.HWND,c.POINTER(w.DWORD)]

name = 'MultiZen-XPCOM-Probe-' + uuid.uuid4().hex
desk = u.CreateDesktopW(name, None, None, 0, 0x01ff, None)
if not desk:
    raise c.WinError(c.get_last_error())
security = SA(c.sizeof(SA), None, True)
log = str(output.with_suffix('.log'))
stdout = k.CreateFileW(log, 0x40000000, 3, c.byref(security), 2, 0x80, None)
stdin = k.CreateFileW('NUL', 0x80000000, 3, c.byref(security), 3, 0x80, None)
pi = PI()
report = {'executable': exe, 'directoryCharacters': len(str(Path(exe).parent)), 'directoryUtf8Bytes': len(str(Path(exe).parent).encode()),
          'dependentListUtf8Bytes': len(str(Path(exe).parent / 'dependentlibs.list').encode()), 'privateDesktop': True,
          'arguments': ['--version'], 'windows': [], 'userProcessesTouched': False}
try:
    si = SI(); si.cb = c.sizeof(SI); si.lpDesktop = name; si.dwFlags = 0x101; si.wShowWindow = 0
    si.hStdInput = stdin; si.hStdOutput = stdout; si.hStdError = stdout
    command = c.create_unicode_buffer('"' + exe + '" --version')
    ok = k.CreateProcessW(exe, command, None, None, True, 0x08000000, None, str(Path(exe).parent), c.byref(si), c.byref(pi))
    if not ok:
        report['createError'] = c.get_last_error()
    else:
        report['ownedPid'] = pi.dwProcessId
        wait = k.WaitForSingleObject(pi.hProcess, args.timeout_ms)
        report['waitResult'] = wait
        @CALLBACK
        def child(hwnd, unused):
            text = c.create_unicode_buffer(4096); u.GetWindowTextW(hwnd, text, len(text))
            if text.value: report['windows'].append(text.value)
            return True
        @CALLBACK
        def window(hwnd, unused):
            pid = w.DWORD(); u.GetWindowThreadProcessId(hwnd,c.byref(pid))
            if pid.value == pi.dwProcessId:
                child(hwnd,0); u.EnumChildWindows(hwnd,child,0)
            return True
        u.EnumDesktopWindows(desk,window,0)
        code = w.DWORD(); k.GetExitCodeProcess(pi.hProcess,c.byref(code)); report['exitCodeBeforeCleanup'] = code.value
        if wait == 258:
            # This exact handle was returned by this probe's CreateProcessW.
            k.TerminateProcess(pi.hProcess, 253); k.WaitForSingleObject(pi.hProcess, 5000)
            report['ownedTimedOutProbeTerminated'] = True
finally:
    for handle in [pi.hThread, pi.hProcess, stdout, stdin]:
        if handle and handle != w.HANDLE(-1).value: k.CloseHandle(handle)
    u.CloseDesktop(desk)
report['output'] = Path(log).read_text('utf8',errors='replace')
output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
print(json.dumps(report,ensure_ascii=True,indent=2))
