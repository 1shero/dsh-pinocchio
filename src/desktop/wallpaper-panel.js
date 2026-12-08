// Topbar wallpaper trigger + anchored preview/import/dimming popover.
// Zero module-level mutable state.
import { usePresence } from '../ui/presence.js'
import { WALLPAPER_ACCEPT, WALLPAPER_MAX_BYTES, WALLPAPER_PRESETS } from './wallpaper-state.js'

function formatImportError(error) {
  const message = String((error && error.message) || error || '').trim()
  return message || '导入壁纸失败'
}

export function createWallpaperPanel(deps) {
  const h = deps.h
  const React = deps.React
  const t = deps.t || ((key) => key)
  const onToggleOpen = deps.onToggleOpen
  const onClose = deps.onClose
  const onSelectPreset = deps.onSelectPreset
  const onSelectCustom = deps.onSelectCustom
  const onImportFile = deps.onImportFile
  const onDeleteCustom = deps.onDeleteCustom
  const onChangeDim = deps.onChangeDim
  const onCommitDim = deps.onCommitDim

  function WallpaperControl(props) {
    const open = Boolean(props && props.open)
    const presence = usePresence(React, open, 135)
    const config = (props && props.config) || { kind: 'preset', preset: 0, customId: '', dim: 0 }
    const customItems = Array.isArray(props && props.customItems) ? props.customItems : []
    const [importing, setImporting] = React.useState(false)
    const [deletingId, setDeletingId] = React.useState('')
    const [errorText, setErrorText] = React.useState('')
    const wrapRef = React.useRef(null)
    const inputRef = React.useRef(null)
    const dimTimerRef = React.useRef(0)

    React.useEffect(() => {
      if (!open) {
        setErrorText('')
        return undefined
      }
      if (typeof document === 'undefined') return undefined
      const onDown = (event) => {
        if (wrapRef.current && wrapRef.current.contains(event.target)) return
        if (typeof onClose === 'function') onClose()
      }
      const onKey = (event) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        if (typeof onClose === 'function') onClose()
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [open])

    React.useEffect(
      () => () => {
        if (dimTimerRef.current) {
          clearTimeout(dimTimerRef.current)
          dimTimerRef.current = 0
        }
      },
      [],
    )

    function openPicker(event) {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      setErrorText('')
      const node = inputRef.current
      if (node && typeof node.click === 'function') node.click()
    }

    function onFilePicked(event) {
      const input = event && event.currentTarget
      const file = input && input.files && input.files[0] ? input.files[0] : null
      if (input) input.value = ''
      if (!file || typeof onImportFile !== 'function') return
      if (Number(file.size) > WALLPAPER_MAX_BYTES) {
        setErrorText('图片大小不能超过 20 MB')
        return
      }
      setErrorText('')
      setImporting(true)
      Promise.resolve(onImportFile(file))
        .catch((error) => setErrorText(formatImportError(error)))
        .finally(() => setImporting(false))
    }

    function handleDelete(event, id) {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      if (!id || deletingId || typeof onDeleteCustom !== 'function') return
      setErrorText('')
      setDeletingId(id)
      Promise.resolve(onDeleteCustom(id))
        .catch((error) => setErrorText(formatImportError(error)))
        .finally(() => setDeletingId(''))
    }

    function handleDimChange(event) {
      const next = Number(event && event.currentTarget ? event.currentTarget.value : 0)
      if (!Number.isFinite(next)) return
      if (typeof onChangeDim === 'function') onChangeDim(next)
      if (dimTimerRef.current) clearTimeout(dimTimerRef.current)
      dimTimerRef.current = setTimeout(() => {
        dimTimerRef.current = 0
        if (typeof onCommitDim === 'function') onCommitDim(next)
      }, 180)
    }

    function handleDimCommit(event) {
      const next = Number(event && event.currentTarget ? event.currentTarget.value : config.dim)
      if (!Number.isFinite(next)) return
      if (dimTimerRef.current) {
        clearTimeout(dimTimerRef.current)
        dimTimerRef.current = 0
      }
      if (typeof onCommitDim === 'function') onCommitDim(next)
    }

    const activeKind = config.kind === 'custom' && config.customId ? 'custom' : 'preset'
    const activePreset = Number.isFinite(Number(config.preset)) ? Number(config.preset) : 0
    const activeCustomId = activeKind === 'custom' ? String(config.customId || '') : ''
    const dimValue = Number.isFinite(Number(config.dim)) ? Math.max(0, Math.min(60, Math.round(Number(config.dim)))) : 0

    const detached = Boolean(props && props.hideTrigger)
    if (detached && !presence.mounted) return null
    return h(
      'div',
      {
        className: 'fm-wallpaper-wrap' + (detached ? ' is-detached' : ''),
        ref: wrapRef,
        onClick: (event) => event.stopPropagation(),
      },
      detached
        ? null
        : h(
            'button',
            {
              type: 'button',
              className: 'fm-bar-btn' + (open ? ' fm-on' : ''),
              'data-fm-wallpaper-btn': '1',
              'aria-expanded': open ? 'true' : 'false',
              'aria-haspopup': 'dialog',
              title: '选择或导入桌面壁纸',
              onClick: (event) => {
                event.stopPropagation()
                if (typeof onToggleOpen === 'function') onToggleOpen()
              },
            },
            t('wallpaper'),
          ),
      presence.mounted
        ? h(
            'div',
            {
              className:
                'fm-wallpaper-popover' + (detached ? ' is-detached' : '') + (presence.closing ? ' is-closing' : ''),
              'data-fm-wallpaper-panel': '1',
              role: 'dialog',
              'aria-label': '壁纸面板',
            },
            h('input', {
              type: 'file',
              accept: WALLPAPER_ACCEPT,
              style: { display: 'none' },
              ref: inputRef,
              onChange: onFilePicked,
            }),
            h(
              'div',
              { className: 'fm-wallpaper-head' },
              h('strong', null, t('wallpaper')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-wallpaper-import-btn',
                  'data-fm-wallpaper-import': '1',
                  disabled: importing,
                  onClick: openPicker,
                },
                importing ? '导入中…' : '+ 导入图片',
              ),
            ),
            errorText ? h('div', { className: 'fm-wallpaper-error' }, errorText) : null,
            h(
              'div',
              { className: 'fm-wallpaper-section' },
              h('div', { className: 'fm-wallpaper-sec-title' }, '内置预设'),
              h(
                'div',
                { className: 'fm-wallpaper-grid' },
                WALLPAPER_PRESETS.map((preset) => {
                  const selected = activeKind === 'preset' && activePreset === preset.index
                  return h(
                    'button',
                    {
                      key: preset.id,
                      type: 'button',
                      className: 'fm-wallpaper-card' + (selected ? ' is-active' : ''),
                      'data-fm-wallpaper-preset': String(preset.index),
                      title: preset.name,
                      onClick: () => {
                        if (typeof onSelectPreset === 'function') onSelectPreset(preset.index)
                      },
                    },
                    h(
                      'span',
                      { className: 'fm-wallpaper-swatch', style: { background: preset.background } },
                      selected ? h('span', { className: 'fm-wallpaper-check', 'aria-hidden': 'true' }, '✓') : null,
                    ),
                    h('span', { className: 'fm-wallpaper-label' }, preset.name),
                  )
                }),
              ),
            ),
            h(
              'div',
              { className: 'fm-wallpaper-section' },
              h(
                'div',
                { className: 'fm-wallpaper-sec-title' },
                '自定义壁纸' + (customItems.length > 0 ? '（' + customItems.length + '）' : ''),
              ),
              customItems.length === 0
                ? h(
                    'div',
                    { className: 'fm-wallpaper-empty' },
                    '点击右上角「导入图片」添加本地壁纸（支持 PNG / JPG / WebP 等，上限 20 MB）',
                  )
                : h(
                    'div',
                    { className: 'fm-wallpaper-grid fm-wallpaper-custom-grid' },
                    customItems.map((item) => {
                      const selected = activeKind === 'custom' && activeCustomId === item.id
                      return h(
                        'div',
                        {
                          key: item.id,
                          className: 'fm-wallpaper-card' + (selected ? ' is-active' : ''),
                          'data-fm-wallpaper-custom': item.id,
                          role: 'button',
                          tabIndex: 0,
                          title: item.name,
                          onClick: () => {
                            if (typeof onSelectCustom === 'function') onSelectCustom(item.id)
                          },
                          onKeyDown: (event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              if (typeof onSelectCustom === 'function') onSelectCustom(item.id)
                            }
                          },
                        },
                        h(
                          'span',
                          { className: 'fm-wallpaper-swatch' },
                          h('img', {
                            className: 'fm-wallpaper-thumb',
                            src: item.url,
                            alt: item.name,
                            loading: 'lazy',
                            draggable: false,
                          }),
                          selected ? h('span', { className: 'fm-wallpaper-check', 'aria-hidden': 'true' }, '✓') : null,
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-wallpaper-del',
                              'data-fm-wallpaper-delete': item.id,
                              title: '删除壁纸',
                              disabled: deletingId === item.id,
                              onClick: (event) => handleDelete(event, item.id),
                            },
                            '✕',
                          ),
                        ),
                        h('span', { className: 'fm-wallpaper-label' }, item.name),
                      )
                    }),
                  ),
            ),
            h(
              'div',
              { className: 'fm-wallpaper-dim' },
              h(
                'div',
                { className: 'fm-wallpaper-dim-head' },
                h('span', null, '背景暗化'),
                h('span', { className: 'fm-wallpaper-dim-val' }, dimValue + '%'),
              ),
              h('input', {
                type: 'range',
                className: 'fm-wallpaper-slider',
                'data-fm-wallpaper-dim': '1',
                min: 0,
                max: 60,
                step: 1,
                value: dimValue,
                'aria-label': '背景暗化',
                onChange: handleDimChange,
                onPointerUp: handleDimCommit,
                onKeyUp: handleDimCommit,
              }),
            ),
          )
        : null,
    )
  }

  return { WallpaperControl }
}
