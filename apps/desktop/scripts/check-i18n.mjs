import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const root = path.join(desktop, "src/shared/i18n/locales");
const locales = ["en", "zh-CN", "zh-TW"];
const namespaces = (await readdir(path.join(root, "en"))).filter(n => n.endsWith(".json"));
const messages = {};
const errors = [];
function flatten(value, prefix = "", result = {}) {
  for (const [key, item] of Object.entries(value)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof item === "string") result[full] = item;
    else if (item && typeof item === "object" && !Array.isArray(item)) flatten(item, full, result);
    else errors.push(`non-string message ${full}`);
  }
  return result;
}
const baseKey = key => key.replace(/_(zero|one|two|few|many|other)$/, "");
const vars = text => [...text.matchAll(/{{\s*([^},\s]+)(?:[^}]*)}}/g)].map(x => x[1]).sort().join(",");
for (const locale of locales) {
  messages[locale] = {};
  const files = (await readdir(path.join(root, locale))).filter(n => n.endsWith(".json")).sort();
  if (JSON.stringify(files) !== JSON.stringify([...namespaces].sort())) errors.push(`${locale}: namespace mismatch`);
  for (const file of namespaces) messages[locale][file.slice(0,-5)] = flatten(JSON.parse(await readFile(path.join(root,locale,file),"utf8")));
}
for (const ns of Object.keys(messages.en)) {
  const english = messages.en[ns];
  for (const locale of locales) {
    const translated = messages[locale][ns];
    const keys = new Set(Object.keys(translated).map(baseKey));
    const expected = new Set(Object.keys(english).map(baseKey));
    for (const key of expected) if (!keys.has(key)) errors.push(`${locale}/${ns}: missing ${key}`);
    for (const key of keys) if (!expected.has(key)) errors.push(`${locale}/${ns}: extra ${key}`);
    for (const [key,value] of Object.entries(translated)) {
      const englishKey = Object.keys(english).find(k => baseKey(k) === baseKey(key));
      if (englishKey && vars(value) !== vars(english[englishKey])) errors.push(`${locale}/${ns}/${key}: interpolation mismatch`);
      if (!value.trim()) errors.push(`${locale}/${ns}/${key}: empty message`);
    }
    const plurals = new Set(Object.keys(translated).filter(k => k !== baseKey(k)).map(baseKey));
    for (const key of plurals) {
      for (const category of new Intl.PluralRules(locale).resolvedOptions().pluralCategories) {
        if (!Object.hasOwn(translated, `${key}_${category}`)) errors.push(`${locale}/${ns}: missing plural ${key}_${category}`);
      }
    }
  }
}

async function walk(dir) {
  const result = [];
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const full = path.join(dir,entry.name);
    if (entry.isDirectory()) result.push(...await walk(full));
    else if (/\.(ts|tsx)$/.test(full)) result.push(full);
  }
  return result;
}
let calls = 0;
for (const file of await walk(path.join(desktop,"src/renderer/src"))) {
  const source = await readFile(file,"utf8");
  const ast = ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,file.endsWith(".tsx")?ts.ScriptKind.TSX:ts.ScriptKind.TS);
  const fileNs = [...source.matchAll(/useTranslation\(\s*["']([^"']+)["']/g)].map(m=>m[1]);
  function visit(node) {
    if (ts.isCallExpression(node) && ((ts.isIdentifier(node.expression) && ["t","tr"].includes(node.expression.text)) || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "t"))) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) {
        calls++;
        let ns = fileNs.length ? fileNs : ["common"];
        const opts=node.arguments[1];
        let returnObjects = false;
        if (opts && ts.isObjectLiteralExpression(opts)) for (const prop of opts.properties) {
          if (ts.isPropertyAssignment(prop) && prop.name.getText(ast)==="ns" && ts.isStringLiteralLike(prop.initializer)) ns=[prop.initializer.text];
          if (ts.isPropertyAssignment(prop) && prop.name.getText(ast)==="returnObjects" && prop.initializer.kind===ts.SyntaxKind.TrueKeyword) returnObjects=true;
        }
        let key=arg.text;
        if(key.includes(":")){const pos=key.indexOf(":");ns=[key.slice(0,pos)];key=key.slice(pos+1);}
        if (!ns.some(n=>Object.keys(messages.en[n]||{}).some(k=>baseKey(k)===key || (returnObjects && k.startsWith(key+"."))))) {
          const line=ast.getLineAndCharacterOfPosition(node.getStart()).line+1;
          errors.push(`${path.relative(desktop,file)}:${line}: unresolved ${ns.join("|")}:${key}`);
        }
      }
    }
    ts.forEachChild(node,visit);
  }
  visit(ast);
}
const keys=Object.values(messages.en).reduce((sum,ns)=>sum+Object.keys(ns).length,0);
if(errors.length){console.error(errors.join("\n"));process.exitCode=1;}
else console.log(`i18n OK: ${locales.length} languages, ${namespaces.length} namespaces, ${keys} English leaf keys, ${calls} static translation calls; key, interpolation and plural checks passed.`);
