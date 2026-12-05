import {expect,it} from "vitest";
import {parseVlessUri,normalizeVless,normalizeProfileNetwork,networkInstanceId} from "@multizen/types";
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
