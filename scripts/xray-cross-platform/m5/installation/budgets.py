"""Fixed wall-clock envelopes; smoke-only keeps the pre-existing limits."""
SMOKE_STAGE_SECONDS = 420
SMOKE_SESSION_SECONDS = 4200
SMOKE_SESSION_MAX_SECONDS = 5400
SMOKE_JOB_MINUTES = 95
MATRIX_SECONDS = 900  # Existing ordinary/shared phase limit, each.
MATRIX_CLEANUP_SECONDS = 120  # Existing bounded controller cleanup envelope, each.
COORDINATOR_START_SECONDS = 90
COORDINATOR_CLOSE_SECONDS = 70  # Final receipt 60 + worker wait 10.
MATRIX_EXTENSION_SECONDS = 2 * (MATRIX_SECONDS + MATRIX_CLEANUP_SECONDS) + COORDINATOR_START_SECONDS + COORDINATOR_CLOSE_SECONDS


def mode(environment):
    value = environment.get('XRAY_M5_APPIMAGE_MODE', 'smoke')
    if value not in ('smoke', 'dual-browser'): raise ValueError('M5_APPIMAGE_MODE_INVALID')
    return value


def limits(value):
    if value not in ('smoke', 'dual-browser'): raise ValueError('M5_APPIMAGE_MODE_INVALID')
    extra = MATRIX_EXTENSION_SECONDS if value == 'dual-browser' else 0
    return {'mode': value, 'extensionSeconds': extra, 'stageSeconds': SMOKE_STAGE_SECONDS + extra,
            'sessionSeconds': SMOKE_SESSION_SECONDS + extra, 'sessionMaxSeconds': SMOKE_SESSION_MAX_SECONDS + extra,
            'jobMinutes': (SMOKE_JOB_MINUTES * 60 + extra + 59) // 60}
