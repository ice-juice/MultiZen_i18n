import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateIdentities, validateAudit, sealedPolicy, stable, validateFinal,validateAccessTemplate,validateTransitionAudit } from './keychain-fixture-contract.mjs';
const [kind, configPath, inputPath] = process.argv.slice(2);
assert.ok(['identities','access-template','partition-transition','seal','audit','final'].includes(kind));
const read = async path => {const bytes=await readFile(path);assert.ok(bytes.length<8*1024*1024);return JSON.parse(bytes);};
const config=await read(configPath), input=await read(inputPath);assert.equal(resolve(configPath),join(config.runDirectory,'config.json'));
if(kind==='identities')validateIdentities(input);
if(kind==='access-template')validateAccessTemplate(input,await read(join(config.runDirectory,'identities.json')));
if(kind==='partition-transition')validateTransitionAudit(input,await read(join(config.runDirectory,'identities.json')),config);
if(kind==='audit'||kind==='seal') {
  validateAudit(input,await read(join(config.runDirectory,'identities.json')),await read(join(config.runDirectory,'original.json')),config.keychainPath,config.label);
  const actual=sealedPolicy(input), sealedPath=join(config.runDirectory,'sealed.json');
  if(kind==='seal')await writeFile(sealedPath,JSON.stringify(actual)+'\n',{flag:'wx',mode:0o600});
  else assert.equal(stable(actual),stable(await read(sealedPath)),'SEALED_KEYCHAIN_POLICY_CHANGED');
}
if(kind==='final')validateFinal(input);
console.log(JSON.stringify({status:'PASS_FIXTURE_CONTRACT',kind}));
