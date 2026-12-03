"""Read-only Win32 loader probe; run each directory in a fresh process."""
import argparse
import ctypes
from ctypes import wintypes
import hashlib
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--directory', required=True)
parser.add_argument('--output')
args = parser.parse_args()
directory = Path(args.directory).resolve()
kernel = ctypes.WinDLL('kernel32', use_last_error=True)
kernel.SetErrorMode(0x0001 | 0x0002 | 0x8000)
kernel.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]
kernel.LoadLibraryExW.restype = wintypes.HMODULE
kernel.FreeLibrary.argtypes = [wintypes.HMODULE]
kernel.GetFileAttributesW.argtypes = [wintypes.LPCWSTR]
kernel.GetFileAttributesW.restype = wintypes.DWORD
kernel.GetShortPathNameW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
kernel.GetShortPathNameW.restype = wintypes.DWORD
short = ctypes.create_unicode_buffer(32768)
short_result = kernel.GetShortPathNameW(str(directory), short, len(short))
report = {'directory': str(directory), 'directoryCharacters': len(str(directory)), 'directoryUtf8Bytes': len(str(directory).encode()),
          'shortPath': short.value if short_result else None, 'checks': [], 'boundary': 'Win32 LoadLibraryExW only, no browser/profile startup and no user input.'}
handles = []
try:
    for name in ['dependentlibs.list', 'mozglue.dll', 'nss3.dll', 'gkcodecs.dll', 'lgpllibs.dll', 'xul.dll']:
        file = directory / name
        text = str(file)
        ctypes.set_last_error(0)
        attrs = kernel.GetFileAttributesW(text)
        item = {'file': name, 'characters': len(text), 'utf8Bytes': len(text.encode()), 'attributesOk': attrs != 0xffffffff,
                'attributeError': ctypes.get_last_error()}
        if name.endswith('.dll'):
            ctypes.set_last_error(0)
            handle = kernel.LoadLibraryExW(text, None, 8)  # LOAD_WITH_ALTERED_SEARCH_PATH
            error = ctypes.get_last_error()
            item.update(loaded=bool(handle), error=error, errorText=ctypes.FormatError(error).strip() if error else '')
            if handle:
                handles.append(handle)
        else:
            item['sha256'] = hashlib.sha256(file.read_bytes()).hexdigest()
        report['checks'].append(item)
finally:
    for handle in reversed(handles):
        kernel.FreeLibrary(handle)
output = json.dumps(report, ensure_ascii=False, indent=2)
if args.output:
    Path(args.output).write_text(output + '\n', encoding='utf8')
print(output)
