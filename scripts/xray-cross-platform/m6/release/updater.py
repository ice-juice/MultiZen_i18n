"""Read-only packaged-updater adapter; never qualifies a running auto-updater.

validate(root, proof, receipt, source) requires four retained raw references:
configurationFile (original YAML), inspectionReport, productGateReport and
packageEntryReport. The existing receipt supplies candidateEvidence,
environmentEvidence, sourceManifest and distributionTrust.packageEvidence.
The six-field application fingerprint is deliberately unchanged.
"""
import hashlib
import importlib.util
import json
from pathlib import Path, PurePosixPath
import re
import stat

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('updater_canonical_source', HERE / 'canonical.py')
C = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(C)
SHA = re.compile(r'[a-f0-9]{64}')
MAX_JSON = 2 * 1024 * 1024
MAX_SOURCE_MANIFEST = 32 * 1024 * 1024
FINGERPRINT_FIELDS = frozenset(('executableSha256', 'appAsarSha256', 'runtimeManifestSha256',
                              'coreSha256', 'hostSha256', 'packagedSqliteSha256'))
PRODUCT_STATUS = {'win32-x64': 'PASS_PRODUCT_AND_NSIS_INSTALLATION',
                  'darwin-x64': 'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION',
                  'darwin-arm64': 'PASS_PRODUCT_AND_DIRECTORY_INSTALLATION',
                  'linux-x64': 'PASS_M5_LINUX_UNPACKED_PRODUCT',
                  'linux-arm64': 'PASS_M5_LINUX_UNPACKED_PRODUCT'}
CHECKER = 'scripts/xray-cross-platform/m4/installation/windows/updater-config.mjs'


def need(value, code):
    if not value:
        raise ValueError(code)


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()


def _object(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, 'DUPLICATE_JSON_KEY:' + key)
        result[key] = value
    return result


