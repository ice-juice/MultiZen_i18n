"""Temporary session font registration, positive control, and guaranteed removal.

No Fonts directory or registry installation is performed. Registers task-owned
fixtures only during the experiment; keeps the API return values and cleanup.
"""
import ctypes
import hashlib
import json
import os
import struct
import subprocess
import sys
from pathlib import Path


def checksum(data):
    data += b'\0' * (-len(data) % 4)
    return sum(struct.unpack('>' + 'I' * (len(data) // 4), data)) & 0xffffffff


def fixture(source, destination, family):
    raw = source.read_bytes()
    count = struct.unpack_from('>H', raw, 4)[0]
    tables = {}
    for i in range(count):
        tag, _, offset, length = struct.unpack_from('>4sIII', raw, 12 + i * 16)
        tables[tag] = raw[offset:offset + length]
    name = tables[b'name']
    fmt, entries, storage = struct.unpack_from('>HHH', name)
    assert fmt == 0 and raw[:4] == b'\0\1\0\0'
    records, strings = [], bytearray()
    replacements = {1: family, 2: 'Regular', 3: family + '-MZTest', 4: family + ' Regular', 6: family + '-Regular', 16: family, 17: 'Regular'}
    for i in range(entries):
        platform, encoding, language, key, length, offset = struct.unpack_from('>6H', name, 6 + i * 12)
        value = name[storage + offset:storage + offset + length]
        if key in replacements:
            value = replacements[key].encode('utf-16-be' if platform in (0, 3) else 'ascii')
        records.append(struct.pack('>6H', platform, encoding, language, key, len(value), len(strings)))
        strings.extend(value)
    tables[b'name'] = struct.pack('>HHH', 0, entries, 6 + entries * 12) + b''.join(records) + strings
    head = bytearray(tables[b'head']); head[8:12] = b'\0' * 4; tables[b'head'] = bytes(head)
    directory, body, base = [], bytearray(), 12 + count * 16
    for tag in sorted(tables):
        value, offset = tables[tag], base + len(body)
        directory.append(struct.pack('>4sIII', tag, checksum(value), offset, len(value)))
        if tag == b'head':
            head_offset = offset
        body.extend(value); body.extend(b'\0' * (-len(body) % 4))
    output = bytearray(raw[:12]) + b''.join(directory) + body
    struct.pack_into('>I', output, head_offset + 8, (0xb1b0afba - checksum(bytes(output))) & 0xffffffff)
    assert checksum(bytes(output)) == 0xb1b0afba
    destination.write_bytes(output)
    return {'family': family, 'sha256': hashlib.sha256(output).hexdigest(), 'sourceSha256': hashlib.sha256(raw).hexdigest()}


assert sys.platform == 'win32', 'Windows native test only'
root, node, output = Path.cwd(), Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
output.mkdir(parents=True, exist_ok=False)
font_root = Path(os.environ['CAMOUFOX_INSTALL_DIR']) / 'fonts'
gdi = ctypes.WinDLL('gdi32', use_last_error=True)
gdi.AddFontResourceExW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint, ctypes.c_void_p]
gdi.RemoveFontResourceExW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint, ctypes.c_void_p]
registered = []
report = {'scope': 'Windows temporary session fonts, two fresh browser processes per phase; no persistent font installation', 'fixtures': [], 'cleanup': [], 'checks': []}


def run(phase):
    subprocess.run([str(node), str(root / 'scripts/font-webrtc-preflight/font-origin-probe.mjs'), str(output / phase)], check=True, timeout=180)
    return json.loads((output / phase / 'report.json').read_text('utf-8'))


def near(a, b):
    return abs(a - b) < 0.1


try:
    baseline = run('baseline')
    report['baseline'] = baseline
    assert near(baseline['control']['MultiZenHostOnly']['dom'], baseline['control']['serif']['dom']), 'Host fixture already installed'
    for family in ('Arimo', 'MultiZenHostOnly'):
        path = output / (family + '.ttf')
        report['fixtures'].append(fixture(font_root / 'Cousine-Regular.ttf', path, family))
        count = gdi.AddFontResourceExW(str(path), 0, None)
        assert count > 0, 'Temporary font registration failed'
        registered.append(path)
    collision = run('collision')
    report['collision'] = collision
    assert not near(collision['control']['Arimo']['dom'], baseline['control']['Arimo']['dom']), 'Stock browser did not observe the same-name collision'
    assert not near(collision['control']['MultiZenHostOnly']['dom'], collision['control']['serif']['dom']), 'Stock browser did not observe host-only font'
    assert near(collision['control']['LocalArimoAlias']['dom'], collision['control']['Arimo']['dom']), 'Stock local Arimo control invalid'
    assert near(collision['control']['LocalHostAlias']['dom'], collision['control']['MultiZenHostOnly']['dom']), 'Stock local host control invalid'
    report['checks'].append('positive control observes both registered fixtures')
    for phase in (baseline, collision):
        values = phase['camoufox']['metrics']
        assert phase['fontRequests'] > 0
        assert not near(values['BundleReference']['dom'], values['serif']['dom'])
        for metric in ('canvas', 'dom'):
            assert near(values['Arimo'][metric], values['BundleReference'][metric]), 'Arimo differs from known bundled bytes'
            # A local-only source may be unavailable under the native whitelist.
            # Keep that observable limitation, but require no host replacement
            # and prove normal local-to-URL fallback separately below.
            for name in ('LocalArimoAlias', 'StaticLocalArimo'):
                assert any(near(values[name][metric], values[allowed][metric]) for allowed in ('BundleReference', 'serif')), 'local Arimo uses an unexpected source'
                assert near(values[name][metric], baseline['camoufox']['metrics'][name][metric]), 'Host collision changed local font matching'
            for name in ('LocalThenUrl', 'StaticLocalThenUrl'):
                assert near(values[name][metric], values['BundleReference'][metric]), 'Blocked local font did not fall back to URL'
            for name in ('MultiZenHostOnly', 'LocalHostAlias', 'StaticHostAlias'):
                assert near(values[name][metric], values['serif'][metric]), 'Host-only font is visible'
        for kind in ('iframeWidths', 'worker'):
            widths = phase['camoufox'][kind]
            assert near(widths['Arimo'], values['Arimo']['canvas'])
            assert near(widths['MultiZenHostOnly'], widths['serif'])
            assert near(widths['SimSun'], widths['serif'])
    report['checks'].append('CSS Arimo matches known bundled bytes; local-only matches stay bundled or unavailable across host collision')
    report['localOnlyUnavailable'] = near(baseline['camoufox']['metrics']['LocalArimoAlias']['dom'], baseline['camoufox']['metrics']['serif']['dom'])
    report['checks'].append('static CSS and dynamic FontFace fall back from blocked local fonts to the expected URL font')
    report['checks'].append('host-only fonts remain unavailable in DOM, Canvas, iframe and Worker')
    for name in ('Arimo', 'system-ui'):
        for metric in ('canvas', 'dom'):
            assert near(baseline['camoufox']['metrics'][name][metric], collision['camoufox']['metrics'][name][metric]), 'Host registration changed controlled rendering'
    report['checks'].append('controlled Arimo and system-ui remain stable across host font registration')
except Exception as error:
    report['error'] = str(error)
finally:
    for path in reversed(registered):
        report['cleanup'].append({'font': path.name, 'removed': bool(gdi.RemoveFontResourceExW(str(path), 0, None))})
    report['passed'] = not report.get('error') and all(item['removed'] for item in report['cleanup'])
    (output / 'receipt.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({'output': str(output), 'passed': report['passed'], 'error': report.get('error'), 'cleanup': report['cleanup']}, ensure_ascii=False))
sys.exit(0 if report['passed'] else 1)
