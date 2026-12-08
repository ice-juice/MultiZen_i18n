import {readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
const root=resolve('.xiaojiu/font-webrtc-followup');
const production=JSON.parse(await readFile(join(root,'report-preference-production.json'),'utf8')).variants[0];
const css=JSON.parse(await readFile(join(root,'css-local-report.json'),'utf8'));
const resources=JSON.parse(await readFile(join(root,'font-preset-evidence.json'),'utf8'));
const summary={
  at:new Date().toISOString(),
  scope:'Windows x64; existing Camoufox 152.0.4-beta.30; isolated profiles; direct Playwright browser launch with production-equivalent native configuration',
  decision:'Use Firefox font.system.whitelist with bundled OFL resources; remove Camoufox config.fonts after launcher generation. Native config.fonts rejects website-defined families and is unsuitable for this feature.',
  families:resources.recommendedFamilies,
  requiredResourceManifest:'font-preset-evidence.json',
  prefs:production.prefs,
  evidence:{
    nativeWhitelistBreaksWebFonts:'webface-report.json',
    preferenceSupportsWebFonts:'webface-report-preference-controlled.json',
    completePageFrameWorkerAndPing0:'report-preference-production.json',
    cssLocalBypassControl:'css-local-report.json',
    visualRender:'preference-production.png',
    nativeDefaultVisual:'css-local-native.png',
    controlledLocalAndWebFontVisual:'css-local-preference.png',
  },
  checks:{
    genericSansSerifMonospace:'Arimo/Tinos/Cousine mapped explicitly; visual Latin serif and sans distinction preserved',
    textVisual:'Simplified Chinese, Traditional Chinese, Japanese, Korean, Latin, selected accented Latin, tick, arrow, yuan and euro display without replacement boxes in inspected samples',
    mainAndIframeHiddenFamilies:production.probe.entries.filter(e=>!e.present).map(e=>e.name),
    worker:production.probe.worker,
    iframeWorker:production.frameProbe.worker,
    ping0:production.ping0.rows,
    cssLocalMeasurement:css.runs.map(r=>({mode:r.mode,values:r.results.results,networkRequests:r.requests})),
  },
  limitations:[
    'This is an engine-level experiment, not final application driver/UI/packaged acceptance.',
    'Same multilingual family collection for supported countries; region tags are not country-specific installed font inventories.',
    'No Arabic/Indic or full Unicode coverage claim; no Noto Serif CJK resource found.',
    'FontFace.status returned loaded even for nonexistent local names in this kernel; actual DOM/Canvas measurements, resource requests and screenshots are authoritative for these samples.',
    'A website can detect the intentionally exposed Noto Sans SC/TC/JP/KR families or glyph support with a different probe; ping0 Chinese-font list happens not to contain these exact family names.',
    'No arbitrary same-family host font replacement or separate-machine test was performed. Current resource identities and absent family restriction are verified, not universal host independence.',
    'ping0 server cross-check remained pending in final run; the client Chinese-font row was complete and displayed none.',
    'No system fonts installed/removed, no production browser profile modified. Test profiles retained; test browser processes exited.',
  ],
};
await writeFile(join(root,'summary.json'),JSON.stringify(summary,null,2)+'\n');
console.log('Wrote .xiaojiu/font-webrtc-followup/summary.json');
