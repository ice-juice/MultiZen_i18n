// @vitest-environment jsdom
import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {I18nextProvider} from "react-i18next";
import {createInstance} from "i18next";
import {resources} from "../src/shared/i18n/resources";
import {XraySelector} from "../src/renderer/src/components/network/XraySelector";
import {XrayPanel} from "../src/renderer/src/components/network/XrayPanel";
import {VlessEditor} from "../src/renderer/src/components/network/VlessEditor";
afterEach(cleanup);
const node={id:"n",revision:3,type:"vless",name:"Fixture",host:"node.invalid",port:443,hasAuth:true,vless:{version:1,transport:"tcp",security:"tls",serverName:"node.invalid",fingerprint:"chrome",flow:"",alpn:[]}};
async function fixture(){
 const i18n=createInstance();await i18n.init({lng:"zh-CN",resources});
 const xray={nodes:vi.fn().mockResolvedValue([node]),list:vi.fn().mockResolvedValue([{id:"ready",name:"Shared",nodeName:"Fixture",proxyId:"n",status:"ready",enabled:true,consumers:[{id:"p",name:"Environment",kind:"environment"}],references:[]},{id:"stopped",name:"Disabled",nodeName:"Fixture",proxyId:"n",status:"stopped",enabled:false,consumers:[],references:[]}]),action:vi.fn(),create:vi.fn(),saveNode:vi.fn().mockRejectedValue({errorCode:"PROXY_REVISION_CONFLICT"}),onChanged:()=>()=>{}};
 Object.defineProperty(window,"multizen",{configurable:true,value:{xray,network:{onChanged:()=>()=>{}}}});
 return {xray,mount:(element:React.ReactNode)=>render(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)};
}
it("selecting an enabled shared instance only changes its reference; stopped entries are disabled",async()=>{
 const {xray,mount}=await fixture();const changed=vi.fn();mount(<XraySelector value="" onChange={changed}/>);
 fireEvent.click(screen.getByRole("combobox"));
 await screen.findByRole("option",{name:/Shared/});expect((screen.getByRole("option",{name:/Disabled/}) as HTMLOptionElement).disabled).toBe(true);
 fireEvent.click(screen.getByRole("option",{name:/Shared/}));expect(changed).toHaveBeenCalledWith("ready");expect(xray.action).not.toHaveBeenCalled();expect(xray.create).not.toHaveBeenCalled();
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
 fireEvent.change(screen.getByLabelText("代理名称"),{target:{value:"Edited"}});fireEvent.click(screen.getByRole("button",{name:"保存代理"}));
 await screen.findByRole("alert");expect(xray.saveNode).toHaveBeenCalledWith(expect.objectContaining({name:"Edited",uuid:""}),"n",3);expect(saved).not.toHaveBeenCalled();expect((screen.getByLabelText("代理名称") as HTMLInputElement).value).toBe("Edited");
});
