"""Fixed K2a artifact reader. No shell, network, package, Keychain or arbitrary extraction paths."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import sys
import zipfile

HERE = Path(__file__).resolve().parent
FILES = ('fixture.json', 'environment.json', 'recovery.json', 'config.json', 'config.plist',
         'sealed-ready.json', 'sealed.json', 'original.json', 'cleanup.json', 'guardian.json',
         'keychain-create-intent.plist', 'created-keychain.plist',
         'keychain-01-create-item-intent.plist', 'keychain-01-create-item-complete.plist',
         'keychain-02-set-settings-intent.plist', 'keychain-02-set-settings-complete.plist',
         'keychain-03-partition-intent.plist', 'keychain-03-partition-complete.plist')
_lease_spec = importlib.util.spec_from_file_location('archive_chain_rules', HERE / 'mac-keychain-lease.py')
CHAIN_RULES = importlib.util.module_from_spec(_lease_spec)
_lease_spec.loader.exec_module(CHAIN_RULES)


def require(ok, code):
    if not ok:
        raise ValueError(code)


def validate_plists(raw):
    config = json.loads(raw['config.json'])
    require(plistlib.loads(raw['config.plist']) == config, 'K2A_CONFIG_REPRESENTATION_CHANGED')
    intent, created = (plistlib.loads(raw[name]) for name in ('keychain-create-intent.plist', 'created-keychain.plist'))
    for value, kind in ((intent, 'M6_PRIVATE_KEYCHAIN_CREATE_INTENT'), (created, 'M6_PRIVATE_KEYCHAIN_CREATED_IDENTITY')):
        require(value['kind'] == kind and value['schemaVersion'] == 1 and value['configSha256'] == config['configSha256ForHooks'] and
                value['helperSha256'] == config['helperSha256'] and value['uid'] == config['uid'] and value['keychainPath'] == config['keychainPath'], 'K2A_CREATION_MARKER_BINDING')
    identity = created['identity']
    require(created['apiReturnedSuccess'] is True and identity['path'] == identity['apiPath'] == config['keychainPath'] and
            identity['uid'] == config['uid'] and identity['nlink'] == 1 and type(identity['mode']) is int and 0 <= identity['mode'] <= 0o7777,
            'K2A_CREATION_IDENTITY')
    for field in ('dev', 'ino'):
        require(re.fullmatch(r'0|[1-9][0-9]*', identity[field]), 'K2A_CREATION_IDENTITY')
    fixture = json.loads(raw['fixture.json'])
    permission = fixture['creationPermissions']
    require(permission['status'] == 'PASS_EXACT_CREATED_KEYCHAIN_PERMISSIONS' and permission['createdIdentity'] == identity and
            permission['observedMode'] == identity['mode'] and permission['securedMode'] == 0o600,
            'K2A_CREATION_PERMISSIONS')
    previous, parent, previous_item = {**identity, 'mode': 0o600}, 'created-keychain.plist', None
    for step, operation in enumerate(CHAIN_RULES.TRANSITION_OPERATIONS, 1):
        start_name, finish_name = CHAIN_RULES.transition_name(step), CHAIN_RULES.transition_name(step, True)
        for name in (start_name, finish_name):
            require(name in raw and 0 < len(raw[name]) < 16384, 'PRIVATE_TRANSITION_DURABILITY_GAP_UNKNOWN')
        start, finish = (plistlib.loads(raw[name]) for name in (start_name, finish_name))
        for value, kind in ((start, 'M6_PRIVATE_KEYCHAIN_TRANSITION_INTENT'), (finish, 'M6_PRIVATE_KEYCHAIN_TRANSITION_COMPLETE')):
            expected = {**CHAIN_RULES.transition_binding(config, kind), 'step': step, 'operation': operation,
                        'previousRecordSha256': hashlib.sha256(raw[parent]).hexdigest(), 'previousIdentity': previous}
            require(all(type(value.get(key)) is type(wanted) and value[key] == wanted for key, wanted in expected.items()), 'TRANSITION_CHAIN_CHANGED')
        require(finish['intentSha256'] == hashlib.sha256(raw[start_name]).hexdigest() and finish['apiSucceeded'] is True and
                finish['semanticChecksPassed'] is True, 'TRANSITION_COMPLETION_UNVERIFIED')
        after = finish['identity']
        require(set(after) == set(previous) and all(after[name] == previous[name] for name in ('path', 'apiPath', 'dev', 'uid')) and
                type(after['mode']) is int and after['mode'] == 0o600 and type(after['nlink']) is int and after['nlink'] == 1 and
                re.fullmatch(r'0|[1-9][0-9]*', after['ino']), 'TRANSITION_NEW_FILE_IDENTITY')
        require(finish['previousFileState'] == ('same-inode' if after['ino'] == previous['ino'] else 'unlinked'), 'TRANSITION_OLD_FILE_STATE')
        observed = finish['itemAfter']
        CHAIN_RULES.validate_item_proof(observed, config)
        if step == 1:
            require(observed['acl'] == start['expectedAcl'], 'CREATED_ITEM_ACL_CHANGED')
            require(len(observed['acl']['entries']) == 2, 'CREATED_ITEM_EXACT_SEEDED_ENTRIES')
            CHAIN_RULES.validate_partition_continuity(observed, observed, ['cdhash:' + row['cdhash'] for row in fixture['identities']])
        else:
            require(start['itemBefore'] == previous_item, 'TRANSITION_ITEM_IDENTITY_CHANGED')
            if step == 2:
                require(observed == previous_item and finish['settingsAfter'] == {'noTimeout': True, 'lockOnSleep': False}, 'SETTINGS_CHANGED_ITEM_OR_TIMEOUT')
            else:
                require(sorted(start['expectedPartitions']) == sorted('cdhash:' + row['cdhash'] for row in fixture['identities']), 'TRANSITION_ADMITTED_PARTITIONS_CHANGED')
                CHAIN_RULES.validate_partition_continuity(previous_item, observed, start['expectedPartitions'])
        previous, previous_item, parent = after, observed, finish_name
    require(fixture['sealedAudit']['keychain'] == {key: value for key, value in previous.items() if key != 'nlink'}, 'SEALED_IDENTITY_NOT_LATEST_COMPLETION')
    require(fixture['sealedAudit']['persistentReferenceSha256'] == previous_item['persistentReferenceSha256'], 'SEALED_ITEM_REFERENCE_CHANGED')
    return config


def decode_archive(data):
    require(0 < len(data) <= 24 * 1024 * 1024, 'K2A_ARCHIVE_LIMIT')
    raw, total = {}, 0
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        require(len(archive.infolist()) == len(FILES) + 1, 'K2A_ARCHIVE_ENTRY_COUNT')
        for entry in archive.infolist():
            require(entry.filename in (*FILES, 'proof.json') and entry.filename not in raw, 'K2A_ARCHIVE_FIXED_NAMES')
            mode = entry.external_attr >> 16
            require(not entry.is_dir() and stat.S_IFMT(mode) in (0, stat.S_IFREG) and not (entry.flag_bits & 1), 'K2A_ARCHIVE_FILE_KIND')
            require(entry.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED) and 0 < entry.file_size <= 2 * 1024 * 1024, 'K2A_ARCHIVE_FILE_LIMIT')
            total += entry.file_size
            require(total <= 16 * 1024 * 1024, 'K2A_ARCHIVE_TOTAL_LIMIT')
            raw[entry.filename] = archive.read(entry)  # zipfile checks CRC and overlapping entries.
            require(len(raw[entry.filename]) == entry.file_size, 'K2A_ARCHIVE_LENGTH')
    proof = json.loads(raw['proof.json'])
    require(set(proof['originals']) == set(FILES), 'K2A_PROOF_FILE_SET')
    for name in FILES:
        require(proof['originals'][name] == hashlib.sha256(raw[name]).hexdigest(), 'K2A_PROOF_HASH')
    validate_plists(raw)
    return raw


def main(argv):
    if len(argv) == 2 and argv[0] == 'normal' and argv[1] in ('darwin-x64', 'darwin-arm64'):
        evidence = HERE / 'evidence/keychain-fixture' / argv[1]
        environment = json.loads((evidence / 'environment.json').read_bytes())
        run = Path(environment['runDirectory'])
        require(run.resolve() == run and run.parent == HERE / '.runtime/keychain-fixture' and
                re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', run.name), 'NORMAL_K2A_FIXED_PATH')
        raw = {}
        for name in FILES:
            path = (evidence if name in ('fixture.json', 'environment.json', 'recovery.json') else run) / name
            require(path.resolve() == path and path.is_file() and not path.is_symlink() and path.stat().st_size <= 2 * 1024 * 1024, 'NORMAL_K2A_FILE')
            raw[name] = path.read_bytes()
        validate_plists(raw)
        print(json.dumps({name: hashlib.sha256(data).hexdigest() for name, data in raw.items()}))
        return
    if len(argv) == 2 and argv[0] == 'verify' and re.fullmatch(r'[a-f0-9]{64}', argv[1]):
        folder = HERE / '.runtime/keychain-fault-admission' / argv[1]
        output = {}
        for target in ('darwin-x64', 'darwin-arm64'):
            path = folder / (target + '.zip')
            require(path.resolve() == path and path.is_file() and not path.is_symlink(), 'FIXED_INTAKE_ARCHIVE_PATH')
            data = path.read_bytes()
            raw = decode_archive(data)
            output[target] = {'archiveSha256': hashlib.sha256(data).hexdigest(), 'proofSha256': hashlib.sha256(raw['proof.json']).hexdigest(),
                              'originals': {name: hashlib.sha256(raw[name]).hexdigest() for name in FILES}}
        print(json.dumps(output))
        return
    if len(argv) == 4 and argv[0] in ('case', 'originals'):
        mode, target, case_id, execution = argv
        require(target in ('darwin-x64', 'darwin-arm64') and case_id in ('KF01-owner-after-seal', 'KF02-worker-native-ready', 'KF03-guardian-before-worker', 'KF04-owner-and-guardian') and
                re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}', execution), 'FIXED_CASE_ARCHIVE_ARGUMENTS')
        folder = (HERE / '.runtime/keychain-fault' / target / case_id / execution if mode == 'case' else
                  HERE / 'evidence/keychain-fault' / target / case_id / execution / 'originals')
        output = {}
        for platform in ('darwin-x64', 'darwin-arm64'):
            path = folder / ('intake-' + platform + '.zip')
            require(path.resolve() == path and path.is_file() and not path.is_symlink(), 'FIXED_CASE_ARCHIVE_PATH')
            data = path.read_bytes()
            raw = decode_archive(data)
            output[platform] = {'archiveSha256': hashlib.sha256(data).hexdigest(), 'proofSha256': hashlib.sha256(raw['proof.json']).hexdigest(), 'proof': json.loads(raw['proof.json']),
                                'originals': {name: hashlib.sha256(raw[name]).hexdigest() for name in FILES}}
        local = {}
        for name in ('config.json', 'config.plist', 'fixture.json', 'keychain-create-intent.plist', 'created-keychain.plist', *FILES[12:]):
            path = folder / name if mode == 'originals' or name != 'fixture.json' else HERE / 'evidence/keychain-fault' / target / case_id / execution / name
            require(path.resolve() == path and path.is_file() and not path.is_symlink() and path.stat().st_size <= 2 * 1024 * 1024, 'FIXED_CASE_PLIST_INPUT')
            local[name] = path.read_bytes()
        validate_plists(local)
        output['_localPlists'] = {name: hashlib.sha256(data).hexdigest() for name, data in local.items()}
        print(json.dumps(output))
        return
    require(len(argv) == 3 and re.fullmatch(r'[1-9][0-9]*', argv[0]) and re.fullmatch(r'[1-9][0-9]*', argv[1]) and
            argv[2] in ('darwin-x64', 'darwin-arm64'), 'FIXED_INTAKE_ARGUMENTS')
    run_id, attempt, target = argv
    parent = HERE / '.runtime/keychain-fault-download' / run_id / attempt
    archive = parent / (target + '.zip')
    require(archive.resolve() == archive and archive.is_file() and not archive.is_symlink(), 'K2A_ARCHIVE_PATH')
    raw = decode_archive(archive.read_bytes())
    output = parent / target
    output.mkdir(mode=0o700)
    for name, data in raw.items():
        fd = os.open(output / name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    print(json.dumps({'status': 'PASS_FIXED_K2A_ARCHIVE', 'files': len(raw)}))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Exception as error:
        print(json.dumps({'status': 'FAIL', 'code': str(error)[:120]}))
        sys.exit(1)
