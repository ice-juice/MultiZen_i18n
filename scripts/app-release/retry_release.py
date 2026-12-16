"""Retry only an owned, unallocated Mac job and its dependent checks."""
import json
import os
from pathlib import Path
import re

from prerequisites import MAX_CAPACITY_RETRIES, REPO, request, run_jobs, unassigned_capacity_job


def eligible(run):
    return (run.get('path') == '.github/workflows/release.yml'
            and run.get('event') in ('push', 'workflow_dispatch')
            and run.get('status') == 'completed' and run.get('conclusion') == 'failure'
            and run.get('head_repository', {}).get('full_name') == REPO
            and run.get('repository', {}).get('full_name') == REPO
            and re.fullmatch(r'v[0-9]+\.[0-9]+\.[0-9]+', run.get('head_branch', ''))
            and 1 <= run['run_attempt'] <= MAX_CAPACITY_RETRIES)


def capacity_only(jobs):
    missing = False
    dependents = []
    for job in jobs:
        if job.get('conclusion') in ('success', 'skipped'):
            continue
        name = job['name']
        if name == 'prerequisites':
            dependents.append(name)
            continue
        if name.startswith('fingerprint-macos / locale (macos-15'):
            if not unassigned_capacity_job(job, mac_job_name=name):
                return False
        elif name in ('native-desktop / PRODUCT darwin-arm64', 'native-desktop / PRODUCT darwin-x64'):
            if job.get('steps'):
                failed = [step['name'] for step in job['steps'] if step['conclusion'] == 'failure']
                if not failed or failed[0] != 'Wait for paired normal evidence and required isolated cases':
                    return False
                dependents.append(name)
                continue
            if not unassigned_capacity_job(job, mac_job_name=name):
                return False
        else:
            return False
        missing = True
    return missing and len(dependents) <= 2


def main():
    event = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())['workflow_run']
    if not eligible(event) or not capacity_only(run_jobs(event)):
        return
    path = '/actions/runs/' + str(event['id'])
    current = request('GET', path)
    if not eligible(current) or any(current[k] != event[k] for k in ('run_attempt', 'head_branch', 'head_sha')):
        return
    tag = request('GET', '/git/ref/tags/' + current['head_branch'])['object']
    if tag['type'] == 'tag':
        tag = request('GET', '/git/tags/' + tag['sha'])['object']
    if tag['type'] == 'commit' and tag['sha'] == current['head_sha']:
        request('POST', path + '/rerun-failed-jobs')
        print('Requested failed jobs for run', current['id'], 'after attempt', current['run_attempt'])


if __name__ == '__main__':
    main()
