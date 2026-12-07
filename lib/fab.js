/**
 * 注入到 Web 首页 HTML 的浮层入口：
 * 左下角一个「🐋 QQ 桥接」按钮，点开全屏 iframe 打开 /api/qq-panel/page。
 * 用 tapIndex 注入而非前端插件，避免依赖前端 bundle 重新构建。
 */
export const FAB_SNIPPET = `
<style data-dsh-qq-panel>
  .dsh-qq-fab{position:fixed;left:14px;bottom:14px;z-index:2147482000;display:flex;align-items:center;gap:6px;
    padding:6px 10px;border-radius:999px;border:1px solid rgba(128,128,128,.35);white-space:nowrap;
    background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#111);
    font:13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
    box-shadow:0 6px 22px rgba(0,0,0,.18);cursor:pointer}
  .dsh-qq-fab:hover{filter:brightness(1.06)}
  #dsh-qq-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;background:rgba(0,0,0,.45)}
  #dsh-qq-overlay .bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;
    background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);border-bottom:1px solid rgba(128,128,128,.25);
    font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
  #dsh-qq-overlay iframe{flex:1;width:100%;border:0;background:#fff}
  #dsh-qq-overlay button{padding:5px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.35);
    background:rgba(128,128,128,.12);color:inherit;cursor:pointer;font:inherit}
</style>
<button class="dsh-qq-fab" id="dsh-qq-fab" title="QQ 桥接配置">🐋 <span>QQ 桥接</span></button>
<script data-dsh-qq-panel>
(function(){
  if (window.__dshQQPanelInit) return;
  window.__dshQQPanelInit = true;
  function close(){ var el=document.getElementById('dsh-qq-overlay'); if(el) el.remove(); }
  function open(){
    if (document.getElementById('dsh-qq-overlay')) return;
    var wrap=document.createElement('div'); wrap.id='dsh-qq-overlay';
    var bar=document.createElement('div'); bar.className='bar';
    var t=document.createElement('div'); t.textContent='QQ 桥接配置'; t.style.fontWeight='600';
    var right=document.createElement('div'); right.style.display='flex'; right.style.gap='8px';
    var tab=document.createElement('button'); tab.textContent='新标签打开';
    tab.onclick=function(){ window.open('/api/qq-panel/page','_blank'); };
    var c=document.createElement('button'); c.textContent='关闭'; c.onclick=close;
    right.appendChild(tab); right.appendChild(c); bar.appendChild(t); bar.appendChild(right);
    var f=document.createElement('iframe'); f.src='/api/qq-panel/page'; f.title='QQ 桥接配置';
    wrap.appendChild(bar); wrap.appendChild(f);
    wrap.addEventListener('click',function(e){ if(e.target===wrap) close(); });
    document.body.appendChild(wrap);
    var onKey=function(e){ if(e.key==='Escape'){ close(); document.removeEventListener('keydown',onKey); } };
    document.addEventListener('keydown',onKey);
  }
  function bind(){
    var b=document.getElementById('dsh-qq-fab');
    if (b && !b.__bound){ b.__bound=true; b.addEventListener('click', open); }
  }
  // 贴到侧边栏「更多」按钮的右边，而不是压在它上面
  function place(){
    var b=document.getElementById('dsh-qq-fab'); if(!b) return;
    var els=document.querySelectorAll('button,a,li,div,span');
    var more=null;
    for (var i=0;i<els.length;i++){
      var el=els[i];
      if (!el.textContent || el.textContent.trim()!=='更多') continue;
      var r=el.getBoundingClientRect();
      if (r.width<20 || r.height<10) continue;
      if (r.left>140) continue;               // 只认左侧边栏里的「更多」
      if (!more || r.left<more.getBoundingClientRect().left) more=el;
    }
    if (!more){ b.style.left='14px'; b.style.bottom='14px'; b.style.top=''; b.style.transform=''; return; }
    var m=more.getBoundingClientRect();
    b.style.left=(m.right+10)+'px';
    b.style.top=(m.top+m.height/2)+'px';
    b.style.bottom='auto';
    b.style.transform='translateY(-50%)';
  }
  bind(); place();
  new MutationObserver(function(){ bind(); place(); }).observe(document.body,{childList:true,subtree:true});
  setInterval(place, 800);
  window.addEventListener('resize', place);
})();
</script>
`
