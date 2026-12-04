"""Pure M3 report gates; no native runner, service, build or original evidence writes."""
import copy
import importlib.util
from pathlib import Path
import re
import unittest

spec = importlib.util.spec_from_file_location('m3_run_ci', Path(__file__).with_name('run-ci.py'))
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


def fixture(windows=False):
    names = ['network-xray-runtime.test.ts', 'network-ui.test.tsx'] + ['network-fixture-' + str(i) + '.test.ts' for i in range(12)]
    suites = [{'name': '/owned/tests/' + name, 'status': 'passed', 'assertionResults': []} for name in names]
    suites[0]['assertionResults'] = [{'fullName': name, 'status': 'passed'} for name in sorted(gate.NETWORK_RUNTIME_CASES)]
    suites[1]['assertionResults'] = [{'fullName': name, 'status': 'passed'} for name in sorted(gate.NETWORK_UI_CASES)]
    skips = sorted(gate.WINDOWS_SKIPS) if windows else []
    rows = [{'fullName': name, 'status': 'pending'} for name in skips]
    rows += [{'fullName': 'other network assertion ' + str(i), 'status': 'passed'} for i in range(185 - 29 - 11 - len(skips))]
    for i, row in enumerate(rows):
        suites[2 + i % 12]['assertionResults'].append(row)
    return {'success': True, 'numFailedTests': 0, 'numFailedTestSuites': 0, 'numTotalTests': 185,
            'numPassedTests': 185 - len(skips), 'numPendingTests': len(skips), 'numTodoTests': 0,
            'testResults': suites}, {'apps/desktop/tests/' + name: 'source-sha' for name in names}


class NetworkGate(unittest.TestCase):
    def test_exact_posix_and_windows_counts(self):
        for windows in (False, True):
            report, sources = fixture(windows)
            gate.network_report_gate(report, sources, windows)
        self.assertEqual(gate.NETWORK_TEST_TOTAL, 185)
        self.assertEqual(len(gate.NETWORK_UI_CASES), 11)
        self.assertEqual(len(gate.NETWORK_RUNTIME_CASES), 29)
        self.assertEqual(len(gate.WINDOWS_SKIPS), 6)

    def test_stale_176_count_and_runtime_27_do_not_pass_the_new_contract(self):
        report, sources = fixture()
        runtime = report['testResults'][0]['assertionResults']
        runtime[:] = [row for row in runtime if 'records a refused enable of false intent' not in row['fullName']]
        report['numTotalTests'] = report['numPassedTests'] = 176
        self.assertEqual(len(runtime), 27)
        with self.assertRaisesRegex(AssertionError, 'Missing executed tests'):
            gate.network_report_gate(report, sources, False)

    def test_missing_extra_or_hidden_failed_assertion_is_rejected(self):
        for operation in ('missing', 'extra', 'extra-counter-updated', 'failed'):
            report, sources = fixture()
            cases = report['testResults'][1]['assertionResults']
            if operation == 'missing':
                cases.pop()
            elif operation.startswith('extra'):
                cases.append({'fullName': 'unexpected additional case', 'status': 'passed'})
                if operation == 'extra-counter-updated':
                    report['numTotalTests'] = report['numPassedTests'] = 186
            else:
                cases[0]['status'] = 'failed'
            with self.subTest(operation=operation), self.assertRaises(AssertionError):
                gate.network_report_gate(report, sources, False)

    def test_stale_178_total_with_only_the_original_four_ui_cases_is_rejected(self):
        report, sources = fixture()
        cases = report['testResults'][1]['assertionResults']
        cases[:] = [case for case in cases if case['fullName'].startswith(('keeps encrypted', 'filters A/B', 'discards an in-flight', 'program proxy selection'))]
        self.assertEqual(len(cases), 4)
        report['numTotalTests'] = report['numPassedTests'] = 178
        with self.assertRaisesRegex(AssertionError, 'Missing executed tests'):
            gate.network_report_gate(report, sources, False)

    def test_ui_case_replacement_duplicate_or_moving_to_other_suite_is_rejected(self):
        for operation in ('duplicate', 'replace', 'move'):
            report, sources = fixture()
            cases = report['testResults'][1]['assertionResults']
            if operation == 'duplicate':
                cases[-1] = copy.deepcopy(cases[0])
            elif operation == 'replace':
                cases[-1]['fullName'] = 'unrelated substitute UI case'
            else:
                report['testResults'][2]['assertionResults'].append(cases.pop())
            with self.subTest(operation=operation), self.assertRaisesRegex(AssertionError, 'Network UI cases'):
                gate.network_report_gate(report, sources, False)

    def test_runtime_case_replacement_duplicate_or_moving_to_other_suite_is_rejected(self):
        for operation in ('duplicate', 'replace', 'move'):
            report, sources = fixture()
            cases = report['testResults'][0]['assertionResults']
            if operation == 'duplicate':
                cases[-1] = copy.deepcopy(cases[0])
            elif operation == 'replace':
                cases[-1]['fullName'] = 'unrelated substitute runtime test'
            else:
                report['testResults'][1]['assertionResults'].append(cases.pop())
            with self.subTest(operation=operation), self.assertRaisesRegex(AssertionError, 'Runtime integration cases'):
                gate.network_report_gate(report, sources, False)

    def test_file_collection_stays_exact(self):
        for operation in ('replace', 'duplicate'):
            report, sources = fixture()
            report['testResults'][-1]['name'] = '/owned/tests/network-unbound.test.ts' if operation == 'replace' else report['testResults'][1]['name']
            with self.subTest(operation=operation), self.assertRaisesRegex(AssertionError, 'Wrong network test files'):
                gate.network_report_gate(report, sources, False)

    def test_only_the_six_named_windows_cases_may_be_skipped(self):
        report, sources = fixture(True)
        next(row for row in gate.assertions(report) if row['status'] == 'pending')['fullName'] = 'not an approved platform skip'
        with self.assertRaisesRegex(AssertionError, 'Wrong platform cases skipped'):
            gate.network_report_gate(report, sources, True)
        with self.assertRaises(AssertionError):
            gate.network_report_gate(*fixture(True), False)
        report, sources = fixture()
        report['numTodoTests'] = 1
        with self.assertRaisesRegex(AssertionError, 'Unexpected skipped/todo cases'):
            gate.network_report_gate(report, sources, False)

    def test_actual_new_helper_import_closure_and_gate_test_are_source_bound(self):
        entry = gate.ROOT / 'scripts/xray-cross-platform/m6/compatibility/disabled/runtime-contract.mjs'
        pending, seen = [entry], set()
        pattern = re.compile(r'(?:\b(?:import|export)\b[\s\S]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["\']([^"\']+)["\']')
        while pending:
            path = pending.pop().resolve()
            if path in seen:
                continue
            seen.add(path)
            for name in pattern.findall(path.read_text(encoding='utf-8')):
                if name.startswith('.'):
                    target = (path.parent / name).resolve()
                    self.assertTrue(target.is_relative_to(gate.ROOT))
                    self.assertTrue(target.is_file())
                    pending.append(target)
        actual = {path.relative_to(gate.ROOT).as_posix() for path in seen}
        self.assertEqual(actual, gate.NETWORK_HELPER_SOURCES)
        frozen = gate.sources()
        for name in actual | {'scripts/xray-cross-platform/m3/test_network_gate.py', 'apps/desktop/src/main/xray/XrayAssetVerifier.ts'}:
            self.assertEqual(frozen[name], gate.digest(gate.ROOT / name))


if __name__ == '__main__':
    unittest.main()
