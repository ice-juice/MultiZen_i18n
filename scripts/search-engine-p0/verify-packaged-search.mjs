/** Inspect the exact staged application. Never starts the product UI or an installer. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktop = join(root, 'apps/desktop'), require = createRequire(join(desktop, 'package.json'));
const asar = require('@electron/asar'), ts = require('typescript');
const arg = name => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const portable = path => relative(root, path).split(sep).join('/');
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = async path => { const hash = createHash('sha256'); for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk); return hash.digest('hex'); };
const manifestPath = value => {
  assert.equal(typeof value, 'string', 'MANIFEST_PATH_REQUIRED');
  return isAbsolute(value) ? resolve(value) : resolve(root, value.replace(/^<project>[\\/]?/, ''));
};
const inside = (parent, child) => { const path = relative(parent, child); return path !== '' && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`); };
const report = {
  schemaVersion: 1, startedAt: new Date().toISOString(), result: 'FAIL', checks: [], failures: [],
  boundaries: [
    'Checks the staged application selected by the manifest; installer extraction/install/uninstall are separate acceptance.',
    'Runs only the verified packaged executable in Electron RunAsNode mode, without product UI, browser or network.',
    'Checks specific source, notices, license text and dependency behavior. This is not a comprehensive legal review.',
    'Reconstructs search resources in memory from the pinned original fixture; does not modify an engine or profile.',
  ],
};
const check = (name, detail = true) => { report.checks.push({ name, detail }); console.log(`PASS ${name}`); };
let data, asarFile, executable, initialAsarHash, initialExeHash;

function declarations(file) {
  const map = new Map();
  for (const node of file.statements) {
    if (ts.isFunctionDeclaration(node) && node.name) map.set(node.name.text, node.getText(file));
    if (ts.isVariableStatement(node)) for (const item of node.declarationList.declarations) {
      if (ts.isIdentifier(item.name)) map.set(item.name.text, `const ${item.getText(file)};`);
    }
  }
  return map;
}
function requireDeclaration(files, name) {
  const matches = files.filter(file => file.declarations.has(name));
  assert.equal(matches.length, 1, `BUNDLE_DECLARATION_AMBIGUOUS_OR_MISSING:${name}`);
  return matches[0].declarations.get(name);
}
function extractRecipe(files) {
  const matches = files.filter(file => file.declarations.has('buildCamoufoxPatchedResources'));
  assert.equal(matches.length, 1, 'BUNDLE_SEARCH_PATCH_MODULE_REQUIRED');
  const patch = matches[0], declaration = patch.file.statements.find(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(item => ts.isIdentifier(item.name) && item.name.text === 'CAMOUFOX_SEARCH_PATCH_ID'));
  assert.ok(declaration, 'BUNDLE_PATCH_CONSTANTS_REQUIRED');
  // Capture the actual bundled ZIP implementation, not a workspace replacement.
  const zipStatements = patch.file.statements.filter(node => node.pos < declaration.pos && !ts.isImportDeclaration(node));
  assert.ok(zipStatements.some(node => node.getText(patch.file).includes('const AdmZip =')), 'BUNDLE_ADM_ZIP_REQUIRED');
  const imports = [];
  for (const node of patch.file.statements) {
    if (!ts.isImportDeclaration(node) || !node.importClause) continue;
    const source = node.moduleSpecifier.text;
    if (!['node:crypto', 'node:fs', 'node:fs/promises', 'node:path', 'fs', 'path', 'zlib', 'crypto'].includes(source)) continue;
    if (node.importClause.name) imports.push(`const ${node.importClause.name.text} = require(${JSON.stringify(source)});`);
    const bindings = node.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
      imports.push(`const ${item.name.text} = require(${JSON.stringify(source)})[${JSON.stringify(item.propertyName?.text ?? item.name.text)}];`);
    }
  }
  const names = [
    'CAMOUFOX_SEARCH_PATCH_ID', 'CAMOUFOX_SEARCH_ADAPTER_VERSION', 'CAMOUFOX_SEARCH_STATUS_FILE',
    'CAMOUFOX_SEARCH_ADOPTION_FILE', 'CAMOUFOX_SEARCH_PROVIDER_PREF', 'CAMOUFOX_SEARCH_NONCE_PREF',
    'CAMOUFOX_SEARCH_NONCE_ENV', 'CAMOUFOX_SEARCH_SOURCE_HASHES', 'CAMOUFOX_SEARCH_SOURCE_ENTRIES', 'ENTRY_HASHES', 'sha256',
    'camoufoxSearchRecipeHash', 'camoufoxSearchConfiguration', 'camoufoxNativeSearchHook',
    'patchCamoufoxSelector', 'patchCamoufoxService', 'patchCamoufoxPolicies', 'buildCamoufoxPatchedResources',
  ];
  const code = [
    ...imports, requireDeclaration(files, 'getDefaultExportFromCjs'), requireDeclaration(files, 'SEARCH_PROVIDERS'),
    ...zipStatements.map(node => node.getText(patch.file)),
    ...names.map(name => { assert.ok(patch.declarations.has(name), `BUNDLE_PATCH_DECLARATION_REQUIRED:${name}`); return patch.declarations.get(name); }),
    `module.exports = { ${names.filter(name => name !== 'ENTRY_HASHES').join(', ')} };`,
  ].join('\n');
  return { code, chunk: patch.path, declarations: names };
}

const probeSource = String.raw`
'use strict';
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { createRequire } = require('node:module'), { createHash } = require('node:crypto'), vm = require('node:vm');
const marker = 'MULTIZEN_PACKAGED_SEARCH_RESULT=';
try {
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1');
  const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  assert.equal(process.versions.electron, input.electronVersion);
  const denied = () => { throw new Error('NETWORK_OR_CHILD_PROCESS_FORBIDDEN'); };
  for (const [name, methods] of Object.entries({ 'node:net': ['connect', 'createConnection'], 'node:tls': ['connect'],
    'node:http': ['get', 'request'], 'node:https': ['get', 'request'], 'node:child_process': ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync'] })) {
    const module = require(name); for (const method of methods) module[method] = denied;
  }
  global.fetch = denied;
  const packagedRequire = createRequire(path.join(input.asarFile, 'package.json'));
  const admEntry = packagedRequire.resolve('adm-zip');
  assert.ok(admEntry.startsWith(input.asarFile + path.sep) || admEntry.startsWith(input.asarFile + '.unpacked' + path.sep), 'DEPENDENCY_RESOLVED_OUTSIDE_PACKAGE');
  const AdmZip = packagedRequire('adm-zip');
  const metadata = packagedRequire('adm-zip/package.json');
  assert.equal(metadata.version, input.admZip.version);
  const license = fs.readFileSync(path.join(path.dirname(admEntry), 'LICENSE'), 'utf8');
  const hash = value => createHash('sha256').update(value).digest('hex');
  assert.equal(hash(license), input.admZip.licenseSha256);
  const sample = Buffer.from('MultiZen 搜索 ZIP 验收 & +');
  const zip = new AdmZip(); zip.addFile('search-fixture.txt', sample);
  assert.deepEqual(new AdmZip(zip.toBuffer()).readFile('search-fixture.txt'), sample);
  function evaluate(file) {
    const module = { exports: {} };
    // Use the runtime's own realm, as production modules do. A separate VM
    // realm makes a real Buffer fail its Uint8Array instanceof check, which
    // incorrectly sends adm-zip down its object-options constructor branch.
    const wrapper = new vm.Script('(function(module, exports, require) {\n' + fs.readFileSync(file, 'utf8') + '\n})', { filename: path.basename(file) }).runInThisContext({ timeout: 30000 });
    wrapper(module, module.exports, packagedRequire);
    return module.exports;
  }
  const source = evaluate(input.referenceModule), bundled = evaluate(input.bundleModule);
  const candidate = JSON.parse(fs.readFileSync(input.candidateManifest, 'utf8'));
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.equal(source.CAMOUFOX_SEARCH_PATCH_ID, candidate.patchId);
  assert.equal(bundled.CAMOUFOX_SEARCH_PATCH_ID, candidate.patchId);
  assert.equal(source.camoufoxSearchRecipeHash(), candidate.recipeHash);
  assert.equal(bundled.camoufoxSearchRecipeHash(), candidate.recipeHash);
  assert.deepEqual(plain(source.camoufoxSearchConfiguration()), plain(bundled.camoufoxSearchConfiguration()));
  assert.equal(source.camoufoxNativeSearchHook(), bundled.camoufoxNativeSearchHook());
  assert.deepEqual(plain(source.CAMOUFOX_SEARCH_SOURCE_HASHES), plain(bundled.CAMOUFOX_SEARCH_SOURCE_HASHES));
  for (const [file, expected] of Object.entries(bundled.CAMOUFOX_SEARCH_SOURCE_HASHES)) assert.equal(candidate.sourceFiles[file], expected);
  assert.equal(candidate.candidateId, candidate.patchId + '-' + hash(JSON.stringify([candidate.recipeHash, candidate.candidateFiles])));
  const omni = fs.readFileSync(path.join(input.originalRoot, 'omni.ja'));
  const policies = fs.readFileSync(path.join(input.originalRoot, 'distribution/policies.json'), 'utf8');
  const builtSource = source.buildCamoufoxPatchedResources(omni, policies);
  const builtBundle = bundled.buildCamoufoxPatchedResources(omni, policies);
  assert.equal(hash(builtSource.omni), candidate.candidateFiles['omni.ja']);
  assert.equal(hash(builtBundle.omni), candidate.candidateFiles['omni.ja']);
  assert.equal(hash(builtSource.policies), candidate.candidateFiles['distribution/policies.json']);
  assert.equal(hash(builtBundle.policies), candidate.candidateFiles['distribution/policies.json']);
  assert.deepEqual(plain(builtBundle.entryHashes), candidate.modifiedSourceEntries);
  const before = new AdmZip(omni), after = new AdmZip(builtBundle.omni), modules = [];
  for (const file of Object.values(bundled.CAMOUFOX_SEARCH_SOURCE_ENTRIES)) {
    const original = before.readAsText(file), modified = after.readAsText(file);
    assert.equal(modified.split(/\r?\n/).slice(0, 3).join('\n'), original.split(/\r?\n/).slice(0, 3).join('\n'));
    assert.match(modified.slice(0, 300), /Mozilla Public/); assert.match(modified.slice(0, 300), /License, v\. 2\.0/);
    modules.push({ path: file, sha256: hash(Buffer.from(modified)), mplHeaderRetained: true });
  }
  const licenseEntry = 'chrome/toolkit/content/global/license.html';
  assert.deepEqual(before.readFile(licenseEntry), after.readFile(licenseEntry));
  process.stdout.write(marker + JSON.stringify({ ok: true, electron: process.versions.electron, node: process.versions.node,
    architecture: process.arch, admZip: { version: metadata.version, licenseSha256: hash(license), resolvedInPackage: true, zipRoundTrip: true },
    recipeHash: candidate.recipeHash, candidateId: candidate.candidateId, manifestSha256: hash(fs.readFileSync(input.candidateManifest)),
    modifiedModules: modules, retainedLicenseEntry: licenseEntry, retainedLicenseSha256: hash(after.readFile(licenseEntry)),
    generatedResourceHashes: { omni: hash(builtBundle.omni), policies: hash(builtBundle.policies) },
    sourceAndActualBundleProduceExactCandidate: true, guiStarted: false, networkAllowed: false }) + '\n');
} catch (error) {
  process.stdout.write(marker + JSON.stringify({ ok: false, error: String(error?.stack ?? error) }) + '\n');
  process.exitCode = 1;
}
`;

try {
  assert.ok(arg('--manifest'), 'Pass --manifest <exact build manifest>');
  report.verifierSha256 = await digest(fileURLToPath(import.meta.url));
  assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
  const manifestFile = resolve(arg('--manifest')), manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  executable = await realpath(manifestPath(manifest.executable));
  const stage = await realpath(manifestPath(manifest.stage));
  assert.ok(inside(stage, executable), 'EXECUTABLE_OUTSIDE_STAGE');
  assert.match(manifest.executableSha256, /^[a-f0-9]{64}$/); assert.match(manifest.sourceSha256, /^[a-f0-9]{64}$/);
  initialExeHash = await digest(executable); assert.equal(initialExeHash, manifest.executableSha256, 'EXECUTABLE_MANIFEST_MISMATCH');
  asarFile = join(dirname(executable), 'resources/app.asar');
  initialAsarHash = await digest(asarFile);
  const paths = asar.listPackage(asarFile).map(path => path.replace(/^[\\/]+/, '').replaceAll('\\', '/'));
  const packed = path => asar.extractFile(asarFile, path.split('/').join(sep));
  const metadata = JSON.parse(packed('package.json'));
  assert.equal(metadata.version, manifest.version); assert.equal(metadata.name, '@multizen/desktop');
  assert.equal(sha(packed('out/main/index.js')), manifest.sourceSha256, 'MAIN_BUNDLE_MANIFEST_MISMATCH');
  report.artifact = { manifest: portable(manifestFile), executable: portable(executable), version: metadata.version, executableSha256: initialExeHash, asarSha256: initialAsarHash, mainSha256: manifest.sourceSha256 };
  check('exact packaged executable, version and main bundle match the build manifest', report.artifact);

  const admPackage = JSON.parse(packed('node_modules/adm-zip/package.json'));
  const admLicense = packed('node_modules/adm-zip/LICENSE');
  assert.equal(admPackage.name, 'adm-zip'); assert.equal(admPackage.license, 'MIT');
  assert.ok(metadata.dependencies['adm-zip'], 'PACKAGED_ADM_ZIP_DEPENDENCY_REQUIRED');
  assert.match(admLicense.toString(), /MIT License/);
  assert.match(admLicense.toString(), /Copyright \(c\) 2012 Another-D-Mention Software and other contributors/);
  assert.match(admLicense.toString(), /Permission is hereby granted, free of charge/);
  assert.match(admLicense.toString(), /THE SOFTWARE IS PROVIDED "AS IS"/);
  const admZip = { version: admPackage.version, license: admPackage.license, licenseSha256: sha(admLicense) };
  check('adm-zip implementation, package declaration and complete MIT notice exist in the actual ASAR', admZip);

  const resources = join(dirname(executable), 'resources/search-source');
  const notice = await readFile(join(resources, 'NOTICE.md'), 'utf8');
  for (const required of ['https://github.com/daijro/camoufox', 'v152.0.4-beta.30', 'MPL-2.0', 'SearchEngineSelector.sys.mjs', 'SearchService.sys.mjs', 'camoufoxSearchPatch.ts', 'search.ts', 'candidateId', 'recipeHash']) assert.ok(notice.includes(required), `SEARCH_SOURCE_NOTICE_INCOMPLETE:${required}`);
  const patchSource = await readFile(join(resources, 'camoufoxSearchPatch.ts'));
  const providersSource = await readFile(join(resources, 'search.ts'));
  // The exact shipped sources are checked against this checkout before being compiled.
  assert.equal(sha(patchSource), await digest(join(desktop, 'src/main/search/camoufoxSearchPatch.ts')), 'SHIPPED_PATCH_SOURCE_DIFFERS_FROM_CHECKOUT');
  assert.equal(sha(providersSource), await digest(join(root, 'packages/types/src/search.ts')), 'SHIPPED_PROVIDER_SOURCE_DIFFERS_FROM_CHECKOUT');
  report.sourceMaterials = { noticeSha256: sha(notice), patchSourceSha256: sha(patchSource), providersSourceSha256: sha(providersSource) };
  check('readable patch, provider definitions and specific upstream/MPL provenance ship with the application', report.sourceMaterials);

  const runtime = join(desktop, '.search-package-check'); await mkdir(runtime, { recursive: true }); await writeFile(join(runtime, '.gitignore'), '*\n');
  data = await mkdtemp(join(runtime, 'run-'));
  const files = paths.filter(path => /^out\/main\/.+\.js$/.test(path)).map(path => {
    const text = packed(path).toString('utf8'), file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    return { path, file, declarations: declarations(file), sha256: sha(text) };
  });
  report.mainChunks = files.map(({ path, sha256 }) => ({ path, sha256 }));
  const extracted = extractRecipe(files);
  const bundleModule = join(data, 'actual-bundle-recipe.cjs'), referenceModule = join(data, 'shipped-source-recipe.cjs');
  await writeFile(bundleModule, extracted.code);
  await require('esbuild').build({ entryPoints: [join(resources, 'camoufoxSearchPatch.ts')], outfile: referenceModule,
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', alias: { '@multizen/types': join(resources, 'search.ts') }, logLevel: 'warning' });
  check('complete recipe and actual bundled ZIP implementation are extracted from packaged JavaScript', { chunk: extracted.chunk, declarations: extracted.declarations, extractedSha256: sha(extracted.code) });

  const bytes = await readFile(executable), sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
  const offset = bytes.indexOf(sentinel), start = offset + sentinel.length;
  assert.ok(offset >= 0 && bytes.indexOf(sentinel, start) < 0, 'ELECTRON_FUSE_SENTINEL_INVALID');
  assert.ok(bytes[start] === 1 && bytes[start + 1] >= 1 && bytes[start + 1] <= 64, 'ELECTRON_FUSE_WIRE_UNSUPPORTED');
  assert.equal(bytes[start + 2], 0x31, 'ELECTRON_RUN_AS_NODE_DISABLED');
  const candidateManifest = resolve(arg('--candidate-manifest') ?? join(root, 'docs/audit/evidence/search-engine-p2/camoufox/candidate-manifest.json'));
  const originalRoot = resolve(arg('--camoufox-root') ?? join(desktop, 'release/network-acceptance/engines/camoufox'));
  const probe = join(data, 'probe.cjs'), input = join(data, 'input.json');
  await writeFile(probe, probeSource);
  await writeFile(input, JSON.stringify({ asarFile, electronVersion: manifest.electronVersion, admZip, bundleModule, referenceModule, candidateManifest, originalRoot }));
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }; delete env.ELECTRON_RENDERER_URL; delete env.NODE_OPTIONS; delete env.NODE_PATH;
  const child = spawn(executable, [probe, input], { cwd: data, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; if (output.length > 1024 * 1024) child.kill(); });
  child.stderr.on('data', chunk => { errors += chunk; if (errors.length > 1024 * 1024) child.kill(); });
  const timer = setTimeout(() => child.kill(), 60000);
  const code = await new Promise((yes, no) => { child.once('exit', yes); child.once('error', no); }); clearTimeout(timer);
  await writeFile(join(data, 'probe.log'), output + errors);
  const marker = 'MULTIZEN_PACKAGED_SEARCH_RESULT=';
  const lines = output.split(/\r?\n/).filter(line => line.startsWith(marker));
  assert.equal(lines.length, 1, `PACKAGED_PROBE_RESULT_REQUIRED:${errors.slice(0, 300)}`);
  const result = JSON.parse(lines[0].slice(marker.length));
  report.runtime = result;
  assert.equal(code, 0, `PACKAGED_PROBE_FAILED:${result.error ?? ''}`); assert.equal(result.ok, true);
  check('packaged runtime actually loads its own adm-zip and performs a Unicode ZIP round trip', result.admZip);
  check('shipped source and actual bundle reconstruct the exact verified candidate recipe and resources', {
    candidateId: result.candidateId, recipeHash: result.recipeHash, manifestSha256: result.manifestSha256, generatedResourceHashes: result.generatedResourceHashes,
  });
  check('both modified source modules retain MPL headers and the original license page', { modifiedModules: result.modifiedModules, retainedLicenseEntry: result.retainedLicenseEntry, retainedLicenseSha256: result.retainedLicenseSha256 });
  assert.equal(await digest(asarFile), initialAsarHash); assert.equal(await digest(executable), initialExeHash);
  check('packaged application stayed unchanged during verification');
  report.result = 'PASS';
} catch (error) {
  report.failures.push(String(error?.stack ?? error)); process.exitCode = 1;
  console.error(String(error?.message ?? error));
} finally {
  report.finishedAt = new Date().toISOString(); if (data) report.runtimeDirectory = portable(data);
  const path = resolve(arg('--output') ?? join(root, 'scripts/search-engine-p0/packaged-search-report.json'));
  await mkdir(dirname(path), { recursive: true });
  const clean = value => value.split(root).join('<project>').split(process.env.USERPROFILE ?? '__missing__').join('<user>');
  await writeFile(path, clean(JSON.stringify(report, null, 2)) + '\n');
  console.log(JSON.stringify({ report: portable(path), result: report.result, checks: report.checks.length, failures: report.failures.length }));
}
