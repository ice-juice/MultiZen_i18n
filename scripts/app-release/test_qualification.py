import json
import unittest
from unittest.mock import Mock, patch

import qualification as q


class QualificationTests(unittest.TestCase):
    def compute(self, files, package=None):
        old = {'version': '0.4.17', 'dependencies': {'sqlite': '1'}}
        newer = {**old, 'version': '0.4.18', **(package or {})}
        read = Mock(side_effect=[b'a'*64, b'', '\0'.join(files).encode(),
                                 json.dumps(old).encode(), json.dumps(newer).encode()])
        return q.select('standard', 'publish', 'v0.4.17', 'b'*64, read)

    def test_only_known_low_risk_changes_reuse_baseline(self):
        self.assertEqual(self.compute([q.DESKTOP, 'README.md', 'apps/desktop/src/renderer/src/styles.css']), 'standard')
        for path in ('apps/desktop/src/main/engine.ts', 'yarn.lock', 'unknown.txt',
                     'apps/desktop/electron-builder.yml', '.github/workflows/release.yml'):
            self.assertEqual(self.compute([q.DESKTOP, path]), 'full')
        self.assertEqual(self.compute([q.DESKTOP], {'dependencies': {'sqlite': '2'}}), 'full')
        self.assertEqual(self.compute([q.DESKTOP], {'version':'0.4.17'}), 'full')
        self.assertEqual(self.compute([q.DESKTOP], {'version':'0.4.16'}), 'full')
        self.assertEqual(q.select('standard', 'build', '', 'b'*64), 'full')
        self.assertEqual(q.select('standard', 'publish', 'v0.4.17', 'b'*64, Mock(side_effect=OSError())), 'full')

    def test_preview_has_no_publication_path(self):
        self.assertEqual(q.select('quick', 'build', '', ''), 'quick')
        for operation in ('publish', 'draft', 'resume-draft', 'resume-publish'):
            with self.assertRaises(ValueError):
                q.select('quick', operation, '', '')

    def test_unverified_or_unpublished_release_is_not_a_baseline(self):
        client = Mock()
        client.request.return_value = [
            {'tag_name': 'v0.4.17', 'draft': False, 'prerelease': False, 'body': 'edited'},
            {'tag_name': 'v0.4.18', 'draft': True, 'prerelease': False},
            {'tag_name': 'v0.4.19', 'draft': False, 'prerelease': True}]
        self.assertEqual(q.latest_full(client), '')
        client.verify_ref.assert_not_called()

    def test_resume_pins_original_published_baseline(self):
        client = Mock()
        release = {'tag_name':'v0.4.18', 'draft':False, 'prerelease':False,
                   'html_url':'https://github.com/ice-juice/MultiZen_i18n/releases/tag/v0.4.18',
                   'body':f"Candidate: `{'a'*64}`\n<!-- multizen-accepted-plan-sha256:{'c'*64} -->\n<!-- multizen-qualification:full -->\n"}
        client.request.return_value = release
        with patch.object(q, 'git', return_value=b'a'*64):
            self.assertEqual(q.latest_full(client, 'v0.4.18'), 'v0.4.18')
            self.assertEqual(q.latest_full(client, 'v0.4.17'), '')
            release['body'] = release['body'].replace('qualification:full', 'qualification:standard')
            self.assertEqual(q.latest_full(client, 'v0.4.18'), '')
