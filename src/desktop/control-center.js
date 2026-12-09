// macOS Control Center popover for Desktop Shell (Layer 2).
// Houses appearance (Dark/Light/System), material (Glass/Solid), wallpaper shortcut,
// window layout persistence, local cache stats/clear, reduced motion, debug/selftest & Exit Desktop.
import { exitDesktopSvg } from '../ui/chrome-icons.js'
import { usePresence } from '../ui/presence.js'
import { WALLPAPER_PRESETS } from './wallpaper-state.js'

function formatCacheBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return Math.round(n) + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
}

export function createControlCenter(deps) {
  const h = deps.h
  const React = deps.React
  const onSetAppearance = typeof deps.onSetAppearance === 'function' ? deps.onSetAppearance : () => {}
  const onSetTheme = typeof deps.onSetTheme === 'function' ? deps.onSetTheme : () => {}
  const onSelectWallpaperPreset =
    typeof deps.onSelectWallpaperPreset === 'function' ? deps.onSelectWallpaperPreset : () => {}
  const onOpenWallpaperPanel = typeof deps.onOpenWallpaperPanel === 'function' ? deps.onOpenWallpaperPanel : () => {}
  const onTogglePersistWindows =
    typeof deps.onTogglePersistWindows === 'function' ? deps.onTogglePersistWindows : () => {}
  const onClearWindowLayout = typeof deps.onClearWindowLayout === 'function' ? deps.onClearWindowLayout : () => {}
  const onRefreshCacheStats = typeof deps.onRefreshCacheStats === 'function' ? deps.onRefreshCacheStats : () => {}
  const onClearCache = typeof deps.onClearCache === 'function' ? deps.onClearCache : () => {}
  const onToggleReducedMotion = typeof deps.onToggleReducedMotion === 'function' ? deps.onToggleReducedMotion : () => {}
  const onToggleDebug = typeof deps.onToggleDebug === 'function' ? deps.onToggleDebug : () => {}
  const onRunSelfTest = typeof deps.onRunSelfTest === 'function' ? deps.onRunSelfTest : () => {}
  const closeDesktop = typeof deps.closeDesktop === 'function' ? deps.closeDesktop : () => {}
  const onClose = typeof deps.onClose === 'function' ? deps.onClose : () => {}
  const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null

  function ControlCenterPopover(props) {
    const open = Boolean(props && props.open)
    const presence = usePresence(React, open, 135)
    if (useEffectSafe) {
      useEffectSafe(() => {
        if (open) onRefreshCacheStats()
      }, [open])
      useEffectSafe(() => {
        if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function')
          return undefined
        const onDocPointerDown = (event) => {
          const target = event && event.target
          if (
            target &&
            typeof target.closest === 'function' &&
            target.closest('[data-fm-control-center="1"], [data-fm-control-center-toggle="1"]')
          ) {
            return
          }
          onClose()
        }
        document.addEventListener('pointerdown', onDocPointerDown, true)
        return () => document.removeEventListener('pointerdown', onDocPointerDown, true)
      }, [open])
    }
    if (!presence.mounted) return null

    const appearance = (props && props.appearance) || 'dark'
    const effectiveAppearance = (props && props.effectiveAppearance) || 'dark'
    const wmTheme = props && props.wmTheme === 'glass' ? 'glass' : 'solid'
    const wallpaperConfig = (props && props.wallpaperConfig) || { kind: 'preset', preset: 0, dim: 0 }
    const brightWallpaper = Boolean(props && props.brightWallpaper)
    const persistWindows = props ? props.persistWindows !== false : true
    const cacheStats = (props && props.cacheStats) || null
    const cacheClearing = Boolean(props && props.cacheClearing)
    const effectiveReducedMotion = Boolean(props && props.effectiveReducedMotion)
    const debug = Boolean(props && props.debug)
    const selftestAvailable = Boolean(props && props.selftestAvailable)

    const appearanceHint =
      effectiveAppearance === 'light'
        ? appearance === 'system'
          ? '跟随系统 · 浅色'
          : '浅色'
        : appearance === 'system'
          ? '跟随系统 · 深色'
          : '深色'
    const solidMaterialLabel = effectiveAppearance === 'light' ? '纯色质感' : '实体石墨'

    const cacheSizeText = cacheStats ? formatCacheBytes(cacheStats.bytes) : '统计中…'
    const cacheHasData = Boolean(cacheStats && cacheStats.bytes > 0)

    return h(
      'div',
      {
        className: 'fm-cc-pop' + (presence.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-label': '控制中心',
        'data-fm-control-center': '1',
        onClick: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        },
        onPointerDown: (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        },
      },
      // Card 1: Appearance & Material
      h(
        'div',
        { className: 'fm-cc-card' },
        h(
          'div',
          { className: 'fm-cc-label' },
          h('span', null, '外观模式'),
          h('span', { className: 'fm-cc-hint' }, appearanceHint),
        ),
        h(
          'div',
          { className: 'fm-cc-seg' },
          [
            { id: 'dark', label: '深色' },
            { id: 'light', label: '浅色' },
            { id: 'system', label: '跟随系统' },
          ].map((opt) =>
            h(
              'button',
              {
                key: opt.id,
                type: 'button',
                className: appearance === opt.id ? 'active' : '',
                'data-fm-cc-appearance': opt.id,
                onClick: () => onSetAppearance(opt.id),
              },
              opt.label,
            ),
          ),
        ),
        h('div', { className: 'fm-cc-label', style: { marginTop: '2px' } }, h('span', null, '界面材质')),
        h(
          'div',
          { className: 'fm-cc-seg' },
          [
            { id: 'glass', label: '磨玻璃' },
            { id: 'solid', label: solidMaterialLabel },
          ].map((opt) =>
            h(
              'button',
              {
                key: opt.id,
                type: 'button',
                className: wmTheme === opt.id ? 'active' : '',
                'data-fm-cc-theme': opt.id,
                onClick: () => onSetTheme(opt.id),
              },
              opt.label,
            ),
          ),
        ),
      ),

      // Card 2: Wallpaper quick selector
      h(
        'div',
        { className: 'fm-cc-card' },
        h(
          'div',
          { className: 'fm-cc-label' },
          h('span', null, '壁纸'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-cc-mini-btn',
              'data-fm-cc-wallpaper-more': '1',
              onClick: () => onOpenWallpaperPanel(),
            },
            brightWallpaper ? '亮壁纸 · 自定义…' : '自定义壁纸…',
          ),
        ),
        h(
          'div',
          { className: 'fm-cc-wall-row' },
          WALLPAPER_PRESETS.map((preset) =>
            h('button', {
              key: preset.id,
              type: 'button',
              className:
                'fm-cc-wall-chip' +
                (wallpaperConfig.kind === 'preset' && wallpaperConfig.preset === preset.index ? ' active' : ''),
              title: preset.name,
              style: { background: preset.background },
              onClick: () => onSelectWallpaperPreset(preset.index),
            }),
          ),
        ),
      ),

      // Card 3: Persistence, Cache, Reduced Motion & Debug/Self-test
      h(
        'div',
        { className: 'fm-cc-card' },
        h(
          'div',
          { className: 'fm-cc-row' },
          h('span', null, '记住上次窗口布局'),
          h(
            'div',
            { className: 'fm-cc-row-acts' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-cc-mini-btn',
                'data-fm-cc-clear-layout': '1',
                onClick: () => onClearWindowLayout(),
              },
              '清空',
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'fm-cc-sw' + (persistWindows ? ' on' : ''),
              'data-fm-cc-persist': '1',
              'aria-label': '记住上次窗口布局',
              'aria-checked': persistWindows ? 'true' : 'false',
              onClick: () => onTogglePersistWindows(),
            }),
          ),
        ),
        h(
          'div',
          { className: 'fm-cc-row' },
          h(
            'span',
            null,
            '本地缓存 ',
            h('span', { className: 'fm-cc-hint', style: { fontVariantNumeric: 'tabular-nums' } }, `(${cacheSizeText})`),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-cc-mini-btn',
              'data-fm-cc-clear-cache': '1',
              disabled: cacheClearing || (cacheStats !== null && !cacheHasData),
              onClick: () => onClearCache(),
            },
            cacheClearing ? '清理中…' : cacheStats && !cacheHasData ? '已清空' : '一键清理',
          ),
        ),
        h(
          'div',
          { className: 'fm-cc-row' },
          h('span', null, '减弱动态效果 ', h('span', { className: 'fm-cc-hint' }, '(低配优化)')),
          h('button', {
            type: 'button',
            role: 'switch',
            className: 'fm-cc-sw' + (effectiveReducedMotion ? ' on' : ''),
            'data-fm-cc-motion': '1',
            'aria-label': '减弱动态效果',
            'aria-checked': effectiveReducedMotion ? 'true' : 'false',
            onClick: () => onToggleReducedMotion(),
          }),
        ),
        h(
          'div',
          { className: 'fm-cc-row' },
          h('span', null, selftestAvailable ? '调试日志 & 自检' : '调试日志'),
          h(
            'div',
            { className: 'fm-cc-row-acts' },
            selftestAvailable
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-cc-mini-btn',
                    'data-fm-cc-selftest': '1',
                    onClick: () => onRunSelfTest(),
                  },
                  '运行自检',
                )
              : null,
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'fm-cc-sw' + (debug ? ' on' : ''),
              'data-fm-cc-debug': '1',
              'aria-label': '调试日志',
              'aria-checked': debug ? 'true' : 'false',
              onClick: () => onToggleDebug(),
            }),
          ),
        ),
      ),

      // Bottom full-width Exit Desktop action (moved out of topbar)
      h(
        'button',
        {
          type: 'button',
          className: 'fm-cc-exit',
          'data-fm-cc-exit': '1',
          onClick: () => closeDesktop(),
        },
        exitDesktopSvg(h, { size: 13 }),
        h('span', null, '退出桌面'),
      ),
    )
  }

  return { ControlCenterPopover }
}
