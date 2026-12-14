import importlib.util
import os
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('prerequisites', Path(__file__).with_name('prerequisites.py'))
P = importlib.util.module_from_spec(spec); spec.loader.exec_module(P)


class PrerequisiteTests(unittest.TestCase):
    def test_unknown_dispatch_outcome_never_repeats_post(self):
        with patch.dict(os.environ, {'GITHUB_SHA':'a'*64,'GITHUB_REF_NAME':'v0.4.7','GITHUB_RUN_ID':'100','GITHUB_RUN_ATTEMPT':'1'}), \
             patch.object(P, 'find', return_value=None), patch.object(P, 'request', side_effect=ValueError('GITHUB_POST_OUTCOME_UNKNOWN')) as request:
            with self.assertRaisesRegex(ValueError, 'OUTCOME_UNKNOWN'): P.dispatch('normal', {})
            self.assertEqual(request.call_count, 1)

    def test_known_request_is_reused_without_a_second_dispatch(self):
        with patch.dict(os.environ, {'GITHUB_SHA':'a'*64,'GITHUB_REF_NAME':'v0.4.7','GITHUB_RUN_ID':'100','GITHUB_RUN_ATTEMPT':'1'}), \
             patch.object(P, 'find', return_value={'id':200,'html_url':'https://github.com/ice-juice/MultiZen_i18n/actions/runs/200'}), \
             patch.object(P, 'request') as request:
            self.assertEqual(P.dispatch('normal', {}), '200')
            request.assert_not_called()

    def test_a_different_source_or_failed_run_is_not_accepted(self):
        for sha, conclusion in [('b'*64,'success'),('a'*64,'failure')]:
            with patch.dict(os.environ, {'GITHUB_SHA':'a'*64}), patch.object(P,'request',return_value={
                'head_sha':sha,'path':'.github/workflows/xray-product.yml','status':'completed','conclusion':conclusion}):
                with self.assertRaises(ValueError): P.wait(['200'])


if __name__ == '__main__': unittest.main()
