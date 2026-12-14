"""Collect native receipts without rebuilding, repacking, or rewriting raw reports."""
import argparse
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location('release_assembly_producer', HERE / 'produce.py')
P = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(P)
A, need = P.A, P.need


def assemble(inputs, output, targets=None):
    output = Path(output).absolute(); need(not output.exists(), 'NEW_RELEASE_COLLECTION_REQUIRED')
    selected_targets = tuple(A.CONTRACT['targets']) if targets is None else tuple(targets)
    need(set(inputs) == set(selected_targets), 'EXACT_SELECTED_NATIVE_BUNDLES_REQUIRED')
    output.mkdir(parents=True)
    common = None; targets = {}; failures = []
    for target in selected_targets:
        try:
            source = Path(inputs[target]).resolve(strict=True)
            receipt_path = A.owned_file(source, 'receipt.json'); receipt = P.read(receipt_path)
            need(receipt['kind'] == 'XRAY_NATIVE_RELEASE_RECEIPT' and receipt['platformKey'] == target, 'WRONG_NATIVE_TARGET_BUNDLE')
            prefix = 'targets/' + target + '/'; copied = {}
            def retain(value):
                if isinstance(value, dict):
                    if 'path' in value and 'sha256' in value:
                        original = A.referenced(source, value, as_json=False)
                        path = prefix + value['path']
                        if path not in copied:
                            P.stable_copy(original, output / path, value['sha256']); copied[path] = value['sha256']
                        need(copied[path] == value['sha256'], 'NATIVE_REFERENCE_HASH_CONFLICT')
                        return {**value, 'path': path}
                    return {key: retain(item) for key, item in value.items()}
                if isinstance(value, list): return [retain(item) for item in value]
                return value
            mapped = retain(receipt)
            original_name = prefix + 'native-receipt.json'
            checksum = P.stable_copy(receipt_path, output / original_name)
            mapped['nativeReceiptEvidence'] = {'path': original_name, 'sha256': checksum}
            # Only wrapper references acquire a bundle prefix. Every raw native
            # JSON and distribution file remains byte-identical to its input.
            path = prefix + 'receipt.json'; actual = output / path
            actual.write_bytes((json.dumps(mapped, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode())
            targets[target] = {'path': path, 'sha256': A.digest(actual)}
            if common is None:
                common, source_ref, lock_ref = mapped['candidate'], mapped['sourceManifest'], mapped['lockfile']
        except Exception as error:
            failures.append({'platformKey': target, 'reason': str(error)})
    manifest = {'schemaVersion': 1, 'kind': 'XRAY_RELEASE_CANDIDATE', 'candidate': common or {}, 'targets': targets,
                'sourceManifest': source_ref if common else None, 'lockfile': lock_ref if common else None}
    (output / 'candidate.json').write_bytes((json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode())
    result = A.aggregate(output, manifest, selected_targets); result['collectionFailures'] = failures
    if failures: result.update(status='BLOCKED_RELEASE_EVIDENCE', fiveTargetCandidateReady=False, selectedTargetCandidateReady=False)
    (output / 'aggregate.json').write_bytes((json.dumps(result, ensure_ascii=False, indent=2) + '\n').encode())
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', action='append', default=[], help='platformKey=previously produced native bundle directory')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--targets', default=','.join(A.CONTRACT['targets']))
    args = parser.parse_args(); inputs = {}
    for value in args.target:
        key, path = value.split('=', 1); need(key not in inputs, 'DUPLICATE_NATIVE_TARGET'); inputs[key] = Path(path)
    value = assemble(inputs, args.output, args.targets.split(','))
    print(json.dumps({'status': value['status'], 'fiveTargetCandidateReady': value['fiveTargetCandidateReady'], 'collectionFailures': value['collectionFailures']}))
    return 0 if value['selectedTargetCandidateReady'] else 2


if __name__ == '__main__': raise SystemExit(main())
