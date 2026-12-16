import importlib.util
import os
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch, call, MagicMock
import urllib.error

spec = importlib.util.spec_from_file_location('prerequisites', Path(__file__).with_name('prerequisites.py'))
P = importlib.util.module_from_spec(spec); spec.loader.exec_module(P)


class PrerequisiteTests(unittest.TestCase):
    def test_single_build_coordinator_only_requests_isolated_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            env = {'GITHUB_ACTIONS':'true', 'GITHUB_REPOSITORY':P.REPO, 'GITHUB_REF_NAME':'v0.4.18',
                   'M6_SINGLE_BUILD':'true', 'GITHUB_RUN_ID':'203', 'GITHUB_RUN_ATTEMPT':'2',
                   'GITHUB_OUTPUT':str(Path(directory) / 'result')}
            with patch.dict(os.environ, env), patch.object(P, 'wait_for_inputs') as ready, \
                 patch.object(P, 'dispatch', side_effect=['501','502','503','504']) as dispatch, \
                 patch.object(P, 'wait') as wait:
                self.assertEqual(P.workflow(), 'release-fault.yml')
                P.main()
                ready.assert_called_once_with('203', '2')
                self.assertEqual(dispatch.call_args_list, [call(case, {'producer':'203', 'attempt':'2', 'case_id':case})
                                                           for case in P.CASES])
                self.assertEqual(wait.call_args_list, [call(['501','502']), call(['503','504'])])

    def test_standard_waits_only_for_two_current_normal_proofs(self):
        with tempfile.TemporaryDirectory() as directory:
            env = {'M6_SINGLE_BUILD':'true', 'RELEASE_SUITE':'standard', 'GITHUB_RUN_ID':'203',
                   'GITHUB_RUN_ATTEMPT':'1', 'GITHUB_ENV':str(Path(directory) / 'env')}
            with patch.dict(os.environ, env), patch.object(P,'wait_for_inputs') as ready, patch.object(P,'request') as request:
                P.await_faults()
                ready.assert_called_once_with('203', '1', full=False)
                request.assert_not_called()
                self.assertEqual(Path(env['GITHUB_ENV']).read_text(), 'M6_NORMAL_ATTEMPT=1\n')

    def test_partial_repair_requires_a_complete_successful_pair(self):
        prior = [{'name':'prerequisites','conclusion':'success'}]
        with patch.object(P,'run_jobs',side_effect=[[],prior,[],prior]), \
             patch.object(P,'available_inputs',return_value=P.input_names(1,False)):
            self.assertEqual(P.normal_attempt('203','2',True),'1')
            prior[0]['conclusion']='failure'
            with self.assertRaisesRegex(ValueError,'NO_COMPLETE_NORMAL_PAIR'):
                P.normal_attempt('203','2',True)

    def test_get_recovers_transient_gateway_and_network_errors_with_bounded_backoff(self):
        opener = MagicMock()
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b'{"id":200}'
        opener.open.side_effect = [urllib.error.HTTPError('https://api.github.com', 502, 'gateway', {}, None),
                                  urllib.error.URLError('temporary'), response]
        with patch.dict(os.environ, {'GH_TOKEN':'synthetic-test-token'}), \
             patch.object(P.urllib.request, 'build_opener', return_value=opener), patch.object(P.time, 'sleep') as pause:
            self.assertEqual(P.request('GET', '/actions/runs/200'), {'id':200})
            self.assertEqual(opener.open.call_count, 3)
            self.assertEqual(pause.call_args_list, [call(2), call(4)])

    def test_reads_stop_after_four_attempts_and_writes_auth_redirects_never_retry(self):
        for method, status, calls in [('GET',502,4),('GET',401,1),('GET',403,1),('GET',429,1),
                                      ('GET',302,1),('POST',502,1),('POST',None,1)]:
            opener=MagicMock()
            opener.open.side_effect = (urllib.error.HTTPError('https://api.github.com',status,'failure',{},None)
                                       if status else TimeoutError())
            with patch.dict(os.environ, {'GH_TOKEN':'synthetic-test-token'}), \
                 patch.object(P.urllib.request,'build_opener',return_value=opener), patch.object(P.time,'sleep'):
                with self.assertRaises(ValueError): P.request(method,'/actions/runs/200')
                self.assertEqual(opener.open.call_count,calls)

    def run_fixture(self, status='completed', conclusion='failure', attempt=1):
        return {'id':200, 'head_sha':'a'*64, 'path':'.github/workflows/xray-product.yml',
                'event':'workflow_dispatch', 'run_attempt':attempt, 'status':status, 'conclusion':conclusion}

    def job_fixture(self, **changes):
        return {'id':300, 'run_id':200, 'run_attempt':1, 'name':'PRODUCT darwin-arm64', 'status':'completed',
                'conclusion':'cancelled', 'steps':[], 'runner_id':0, 'runner_name':'',
                'check_run_url':'https://api.github.com/repos/ice-juice/MultiZen_i18n/check-runs/400', **changes}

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
            run={**self.run_fixture(conclusion=conclusion),'head_sha':sha}
            with patch.dict(os.environ, {'GITHUB_SHA':'a'*64}), patch.object(P,'request',return_value=run), \
                 patch.object(P,'capacity_failure',return_value=False), patch.object(P,'retry_capacity') as retry:
                with self.assertRaises(ValueError): P.wait(['200'])
                retry.assert_not_called()

    def test_capacity_requires_exact_host_diagnostic_and_no_allocated_runner_or_steps(self):
        with patch.object(P,'request',return_value=[{'message':P.CAPACITY_MESSAGE}]) as request:
            self.assertTrue(P.unassigned_capacity_job(self.job_fixture()))
            request.assert_called_once_with('GET','/check-runs/400/annotations?per_page=100')
        for changes in [{'runner_id':5}, {'runner_name':'assigned'}, {'steps':[{'name':'test'}]},
                        {'name':'PRODUCT win32-x64'}, {'status':'in_progress'}, {'conclusion':'success'}]:
            with self.subTest(changes=changes), patch.object(P,'request') as request:
                self.assertFalse(P.unassigned_capacity_job(self.job_fixture(**changes)))
                request.assert_not_called()
        for text in ['The operation was canceled.', 'real test failure', '']:
            with patch.object(P,'request',return_value=[{'message':text}]):
                self.assertFalse(P.unassigned_capacity_job(self.job_fixture()))

    def test_annotation_source_cannot_redirect_credentials_to_another_repository_or_host(self):
        for url in ['https://example.invalid/check-runs/400', 'https://api.github.com/repos/other/repo/check-runs/400']:
            with patch.object(P,'request') as request:
                with self.assertRaisesRegex(ValueError,'CHECK_SOURCE_CHANGED'):
                    P.unassigned_capacity_job(self.job_fixture(check_run_url=url))
                request.assert_not_called()

    def test_user_cancellation_and_real_failure_are_never_capacity_retries(self):
        with patch.object(P,'run_jobs') as jobs:
            self.assertFalse(P.capacity_failure(self.run_fixture(conclusion='cancelled')))
            jobs.assert_not_called()
        jobs=[self.job_fixture(), self.job_fixture(id=301,name='PRODUCT darwin-x64',runner_id=9,steps=[{'name':'native test'}],conclusion='failure')]
        with patch.object(P,'run_jobs',return_value=jobs), patch.object(P,'request',return_value=[{'message':P.CAPACITY_MESSAGE}]):
            self.assertFalse(P.capacity_failure(self.run_fixture()))

    def test_host_database_drift_requires_a_confirmed_pre_injection_marker(self):
        failed = self.job_fixture(runner_id=9, steps=[{'name':'fault'}], conclusion='failure')
        run = {**self.run_fixture(), 'path':'.github/workflows/release-fault.yml'}
        with patch.object(P,'run_jobs',return_value=[failed]), patch.object(P,'request',return_value=[]) as read:
            self.assertFalse(P.capacity_failure(run))
            read.return_value = [{'message':'HOST_KEYCHAIN_REPLACED_BEFORE_INJECTION'}]
            self.assertTrue(P.capacity_failure(run))
            self.assertFalse(P.capacity_failure(self.run_fixture()))
            self.assertFalse(P.capacity_failure({**run,'status':'in_progress'}))

    def test_retry_rebuilds_all_jobs_and_confirms_exact_next_attempt(self):
        old=self.run_fixture(); new=self.run_fixture(status='queued',conclusion=None,attempt=2)
        with patch.object(P,'read_run',side_effect=[old,new]), patch.object(P,'capacity_failure',return_value=True), \
             patch.object(P,'request') as request, patch.object(P.time,'sleep'):
            P.retry_capacity(old)
            self.assertEqual(request.call_args_list,[call('POST','/actions/runs/200/rerun')])

    def test_known_impossible_pair_is_stopped_before_new_attempt_and_real_failures_are_rechecked(self):
        running=self.run_fixture(status='in_progress',conclusion=None)
        stopped=self.run_fixture(conclusion='cancelled'); new=self.run_fixture(status='queued',conclusion=None,attempt=2)
        with patch.object(P,'read_run',side_effect=[running,stopped,new]), patch.object(P,'capacity_failure',return_value=True) as classify, \
             patch.object(P,'request') as request, patch.object(P.time,'sleep'):
            P.retry_capacity(running)
            self.assertEqual(request.call_args_list,[call('POST','/actions/runs/200/cancel'),call('POST','/actions/runs/200/rerun')])
            self.assertEqual(classify.call_args_list[-1],call(stopped,cancelled_by_us=True))
        with patch.object(P,'read_run',side_effect=[running,stopped]), patch.object(P,'capacity_failure',side_effect=[True,False]), \
             patch.object(P,'request') as request, patch.object(P.time,'sleep'):
            with self.assertRaisesRegex(ValueError,'NOT_CAPACITY'): P.retry_capacity(running)
            self.assertEqual(request.call_args_list,[call('POST','/actions/runs/200/cancel')])

    def test_unknown_cancel_or_rerun_outcome_is_not_replayed(self):
        for status in ['completed','in_progress']:
            run=self.run_fixture(status=status)
            with patch.object(P,'read_run',return_value=run), patch.object(P,'capacity_failure',return_value=True), \
                 patch.object(P,'request',side_effect=ValueError('GITHUB_POST_OUTCOME_UNKNOWN')) as request:
                with self.assertRaisesRegex(ValueError,'OUTCOME_UNKNOWN'): P.retry_capacity(run)
                self.assertEqual(request.call_count,1)

    def test_capacity_retry_budget_and_concurrent_attempt_change_refuse_writes(self):
        with patch.object(P,'request') as request:
            with self.assertRaisesRegex(ValueError,'RETRY_LIMIT'): P.retry_capacity(self.run_fixture(attempt=4))
            request.assert_not_called()
        with patch.object(P,'read_run',return_value=self.run_fixture(attempt=2)), patch.object(P,'request') as request:
            with self.assertRaisesRegex(ValueError,'ATTEMPT_CHANGED'): P.retry_capacity(self.run_fixture())
            request.assert_not_called()

    def test_unconfirmed_cancel_or_rerun_does_not_issue_another_write(self):
        for status, end, expected in [('in_progress',121,'CANCEL_NOT_CONFIRMED'),('completed',181,'RERUN_NOT_CONFIRMED')]:
            run=self.run_fixture(status=status)
            with patch.object(P,'read_run',return_value=run), patch.object(P,'capacity_failure',return_value=True), \
                 patch.object(P,'request') as request, patch.object(P.time,'sleep'), \
                 patch.object(P.time,'monotonic',side_effect=[0,1,end]):
                with self.assertRaisesRegex(ValueError,expected): P.retry_capacity(run)
                self.assertEqual(request.call_count,1)

    def test_job_list_is_bound_to_the_selected_run_attempt(self):
        with patch.object(P,'request',return_value={'jobs':[self.job_fixture(run_attempt=2)]}):
            with self.assertRaisesRegex(ValueError,'JOB_ATTEMPT_CHANGED'): P.run_jobs(self.run_fixture())

    def test_faults_run_in_two_waves_with_fixed_output_order(self):
        import tempfile
        with tempfile.TemporaryDirectory() as temp:
            output=Path(temp)/'output'
            events=[]
            def dispatch(label, _inputs): events.append(('dispatch',label)); return label
            with patch.dict(os.environ,{'GITHUB_ACTIONS':'true','GITHUB_REPOSITORY':P.REPO,'GITHUB_REF_NAME':'v0.4.10','GITHUB_OUTPUT':str(output)}), \
                 patch.object(P,'dispatch',side_effect=dispatch), patch.object(P,'wait',side_effect=lambda ids:events.append(('wait',list(ids)))):
                P.main()
            self.assertEqual(events,[('dispatch','normal'),('wait',['normal']),
                *[('dispatch',case) for case in P.CASES[:2]],('wait',list(P.CASES[:2])),
                *[('dispatch',case) for case in P.CASES[2:]],('wait',list(P.CASES[2:]))])
            self.assertEqual(output.read_text(),'prerequisite_run_id=normal\nfault_run_ids='+','.join(P.CASES)+'\n')


if __name__ == '__main__': unittest.main()
