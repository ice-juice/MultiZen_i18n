import {expect,it} from "vitest";
import {parseVlessUri,normalizeVless,normalizeProfileNetwork,networkInstanceId} from "@multizen/types";
import {xrayConfig} from "../src/main/xray/config";
const id="a6e30136-b46b-486f-b650-59f3c3bb9b0e";
it("imports only explicit supported TLS/REALITY/WS combinations and preserves server, SNI and Host independently",()=>{
 const n=parseVlessUri(`vless://${id}@server.test:443?security=tls&type=ws&sni=tls.test&host=web.test&path=%2Fvless#Demo`);
 expect(n).toMatchObject({name:"Demo",host:"server.test",uuid:id,vless:{serverName:"tls.test",wsHost:"web.test",wsPath:"/vless",alpn:["http/1.1"]}});
 expect(normalizeVless({...n,uuid:""},id).uuid).toBe(id);
});
it.each(['allowInsecure=1','type=grpc','type=ws&security=reality','type=ws&flow=xtls-rprx-vision','type=ws&alpn=h2','security=tls&security=reality','unknown=x','path=%0D%0A','type=ws&path=%2F%3Fed%3D100'])('rejects unsupported or ambiguous URI %s',query=>{
 expect(()=>parseVlessUri(`vless://${id}@server.test:443?security=tls&${query}`)).toThrow();
});
it("rejects unknown route keys and keeps stable instance references",()=>{
 const n=normalizeProfileNetwork({version:1,mode:"chain",upstream:{source:"xray",instanceId:"shared"},exitProxyId:"exit"});expect(networkInstanceId(n)).toBe("shared");
 expect(()=>normalizeProfileNetwork({...n,port:10808})).toThrow();
 expect(()=>parseVlessUri(`vless://${id}@server.test:443?security=reality&pbk=invalid`)).toThrow();
});
const pbk="-ewOJnceCPsICSnzsiSUfe0_JR0vSlMTbc6MglxZxBc";
it("imports v2rayN REALITY exports that add spx and headerType=none",()=>{
 const n=parseVlessUri(`vless://${id}@server.test:35710?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=${pbk}&sid=a7945eb0f95b7fcd&spx=%2F3bd004a920c5319&type=tcp&headerType=none#V2`);
 expect(n).toMatchObject({name:"V2",host:"server.test",port:35710,vless:{transport:"tcp",security:"reality",flow:"xtls-rprx-vision",publicKey:pbk,shortId:"a7945eb0f95b7fcd"}});
 expect(n.vless).not.toHaveProperty("spx");
 expect(n.vless).not.toHaveProperty("headerType");
});
it.each([
 `vless://${id}@server.test:443?security=tls&type=ws&headerType=none`,
 `vless://${id}@server.test:443?security=tls&type=tcp&headerType=xtls`,
 `vless://${id}@server.test:443?security=tls&type=tcp&spx=%2Fpath`,
 `vless://${id}@server.test:443?security=reality&type=tcp&pbk=${pbk}&spx=path`,
])("rejects incompatible v2rayN fields %s",uri=>{expect(()=>parseVlessUri(uri)).toThrow();});
const realityUri=`vless://${id}@server.test:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=cover.test&fp=chrome&pbk=${pbk}&sid=0c797f`;
it.each(["tcp","raw"])("imports %s REALITY exports and preserves spiderX through normalization and Xray config",transport=>{
 const n=parseVlessUri(`${realityUri}&spx=%2Ffixture&type=${transport}&headerType=none#Reality%20US%20%E5%8F%8CISP%7C%F0%9F%93%8A2.85TB`);
 expect(n).toMatchObject({name:"Reality US 双ISP|📊2.85TB",host:"server.test",port:443,uuid:id,vless:{transport:"tcp",security:"reality",serverName:"cover.test",fingerprint:"chrome",flow:"xtls-rprx-vision",publicKey:pbk,shortId:"0c797f",spiderX:"/fixture"}});
 const restored=normalizeVless(JSON.parse(JSON.stringify(n)));
 expect(restored).toEqual(n);
 expect(xrayConfig({...restored,id:"fixture",revision:1,createdAt:"",updatedAt:""},1080)).toMatchObject({outbounds:[{streamSettings:{network:"raw",security:"reality",realitySettings:{password:pbk,shortId:"0c797f",spiderX:"/fixture"}}}]});
});
it("preserves REALITY spider query parameters and leaves omitted spiderX at the engine default",()=>{
 expect(parseVlessUri(`${realityUri}&spx=${encodeURIComponent("/fixture?x=1&y=2")}`).vless.spiderX).toBe("/fixture?x=1&y=2");
 const n=parseVlessUri(realityUri);
 expect(n.vless).not.toHaveProperty("spiderX");
 const config=xrayConfig({...n,id:"fixture",revision:1,createdAt:"",updatedAt:""},1080) as any;
 expect(config.outbounds[0].streamSettings.realitySettings).not.toHaveProperty("spiderX");
});
it("accepts headerType=none for TCP/TLS",()=>{
 expect(parseVlessUri(`vless://${id}@server.test:443?security=tls&type=tcp&headerType=none`).vless).toMatchObject({transport:"tcp",security:"tls"});
});
it.each([
 "headerType=http","headerType=","headerType=none&headerType=none",
 "spx=%2Fone&spx=%2Ftwo","spx=path","spx=%2F%2Fevil.test","spx=%2F%23fragment",
 "spx=%2F%0D%0A","spx=%2F%250D%250A","spx=%2Fspace%20here",`spx=${"/"+"x".repeat(2048)}`,
])("rejects unsupported or invalid REALITY parameters %s",query=>{
 expect(()=>parseVlessUri(`${realityUri}&${query}`)).toThrow();
});
it.each(["security=tls&type=ws&headerType=none","security=tls&spx=%2Ffixture"])("rejects incompatible compatibility parameters %s",query=>{
 expect(()=>parseVlessUri(`vless://${id}@server.test:443?${query}`)).toThrow();
});
it("validates spiderX for saved nodes as well as imported links",()=>{
 const n=parseVlessUri(realityUri);
 expect(()=>normalizeVless({...n,vless:{...n.vless,spiderX:"//evil.test"}})).toThrow();
 const tls=parseVlessUri(`vless://${id}@server.test:443?security=tls`);
 expect(()=>normalizeVless({...tls,vless:{...tls.vless,spiderX:"/fixture"}})).toThrow();
});
