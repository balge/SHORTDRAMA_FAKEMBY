'use strict';
// 管理面板单页（内嵌，无外部资源）：深色影院风，响应式适配手机浏览器。
function panelHtml(serverName, authed = false) {
  const name = String(serverName || '短剧').replace(/[<>&"]/g, '');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name} · 管理面板</title>
<style>
*{box-sizing:border-box}
:root{--bg:#0a0d13;--bg2:#10141d;--card:rgba(255,255,255,.045);--line:rgba(255,255,255,.09);
--text:#eef1f6;--muted:#98a2b3;--accent:#f5b942;--accent2:#ff7a59;--ok:#3ddc84;--err:#ff6b6b;--radius:16px}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;
background:radial-gradient(1100px 520px at 85% -10%,rgba(245,185,66,.16),transparent 60%),
radial-gradient(900px 500px at -10% 0%,rgba(255,122,89,.12),transparent 55%),var(--bg);color:var(--text);min-height:100vh}
main{max-width:1080px;margin:0 auto;padding:28px 18px 90px}
header.hero{display:flex;flex-wrap:wrap;align-items:flex-end;gap:14px;justify-content:space-between;margin-bottom:20px}
.hero h1{margin:0;font-size:30px;letter-spacing:.5px}
.hero h1 .dot{color:var(--accent)}
.hero p{margin:6px 0 0;color:var(--muted);font-size:14px}
.badge{display:inline-block;padding:5px 12px;border:1px solid var(--line);border-radius:999px;
background:var(--card);color:var(--muted);font-size:13px}
.badge b{color:var(--text)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:16px}
.stat .num{font-size:28px;font-weight:700;line-height:1.1}
.stat .lbl{color:var(--muted);font-size:13px;margin-top:4px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:20px;margin:14px 0;
backdrop-filter:blur(6px)}
.card h2{margin:0 0 4px;font-size:18px}
.card .sub{color:var(--muted);font-size:13px;margin:0 0 14px}
input,button,select,textarea{font:inherit;font-size:15px;color:var(--text)}
input,textarea{background:rgba(0,0,0,.35);border:1px solid var(--line);border-radius:10px;padding:9px 12px;outline:none}
input:focus,textarea:focus{border-color:var(--accent)}
textarea{width:100%;min-height:110px;resize:vertical;font-family:ui-monospace,Menlo,monospace;font-size:13px}
button{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#1a1206;border:0;border-radius:10px;
padding:9px 16px;font-weight:600;cursor:pointer}
button:active{transform:translateY(1px)}
button.ghost{background:rgba(255,255,255,.07);color:var(--text);border:1px solid var(--line);font-weight:500}
button.small{padding:6px 11px;font-size:13px;border-radius:8px}
button.danger{background:rgba(255,107,107,.14);color:var(--err);border:1px solid rgba(255,107,107,.35)}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.err{color:var(--err)} .ok{color:var(--ok)} .muted{color:var(--muted)} small{color:var(--muted)}
.libs{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
.lib{background:rgba(0,0,0,.28);border:1px solid var(--line);border-radius:14px;overflow:hidden;
display:flex;flex-direction:column;transition:border-color .15s,opacity .15s}
.lib.off{opacity:.55}
.lib .cover{position:relative;aspect-ratio:16/9;background:linear-gradient(135deg,#232a38,#141922)}
.lib .cover img{width:100%;height:100%;object-fit:cover;display:block}
.lib .cover .ph{position:absolute;inset:0;display:none;align-items:center;justify-content:center;
color:var(--muted);font-size:14px;letter-spacing:2px}
.lib .body{padding:12px 14px 14px;display:flex;flex-direction:column;gap:9px}
.lib .meta{display:flex;justify-content:space-between;gap:8px;color:var(--muted);font-size:12.5px}
.lib .name{width:100%;font-weight:600}
.lib .ctl{display:flex;align-items:center;gap:10px}
.lib .ctl label{color:var(--muted);font-size:13px;display:flex;align-items:center;gap:6px}
.lib .sort{width:70px}
.switch{position:relative;width:44px;height:25px;flex:none}
.switch input{opacity:0;width:0;height:0;position:absolute}
.switch span{position:absolute;inset:0;border-radius:999px;background:rgba(255,255,255,.14);cursor:pointer;transition:.15s}
.switch span:before{content:"";position:absolute;width:19px;height:19px;border-radius:50%;left:3px;top:3px;
background:#cfd6e1;transition:.15s}
.switch input:checked+span{background:linear-gradient(135deg,var(--accent),var(--accent2))}
.switch input:checked+span:before{transform:translateX(19px);background:#fff}
table{width:100%;border-collapse:collapse}
td,th{padding:9px 6px;border-bottom:1px solid var(--line);text-align:left;font-size:14.5px}
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px 18px;font-size:14px}
.kv div span{color:var(--muted);display:block;font-size:12.5px;margin-bottom:2px}
.field{margin:12px 0}.field label{display:block;color:var(--muted);font-size:13px;margin-bottom:6px}
.field input{width:100%}
.savebar{position:fixed;left:0;right:0;bottom:0;padding:12px 18px calc(12px + env(safe-area-inset-bottom));
background:rgba(10,13,19,.88);backdrop-filter:blur(10px);border-top:1px solid var(--line);
display:flex;justify-content:center;gap:12px;align-items:center;z-index:20}
#toast{position:fixed;top:18px;left:50%;transform:translate(-50%,-16px);background:#1b2230;color:var(--text);
border:1px solid var(--line);border-radius:12px;padding:11px 18px;font-size:14.5px;opacity:0;pointer-events:none;
transition:.25s;z-index:50;box-shadow:0 12px 40px rgba(0,0,0,.5);max-width:90vw;text-align:center}
#toast.show{opacity:1;transform:translate(-50%,0)}
#toast.bad{border-color:rgba(255,107,107,.5);color:#ffb3b3}
.login-wrap{max-width:400px;margin:12vh auto 0}
.login-wrap .card{padding:28px}
.login-wrap input{width:100%;margin:8px 0 14px}
.login-wrap button{width:100%;padding:12px}
.builder-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.src{border:1px solid var(--line);border-radius:12px;padding:12px;margin:10px 0;background:rgba(0,0,0,.22)}
.src .row select,.src .row input{flex:1;min-width:130px}
select{background:rgba(0,0,0,.35);border:1px solid var(--line);border-radius:10px;padding:9px 12px;outline:none}
select:focus{border-color:var(--accent)}
.params{display:flex;flex-wrap:wrap;gap:10px;margin-top:10px}
.params label{color:var(--muted);font-size:13px;display:flex;flex-direction:column;gap:5px;flex:1;min-width:140px}
#previewBox{display:none;margin-top:14px}
#previewBox img.cover{width:100%;border-radius:12px;border:1px solid var(--line)}
.pv-items{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:10px;margin-top:12px}
.pv-items figure{margin:0}.pv-items img{width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:8px;background:#1a2030}
.pv-items figcaption{font-size:12px;color:var(--muted);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.modal-mask{position:fixed;inset:0;background:rgba(4,6,10,.72);backdrop-filter:blur(4px);
display:none;align-items:center;justify-content:center;padding:16px;z-index:60}
.modal-mask.open{display:flex}
.modal{width:min(780px,100%);max-height:calc(100dvh - 32px);display:flex;flex-direction:column;
background:linear-gradient(180deg,#151b27,#0e131d);border:1px solid var(--line);border-radius:20px;
box-shadow:0 24px 80px rgba(0,0,0,.6);overflow:hidden}
.modal-head{display:flex;align-items:flex-start;gap:12px;padding:18px 20px 12px;
border-bottom:1px solid var(--line);flex:none}
.modal-head h2{margin:0;font-size:19px}
.modal-head .sub{color:var(--muted);font-size:13px;margin:4px 0 0}
.modal-close{margin-left:auto;flex:none;width:36px;height:36px;padding:0;border-radius:50%;
background:rgba(255,255,255,.07);color:var(--text);border:1px solid var(--line);font-size:17px;line-height:1}
.modal-body{padding:6px 20px 16px;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain}
.modal-foot{flex:none;display:flex;flex-wrap:wrap;gap:10px;align-items:center;
padding:14px 20px calc(14px + env(safe-area-inset-bottom));border-top:1px solid var(--line);
background:rgba(10,13,19,.65)}
.modal-foot .spacer{flex:1}
body.modal-open{overflow:hidden}
@media(max-width:640px){.builder-grid{grid-template-columns:1fr}main{padding:18px 12px 90px}
.hero h1{font-size:24px}.libs{grid-template-columns:1fr}.card{padding:16px}
.modal-mask{padding:10px}.modal{max-height:calc(100dvh - 20px);border-radius:16px}
.modal-head{padding:14px 16px 10px}.modal-body{padding:4px 16px 14px}
.modal-foot{padding:12px 16px calc(12px + env(safe-area-inset-bottom))}
.modal-foot button{flex:1;white-space:nowrap}.modal-foot .spacer{display:none}
.src .row select{flex:1 1 100%}.params label{min-width:120px}}
</style></head><body><main>
<div id="toast"></div>
<section id="loginView" class="login-wrap"${authed ? ' style="display:none"' : ''}>
<header class="hero" style="justify-content:center;text-align:center"><div>
<h1>${name}<span class="dot">.</span></h1><p>短剧假 Emby · 管理面板</p></div></header>
<div class="card"><h2>面板登录</h2><p class="sub">输入面板密码进入后台</p>
<input id="pw" type="password" placeholder="面板密码" autocomplete="current-password">
<label class="row" style="margin:0 0 14px;color:var(--muted);font-size:14px;cursor:pointer">
<input id="rememberPw" type="checkbox" style="width:auto;margin:0">记住密码（30 天免登录）</label>
<button onclick="login()">登录</button><p class="err" id="loginErr"></p></div>
</section>

<section id="appView" style="display:${authed ? 'block' : 'none'}">
<header class="hero"><div><h1>${name}<span class="dot">.</span></h1>
<p>短剧假 Emby · 管理面板</p></div>
<div class="row"><span class="badge" id="verBadge">版本 -</span>
<span class="badge" id="bundleBadge">模块包 -</span>
<button class="ghost small" onclick="logout()">退出登录</button></div></header>

<div class="stats" id="stats"></div>
<div class="card" id="alertCard" style="display:none"><h2>状态告警</h2><div id="alerts"></div></div>

<div class="card"><h2>媒体库</h2>
<p class="sub">勾选启用、改名、排序；封面为书架风格生成图。刷新按钮立即拉取该库最新列表并写入缓存。</p>
<div class="libs" id="libs"></div></div>

<div class="card"><h2>组合建库</h2>
<p class="sub">像 Rex 模块一样自由组合：平台可多选跨平台，入口、题材、排序等参数每来源独立搭配；预览封面和条目，确认后创建。中文名用站酷小薇体，英文名用 Overt，可自定义。</p>
<button onclick="newLib()">+ 新建组合库</button></div>

<div class="modal-mask" id="builderModal" onclick="if(event.target===this)closeBuilder()">
<div class="modal" role="dialog" aria-modal="true" aria-labelledby="bdTitle">
<div class="modal-head"><div><h2 id="bdTitle">组合建库</h2>
<p class="sub">平台可多选跨平台，入口、题材、排序等参数每来源独立搭配；预览确认后保存。</p></div>
<button class="modal-close" onclick="closeBuilder()" aria-label="关闭">✕</button></div>
<div class="modal-body">
<div class="builder-grid">
<div class="field"><label>库名（中文，封面大标题）</label><input id="bdName" placeholder="如：玄幻精选"></div>
<div class="field"><label>英文名（封面小字，可留空）</label><input id="bdNameEn" placeholder="如：FANTASY PICKS"></div>
</div>
<div class="row"><label class="muted">合并排序
<select id="bdSortMode"><option value="interleave">平台交错</option>
<option value="concat">按来源拼接</option><option value="title">按标题</option></select></label>
<label class="muted">排序值 <input id="bdSort" type="number" value="500" style="width:80px"></label></div>
<div id="bdSources"></div>
<div class="row" style="margin-top:12px">
<button class="ghost" onclick="addSource()">+ 添加来源（跨平台组合）</button>
<span class="muted" id="bdMsg"></span></div>
<div id="previewBox"></div>
</div>
<div class="modal-foot">
<button class="ghost" onclick="previewLib(this)">预览</button>
<span class="spacer"></span>
<button class="ghost" id="bdCancel" onclick="closeBuilder()">取消</button>
<button id="bdCreate" onclick="createLib(this)" disabled style="opacity:.5">确认创建</button>
</div>
</div></div>

<div class="card"><h2>数据缓存</h2>
<p class="sub">列表 15 分钟（榜单 30 分钟）、详情选集 1 小时、聚合搜索 5 分钟、封面 6 小时；
过期先返回旧数据后台刷新，播放解析不缓存。缓存落盘，重启不丢。</p>
<div class="kv" id="cacheKv"></div>
<div class="row" style="margin-top:16px">
<button class="ghost" onclick="refreshAll(this)">刷新全部库</button>
<button class="danger" onclick="clearCache(this)">一键清理缓存</button>
<span class="muted" id="cacheMsg"></span></div></div>

<div class="card"><h2>下一集预加载</h2>
<p class="sub">当前集开始播放即后台预解析+预下载下一集（只 1 集，限速让路当前播放），连播切集秒开。</p>
<div class="row"><label class="switch"><input type="checkbox" id="preloadEn" onchange="togglePreload(this)"><span></span></label>
<span id="preloadStat" class="muted">-</span></div>
<div id="preloadLast" style="margin-top:12px"></div></div>

<div class="card"><h2>模块包</h2><p class="sub">九个平台模块的加密包，安装即用、自动更新，更新失败保留旧版。</p>
<div class="kv" id="bundleKv"></div>
<div class="row" style="margin-top:16px">
<button onclick="checkBundle(this)">检查模块包更新</button><span class="muted" id="bundleMsg"></span></div>
<details style="margin-top:16px"><summary class="muted" style="cursor:pointer">高级：包地址配置（留空恢复内置默认）</summary>
<div class="field"><label>bundle.md5 地址</label><input id="cfgMd5"></div>
<div class="field"><label>bundle.enc 地址</label><input id="cfgEnc"></div>
<div class="field"><label>解密服务地址</label><input id="cfgDecrypt"></div>
<button class="ghost" onclick="saveCfg(this)">保存配置</button></details></div>

<div class="card"><h2>Emby 账号</h2><p class="sub">Infuse / VidHub / SenPlayer 用这些账号添加服务器。</p>
<div id="users"></div>
<div class="row" style="margin-top:14px">
<input id="nu" placeholder="用户名" autocomplete="off">
<input id="np" type="password" placeholder="密码" autocomplete="new-password">
<button onclick="addUser(this)">创建账号</button></div></div>

<div class="card"><h2>导入自备模块</h2>
<p class="sub">粘贴 Forward / Rex 格式模块源码，导入后其入口会出现在媒体库列表中。</p>
<div class="field"><label>文件名（可选）</label><input id="modFile" placeholder="my-module.js"></div>
<textarea id="modSource" placeholder="粘贴模块源码…"></textarea>
<div class="row" style="margin-top:12px"><button class="ghost" onclick="importModule(this)">导入模块</button>
<span class="muted" id="modMsg"></span></div></div>
</section>
</main>
<div class="savebar" id="savebar" style="display:${authed ? 'flex' : 'none'}">
<span class="muted" id="saveHint">媒体库设置修改后保存生效</span>
<button onclick="saveLibs(this)">保存媒体库设置</button></div>
<script>
var $=function(id){return document.getElementById(id)};
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;')
 .replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}
function toast(msg,bad){var t=$('toast');t.textContent=msg;t.className='show'+(bad?' bad':'');
 clearTimeout(t._h);t._h=setTimeout(function(){t.className=''},3200)}
async function api(path,opts){opts=opts||{};
 var r=await fetch(path,{headers:{'content-type':'application/json'},method:opts.method||'GET',
 body:opts.body});
 var d=await r.json().catch(function(){return{}});
 if(!r.ok)throw new Error(d.error||('HTTP '+r.status));return d}
function fmtBytes(n){if(!n)return '0 B';var u=['B','KB','MB','GB'],i=0;
 while(n>=1024&&i<3){n/=1024;i++}return n.toFixed(i?1:0)+' '+u[i]}
function fmtTime(ts){if(!ts)return '未缓存';var d=new Date(ts);
 return d.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}
function showApp(){$('loginView').style.display='none';$('appView').style.display='block';
 $('savebar').style.display='flex'}
function showLogin(){$('appView').style.display='none';$('savebar').style.display='none';
 $('loginView').style.display='block';
 try{var savedPw=localStorage.getItem('sdf_panel_pw');
  if(savedPw){$('pw').value=savedPw;$('rememberPw').checked=true}}catch(e){}}
async function login(){try{
 var remember=$('rememberPw').checked;
 await api('/panel/api/login',{method:'POST',
  body:JSON.stringify({password:$('pw').value,remember:remember})});
 try{if(remember)localStorage.setItem('sdf_panel_pw',$('pw').value);
  else localStorage.removeItem('sdf_panel_pw')}catch(e){}
 showApp();refresh();
}catch(e){$('loginErr').textContent=e.message}}
$('pw').addEventListener('keydown',function(e){if(e.key==='Enter')login()});
// 记住密码：服务端已按长效 cookie 直接渲染后台，这里只拉数据；
// cookie 失效（401）才回登录页并自动填充保存的密码，不闪登录界面。
window._panelAuthed=${authed ? 'true' : 'false'};
if(window._panelAuthed){refresh().catch(function(e){
 if(/未登录|401/.test(e.message))showLogin();else toast(e.message,true)})}
else showLogin();
async function logout(){try{await api('/panel/api/logout',{method:'POST',body:'{}'})}catch(e){}
 try{localStorage.removeItem('sdf_panel_pw')}catch(e){}location.reload()}
async function refresh(){var s=await api('/panel/api/status');window._s=s;
 $('verBadge').innerHTML='版本 <b>'+esc(s.server&&s.server.version||'-')+'</b>';
 $('bundleBadge').innerHTML='模块包 <b>'+esc(s.bundle.version||'未更新')+'</b>';
 var enabled=s.libraries.filter(function(l){return l.enabled}).length;
 var c=s.cache||{};var totalReq=(c.hits||0)+(c.misses||0)+(c.stale||0);
 var hitRate=totalReq?Math.round(((c.hits||0)+(c.stale||0))/totalReq*100):0;
 $('stats').innerHTML=
  stat(s.modules.length,'已加载模块')+stat(enabled+' / '+s.libraries.length,'启用媒体库')+
  stat(s.users.length,'Emby 账号')+stat(c.entries||0,'缓存条目 · '+fmtBytes(c.bytes))+
  stat(hitRate+'%','缓存命中率');
 var alerts=[];
 if(s.bundle.lastError)alerts.push('模块包上次更新失败：'+s.bundle.lastError);
 if(!s.modules.length)alerts.push('尚未加载任何模块，检查模块包更新。');
 $('alertCard').style.display=alerts.length?'block':'none';
 $('alerts').innerHTML=alerts.map(function(a){return '<p class="err">'+esc(a)+'</p>'}).join('');
 window._libs=s.libraries;window._builder=s.builder||[];
 if(!$('bdSources').children.length)addSource();
 $('libs').innerHTML=s.libraries.map(function(l,i){
  return '<article class="lib'+(l.enabled?'':' off')+'" id="lib-'+i+'">'
  +'<div class="cover"><img loading="lazy" alt="'+esc(l.name)+' 封面" src="'+esc(l.coverUrl)+'" '
  +'onerror="this.style.display=\\'none\\';this.nextElementSibling.style.display=\\'flex\\'">'
  +'<div class="ph">暂无封面</div></div>'
  +'<div class="body"><input class="name" id="lib-name-'+i+'" value="'+esc(l.name)+'">'
  +'<input id="lib-nameen-'+i+'" placeholder="英文名（封面小字）" value="'+esc(l.nameEn||'')+'">'
  +'<div class="meta"><span>'+(l.custom?'自建 · ':'')+esc(l.platform)+' · '+esc(l.entryTitle)+'</span>'
  +'<span>缓存 '+l.cacheTtlMinutes+' 分钟</span></div>'
  +'<div class="meta"><span>列表缓存：'+fmtTime(l.cachedAt)+'</span></div>'
  +'<div class="ctl"><label class="switch"><input type="checkbox" id="lib-en-'+i+'"'
  +(l.enabled?' checked':'')+' onchange="toggleLib('+i+')"><span></span></label>'
  +'<label>排序 <input class="sort" id="lib-sort-'+i+'" type="number" value="'+l.sort+'"></label>'
  +'<span style="flex:1"></span>'
  +'<button class="ghost small" onclick="editLib('+i+')">编辑筛选</button>'
  +'<button class="danger small" onclick="delLib('+i+')">删除</button>'
  +'<button class="ghost small" onclick="refreshLib('+i+',this)">刷新</button></div>'
  +'</div></article>'}).join('');
 var kinds=c.byKind||{};
 $('cacheKv').innerHTML=
  kv('缓存条目',(c.entries||0)+' / '+(c.maxEntries||'-'))+
  kv('占用空间',fmtBytes(c.bytes)+' / '+fmtBytes(c.maxBytes))+
  kv('命中 / 过期返旧 / 未命中',(c.hits||0)+' / '+(c.stale||0)+' / '+(c.misses||0))+
  kv('后台刷新 / 失败',(c.refreshes||0)+' / '+(c.errors||0))+
  kv('列表缓存',kindText(kinds.list))+kv('详情缓存',kindText(kinds.detail))+
  kv('搜索缓存',kindText(kinds.search))+kv('封面缓存',kindText(kinds.cover));
 $('bundleKv').innerHTML=
  kv('模块包版本',s.bundle.version||'未更新')+kv('包 md5',s.bundle.md5||'-')+
  kv('已加载模块',s.modules.map(function(m){return m.title+' '+m.version}).join('、')||'无')+
  kv('上次检查',fmtTime(s.bundle.lastCheckAt||s.bundle.checkedAt));
 var pl=s.preload||{};$('preloadEn').checked=pl.enabled!==false;
 $('preloadStat').textContent='已触发 '+(pl.triggered||0)+' 次 · 命中 '+(pl.hits||0)+' 次'
  +(pl.active?(' · 正在预加载《'+pl.active.seriesTitle+'》第 '+pl.active.toEp+' 集'):'');
 $('preloadLast').innerHTML=(pl.last||[]).length?'<table>'+pl.last.map(function(r){
  return '<tr><td>'+esc(r.seriesTitle)+'</td><td class="muted">'+esc(r.platform)
  +' 第 '+r.fromEp+' → '+r.toEp+' 集</td><td>'+esc(r.status)
  +(r.ms?' · '+(r.ms/1000).toFixed(1)+'s':'')+'</td><td class="muted">'+fmtTime(r.at)+'</td></tr>'
 }).join('')+'</table>':'<p class="muted">还没有预加载记录，播放一集后这里会显示。</p>';
 $('cfgMd5').value=s.config.bundleMd5Url||'';$('cfgEnc').value=s.config.bundleEncUrl||'';
 $('cfgDecrypt').value=s.config.decryptUrl||'';
 $('users').innerHTML=s.users.length?'<table>'+s.users.map(function(u){
  return '<tr><td>'+esc(u.username)+'</td><td class="muted">'+fmtTime(u.created_at)+'</td>'
  +'<td style="text-align:right"><button class="danger small" onclick="delUser(\\''+u.id+'\\')">删除</button></td></tr>'
 }).join('')+'</table>':'<p class="muted">还没有账号，在下面创建一个。</p>';
}
function stat(num,lbl){return '<div class="stat"><div class="num">'+num+'</div><div class="lbl">'+lbl+'</div></div>'}
function kv(k,v){return '<div><span>'+esc(k)+'</span>'+esc(v)+'</div>'}
function kindText(k){return k?(k.entries+' 条 · '+fmtBytes(k.bytes)):'0 条'}
function toggleLib(i){$('lib-'+i).classList.toggle('off',!$('lib-en-'+i).checked)}
async function busy(btn,fn){var old=btn&&btn.textContent;if(btn){btn.disabled=true;btn.textContent='处理中…'}
 try{await fn()}catch(e){toast(e.message,true)}
 finally{if(btn){btn.disabled=false;btn.textContent=old}}}
function saveLibs(btn){busy(btn,async function(){
 var libs=window._libs.map(function(l,i){return{key:l.key,enabled:$('lib-en-'+i).checked,
 name:$('lib-name-'+i).value,nameEn:$('lib-nameen-'+i).value,sort:Number($('lib-sort-'+i).value)}});
 await api('/panel/api/libraries',{method:'POST',body:JSON.stringify({libraries:libs})});
 toast('媒体库设置已保存');refresh()})}
function refreshLib(i,btn){busy(btn,async function(){
 var r=await api('/panel/api/cache/refresh',{method:'POST',
 body:JSON.stringify({libraryKey:window._libs[i].key})});
 var one=r.results[0];
 toast(one.ok?('已刷新「'+one.name+'」，'+one.total+' 部 · '+one.ms+'ms'):('刷新失败：'+one.error),!one.ok);
 refresh()})}
function refreshAll(btn){busy(btn,async function(){
 var r=await api('/panel/api/cache/refresh',{method:'POST',body:'{}'});
 var ok=r.results.filter(function(x){return x.ok}).length;
 $('cacheMsg').textContent='已刷新 '+ok+' / '+r.results.length+' 个库';
 toast('全部库刷新完成：'+ok+' / '+r.results.length);refresh()})}
function clearCache(btn){if(!confirm('清理全部数据缓存？下次打开列表会重新拉取。'))return;
 busy(btn,async function(){
 var r=await api('/panel/api/cache/clear',{method:'POST',body:'{}'});
 toast('已清理 '+r.removed+' 条缓存');refresh()})}
function checkBundle(btn){busy(btn,async function(){
 var r=await api('/panel/api/bundle/check',{method:'POST',body:'{}'});
 $('bundleMsg').textContent=r.error?('失败：'+r.error):(r.upToDate?'已是最新':'已更新到 '+r.version);
 toast($('bundleMsg').textContent,!!r.error);refresh()})}
function togglePreload(el){busy(null,async function(){
 var r=await api('/panel/api/preload',{method:'POST',body:JSON.stringify({enabled:el.checked})});
 toast(r.enabled?'下一集预加载已开启':'下一集预加载已关闭');refresh()})}
function saveCfg(btn){busy(btn,async function(){
 await api('/panel/api/config',{method:'POST',body:JSON.stringify({
 bundleMd5Url:$('cfgMd5').value.trim(),bundleEncUrl:$('cfgEnc').value.trim(),
 decryptUrl:$('cfgDecrypt').value.trim()})});
 toast('包配置已保存');refresh()})}
function addUser(btn){busy(btn,async function(){
 await api('/panel/api/users',{method:'POST',body:JSON.stringify({
 username:$('nu').value,password:$('np').value})});
 $('nu').value='';$('np').value='';toast('账号已创建');refresh()})}
async function delUser(id){if(!confirm('删除该账号？其进度收藏一并删除。'))return;
 try{await api('/panel/api/users/'+id,{method:'DELETE'});toast('账号已删除');refresh()}
 catch(e){toast(e.message,true)}}
function importModule(btn){busy(btn,async function(){
 var r=await api('/panel/api/modules/import',{method:'POST',body:JSON.stringify({
 source:$('modSource').value,file:$('modFile').value.trim()||undefined})});
 $('modMsg').textContent='导入成功：'+r.id;toast('模块导入成功');refresh()})}

// ---- 组合建库 ----
window._bdEditId=null;window._bdEditKey=null;window._bdPreviewed=false;
function bdPlatforms(){return window._builder||[]}
function openBuilder(title){$('bdTitle').textContent=title||'组合建库';
 $('builderModal').classList.add('open');document.body.classList.add('modal-open');
 var body=document.querySelector('.modal-body');if(body)body.scrollTop=0}
function closeBuilder(){$('builderModal').classList.remove('open');
 document.body.classList.remove('modal-open')}
document.addEventListener('keydown',function(e){
 if(e.key==='Escape'&&$('builderModal').classList.contains('open'))closeBuilder()});
function newLib(){resetBuilder();openBuilder('组合建库')}
// 回填选中值：不在当前选项里也保留为「已保存」选项，绝不静默丢弃/串值
function setSavedValue(sel,val){if(val===undefined||val===null||val==='')return;
 var v=String(val),found=false;
 for(var i=0;i<sel.options.length;i++)if(sel.options[i].value===v){found=true;break}
 if(!found){var o=document.createElement('option');o.value=v;
  o.textContent=v+'（已保存）';sel.appendChild(o)}
 sel.value=v}
function addSource(preset){var box=$('bdSources');
 var div=document.createElement('div');div.className='src';
 div.innerHTML='<div class="row"><select class="src-platform" onchange="srcPlatform(this)"></select>'
 +'<select class="src-entry" onchange="srcEntry(this)"></select>'
 +'<button class="danger small" onclick="this.closest(\\'.src\\').remove();bdDirty()">移除</button></div>'
 +'<div class="params"></div>';
 box.appendChild(div);
 var ps=div.querySelector('.src-platform');
 ps.innerHTML=bdPlatforms().map(function(m){return '<option value="'+esc(m.widgetId)+'">'+esc(m.platform)+'</option>'}).join('');
 if(preset&&preset.widgetId)setSavedValue(ps,preset.widgetId);
 srcPlatform(ps,preset);bdDirty()}
function srcPlatform(sel,preset){var div=sel.closest('.src');
 var m=bdPlatforms().find(function(x){return x.widgetId===sel.value});
 var es=div.querySelector('.src-entry');
 // 入口用下标区分：同 functionName 多入口（七猫各标签）靠 entryTitle 对齐回填
 es.innerHTML=(m?m.entries:[]).map(function(e,i){
  return '<option value="'+i+'" data-fn="'+esc(e.functionName)+'" data-title="'+esc(e.title)+'">'+esc(e.title)+'</option>'}).join('');
 if(preset&&preset.functionName&&m){
  var idx=m.entries.findIndex(function(e){return e.functionName===preset.functionName
   &&preset.entryTitle&&e.title===preset.entryTitle});
  if(idx<0)idx=m.entries.findIndex(function(e){return e.functionName===preset.functionName});
  if(idx>=0)es.value=String(idx)}
 srcEntry(es,preset)}
// 动态选项：静态兜底（如「全部分类」）先展示，动态拉回后合并去重。
// 注意不能因为有静态 options 就跳过动态拉取，否则下拉只剩兜底一项。
function renderDynOpts(sel,opts){var cur=sel.value,seen={},html='';
 (opts||[]).forEach(function(o){var v=String(o.value);
  if(seen[v])return;seen[v]=1;
  html+='<option value="'+esc(o.value)+'">'+esc(o.title)+'</option>'});
 sel.innerHTML=html||'<option value="">（无选项）</option>';
 setSavedValue(sel,cur)}
function loadDynOptions(sel,lab,m,e,pp,attempt){
 api('/panel/api/builder/options',{method:'POST',body:JSON.stringify({
  widgetId:m.widgetId,functionName:e.functionName,entryTitle:e.title,paramName:pp.name})})
 .then(function(r){
  if(!r.ok||!(r.options||[]).length)throw new Error(r.error||'选项为空');
  renderDynOpts(sel,(pp.options||[]).concat(r.options));
  var st=lab.querySelector('.dyn-status');if(st)st.remove()})
 .catch(function(){
  if(attempt<2){setTimeout(function(){loadDynOptions(sel,lab,m,e,pp,attempt+1)},
   1200*(attempt+1));return}
  var st=lab.querySelector('.dyn-status');
  if(!st){st=document.createElement('span');st.className='dyn-status muted';
   lab.appendChild(st)}
  st.innerHTML=' 选项加载失败 ';
  var btn=document.createElement('button');btn.type='button';
  btn.className='ghost small';btn.textContent='重试';
  btn.onclick=function(){st.remove();loadDynOptions(sel,lab,m,e,pp,0)};
  st.appendChild(btn);
  toast(pp.title+'选项加载失败，可点重试',true)})}
function srcEntry(sel,preset){var div=sel.closest('.src');
 var m=bdPlatforms().find(function(x){return x.widgetId===div.querySelector('.src-platform').value});
 var e=m&&m.entries[Number(sel.value)];
 var box=div.querySelector('.params');box.innerHTML='';
 var declared={};
 (e?e.params:[]).forEach(function(pp){declared[pp.name]=1;
  var lab=document.createElement('label');lab.textContent=pp.title;
  var val=preset&&preset.params&&preset.params[pp.name]!==undefined?preset.params[pp.name]:pp.value;
  if(pp.dynamic){var s3=document.createElement('select');s3.dataset.param=pp.name;
   // 动态优先：有静态兜底也要拉动态选项合并，否则只剩「全部分类」一项。
   // 先展示静态兜底+已保存值，选项没拉回来前预览/保存也不会丢。
   renderDynOpts(s3,pp.options&&pp.options.length?pp.options
    :[{title:'加载选项…',value:''}]);
   setSavedValue(s3,val);s3.onchange=bdDirty;lab.appendChild(s3);
   loadDynOptions(s3,lab,m,e,pp,0)}
  else if(pp.options||pp.type==='enumeration'){var s2=document.createElement('select');s2.dataset.param=pp.name;
   // 类型与 Rex 声明对齐：enumeration 永远是选择框，选项为空时保留已保存值
   s2.innerHTML=(pp.options||[]).map(function(o){
    return '<option value="'+esc(o.value)+'">'+esc(o.title)+'</option>'}).join('')
    ||'<option value="">全部</option>';
   setSavedValue(s2,val);s2.onchange=bdDirty;lab.appendChild(s2)}
  else{var inp=document.createElement('input');inp.dataset.param=pp.name;
   inp.value=val==null?'':val;inp.oninput=bdDirty;lab.appendChild(inp)}
  box.appendChild(lab)});
 // 已保存但入口未声明的参数也回填展示，编辑保存不丢
 if(preset&&preset.params)Object.keys(preset.params).forEach(function(k){
  if(declared[k]||/^(page|keyword)$/i.test(k))return;
  var lab=document.createElement('label');lab.textContent=k;
  var inp=document.createElement('input');inp.dataset.param=k;
  inp.value=preset.params[k]==null?'':preset.params[k];inp.oninput=bdDirty;
  lab.appendChild(inp);box.appendChild(lab)});
 bdDirty()}
function bdDirty(){window._bdPreviewed=false;
 var b=$('bdCreate');if(b){b.disabled=true;b.style.opacity=.5;
 b.textContent=(window._bdEditId||window._bdEditKey)?'预览后确认保存':'预览后确认创建'}}
function bdPayload(){var sources=[];
 document.querySelectorAll('#bdSources .src').forEach(function(div){
  var params={};
  div.querySelectorAll('[data-param]').forEach(function(el){
   if(el.value!=='')params[el.dataset.param]=el.value});
  var es=div.querySelector('.src-entry');
  var opt=es.options[es.selectedIndex];
  sources.push({widgetId:div.querySelector('.src-platform').value,
   functionName:opt?opt.dataset.fn:'',entryTitle:opt?opt.dataset.title:'',
   params:params})});
 return {id:window._bdEditId||undefined,name:$('bdName').value.trim(),
  nameEn:$('bdNameEn').value.trim(),sortMode:$('bdSortMode').value,
  sort:Number($('bdSort').value),sources:sources}}
function previewLib(btn){busy(btn,async function(){
 var r=await api('/panel/api/libraries/preview',{method:'POST',
  body:JSON.stringify(bdPayload())});
 window._bdPreviewed=true;
 var b=$('bdCreate');b.disabled=false;b.style.opacity=1;
 b.textContent=(window._bdEditId||window._bdEditKey)?'确认保存':'确认创建';
 $('bdMsg').textContent='预览第一页 '+r.items.length+' 部（合并后约 '+r.total+' 部起）';
 $('previewBox').style.display='block';
 $('previewBox').innerHTML='<img class="cover" src="'+r.cover+'">'
  +'<div class="pv-items">'+r.items.map(function(it){
   return '<figure>'+(it.poster?'<img loading="lazy" src="'+esc(it.poster)+'">':'<img>')
   +'<figcaption>'+esc(it.title)+' · '+esc(it.platform)+'</figcaption></figure>'}).join('')
  +'</div>';
 $('previewBox').scrollIntoView({behavior:'smooth',block:'nearest'})})}
function createLib(btn){if(!window._bdPreviewed){toast('先预览确认再创建',true);return}
 busy(btn,async function(){
  if(window._bdEditKey){var pl=bdPayload();pl.key=window._bdEditKey;
   await api('/panel/api/libraries/override',{method:'POST',body:JSON.stringify(pl)});
   toast('库筛选已保存（库 ID 不变）')}
  else{await api('/panel/api/libraries/custom',{method:'POST',
   body:JSON.stringify(bdPayload())});
   toast(window._bdEditId?'自建库已保存':'自建库已创建')}
  closeBuilder();resetBuilder();refresh()})}
function resetBuilder(){$('bdName').value='';$('bdNameEn').value='';
 $('bdSortMode').value='interleave';$('bdSort').value=500;
 $('bdSources').innerHTML='';$('previewBox').style.display='none';
 $('previewBox').innerHTML='';$('bdMsg').textContent='';
 window._bdEditId=null;window._bdEditKey=null;addSource()}
function editLib(i){var l=window._libs[i];
 window._bdEditId=l.custom?l.customId:null;
 window._bdEditKey=l.custom?null:l.key;$('bdName').value=l.name;$('bdNameEn').value=l.nameEn||'';
 $('bdSortMode').value=l.sortMode||'interleave';$('bdSort').value=l.sort;
 $('bdSources').innerHTML='';
 (l.sources||[]).forEach(function(src){addSource(src)});
 if(!(l.sources||[]).length)addSource();
 $('previewBox').style.display='none';$('previewBox').innerHTML='';$('bdMsg').textContent='';
 bdDirty();openBuilder('编辑筛选 · '+l.name)}
async function delLib(i){var l=window._libs[i];
 if(!confirm('删除媒体库「'+l.name+'」？账号、收藏、进度不受影响，组合建库里仍可重新创建。'))return;
 try{await api('/panel/api/libraries/delete',{method:'POST',
  body:JSON.stringify({key:l.key})});
 toast('已删除');refresh()}catch(e){toast(e.message,true)}}
['bdName','bdNameEn','bdSortMode','bdSort'].forEach(function(id){
 document.addEventListener('input',function(e){if(e.target.id===id)bdDirty()})});
</script></body></html>`;
}
module.exports = { panelHtml };
