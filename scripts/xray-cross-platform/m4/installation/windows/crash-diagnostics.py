"""Bounded diagnostic evidence only; never changes a failed installer outcome."""
from datetime import datetime, timedelta, timezone
import base64
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import subprocess

BASE = Path(__file__).resolve().parent
MAX_EVENTS = 8
QUERY_LIMIT = 32
QUERY_SECONDS = 10
MAX_OUTPUT = 32768
# M4's early source inventory includes this Python module. Pin the fixed PS
# query as LF-normalized source as well, independent of Git checkout newlines.
QUERY_SOURCE_SHA256 = '5d4188e5eaeac57855361e737a70410f8b1fe65a2c50088ca5321f0a526f01fa'
GUID = re.compile(r'^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$')
COMMON = {'provider', 'eventId', 'recordId', 'timeCreatedUtc', 'reportId'}
FAULT = {'processId', 'appName', 'appVersion', 'moduleName', 'moduleVersion', 'exceptionCode', 'faultOffset'}


def utc(value):
    if not isinstance(value, str) or len(value) > 40: raise ValueError('INVALID_UTC')
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if result.tzinfo is None or result.utcoffset() != timedelta(0): raise ValueError('UTC_REQUIRED')
    return result


def bounds(process):
    start, end = utc(process['startedUtc']), utc(process['finishedUtc'])
    if not timedelta(0) <= end - start <= timedelta(seconds=315): raise ValueError('COMMAND_WINDOW_OUT_OF_BOUNDS')
    if type(process['pid']) is not int or not 1 < process['pid'] < 2**32: raise ValueError('OWNED_PID_REQUIRED')
    if type(process['exitCode']) is not int or not 0 < process['exitCode'] <= 0xffffffff: raise ValueError('FAILED_EXIT_REQUIRED')
    if process['timedOut'] is not False or process['cleanupConfirmed'] is not True: raise ValueError('FINISHED_OWNED_PROCESS_REQUIRED')
    return start - timedelta(seconds=1), end + timedelta(seconds=2)


def validate_result(value, application, process):
    start, end = bounds(process)
    if set(value) != {'status', 'queried', 'queryLimitReached', 'events'}: raise ValueError('UNEXPECTED_QUERY_FIELDS')
    if value['status'] not in ('QUERY_COMPLETE', 'NO_MATCHING_EVENTS'): raise ValueError('INVALID_QUERY_STATUS')
    if type(value['queried']) is not int or not 0 <= value['queried'] <= QUERY_LIMIT: raise ValueError('QUERY_LIMIT')
    if type(value['queryLimitReached']) is not bool: raise ValueError('QUERY_LIMIT_FLAG')
    events = value['events']
    if not isinstance(events, list) or len(events) > MAX_EVENTS: raise ValueError('EVENT_LIMIT')
    matched_reports = set()
    expected_name = PureWindowsPath(str(application)).name
    for item in events:
        fault = item.get('provider') == 'Application Error' and item.get('eventId') == 1000
        wer = item.get('provider') == 'Windows Error Reporting' and item.get('eventId') == 1001
        if not (fault or wer) or set(item) != COMMON | (FAULT if fault else set()): raise ValueError('UNEXPECTED_EVENT_FIELDS')
        if type(item['recordId']) is not int or item['recordId'] <= 0: raise ValueError('EVENT_IDENTITY')
        if not start <= utc(item['timeCreatedUtc']) <= end: raise ValueError('EVENT_OUTSIDE_COMMAND_WINDOW')
        report_id = item['reportId']
        if report_id is not None and (not isinstance(report_id, str) or not GUID.fullmatch(report_id)): raise ValueError('INVALID_REPORT_ID')
        if fault:
            if item['processId'] != process['pid'] or item['appName'] != expected_name: raise ValueError('OTHER_PROCESS_EVENT')
            for name in ('appVersion', 'moduleVersion'):
                if item[name] is not None and not re.fullmatch(r'[0-9.]{1,32}', item[name]): raise ValueError('INVALID_VERSION')
            if item['moduleName'] is not None and not re.fullmatch(r'[A-Za-z0-9_. -]{1,128}', item['moduleName']): raise ValueError('INVALID_MODULE_NAME')
            for name in ('exceptionCode', 'faultOffset'):
                if item[name] is not None and not re.fullmatch(r'(?:0x)?[0-9a-fA-F]{1,16}', item[name]): raise ValueError('INVALID_FAULT_CODE')
            if report_id: matched_reports.add(report_id.lower())
    for item in events:
        if item['eventId'] == 1001 and (not item['reportId'] or item['reportId'].lower() not in matched_reports): raise ValueError('UNBOUND_WER_REPORT')
    return value


def query_events(application, process):
    start, end = bounds(process)
    script = BASE / 'crash-events.ps1'
    if script.is_symlink() or hashlib.sha256(script.read_bytes().replace(b'\r\n', b'\n')).hexdigest() != QUERY_SOURCE_SHA256: raise ValueError('QUERY_SOURCE_CHANGED')
    executable = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    # Only fixed, hash-bound source is encoded. Exact input values remain data
    # in a small private environment; no script interpolation or policy change.
    environment = {key: value for key, value in os.environ.items() if key.casefold() in
                   {'systemroot', 'windir', 'path', 'pathext', 'temp', 'tmp', 'systemdrive'}}
    environment.update(MULTIZEN_CRASH_APPLICATION=str(application), MULTIZEN_CRASH_PID=str(process['pid']),
                       MULTIZEN_CRASH_START=start.isoformat(), MULTIZEN_CRASH_END=end.isoformat())
    encoded = base64.b64encode(script.read_text(encoding='utf-8').encode('utf-16le')).decode('ascii')
    completed = subprocess.run([str(executable), '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], env=environment,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=QUERY_SECONDS, check=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if len(completed.stdout) > MAX_OUTPUT: raise ValueError('QUERY_OUTPUT_LIMIT')
    return json.loads(completed.stdout.decode('utf-8-sig'))


def collect(application, process, query=None):
    report = {'schemaVersion': 1, 'kind': 'WINDOWS_OWNED_INSTALLER_CRASH_DIAGNOSTIC', 'status': 'UNAVAILABLE',
        'installerOutcomeChanged': False, 'installerRetried': False, 'queryTimeoutSeconds': QUERY_SECONDS,
        'queryCandidateLimit': QUERY_LIMIT, 'eventLimit': MAX_EVENTS, 'events': [],
        'scope': 'One read-only Application Error/WER query for the exact executable, owned PID and command window; no Message, XML, account, dump, attachment or system-log export',
        'limitation': 'A single immediate bounded query can miss delayed WER events; no event is not proof of no crash'}
    try:
        start, end = bounds(process)
        report.update(pid=process['pid'], exitCode=process['exitCode'], exitCodeHex=f"0x{process['exitCode']:08X}",
            startedUtc=process['startedUtc'], finishedUtc=process['finishedUtc'],
            queryStartUtc=start.isoformat(), queryEndUtc=end.isoformat(),
            executableName=PureWindowsPath(str(application)).name,
            executablePathSha256=hashlib.sha256(str(application).casefold().encode('utf-8')).hexdigest())
        value = validate_result((query or query_events)(application, process), application, process)
        report.update(status='MATCHED_PUBLIC_CRASH_EVENTS' if value['events'] else 'NO_MATCHING_PUBLIC_CRASH_EVENT',
            events=value['events'], queried=value['queried'], queryLimitReached=value['queryLimitReached'])
    except Exception as error:
        # Exception messages/stdout may contain raw event text or local paths.
        report['errorType'] = type(error).__name__
    return report
