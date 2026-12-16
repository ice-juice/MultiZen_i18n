import unittest
from unittest.mock import patch

import retry_release as retry


class RetryTests(unittest.TestCase):
    def test_capacity_diagnostic_only(self):
        arm = {'name':'native-desktop / PRODUCT darwin-arm64', 'conclusion':'cancelled',
               'status':'completed', 'steps':[], 'runner_id':0,
               'check_run_url':'https://api.github.com/repos/' + retry.REPO + '/check-runs/1'}
        dependent = {'name':'prerequisites', 'conclusion':'failure'}
        with patch('prerequisites.request', return_value=[]) as read:
            self.assertFalse(retry.capacity_only([arm,dependent]))
            read.return_value = [{'message':'The job was not acquired by Runner of type hosted even after multiple attempts'}]
            self.assertTrue(retry.capacity_only([arm,dependent]))
            self.assertFalse(retry.capacity_only([dependent]))
            self.assertFalse(retry.capacity_only([{**arm, 'runner_id':1}]))
            self.assertFalse(retry.capacity_only([arm,{'name':'accepted-candidate','conclusion':'failure'}]))
            product = {'name':'native-desktop / PRODUCT darwin-x64', 'conclusion':'failure',
                       'steps':[{'name':'Validate installation', 'conclusion':'failure'}]}
            self.assertFalse(retry.capacity_only([arm, product]))
            product['steps'][0]['name'] = 'Wait for paired normal evidence and required isolated cases'
            self.assertTrue(retry.capacity_only([arm, dependent, product]))

    def test_only_owned_tag_attempts_may_retry(self):
        repo = {'full_name':retry.REPO}
        run = {'path':'.github/workflows/release.yml', 'repository':repo, 'head_repository':repo,
               'status':'completed', 'conclusion':'failure', 'event':'push', 'head_branch':'v0.4.18', 'run_attempt':1}
        self.assertTrue(retry.eligible(run))
        for change in [{'head_repository':{}},{'head_branch':'main'},{'event':'pull_request'},
                       {'run_attempt':4},{'conclusion':'cancelled'},{'conclusion':'success'}]:
            self.assertFalse(retry.eligible({**run,**change}))
