'use strict';
// 管理面板单页（内嵌，无外部资源）
function panelHtml(serverName) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${serverName} 管理面板</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#111;color:#eee}main{max-width:880px;margin:0 auto;padding:20px}
.card{background:#1c1c1e;border-radius:12px;padding:16px;margin:14px 0}input,button,select{font-size:15px;padding:8px 10px;border-radius:8px;border:1px solid #444;background:#222;color:#eee}
button{background:#0a84ff;border:0;cursor:pointer}button.ghost{background:#333}table{width:100%;border-collapse:collapse}td,th{padding:7px;border-bottom:1px solid #333;text-align:left}
small{color:#999}.err{color:#ff6961}.ok{color:#32d74b}</style></head><body><main>
<h2>${serverName} · 短剧假 Emby</h2>
<div class="card" id="login"><h3>面板登录</h3>
<input id="pw" type="password" placeholder="面板密码"> <button onclick="login()">登录</button>
<p class="err" id="loginErr"></p></div>
<div id="app" style="display:none">
<div class="card"><h3>状态</h3><div id="status"></div>
<button onclick="checkBundle()">检查模块包更新</button> <span id="bundleMsg"></span></div>
<div class="card"><h3>Emby 账号</h3><div id="users"></div>
<input id="nu" placeholder="用户名"> <input id="np" type="password" placeholder="密码">
<button onclick="addUser()">创建账号</button></div>
<div class="card"><h3>媒体库（勾选启用 / 改名 / 排序）</h3><div id="libs"></div>
<button onclick="saveLibs()">保存库设置</button></div>
<div class="card"><h3>模块包配置</h3>
<p><small>加密包与 md5 托管地址、解密服务地址。留空则不自动更新（可用本地模块目录）。</small></p>
<label>bundle.md5 地址<br><input id="cfgMd5" size="60"></label><br><br>
<label>bundle.enc 地址<br><input id="cfgEnc" size="60"></label><br><br>
<label>解密服务地址<br><input id="cfgDecrypt" size="60"></label><br><br>
<button onclick="saveCfg()">保存配置</button></div>
</div></main>
<script>
const $=id=>document.getElementById(id);
async function api(path,opts={}){const r=await fetch(path,{headers:{'content-type':'application/json'},...opts});
 const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||r.status);return d}
async function login(){try{await api('/panel/api/login',{method:'POST',body:JSON.stringify({password:$('pw').value})});
 $('login').style.display='none';$('app').style.display='block';refresh()}catch(e){$('loginErr').textContent=e.message}}
async function refresh(){const s=await api('/panel/api/status');
 $('status').innerHTML='模块：'+(s.modules.map(m=>m.title+' '+m.version).join('、')||'无')+
 '<br>模块包版本：'+(s.bundle.version||'未更新')+' md5：'+(s.bundle.md5||'-')+
 (s.bundle.lastError?'<br><span class="err">上次更新失败：'+s.bundle.lastError+'</span>':'');
 $('cfgMd5').value=s.config.bundleMd5Url||'';$('cfgEnc').value=s.config.bundleEncUrl||'';
 $('cfgDecrypt').value=s.config.decryptUrl||'';
 $('users').innerHTML='<table>'+s.users.map(u=>'<tr><td>'+u.username+'</td><td><button class="ghost" onclick="delUser(\\''+u.id+'\\')">删除</button></td></tr>').join('')+'</table>';
 window._libs=s.libraries;
 $('libs').innerHTML='<table><tr><th>启用</th><th>库名</th><th>平台</th><th>入口</th><th>排序</th></tr>'+
 s.libraries.map((l,i)=>'<tr><td><input type="checkbox" id="lib-en-'+i+'" '+(l.enabled?'checked':'')+'></td>'+
 '<td><input id="lib-name-'+i+'" value="'+l.name.replace(/"/g,'&quot;')+'"></td><td>'+l.platform+'</td><td>'+l.entryTitle+'</td>'+
 '<td><input id="lib-sort-'+i+'" type="number" value="'+l.sort+'" style="width:64px"></td></tr>').join('')+'</table>'}
async function addUser(){await api('/panel/api/users',{method:'POST',body:JSON.stringify({username:$('nu').value,password:$('np').value})});refresh()}
async function delUser(id){if(confirm('删除该账号？')){await api('/panel/api/users/'+id,{method:'DELETE'});refresh()}}
async function saveLibs(){const libs=window._libs.map((l,i)=>({key:l.key,enabled:$('lib-en-'+i).checked,
 name:$('lib-name-'+i).value,sort:Number($('lib-sort-'+i).value)}));
 await api('/panel/api/libraries',{method:'POST',body:JSON.stringify({libraries:libs})});refresh()}
async function saveCfg(){await api('/panel/api/config',{method:'POST',body:JSON.stringify({
 bundleMd5Url:$('cfgMd5').value.trim(),bundleEncUrl:$('cfgEnc').value.trim(),decryptUrl:$('cfgDecrypt').value.trim()})});refresh()}
async function checkBundle(){$('bundleMsg').textContent='检查中…';
 const r=await api('/panel/api/bundle/check',{method:'POST',body:'{}'});
 $('bundleMsg').textContent=r.error?('失败：'+r.error):(r.upToDate?'已是最新':'已更新到 '+r.version);refresh()}
</script></body></html>`;
}
module.exports = { panelHtml };
