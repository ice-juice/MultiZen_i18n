import { changeControl, selectionValue } from "./fixtures/select-control";
// @vitest-environment jsdom
import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {I18nextProvider} from "react-i18next";
import {createInstance} from "i18next";
import {parseVlessUri} from "@multizen/types";
import {resources} from "../src/shared/i18n/resources";
import {XraySelector} from "../src/renderer/src/components/network/XraySelector";
import {XrayPanel} from "../src/renderer/src/components/network/XrayPanel";
import {VlessEditor} from "../src/renderer/src/components/network/VlessEditor";
afterEach(cleanup);
const node={id:"n",revision:3,type:"vless",name:"Fixture",host:"node.invalid",port:443,hasAuth:true,vless:{version:1,transport:"tcp",security:"tls",serverName:"node.invalid",fingerprint:"chrome",flow:"",alpn:[]}};
async function fixture(){
 const i18n=createInstance();await i18n.init({lng:"zh-CN",resources});
 const xray={capabilities:vi.fn().mockResolvedValue({platformKey:"win32-x64",availability:"supported"}),preflight:vi.fn().mockResolvedValue({version:"26.11.9",platform:"win32-x64",integrity:true,loopback:true,storage:true}),testNode:vi.fn(),nodes:vi.fn().mockResolvedValue([node]),list:vi.fn().mockResolvedValue([{id:"ready",name:"Shared",nodeName:"Fixture",proxyId:"n",status:"ready",enabled:true,consumers:[{id:"p",name:"Environment",kind:"environment"}],references:[]},{id:"stopped",name:"Disabled",nodeName:"Fixture",proxyId:"n",status:"stopped",enabled:false,consumers:[],references:[]}]),action:vi.fn(),create:vi.fn(),saveNode:vi.fn().mockRejectedValue({errorCode:"PROXY_REVISION_CONFLICT"}),onChanged:()=>()=>{}};
 Object.defineProperty(window,"multizen",{configurable:true,value:{xray,network:{onChanged:()=>()=>{}}}});
 return {xray,mount:(element:React.ReactNode)=>render(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)};
}
it("selecting an enabled shared instance only changes its reference; stopped entries are disabled",async()=>{
 const {xray,mount}=await fixture();const changed=vi.fn();mount(<XraySelector value="" onChange={changed}/>);
 await waitFor(()=>expect((screen.getByRole("combobox") as HTMLButtonElement).disabled).toBe(false));fireEvent.click(screen.getByRole("combobox"));await screen.findByRole("option",{name:/Shared/});expect(screen.getByRole("option",{name:/Disabled/}).getAttribute("aria-disabled")).toBe("true");fireEvent.keyDown(screen.getByRole("combobox"),{key:"Escape"});
 await changeControl(screen.getByRole("combobox"),{target:{value:"ready"}});expect(changed).toHaveBeenCalledWith("ready");expect(xray.action).not.toHaveBeenCalled();expect(xray.create).not.toHaveBeenCalled();
});
it("active consumers prevent stop/restart while zero consumers retain a visible enabled instance",async()=>{
 const {mount}=await fixture();mount(<XrayPanel/>);await screen.findByRole("article",{name:"Shared"});
 expect((screen.getAllByRole("button",{name:"停止",exact:true})[0] as HTMLButtonElement).disabled).toBe(true);
 expect((screen.getAllByRole("button",{name:"重启",exact:true})[0] as HTMLButtonElement).disabled).toBe(true);
 expect(screen.getByText("本地入口就绪")).toBeTruthy();expect(screen.getByText("Environment · 环境")).toBeTruthy();
});
it("never backfills UUID and keeps the edit draft after a revision conflict",async()=>{
 const {xray,mount}=await fixture();const saved=vi.fn();mount(<VlessEditor node={node as any} onClose={()=>{}} onSaved={saved}/>);
 expect((screen.getByLabelText("UUID 凭据") as HTMLInputElement).value).toBe("");
 await changeControl(screen.getByLabelText("代理名称"),{target:{value:"Edited"}});fireEvent.click(screen.getByRole("button",{name:"保存代理"}));
 await screen.findByRole("alert");expect(xray.saveNode).toHaveBeenCalledWith(expect.objectContaining({name:"Edited",uuid:""}),"n",3);expect(saved).not.toHaveBeenCalled();expect((screen.getByLabelText("代理名称") as HTMLInputElement).value).toBe("Edited");
});

