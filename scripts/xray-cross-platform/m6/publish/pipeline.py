"""Collect an exact native run, derive metadata, and execute the requested mode."""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import publish as P


def select(operation, source_run, source_attempt):
    P.need(operation in ('build', 'draft', 'publish', 'resume-draft', 'resume-publish'), 'UNKNOWN_RELEASE_OPERATION')
    resume = operation.startswith('resume-')
    if resume:
        import re
        P.need(re.fullmatch('[1-9][0-9]*', source_run or '') and re.fullmatch('[1-9][0-9]*', source_attempt or ''),
               'EXACT_ORIGINAL_RUN_AND_ATTEMPT_REQUIRED')
    else:
        P.need(not source_run and not source_attempt, 'FRESH_BUILD_CANNOT_SELECT_OLD_ARTIFACTS')
    return resume


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    policy = P.SCOPE.load(P.HERE.parents[3])
    operation = os.environ.get('RELEASE_OPERATION', 'build')
    select(operation, os.environ.get('MULTIZEN_SOURCE_RUN_ID', ''), os.environ.get('MULTIZEN_SOURCE_RUN_ATTEMPT', ''))
    args.output.mkdir(parents=True, exist_ok=False)
    intake, release = args.output / 'intake', args.output / 'release'
    P.I.main(intake, os.environ, tuple(policy['targets']))
    command = [sys.executable, str(P.HERE.parent / 'release/assemble.py'), '--targets', ','.join(policy['targets']), '--output', str(release)]
    for target in policy['targets']:
        command += ['--target', target + '=' + str(intake / 'targets' / target)]
    subprocess.run(command, check=True)
    command = [sys.executable, str(P.HERE / 'publish.py')]
    paths = ['--root', str(release), '--intake', str(intake)]
    subprocess.run(command + ['plan'] + paths, check=True)
    if operation != 'build':
        mode = 'draft' if operation.endswith('draft') else 'promote'
        authorization = '--authorize-draft' if mode == 'draft' else '--authorize-publish'
        with (args.output / 'publication-result.json').open('wb') as output:
            subprocess.run(command + [mode, authorization] + paths, stdout=output, check=True)


if __name__ == '__main__':
    main()
