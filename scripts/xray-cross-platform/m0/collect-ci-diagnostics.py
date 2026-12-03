"""Collect only known textual M0 logs, never userData, keyrings or dependencies."""
import argparse
import hashlib
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--platform', required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[3]
base = root / 'scripts/xray-cross-platform/m0'
target = root / 'scripts/xray-cross-platform/evidence/ci' / args.platform / 'diagnostics'
target.mkdir(parents=True, exist_ok=True)
asset_evidence = root / 'scripts/xray-cross-platform/evidence/m0/assets-signing'
asset_record = asset_evidence / (args.platform + '.json')
asset_failure = asset_evidence / 'asset-failure.json'
if asset_record.is_file() and asset_failure.is_file():
    current_asset = json.loads(asset_record.read_text(encoding='utf-8'))
    if current_asset.get('status') != 'PASS_STATIC':
        (target.parent / 'asset-failure.json').write_bytes(asset_failure.read_bytes())
patterns = [
    'platform-acceptance/.runtime/prepare-*/*.log',
    'platform-acceptance/.runtime/storage-*/stdout.log',
    'platform-acceptance/.runtime/storage-*/stderr.log',
    'platform-acceptance/.runtime/linux-ci-*/keyring-*.log',
    'process-host/.runtime/run-*/build.log',
    'process-host/.runtime/run-*/stderr.log',
    'process-host/.runtime/run-*/raw.ndjson',
]
records = []
failed_reports = []
for name in ['process-host.json', 'private-entry.json', 'signing.json', 'electron-runtime.json', 'storage.json', 'sandbox-helper.json', 'asset-failure.json']:
    path = target.parent / name
    if path.is_file():
        report = json.loads(path.read_text(encoding='utf-8'))
        status = report.get('result', report.get('status'))
        if status not in ('PASS', 'PASS_NATIVE_FIXTURE', 'PASS_CI_SANDBOX_HELPER', 'PASS_PRIVATE_ENTRY_WITH_UPSTREAM_LIMITATION'):
            detail = {'report': name, 'status': status,
                      **{key: report[key] for key in ['phase', 'reasonCode', 'errorType', 'error', 'url', 'statusCode'] if key in report}}
            if name == 'process-host.json':
                detail.update({key: report[key] for key in ['summary', 'exactScenarioMatrix', 'summaryCountsMatchCases',
                               'guardianIdentitiesVerified', 'timedOut', 'timeoutCleanup', 'exitCode',
                               'portReuseCalibration'] if key in report})
                detail['failedCases'] = [case for case in report.get('cases', []) if not case.get('pass')][:3]
                detail['remainingGuardians'] = [row for row in report.get('guardianIdentities', []) if not row.get('stopped')][:3]
            if name == 'private-entry.json':
                detail.update({key: report[key] for key in ['reason', 'expectedCases', 'passedCases', 'exactScenarioMatrix', 'cleanupVerified', 'fileDescriptors'] if key in report})
                detail['failedCases'] = [row for row in report.get('cases', []) if not row.get('passed')][:3]
                detail['cleanupErrors'] = [row.get('errors') for row in report.get('cleanups', []) if row.get('errors')][:3]
                detail['upstreamBaselineStatus'] = report.get('upstreamLimitations', {}).get('status')
                detail['unclassifiedBaselines'] = [row for row in report.get('upstreamLimitations', {}).get('observations', []) if row.get('status') != 'KNOWN_UPSTREAM_LIMITATION'][:2]
                detail['relayFinStatus'] = report.get('relayHalfClose', {}).get('status')
                detail['failedRelayFinCases'] = [row for row in report.get('relayHalfClose', {}).get('cases', []) if not row.get('passed')][:2]
            failed_reports.append(detail)
for pattern in patterns:
    for path in base.glob(pattern):
        if not path.is_file() or path.is_symlink():
            continue
        relative = path.relative_to(base)
        visible_relative = Path(*(part for part in relative.parts if part != '.runtime'))
        destination = target / visible_relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        data = path.read_bytes()
        text = data[:2 * 1024 * 1024].decode('utf-8', 'replace')
        text = text.replace(str(root), '<checkout>').replace(root.as_posix(), '<checkout>')
        destination.write_text(text, encoding='utf-8')
        records.append({'path': visible_relative.as_posix(), 'sourceBytes': len(data),
                        'sourceSha256': hashlib.sha256(data).hexdigest(), 'truncated': len(data) > 2 * 1024 * 1024})
        if failed_reports and text.strip() and (path.name == 'build.log' or path.name.endswith('stderr.log')):
            # These are only owned synthetic probes. Escape annotation delimiters.
            detail = text[-1800:].replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')
            print(f'::warning title=M0 scoped diagnostic {path.name}::{detail}')
(target / 'manifest.json').write_text(json.dumps({'platform': args.platform, 'logs': records, 'failedReports': failed_reports}, indent=2) + '\n', encoding='utf-8')
for report in failed_reports:
    detail = json.dumps(report).replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')
    print(f'::warning title=M0 failed probe::{detail}')
print(json.dumps({'collectedTextLogs': len(records)}))
