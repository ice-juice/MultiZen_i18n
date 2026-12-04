"""Real child-process checks for the CI-only engine credential boundary."""
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch


class RunnerEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='xray-m4-env-')
        self.addCleanup(self.directory.cleanup)
        self.token = 'fixture-ci-token-never-real'
        self.environment = patch.dict(os.environ, {
            'XRAY_ENGINE_GITHUB_TOKEN': self.token,
            'GH_TOKEN': 'fixture-publish-token', 'GITHUB_TOKEN': 'fixture-job-token', 'NODE_AUTH_TOKEN': 'fixture-registry-token',
            'GITHUB_ACTIONS': 'true',
            'GITHUB_SERVER_URL': 'https://github.com',
        })
        self.environment.start()
        self.addCleanup(self.environment.stop)
        module = runpy.run_path(str(Path(__file__).with_name('run-product-ci.py')))
        self.run_phase = module['run']
        self.scope = self.run_phase.__globals__
        self.scope['OUT'] = Path(self.directory.name)
        self.scope['COMMANDS'] = []

    def test_package_and_product_children_do_not_inherit_token(self):
        self.assertNotIn('XRAY_ENGINE_GITHUB_TOKEN', os.environ)
        for name in ('engine-auth-scope', 'build-product', 'product-smoke', 'electron-xray-component', 'product', 'shared'):
            self.assertTrue(self.run_phase(name, [sys.executable, '-c',
                'import os; assert not ({"xray_engine_github_token", "gh_token", "github_token", "node_auth_token"} & {key.casefold() for key in os.environ})']))

    def test_only_engine_child_receives_token_and_output_is_redacted(self):
        self.assertTrue(self.run_phase('prepare-fresh-engines', [sys.executable, '-c',
            'import os; value=os.environ["XRAY_ENGINE_GITHUB_TOKEN"]; assert value; print(value)']))
        log = (Path(self.directory.name) / 'prepare-fresh-engines.log').read_text(encoding='utf-8')
        self.assertNotIn(self.token, log)
        self.assertIn('<redacted-ci-token>', log)
        self.assertNotIn('XRAY_ENGINE_GITHUB_TOKEN', os.environ)

    def test_engine_token_is_rejected_outside_github_actions(self):
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'false'}):
            with self.assertRaisesRegex(AssertionError, 'CI-only engine token'):
                self.run_phase('prepare-fresh-engines', [sys.executable, '-c', 'raise RuntimeError("must not execute")'])
        self.assertEqual(self.scope['COMMANDS'], [])


if __name__ == '__main__':
    unittest.main()