it("shows platform support separately from self-check and uses the returned platform in success text",async()=>{
 const {xray,mount}=await fixture();
 xray.capabilities.mockResolvedValue({platformKey:"darwin-arm64",availability:"supported"});
 xray.preflight.mockResolvedValue({version:"26.11.9",platform:"darwin-arm64",integrity:true,loopback:true,storage:true});
 mount(<XrayPanel/>);
 await screen.findByRole("button",{name:resources["zh-CN"].common.helpFor.replace("{{label}}", "平台支持情况")});
 expect(screen.getByText("尚未自检")).toBeTruthy();expect(xray.preflight).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole("button",{name:"环境自检"}));
 await screen.findByText("Xray 26.11.9，macOS（Apple 芯片）：完整性、系统加密和回环检查通过。");
 expect(screen.getByText("自检通过")).toBeTruthy();
});
it.each(["unsupported","disabled"])("keeps nodes and instances visible while %s blocks execution",async availability=>{
 const {xray,mount}=await fixture();
 xray.capabilities.mockResolvedValue({platformKey:"linux-arm64",availability,reasonCode:availability==="disabled"?"XRAY_PLATFORM_DISABLED":"XRAY_PLATFORM_UNSUPPORTED"});
 mount(<XrayPanel/>);await screen.findByRole("article",{name:"Disabled"});
 await screen.findByText("运行平台：Linux ARM64");
 expect((screen.getByRole("button",{name:"环境自检"}) as HTMLButtonElement).disabled).toBe(true);
 expect(screen.getAllByRole("button",{name:"启用",exact:true}).every(b=>(b as HTMLButtonElement).disabled)).toBe(true);
 expect(screen.getAllByRole("button",{name:"重启",exact:true}).every(b=>(b as HTMLButtonElement).disabled)).toBe(true);
 expect(screen.getByRole("article",{name:"Shared"})).toBeTruthy();expect(xray.action).not.toHaveBeenCalled();
 expect((screen.getByRole("button",{name:"新建 Xray 实例"}) as HTMLButtonElement).disabled).toBe(false);
});
it("retains a saved instance selection when its platform is unavailable",async()=>{
 const {xray,mount}=await fixture(),changed=vi.fn();
 xray.capabilities.mockResolvedValue({platformKey:"freebsd-x64",availability:"unsupported",reasonCode:"XRAY_PLATFORM_UNSUPPORTED"});
 mount(<XraySelector value="ready" onChange={changed}/>);await waitFor(()=>expect(screen.getByRole("combobox").textContent).toContain("Shared"));
 const select=screen.getByRole("combobox") as HTMLSelectElement;
 expect(select.disabled).toBe(true);expect(selectionValue(select)).toBe("ready");expect(changed).not.toHaveBeenCalled();
});
it("blocks draft execution on an unavailable platform without discarding editing",async()=>{
 const {xray,mount}=await fixture();
 xray.capabilities.mockResolvedValue({platformKey:"linux-arm64",availability:"disabled",reasonCode:"XRAY_PLATFORM_DISABLED"});
 mount(<VlessEditor node={node as any} onClose={()=>{}} onSaved={()=>{}}/>);
 await screen.findByText("运行平台：Linux ARM64");
 expect((screen.getByRole("button",{name:"测试当前填写的线路"}) as HTMLButtonElement).disabled).toBe(true);
 await changeControl(screen.getByLabelText("代理名称"),{target:{value:"Preserved edit"}});
 expect((screen.getByLabelText("代理名称") as HTMLInputElement).value).toBe("Preserved edit");
 expect((screen.getByRole("button",{name:"保存代理"}) as HTMLButtonElement).disabled).toBe(false);expect(xray.testNode).not.toHaveBeenCalled();
});
it("fails closed on capability lookup failure and supports retry",async()=>{
 const {xray,mount}=await fixture();
 xray.capabilities.mockRejectedValueOnce({errorCode:"UNKNOWN"});
 mount(<XrayPanel/>);
 await screen.findByRole("button",{name:"重新读取平台状态"});
 expect((screen.getByRole("button",{name:"环境自检"}) as HTMLButtonElement).disabled).toBe(true);
 fireEvent.click(screen.getByRole("button",{name:"重新读取平台状态"}));
 await waitFor(()=>expect((screen.getByRole("button",{name:"环境自检"}) as HTMLButtonElement).disabled).toBe(false));
 expect(xray.preflight).not.toHaveBeenCalled();
});

it("imports REALITY links and preserves spiderX when editing and saving the draft",async()=>{
 const {xray,mount}=await fixture();
 const parse=vi.fn(async(uri:string)=>parseVlessUri(uri));
 Object.assign(xray,{parse});
 const saved=vi.fn();xray.saveNode.mockResolvedValueOnce(node);
 mount(<VlessEditor onClose={()=>{}} onSaved={saved}/>);
 const uri="vless://a6e30136-b46b-486f-b650-59f3c3bb9b0e@server.test:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=cover.test&fp=chrome&pbk=-ewOJnceCPsICSnzsiSUfe0_JR0vSlMTbc6MglxZxBc&sid=0c797f&spx=%2Ffixture&type=tcp&headerType=none#Reality";
 const input=screen.getByLabelText("VLESS 链接（可选）") as HTMLInputElement;
 fireEvent.change(input,{target:{value:uri}});
 fireEvent.click(screen.getByRole("button",{name:"解析链接"}));
 await waitFor(()=>expect((screen.getByLabelText("代理名称") as HTMLInputElement).value).toBe("Reality"));
 expect(input.value).toBe("");expect(screen.queryByRole("alert")).toBeNull();
 fireEvent.change(screen.getByLabelText("代理名称"),{target:{value:"Renamed"}});
 fireEvent.click(screen.getByRole("button",{name:"保存代理"}));
 await waitFor(()=>expect(saved).toHaveBeenCalledOnce());
 expect(xray.saveNode).toHaveBeenCalledWith(expect.objectContaining({name:"Renamed",vless:expect.objectContaining({spiderX:"/fixture",flow:"xtls-rprx-vision"})}),undefined,undefined);
});
