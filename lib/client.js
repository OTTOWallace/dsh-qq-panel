/**
 * dsh-qq-panel —— 浏览器半侧
 *  - 侧边栏「QQ 桥接」按钮（sidebar.panellist.actions）：点开全屏浮层，里面是配置面板
 *  - 同时保留设置页分区（settings.section），两种入口都能进
 */
window.__ModuleLoader__.load({
  id: 'dsh-qq-panel',
  factory: function (require) {
    var React = require('react')
    var h = React.createElement

    var OVERLAY_ID = 'dsh-qq-panel-overlay'

    function closeOverlay() {
      var el = document.getElementById(OVERLAY_ID)
      if (el) el.remove()
    }

    function openOverlay() {
      if (document.getElementById(OVERLAY_ID)) return
      var wrap = document.createElement('div')
      wrap.id = OVERLAY_ID
      wrap.setAttribute(
        'style',
        [
          'position:fixed',
          'inset:0',
          'z-index:2147483000',
          'display:flex',
          'flex-direction:column',
          'background:rgba(0,0,0,.42)',
          'backdrop-filter:blur(2px)',
        ].join(';'),
      )

      var bar = document.createElement('div')
      bar.setAttribute(
        'style',
        [
          'display:flex',
          'align-items:center',
          'justify-content:space-between',
          'gap:12px',
          'padding:10px 14px',
          'background:var(--dsw-alias-bg-base,#fff)',
          'color:var(--dsw-alias-label-primary,#111)',
          'border-bottom:1px solid rgba(128,128,128,.25)',
          'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif',
        ].join(';'),
      )
      var title = document.createElement('div')
      title.textContent = 'QQ 桥接配置'
      title.setAttribute('style', 'font-weight:600')
      var btns = document.createElement('div')
      btns.setAttribute('style', 'display:flex;gap:8px')

      var openTab = document.createElement('button')
      openTab.textContent = '新标签打开'
      openTab.setAttribute(
        'style',
        'padding:5px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;cursor:pointer;font:inherit',
      )
      openTab.onclick = function () {
        window.open('/api/qq-panel/page', '_blank')
      }

      var close = document.createElement('button')
      close.textContent = '关闭'
      close.setAttribute(
        'style',
        'padding:5px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:rgba(128,128,128,.12);color:inherit;cursor:pointer;font:inherit',
      )
      close.onclick = closeOverlay

      btns.appendChild(openTab)
      btns.appendChild(close)
      bar.appendChild(title)
      bar.appendChild(btns)

      var frame = document.createElement('iframe')
      frame.src = '/api/qq-panel/page'
      frame.title = 'QQ 桥接配置'
      frame.setAttribute('style', 'flex:1;width:100%;border:0;background:#fff')

      wrap.appendChild(bar)
      wrap.appendChild(frame)
      wrap.addEventListener('click', function (e) {
        if (e.target === wrap) closeOverlay()
      })
      document.body.appendChild(wrap)
    }

    // ---- 侧边栏按钮 --------------------------------------------------------

    function SidebarButton() {
      var style = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 28,
        height: 28,
        borderRadius: 8,
        border: '1px solid rgba(128,128,128,.3)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        fontSize: 15,
        lineHeight: 1,
        padding: 0,
      }
      return h(
        'button',
        {
          type: 'button',
          title: 'QQ 桥接配置',
          'aria-label': 'QQ 桥接配置',
          style: style,
          onClick: function (e) {
            e.preventDefault()
            e.stopPropagation()
            openOverlay()
          },
        },
        '🐋',
      )
    }

    // ---- 设置页分区（保留）------------------------------------------------

    function SettingsSection() {
      return h(
        'div',
        { style: { padding: '4px 2px 24px', minWidth: 0 } },
        h('iframe', {
          src: '/api/qq-panel/page',
          title: 'QQ 桥接配置',
          style: { width: '100%', minHeight: '980px', border: 'none', display: 'block', background: 'transparent' },
        }),
      )
    }

    function apply(ctx) {
      // 侧边栏动作区按钮（找不到这个 slot 时静默跳过，不影响其它入口）
      try {
        ctx.slots.inject('sidebar.panellist.actions', function () {
          return ctx.slots.register(
            { name: 'sidebar.panellist.actions', id: 'qq-panel-button', order: 30, label: function () { return 'QQ 桥接' } },
            SidebarButton,
          )
        })
      } catch (e) {
        console.warn('[qq-panel] sidebar.panellist.actions 不可用:', e && e.message)
      }
      // 设置分区
      try {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            { name: 'settings.section', id: 'qq-panel', order: 48, label: function () { return 'QQ 桥接' } },
            SettingsSection,
          )
        })
      } catch (e) {
        console.warn('[qq-panel] settings.section 不可用:', e && e.message)
      }
      // Esc 关闭浮层
      ctx.effect(function () {
        var onKey = function (e) {
          if (e.key === 'Escape') closeOverlay()
        }
        window.addEventListener('keydown', onKey)
        return function () {
          window.removeEventListener('keydown', onKey)
        }
      }, 'dsh-qq-panel: esc')
    }

    return { name: 'qq-panel', inject: ['slots'], apply: apply }
  },
})
