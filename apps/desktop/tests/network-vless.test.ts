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