def referenced(root, reference, as_json=True, limit=None):
    """Only wrapper-relative files are opened. Raw native absolute paths are data."""
    root = Path(root).resolve(strict=True)
    need(isinstance(reference, dict) and isinstance(reference.get('sha256'), str)
         and SHA.fullmatch(reference['sha256']), 'RAW_REFERENCE_SHA256_REQUIRED')
    name = reference.get('path')
    need(isinstance(name, str) and name and not any(x in name for x in ('\\', ':', '\0')),
         'RAW_REFERENCE_RELATIVE_PATH_REQUIRED')
    need(not PurePosixPath(name).is_absolute() and all(x not in ('', '.', '..') for x in name.split('/')), 'RAW_REFERENCE_ESCAPE')
    path = root
    for part in name.split('/'):
        path /= part
        info = path.lstat()
        need(not stat.S_ISLNK(info.st_mode) and not getattr(info, 'st_file_attributes', 0) & 0x400, 'RAW_REFERENCE_LINK_OR_REPARSE')
    before = path.stat()
    need(path.is_file() and before.st_nlink == 1 and path.resolve() == path, 'RAW_REFERENCE_REGULAR_FILE_REQUIRED')
    maximum = MAX_JSON if as_json and limit is None else limit
    need(before.st_size > 0 and (maximum is None or before.st_size <= maximum), 'RAW_REFERENCE_SIZE_LIMIT:' + name)
    need(digest(path) == reference['sha256'], 'RAW_REFERENCE_BYTES_CHANGED:' + name)
    after = path.stat()
    need(tuple(getattr(before, x) for x in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns')) ==
         tuple(getattr(after, x) for x in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns')), 'RAW_REFERENCE_CHANGED_DURING_READ')
    if not as_json:
        return path
    with path.open('rb') as stream:
        raw = stream.read(maximum + 1)
    need(len(raw) <= maximum, 'RAW_REFERENCE_SIZE_LIMIT')
    need(hashlib.sha256(raw).hexdigest() == reference['sha256'], 'RAW_JSON_CHANGED_DURING_READ')
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=_object,
                          parse_constant=lambda value: (_ for _ in ()).throw(ValueError('NONFINITE_JSON:' + value)))
    except (UnicodeError, json.JSONDecodeError, RecursionError) as error:
        raise ValueError('INVALID_BOUNDED_JSON') from error


def context(receipt):
    target = receipt['platformKey']
    need(target in PRODUCT_STATUS, 'KNOWN_NATIVE_TARGET_REQUIRED')
    commit, run, attempt = receipt['candidate']['sourceCommit'], receipt['run']['id'], receipt['run']['attempt']
    need(isinstance(commit, str) and re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})', commit), 'EXACT_SOURCE_COMMIT_REQUIRED')
    need(all(isinstance(x, str) and re.fullmatch(r'[1-9][0-9]*', x) for x in (run, attempt)), 'SAME_NATIVE_RUN_REQUIRED')
    subject = receipt['subject']
    need(set(subject) == FINGERPRINT_FIELDS and all(isinstance(x, str) and SHA.fullmatch(x) for x in subject.values()), 'EXACT_SIX_FIELD_SUBJECT_REQUIRED')
    return {'sourceCommit': commit, 'platformKey': target, 'runId': run, 'runAttempt': attempt}


def flat_context(raw, expected):
    need(all(raw.get(k) == v for k, v in expected.items()), 'RAW_NATIVE_CONTEXT_CHANGED')


def nested_context(raw, expected):
    need(raw.get('context') == {'GITHUB_SHA': expected['sourceCommit'], 'GITHUB_RUN_ID': expected['runId'],
                               'GITHUB_RUN_ATTEMPT': expected['runAttempt']}, 'RAW_INSTALLER_CONTEXT_CHANGED')


def source_map(mapping, expected, source, required=()):
    need(isinstance(mapping, dict) and mapping and all(name in mapping for name in required), 'REQUIRED_FROZEN_SOURCE_MISSING')
    C.validate_checkout({**expected, 'sourceSha256': mapping}, source)


def bind_source(root, receipt, source, modules=('updater.py',)):
    expected = context(receipt)
    need(referenced(root, receipt['sourceManifest'], limit=MAX_SOURCE_MANIFEST) == source
         and source['sourceCommit'] == expected['sourceCommit'], 'EXACT_CANONICAL_SOURCE_REQUIRED')
    need(receipt['candidate']['canonicalSourceManifestSha256'] == receipt['sourceManifest']['sha256'], 'CANONICAL_SOURCE_REFERENCE_CHANGED')
    own = {'scripts/xray-cross-platform/m6/release/' + name: digest(HERE / name) for name in (*modules, 'canonical.py')}
    source_map(own, expected, source)
    environment = referenced(root, receipt['environmentEvidence'])
    flat_context(environment, expected)
    need(environment['status'] == 'PASS_NATIVE_IDENTITY', 'NATIVE_ENVIRONMENT_NOT_ACCEPTED')
    source_map(environment['sourceSha256'], expected, source, (CHECKER, 'apps/desktop/package.json', 'yarn.lock'))
    candidate = referenced(root, receipt['candidateEvidence'])
    need(candidate['sourceCommit'] == expected['sourceCommit'] and candidate['platformKey'] == expected['platformKey'], 'CANDIDATE_CONTEXT_CHANGED')
    need({key: candidate[key] for key in FINGERPRINT_FIELDS} == receipt['subject'], 'CANDIDATE_SIX_FIELD_SUBJECT_CHANGED')
    need(receipt['candidate']['toolchain']['electronBuilder'] == '25.1.8', 'PACKAGED_UPDATER_BUILDER_PIN_CHANGED')
    return expected, candidate


def parse_configuration(raw):
    """The pinned builder emits a flat string mapping; other YAML constructs fail closed.

    This is intentionally not a general YAML parser. No tags, aliases, multiline
    values, duplicate keys, collections or implicit scalar coercion are accepted.
    """
    need(isinstance(raw, bytes) and 0 < len(raw) <= 32768, 'PACKAGED_UPDATER_SIZE_LIMIT')
    try:
        lines = raw.decode('utf-8').splitlines()
    except UnicodeError as error:
        raise ValueError('PACKAGED_UPDATER_UTF8_REQUIRED') from error
    result = {}
    for line in lines:
        if not line.strip() or line.startswith('#'):
            continue
        match = re.fullmatch(r'([A-Za-z][A-Za-z0-9_]*):[ \t]+(.+?)[ \t]*', line)
        need(match is not None, 'PACKAGED_UPDATER_FLAT_MAPPING_REQUIRED')
        key, value = match.groups()
        need(key not in result, 'PACKAGED_UPDATER_DUPLICATE_KEY')
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except (ValueError, TypeError) as error:
                raise ValueError('PACKAGED_UPDATER_QUOTED_STRING_REQUIRED') from error
            need(isinstance(value, str), 'PACKAGED_UPDATER_STRING_REQUIRED')
        elif value.startswith("'"):
            need(re.fullmatch(r"'(?:[^']|'')*'", value) is not None, 'PACKAGED_UPDATER_QUOTED_STRING_REQUIRED')
            value = value[1:-1].replace("''", "'")
        else:
            need(re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_./-]*', value) is not None, 'PACKAGED_UPDATER_PLAIN_STRING_REQUIRED')
        result[key] = value
    validate_configuration(result)
    return result


def validate_configuration(value):
    need(isinstance(value, dict), 'PACKAGED_UPDATER_CONFIGURATION_REQUIRED')
    required = {'provider': 'github', 'owner': 'ice-juice', 'repo': 'MultiZen_i18n',
                'updaterCacheDirName': '@multizendesktop-updater'}
    need(all(value.get(k) == v for k, v in required.items()), 'PACKAGED_UPDATER_REPOSITORY_OR_CACHE_CHANGED')
    need(set(value) <= set(required) | {'releaseType', 'channel'}, 'PACKAGED_UPDATER_UNEXPECTED_SETTING_OR_PUBLISHER')
    if 'releaseType' in value:
        need(value['releaseType'] in ('draft', 'release'), 'PACKAGED_UPDATER_RELEASE_TYPE_CHANGED')
    if 'channel' in value:
        need(value['channel'] == 'latest', 'PACKAGED_UPDATER_CHANNEL_CHANGED')


def inspection(value):
    need(value['status'] == 'PASS_PACKAGED_UPDATER_CONFIGURATION' and value['automaticUpdateExecuted'] is False,
         'PACKAGED_UPDATER_INSPECTION_NOT_ACCEPTED')
    need(isinstance(value['sha256'], str) and SHA.fullmatch(value['sha256']) and type(value['bytes']) is int
         and 0 < value['bytes'] <= 32768, 'PACKAGED_UPDATER_INSPECTION_DIGEST_REQUIRED')
    validate_configuration(value['configuration'])


def validate(root, proof, receipt, source):
    expected, candidate = bind_source(root, receipt, source)
    path = referenced(root, proof['configurationFile'], as_json=False, limit=32768)
    report = referenced(root, proof['inspectionReport'])
    inspection(report)
    with path.open('rb') as stream:
        raw = stream.read(32769)
    need(hashlib.sha256(raw).hexdigest() == proof['configurationFile']['sha256'] == candidate['updaterConfigSha256'] == report['sha256'],
         'PACKAGED_UPDATER_RAW_CANDIDATE_HASH_CHANGED')
    need(len(raw) == report['bytes'] and parse_configuration(raw) == report['configuration'], 'PACKAGED_UPDATER_RAW_PARSE_DIFFERS')
    gate = referenced(root, proof['productGateReport'])
    flat_context(gate, expected)
    need(gate['status'] == PRODUCT_STATUS[expected['platformKey']] and gate.get('checks')
         and all(row.get('passed') is True for row in gate['checks']), 'PACKAGED_UPDATER_PRODUCT_GATE_NOT_ACCEPTED')
    entry = referenced(root, proof['packageEntryReport'])
    need(entry['status'] == 'PASS_PACKAGE_ENTRY' and entry['target'] == expected['platformKey'] and entry['publish'] == 'never',
         'PACKAGED_UPDATER_NORMAL_PACKAGE_ENTRY_REQUIRED')
    package = referenced(root, receipt['distributionTrust']['packageEvidence'])
    need(package['status'] == 'VERIFIED_PACKAGE_RESOURCES' and package['platformKey'] == expected['platformKey']
         and package['sourceCommit'] == expected['sourceCommit'], 'PACKAGED_UPDATER_PACKAGE_SOURCE_CHANGED')
    return {'status': 'PASS_PACKAGED_UPDATER_CONFIGURATION', **expected, 'sha256': report['sha256'], 'bytes': len(raw),
            'configuration': report['configuration'], 'rawConfigurationSha256': proof['configurationFile']['sha256'],
            'inspectionReportSha256': proof['inspectionReport']['sha256'], 'automaticUpdateExecuted': False,
            'automaticUpdateValidationComplete': False, 'installerSemverValidationComplete': False,
            'publicationAuthorized': False}
