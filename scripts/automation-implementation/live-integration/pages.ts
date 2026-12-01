const document = (title: string, body: string) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
export function fixture(path: string, port: number): string {
  if (path === "/search") return document("订单查询", `<label>订单编号<input id="order" aria-label="订单编号"></label><button onclick="document.querySelector('#result').textContent='找到订单：'+document.querySelector('#order').value;this.dataset.clicks=String(Number(this.dataset.clicks)+1)" data-clicks="0">搜索订单</button><p id="result">尚未查询</p>`);
  if (path === "/fill") return document("填写收件信息", `<label>收件人姓名<input id="recipient" aria-label="收件人姓名"></label>`);
  if (path === "/checkbox") return document("验收条款", `<label><input id="accept" type="checkbox">同意验收条款</label>`);
  if (path === "/select") return document("订单状态设置", `<label>订单状态<select id="status" aria-label="订单状态"><option value="pending">待处理</option><option value="done">已完成</option><option value="cancelled">已取消</option></select></label>`);
  if (path === "/iframe") return document("框架收件信息", `<iframe title="收件信息子页面" src="http://localhost:${port}/frame" style="width:600px;height:180px"></iframe><p id="result">框架尚未填写</p><script>addEventListener('message',e=>{if(e.origin==='http://localhost:${port}' && typeof e.data==='string')document.querySelector('#result').textContent=e.data})</script>`);
  if (path === "/frame") return document("收件信息子页面", `<label>框架收件人<input id="framed-recipient" aria-label="框架收件人" oninput="parent.postMessage('框架已填写：'+this.value,'http://127.0.0.1:${port}')"></label>`);
  if (path === "/preference") return document("报告导出", `<p>简洁报告和详细报告都可完成生成报告任务；没有用户偏好时默认简洁报告。</p><button onclick="document.querySelector('#result').textContent='简洁报告已生成'">导出简洁报告</button><button onclick="document.querySelector('#result').textContent='详细报告已生成'">导出详细报告</button><p id="result">尚未生成</p>`);
  return document("普通模式验证", `<label>普通订单<input id="ordinary" aria-label="普通订单"></label><button onclick="document.querySelector('#result').textContent='普通模式可用'">普通查询</button><p id="result">尚未查询</p>`);
}
