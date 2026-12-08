"""Native argument-parser probe, not an installer: no registry or app operations.

Compiles a tiny .onInit-only executable with builder's NSIS 3.0.4.1 and
StdUtils 3.4.1. It writes only its task-local text result then Quit; the empty
Section can never install payload. No MultiZen executable is invoked.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid

BASE = Path(__file__).resolve().parent
ROOT = BASE.parents[4]


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def main():
    if sys.platform != 'win32':
        raise RuntimeError('NATIVE_WINDOWS_REQUIRED')
    cache = Path(os.environ['LOCALAPPDATA']) / 'electron-builder/Cache/nsis'
    nsis = cache / 'nsis-3.0.4.1'
    plugin = cache / 'nsis-resources-3.4.1/plugins/x86-unicode/StdUtils.dll'
    compiler = nsis / 'Bin/makensis.exe'
    header = ROOT / 'apps/desktop/node_modules/app-builder-lib/templates/nsis/include/StdUtils.nsh'
    for path in (compiler, plugin, header):
        if not path.is_file(): raise RuntimeError('EXPECTED_BUILDER_NSIS_INPUT_MISSING')
    stage = BASE / '.runtime' / ('parser-' + str(uuid.uuid4()))
    stage.mkdir(parents=True, exist_ok=False)
    script = stage / 'probe.nsi'; executable = stage / 'probe.exe'
    script.write_text('''Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Read only NSIS argument probe"
OutFile "''' + str(executable) + '''"
InstallDir "C:\\ProbeDefaultNeverInstalled"
!addplugindir /x86-unicode "''' + str(plugin.parent) + '''"
!include "''' + str(header) + '''"
!include LogicLib.nsh
Function .onInit
  StrCpy $1 $INSTDIR
  ${StdUtils.GetParameter} $R0 "D" ""
  ${If} $R0 != ""
    StrCpy $INSTDIR $R0
  ${EndIf}
  FileOpen $2 "$EXEDIR\\result.txt" w
  FileWriteWord $2 0xFEFF
  FileWriteUTF16LE $2 "$1$\\r$\\n$R0$\\r$\\n$INSTDIR$\\r$\\n$CMDLINE$\\r$\\n"
  FileClose $2
  SetErrorLevel 0
  Quit
FunctionEnd
Section
  Abort "Probe must exit in .onInit before sections"
SectionEnd
''', encoding='utf-8')
    compiled = subprocess.run([str(compiler), '/V2', '/INPUTCHARSET', 'UTF8', str(script)],
                              cwd=stage, capture_output=True, timeout=30)
    if compiled.returncode:
        raise RuntimeError(compiled.stdout.decode(errors='replace') + compiled.stderr.decode(errors='replace'))
    destination = str(stage / '路径 空格' / 'MultiZen 安装 副本')
    prefix = subprocess.list2cmdline([str(executable)]) + ' /S /currentuser '
    spec = importlib.util.spec_from_file_location('windows_installation_probe', BASE / 'run-windows.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    variants = [('unquoted', prefix + '/D=' + destination), ('quoted-value', prefix + '/D="' + destination + '"'),
                ('quoted-argument', prefix + '"/D=' + destination + '"'), ('production-command', module.nsis_command(executable, destination))]
    records = []
    for name, line in variants:
        completed = subprocess.run(line, executable=str(executable), shell=False, cwd=stage, timeout=15,
                                   creationflags=subprocess.CREATE_NO_WINDOW)
        if completed.returncode: raise RuntimeError('PARSER_PROBE_FAILED_' + name + '_EXIT_' + str(completed.returncode))
        values = (stage / 'result.txt').read_text(encoding='utf-16').splitlines()
        if len(values) != 4: raise RuntimeError('PROBE_OUTPUT_INVALID')
        records.append({'form': name, 'commandLine': line, 'builtinInstallDir': values[0], 'stdUtilsD': values[1],
                        'effectiveInstallDir': values[2], 'nsisCommandLine': values[3],
                        'effectiveMatchesRequested': values[2] == destination})
    expected = {'unquoted': False, 'quoted-value': True, 'quoted-argument': True, 'production-command': True}
    if any(row['effectiveMatchesRequested'] != expected[row['form']] for row in records):
        raise RuntimeError('NATIVE_PARSER_RESULT_DOES_NOT_MATCH_REVIEWED_CONTRACT')
    result = {'schemaVersion': 1, 'status': 'PASS_NATIVE_NSIS_PARSER_PROBE', 'requestedDestination': destination,
              'createdRequestedDirectory': Path(destination).exists(), 'cases': records,
              'inputs': {'nsisVersion': '3.0.4.1', 'resourcesVersion': '3.4.1', 'compilerSha256': sha(compiler),
                         'stdUtilsSha256': sha(plugin), 'headerSha256': sha(header), 'probeSourceSha256': sha(script),
                         'installationEntrySha256': sha(BASE / 'run-windows.py')},
              'scope': 'Only a task-local argument probe runs; no payload extraction, install registration, shortcuts, user data or application execution'}
    if result['createdRequestedDirectory']: raise RuntimeError('PROBE_UNEXPECTED_INSTALL_DIRECTORY')
    portable = json.dumps(result, ensure_ascii=False).replace(json.dumps(str(ROOT), ensure_ascii=False)[1:-1], '<repo>')
    output = BASE / 'native-parser-evidence.json'
    output.write_text(json.dumps(json.loads(portable), indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(json.dumps({'output': output.relative_to(ROOT).as_posix(), 'cases': [{'form': row['form'], 'matches': row['effectiveMatchesRequested']} for row in records]}))


if __name__ == '__main__':
    main()
