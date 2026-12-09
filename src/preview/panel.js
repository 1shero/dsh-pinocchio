// Right-hand preview panel: images, text/code, Markdown, PDF and Office.
import { buildSyntheticFileDiff, foldContextRuns, parseUnifiedDiff } from './diff-parser.js'
import { formatBytes, previewLanguage, isMarkdownName } from '../core/format.js'
import { baseName, dirName } from '../core/paths.js'
import { formatDate } from '../files/file-info.js'
import { folderGlyphSvg, workspacePathKey } from '../files/workspace-folders.js'
import { createMarkdownProvider } from '../markdown/provider.js'
import { headingSlug, resolveLocalPath } from '../markdown/render.js'
import { stepIndex } from '../nav-history.js'

const NAV_PROXIMITY_X = 140
const NAV_PROXIMITY_Y = 56

function normalizePathKey(value) {
  return String(value || '')
    .replace(/[\\/]+/g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase()
}

/**
 * Scroll a rendered file/folder item matching `targetPath` into the center of
 * the file-panel viewport. Returns `true` when the DOM item was found.
 */
export function scrollFileItemIntoView(bodyNode, targetPath, samePathFn) {
  if (!bodyNode || !targetPath || typeof bodyNode.querySelectorAll !== 'function') return false
  const match =
    typeof samePathFn === 'function'
      ? (left, right) => samePathFn(left, right)
      : (left, right) => normalizePathKey(left) === normalizePathKey(right)
  const nodes = bodyNode.querySelectorAll('[data-fm-flip-key]')
  for (const node of nodes) {
    if (!node || typeof node.getAttribute !== 'function') continue
    const key = node.getAttribute('data-fm-flip-key')
    if (!key || !match(key, targetPath)) continue
    if (typeof node.scrollIntoView === 'function') {
      try {
        node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
      } catch {
        node.scrollIntoView()
      }
    }
    return true
  }
  return false
}

function scrollPreviewAnchor(container, rawAnchor) {
  if (!container) return
  let decoded = String(rawAnchor || '')
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    /* Keep raw anchor when percent-encoding is malformed. */
  }
  const slug = headingSlug(decoded)
  if (!slug || slug === 'top') {
    if (typeof container.scrollTo === 'function') container.scrollTo({ top: 0, behavior: 'smooth' })
    else container.scrollTop = 0
    return
  }
  const headings =
    typeof container.querySelectorAll === 'function' ? container.querySelectorAll('[data-md-heading]') : []
  for (const node of headings) {
    const attr = node && typeof node.getAttribute === 'function' ? node.getAttribute('data-md-heading') : ''
    if (attr === slug) {
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
  }
  const lower = decoded.trim().toLowerCase()
  for (const node of headings) {
    const text = String((node && node.textContent) || '')
      .trim()
      .toLowerCase()
    if (text && (text === lower || headingSlug(text) === slug)) {
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
  }
}

function isMissingPreviewReason(raw) {
  const text = String(raw || '').trim()
  if (!text) return false
  return text === '文件或目录不存在' || /\bENOENT\b|no such file or directory/i.test(text)
}

function friendlyPreviewReason(raw) {
  if (isMissingPreviewReason(raw)) return '文件或目录不存在'
  return String(raw || '')
}

function renderPreviewNoticeIcon(h, kind) {
  const svgProps = {
    width: 24,
    height: 24,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }
  if (kind === 'missing') {
    return h(
      'svg',
      svgProps,
      h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
      h('path', { d: 'M14 2v6h6' }),
      h('path', { d: 'M9.5 12.5l5 5' }),
      h('path', { d: 'M14.5 12.5l-5 5' }),
    )
  }
  if (kind === 'dir') {
    return h(
      'svg',
      svgProps,
      h('path', { d: 'M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' }),
    )
  }
  return h(
    'svg',
    svgProps,
    h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
    h('path', { d: 'M14 2v6h6' }),
    h('path', { d: 'M12 11.5v3.5' }),
    h('circle', { cx: 12, cy: 17.5, r: 0.75, fill: 'currentColor', stroke: 'none' }),
  )
}

function renderNavArrow(h, dir) {
  return h(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
      className: 'fm-preview-nav-icon',
    },
    h('path', {
      d: dir < 0 ? 'M10 3.5L5.5 8L10 12.5' : 'M6 3.5L10.5 8L6 12.5',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function renderLocateIcon(h) {
  return h(
    'svg',
    {
      width: 13,
      height: 13,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
      className: 'fm-preview-nav-icon',
    },
    h('circle', {
      cx: 8,
      cy: 8,
      r: 4.2,
      stroke: 'currentColor',
      strokeWidth: 1.5,
    }),
    h('circle', {
      cx: 8,
      cy: 8,
      r: 1.15,
      fill: 'currentColor',
    }),
    h('path', {
      d: 'M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
    }),
  )
}

export function createPreviewPanel(deps) {
  const h = deps.h
  const React = deps.React || null
  const getState = deps.getState
  const previewActions = deps.previewActions
  const markdownProvider = deps.markdownProvider || createMarkdownProvider({ h })
  const primitives = deps.primitives || null
  const scrollMemory = deps.scrollMemory || null
  const patchWindow = deps.patchWindow
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : null
  const onStepHistory = typeof deps.onStepHistory === 'function' ? deps.onStepHistory : null
  const onLocateInFiles = typeof deps.onLocateInFiles === 'function' ? deps.onLocateInFiles : null
  const onLoadDiffFile = typeof deps.onLoadDiffFile === 'function' ? deps.onLoadDiffFile : null
  const onLoadDiffFiles = typeof deps.onLoadDiffFiles === 'function' ? deps.onLoadDiffFiles : null
  const onJumpToAiTurn = typeof deps.onJumpToAiTurn === 'function' ? deps.onJumpToAiTurn : null
  const onOpenFolderInWindow = typeof deps.onOpenFolderInWindow === 'function' ? deps.onOpenFolderInWindow : null
  const onAskAiFolder = typeof deps.onAskAiFolder === 'function' ? deps.onAskAiFolder : null
  const onExtractArchive = typeof deps.onExtractArchive === 'function' ? deps.onExtractArchive : null
  const onUpstreamStart = typeof deps.onUpstreamStart === 'function' ? deps.onUpstreamStart : null
  const onUpstreamOpenBoard = typeof deps.onUpstreamOpenBoard === 'function' ? deps.onUpstreamOpenBoard : null
  const onUpstreamListBoards = typeof deps.onUpstreamListBoards === 'function' ? deps.onUpstreamListBoards : null
  const onUpstreamOpenDiag = typeof deps.onUpstreamOpenDiag === 'function' ? deps.onUpstreamOpenDiag : null
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}

  /**
   * Whether the current text preview should wrap. Exported so the frame can put
   * the class on the panel shell while the content component renders the body.
   */
  function isPreviewWrapped(win, override) {
    const data = win && win.previewData
    const textName = data && data.kind === 'text' ? data.name : ''
    const isCode = Boolean(textName && (previewLanguage(textName) || isMarkdownName(textName)))
    return Boolean(textName && (override === undefined ? !isCode : override))
  }

  function PreviewPanel(props) {
    const win = props.win
    const useStateSafe = React && typeof React.useState === 'function' ? React.useState : null
    const useRefSafe = React && typeof React.useRef === 'function' ? React.useRef : null
    const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null
    const [navNear, setNavNear] = useStateSafe ? useStateSafe(false) : [false, () => {}]
    const [collapsedFiles, setCollapsedFiles] = useStateSafe ? useStateSafe({}) : [{}, () => {}]
    const [expandedFolds, setExpandedFolds] = useStateSafe ? useStateSafe({}) : [{}, () => {}]
    const [expandedHunks, setExpandedHunks] = useStateSafe ? useStateSafe({}) : [{}, () => {}]
    const [mdSourceMode, setMdSourceMode] = useStateSafe ? useStateSafe(false) : [false, () => {}]
    const [activeHitRange, setActiveHitRange] = useStateSafe ? useStateSafe(null) : [null, () => {}]
    const [upstreamPopOpen, setUpstreamPopOpen] = useStateSafe ? useStateSafe(false) : [false, () => {}]
    const [upstreamHistory, setUpstreamHistory] = useStateSafe ? useStateSafe([]) : [[], () => {}]
    const [upstreamDraft, setUpstreamDraft] = useStateSafe ? useStateSafe('') : ['', () => {}]
    const bodyRef = useRefSafe ? useRefSafe(null) : { current: null }
    const upstreamTarget =
      win && win.previewTargetLine && typeof win.previewTargetLine === 'object' ? win.previewTargetLine : null
    const upstreamTargetMatches = Boolean(
      upstreamTarget &&
      win &&
      win.previewPath &&
      normalizePathKey(upstreamTarget.path) === normalizePathKey(win.previewPath),
    )
    const rawDiffData =
      win && win.previewDiffData && typeof win.previewDiffData === 'object' ? win.previewDiffData : null
    const isShowingDiffNow = Boolean(win && win.previewOn && rawDiffData && rawDiffData.mode !== 'file')
    const targetStartLineNum = Math.max(0, Math.floor(Number(rawDiffData && rawDiffData.targetStartLine) || 0))
    const targetEndLineNum = Math.max(
      targetStartLineNum,
      Math.floor(Number(rawDiffData && rawDiffData.targetEndLine) || targetStartLineNum),
    )
    const previewScrollKey =
      win && win.id
        ? 'preview|' + win.id + '|' + String(win.previewPath || (rawDiffData && rawDiffData.relPath) || '')
        : ''
    if (useEffectSafe && scrollMemory && previewScrollKey) {
      useEffectSafe(() => {
        const body = bodyRef.current
        if (!body) return
        const saved = scrollMemory.get(previewScrollKey)
        if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0 && Math.abs(body.scrollTop - saved) > 1) {
          body.scrollTop = saved
        }
      }, [previewScrollKey, Boolean(win && win.previewData), Boolean(rawDiffData && !rawDiffData.loading)])
    }
    if (useEffectSafe) {
      useEffectSafe(() => {
        if (!isShowingDiffNow || !rawDiffData || rawDiffData.loading || targetStartLineNum <= 0) return
        const body = bodyRef.current
        if (!body || typeof body.querySelector !== 'function') return
        const targetEl = body.querySelector('[data-diff-target="1"]')
        if (targetEl && typeof targetEl.scrollIntoView === 'function') {
          try {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
          } catch {
            targetEl.scrollIntoView()
          }
        }
      }, [
        isShowingDiffNow,
        rawDiffData && rawDiffData.path,
        rawDiffData && rawDiffData.commit,
        rawDiffData && rawDiffData.fromCommit,
        rawDiffData && rawDiffData.toCommit,
        rawDiffData && rawDiffData.loading,
        targetStartLineNum,
        targetEndLineNum,
      ])
      useEffectSafe(() => {
        setMdSourceMode(false)
        setUpstreamPopOpen(false)
      }, [win && win.previewPath])
      useEffectSafe(() => {
        if (!upstreamTargetMatches || !upstreamTarget || (win && win.previewLoading)) return undefined
        const lineStart = Math.max(1, Math.round(Number(upstreamTarget.lineStart) || 1))
        const lineEnd = Math.max(lineStart, Math.round(Number(upstreamTarget.lineEnd) || lineStart))
        setActiveHitRange({ start: lineStart, end: lineEnd, nonce: upstreamTarget.nonce || 0 })

        const body = bodyRef.current
        const isMdRendered = Boolean(
          win &&
          win.previewData &&
          win.previewData.kind === 'text' &&
          isMarkdownName(win.previewData.name) &&
          !mdSourceMode,
        )
        const hitNodes = []
        const timerScroll = setTimeout(() => {
          if (!body || typeof body.querySelector !== 'function') return
          if (isMdRendered) {
            const rawQuote = String(upstreamTarget.quote || '').trim()
            const needle = rawQuote.length > 36 ? rawQuote.slice(0, 36) : rawQuote
            if (needle) {
              const blocks = body.querySelectorAll(
                '.fm-preview-md p, .fm-preview-md li, .fm-preview-md h1, .fm-preview-md h2, .fm-preview-md h3, .fm-preview-md h4, .fm-preview-md blockquote, .fm-preview-md pre, .fm-preview-md tr',
              )
              for (const node of blocks) {
                if (node && typeof node.textContent === 'string' && node.textContent.includes(needle)) {
                  if (typeof node.scrollIntoView === 'function') {
                    try {
                      node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
                    } catch {
                      node.scrollIntoView()
                    }
                  }
                  if (node.classList && typeof node.classList.add === 'function') {
                    node.classList.add('is-upstream-line-hit')
                    hitNodes.push(node)
                  }
                  break
                }
              }
            }
          } else {
            const targetEl = body.querySelector(`[data-line="${lineStart}"]`)
            if (targetEl && typeof targetEl.scrollIntoView === 'function') {
              try {
                targetEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
              } catch {
                targetEl.scrollIntoView()
              }
            }
          }
        }, 40)
        const timerClear = setTimeout(() => {
          setActiveHitRange(null)
          for (const node of hitNodes) {
            if (node && node.classList && typeof node.classList.remove === 'function') {
              node.classList.remove('is-upstream-line-hit')
            }
          }
        }, 2200)
        return () => {
          clearTimeout(timerScroll)
          clearTimeout(timerClear)
          for (const node of hitNodes) {
            if (node && node.classList && typeof node.classList.remove === 'function') {
              node.classList.remove('is-upstream-line-hit')
            }
          }
        }
      }, [
        upstreamTargetMatches,
        upstreamTarget && upstreamTarget.lineStart,
        upstreamTarget && upstreamTarget.lineEnd,
        upstreamTarget && upstreamTarget.quote,
        upstreamTarget && upstreamTarget.nonce,
        mdSourceMode,
        Boolean(win && win.previewLoading),
        Boolean(win && win.previewData),
      ])
    }
    if (!win.previewOn) return null
    // Component switched off: never render the panel even if state remembers it.
    if (!(getState().info && getState().info.preview)) return null
    const data = win.previewData
    const diffData = win.previewDiffData && typeof win.previewDiffData === 'object' ? win.previewDiffData : null
    const diffMode = diffData ? (diffData.mode === 'file' ? 'file' : 'diff') : ''
    const showingDiff = Boolean(diffData && diffMode === 'diff')
    // Either a rendered first page (has pages) or an oversized PDF (kind pdf).
    const isPdfData = Boolean(!showingDiff && data && (data.kind === 'pdf' || (data.pages && !data.office)))
    const isOfficeData = Boolean(!showingDiff && data && data.office)
    const reason = showingDiff ? diffData.error || '' : win.previewError || (data && data.reason) || ''
    const displayReason = friendlyPreviewReason(reason)
    const noticeKind = isMissingPreviewReason(reason) ? 'missing' : displayReason.indexOf('目录') >= 0 ? 'dir' : 'error'
    const wrapped = isPreviewWrapped(win, props.wrap)
    const titleName = showingDiff
      ? diffData.path || 'Git Diff'
      : data && data.kind === 'multi'
        ? '已选 ' + (Number(data.count) || 0) + ' 项'
        : data
          ? data.name
          : win.previewPath
            ? baseName(win.previewPath)
            : '预览'

    const history = Array.isArray(win.previewHistory) ? win.previewHistory : []
    const historyIndex = typeof win.previewHistoryIndex === 'number' ? win.previewHistoryIndex : -1
    const backIdx = stepIndex(history, historyIndex, -1)
    const fwdIdx = stepIndex(history, historyIndex, 1)
    const canBack = backIdx >= 0 && Boolean(onStepHistory)
    const canFwd = fwdIdx >= 0 && Boolean(onStepHistory)
    const locatePath = typeof win.previewPath === 'string' ? win.previewPath.trim() : ''
    const canLocate = Boolean(locatePath && onLocateInFiles)
    const hasNav = canBack || canFwd || canLocate
    const backTarget = canBack ? history[backIdx] : ''
    const fwdTarget = canFwd ? history[fwdIdx] : ''
    const previewCwd = dirName(win.previewPath || win.path || '')

    const onStagePointerMove = (event) => {
      if (
        !hasNav ||
        !event ||
        !event.currentTarget ||
        typeof event.currentTarget.getBoundingClientRect !== 'function'
      ) {
        return
      }
      const rect = event.currentTarget.getBoundingClientRect()
      const near = event.clientX - rect.left <= NAV_PROXIMITY_X && event.clientY - rect.top <= NAV_PROXIMITY_Y
      if (near !== navNear) setNavNear(near)
    }

    const onOpenMarkdownLink = (linkPath) => {
      if (!onPreviewFile) return
      const resolved = resolveLocalPath(previewCwd, linkPath)
      if (!resolved) return
      Promise.resolve(onPreviewFile(win.id, resolved)).catch(() => {})
    }

    const onAnchorClick = (anchor) => {
      scrollPreviewAnchor(bodyRef.current, anchor)
    }

    const navButtons = []
    if (canBack) {
      navButtons.push(
        h(
          'button',
          {
            key: 'back',
            type: 'button',
            className: 'fm-preview-nav-btn',
            'data-preview-nav': 'back',
            title: '返回：' + (baseName(backTarget) || backTarget),
            'aria-label': '返回 ' + (baseName(backTarget) || backTarget),
            onClick: (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              onStepHistory(win.id, -1)
            },
          },
          renderNavArrow(h, -1),
        ),
      )
    }
    if (canLocate) {
      navButtons.push(
        h(
          'button',
          {
            key: 'locate',
            type: 'button',
            className: 'fm-preview-nav-btn',
            'data-preview-nav': 'locate',
            title: '在文件面板中定位：' + (baseName(locatePath) || locatePath),
            'aria-label': '在文件面板中定位 ' + (baseName(locatePath) || locatePath),
            onClick: (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              onLocateInFiles(win.id, locatePath)
            },
          },
          renderLocateIcon(h),
        ),
      )
    }
    if (canFwd) {
      navButtons.push(
        h(
          'button',
          {
            key: 'forward',
            type: 'button',
            className: 'fm-preview-nav-btn',
            'data-preview-nav': 'forward',
            title: '前进：' + (baseName(fwdTarget) || fwdTarget),
            'aria-label': '前进 ' + (baseName(fwdTarget) || fwdTarget),
            onClick: (event) => {
              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
              onStepHistory(win.id, 1)
            },
          },
          renderNavArrow(h, 1),
        ),
      )
    }
    const navPillChildren = []
    for (let i = 0; i < navButtons.length; i += 1) {
      if (i > 0)
        navPillChildren.push(h('span', { key: 'div-' + i, className: 'fm-preview-nav-div', 'aria-hidden': 'true' }))
      navPillChildren.push(navButtons[i])
    }

    const navPill = hasNav
      ? h(
          'div',
          {
            className: 'fm-preview-nav-float',
            'data-visible': navNear ? '1' : '0',
            onPointerEnter: () => {
              if (!navNear) setNavNear(true)
            },
          },
          h('div', { className: 'fm-preview-nav-pill', role: 'group', 'aria-label': '预览导航' }, ...navPillChildren),
        )
      : null

    return [
      h(
        'div',
        {
          key: 'head',
          className: 'fm-preview-head',
          onContextMenu: (event) => {
            if (event) {
              if (typeof event.preventDefault === 'function') event.preventDefault()
              if (typeof event.stopPropagation === 'function') event.stopPropagation()
            }
          },
          onPointerLeave: () => {
            if (navNear) setNavNear(false)
          },
        },
        h(
          'span',
          {
            className: 'fm-preview-title',
            title: win.previewPath || titleName,
            onPointerEnter: () => {
              if (hasNav && !navNear) setNavNear(true)
            },
          },
          titleName,
        ),
        h('span', { className: 'fm-spacer' }),
        diffData && (diffData.relPath || diffMode === 'file')
          ? h(
              'div',
              { className: 'fm-preview-tabs', role: 'tablist', 'aria-label': 'Diff 与全文切换' },
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': diffMode === 'diff' ? 'true' : 'false',
                  className: diffMode === 'diff' ? 'active' : undefined,
                  onClick: () =>
                    patchWindow(win.id, {
                      previewDiffData: Object.assign({}, diffData, { mode: 'diff' }),
                    }),
                },
                'Diff 视图',
              ),
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': diffMode === 'file' ? 'true' : 'false',
                  className: diffMode === 'file' ? 'active' : undefined,
                  onClick: () => {
                    patchWindow(win.id, {
                      previewDiffData: Object.assign({}, diffData, { mode: 'file' }),
                    })
                    if (onPreviewFile && (diffData.fullPath || diffData.relPath)) {
                      const direct = String(diffData.fullPath || '').trim()
                      let fullPath = direct
                      if (!fullPath) {
                        const rel = String(diffData.relPath || '').trim()
                        if (/^(?:[a-z]:[\\/]|[\\/]{1,2})/i.test(rel)) {
                          fullPath = rel
                        } else {
                          const baseDir =
                            diffData.pathScope === 'repo' ? diffData.gitRoot || diffData.rootPath : diffData.rootPath
                          const root = String(baseDir || '').replace(/[\\/]+$/, '')
                          const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
                          fullPath = root ? root + sep + rel.split(/[\\/]+/).join(sep) : rel
                        }
                      }
                      Promise.resolve(onPreviewFile(win.id, fullPath, { keepDiffData: true })).catch(() => {})
                    }
                  },
                },
                '文件全文',
              ),
            )
          : null,
        !showingDiff && data && data.kind !== 'dir' && data.kind !== 'multi' && data.size
          ? h('span', { className: 'fm-preview-size' }, formatBytes(data.size))
          : null,
        // PDFs render one page at a time; say which one out of how many.
        !showingDiff && data && data.pages
          ? h('span', { className: 'fm-preview-size' }, '第 ' + (data.page || 1) + '/' + data.pages + ' 页')
          : null,
        !showingDiff && data && data.kind === 'text' && isMarkdownName(data.name)
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-preview-toggle' + (mdSourceMode ? ' active' : ''),
                'data-preview-md-source': '1',
                title: mdSourceMode ? '切回 Markdown 渲染视图' : '查看源码与精确行号',
                onClick: () => setMdSourceMode((v) => !v),
              },
              mdSourceMode ? '渲染态' : '原行号',
            )
          : null,
        // Every text preview can switch wrapping, including plain text.
        !showingDiff && data && data.kind === 'text'
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-preview-toggle' + (wrapped ? ' active' : ''),
                title: wrapped ? '关闭自动换行' : '自动换行（长行不再需要横向滚动）',
                onClick: () => patchWindow(win.id, { previewWrap: !wrapped }),
              },
              wrapped ? '换行 ✓' : '换行',
            )
          : null,
        // Mainline B1 Upstream Evidence Board toolbar trigger (gated by info.upstream).
        Boolean(getState().info && getState().info.upstream)
          ? h(
              'div',
              { className: 'fm-preview-upstream-wrap' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-preview-toggle fm-preview-upstream-btn' + (upstreamPopOpen ? ' active' : ''),
                  'data-preview-upstream-btn': '1',
                  title: '溯流 · 证据墙（对当前文件溯流或查看历史）',
                  'aria-label': '溯流 · 证据墙',
                  'aria-expanded': upstreamPopOpen ? 'true' : 'false',
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    const nextOpen = !upstreamPopOpen
                    setUpstreamPopOpen(nextOpen)
                    if (nextOpen && onUpstreamListBoards) {
                      Promise.resolve(onUpstreamListBoards(win.previewPath || ''))
                        .then((list) => setUpstreamHistory(Array.isArray(list) ? list : []))
                        .catch(() => setUpstreamHistory([]))
                    }
                  },
                },
                '🌊',
              ),
              upstreamPopOpen
                ? h(
                    'div',
                    {
                      className: 'fm-preview-upstream-pop',
                      'data-preview-upstream-pop': '1',
                      onPointerDown: (e) => e && e.stopPropagation && e.stopPropagation(),
                      onClick: (e) => e && e.stopPropagation && e.stopPropagation(),
                    },
                    h(
                      'div',
                      { className: 'fm-preview-upstream-pop-head' },
                      h('span', null, '🌊 溯流 · 证据墙'),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'fm-preview-upstream-close',
                          onClick: () => setUpstreamPopOpen(false),
                        },
                        '×',
                      ),
                    ),
                    h(
                      'form',
                      {
                        className: 'fm-preview-upstream-form',
                        onSubmit: (event) => {
                          if (event && typeof event.preventDefault === 'function') event.preventDefault()
                          if (!onUpstreamStart) return
                          const question = String(upstreamDraft || '').trim()
                          setUpstreamPopOpen(false)
                          setUpstreamDraft('')
                          onUpstreamStart({
                            originSurface: 'preview',
                            originWindowId: win.id,
                            workspaceRoot: win.path || previewCwd,
                            originFilePath: win.previewPath || '',
                            originFileName: titleName,
                            selectedText: data && data.kind === 'text' ? String(data.text || '').slice(0, 2400) : '',
                            originPrompt: question,
                          })
                        },
                      },
                      h('input', {
                        type: 'text',
                        className: 'fm-preview-upstream-input',
                        placeholder: '对当前文件提个问题，或直接回车溯流…',
                        value: upstreamDraft,
                        onChange: (e) => setUpstreamDraft(e && e.target ? e.target.value : ''),
                      }),
                      h('button', { type: 'submit', className: 'fm-preview-upstream-go', title: '开始溯流' }, '溯流'),
                    ),
                    h(
                      'div',
                      { className: 'fm-preview-upstream-hist' },
                      upstreamHistory.length > 0
                        ? upstreamHistory.slice(0, 8).map((item) =>
                            h(
                              'button',
                              {
                                key: item.boardId,
                                type: 'button',
                                className: 'fm-preview-upstream-hist-row' + (item.sameFile ? ' is-same-file' : ''),
                                onClick: () => {
                                  setUpstreamPopOpen(false)
                                  if (onUpstreamOpenBoard) onUpstreamOpenBoard(item.boardId, win.id)
                                },
                              },
                              h('span', { className: 'fm-preview-upstream-hist-title' }, item.title || '溯流证据墙'),
                              h(
                                'span',
                                { className: 'fm-preview-upstream-hist-meta' },
                                (item.sameFile
                                  ? '当前文件 · '
                                  : item.originFileName
                                    ? item.originFileName + ' · '
                                    : '') + `${Number(item.nodeCount) || 0} 节点`,
                              ),
                            ),
                          )
                        : h('div', { className: 'fm-preview-upstream-empty' }, '暂无溯流历史证据墙'),
                    ),
                    onUpstreamOpenDiag
                      ? h(
                          'div',
                          { className: 'fm-preview-upstream-foot' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'fm-preview-upstream-diag-btn',
                              'data-preview-upstream-diag': '1',
                              onClick: () => {
                                setUpstreamPopOpen(false)
                                onUpstreamOpenDiag({ cwd: win.path || previewCwd })
                              },
                            },
                            '🩺 诊断与清零',
                          ),
                        )
                      : null,
                  )
                : null,
            )
          : null,
        // Offer the browser's own PDF viewer: selectable text, zoom, paging.
        isPdfData
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-preview-toggle' + (win.previewPdfUrl ? ' active' : ''),
                title: win.previewPdfUrl ? '切回首页图片' : '用浏览器内置阅读器打开（可选中文字）',
                onClick: () => {
                  previewActions.togglePdfViewer(win.id).catch(() => {})
                },
              },
              win.previewPdfUrl ? '图片' : '原始 PDF',
            )
          : null,
        // Make the viewer the default for every PDF (persisted to settings.json).
        isPdfData
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-preview-toggle' + (getState().settings.preview.rawPdf ? ' active' : ''),
                title: getState().settings.preview.rawPdf ? '不再自动打开阅读器' : '以后所有 PDF 都直接打开阅读器',
                onClick: () => {
                  previewActions.toggleRawPdfDefault().catch(() => {})
                },
              },
              getState().settings.preview.rawPdf ? '默认：阅读器' : '设为默认',
            )
          : null,
        // Single-unit panel: cancelling the unit means hiding the panel (§5.2).
        props.onCancel
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-preview-toggle',
                title: '取消会话',
                onClick: () => props.onCancel(),
              },
              '×',
            )
          : null,
        // Office documents can be converted on demand: open the full PDF.
        isOfficeData
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-preview-toggle' + (win.previewPdfUrl ? ' active' : ''),
                title: win.previewPdfUrl ? '切回首页预览' : '把整份文档转成 PDF 打开（全部页面）',
                onClick: () => {
                  previewActions.toggleOfficeViewer(win.id).catch(() => {})
                },
              },
              win.previewPdfUrl ? '首页' : '完整文档',
            )
          : null,
      ),
      h(
        'div',
        {
          key: 'stage',
          className: 'fm-preview-stage',
          onPointerMove: onStagePointerMove,
          onPointerLeave: () => {
            if (navNear) setNavNear(false)
          },
        },
        navPill,
        h(
          'div',
          {
            className: 'fm-preview-body',
            ref: bodyRef,
            onScroll: (event) => {
              if (scrollMemory && previewScrollKey && event && event.currentTarget) {
                scrollMemory.set(previewScrollKey, Number(event.currentTarget.scrollTop) || 0)
              }
            },
          },
          showingDiff
            ? diffData.loading
              ? h('div', { className: 'fm-note' }, '正在加载 Git Diff…')
              : diffData.error
                ? h(
                    'div',
                    { className: 'fm-preview-empty', 'data-preview-state': 'error' },
                    h('div', { className: 'fm-preview-empty-icon' }, renderPreviewNoticeIcon(h, 'error')),
                    h('div', { className: 'fm-preview-empty-text' }, diffData.error),
                  )
                : (() => {
                    const isManifestMode = Boolean(diffData.manifestMode && Array.isArray(diffData.manifestFiles))
                    const filePatches =
                      diffData.filePatches && typeof diffData.filePatches === 'object' ? diffData.filePatches : {}

                    if (isManifestMode && diffData.manifestFiles.length === 0) {
                      return h('div', { className: 'fm-note' }, '该提交无文件差异')
                    }

                    const openOriginalFile = (fileRel) => {
                      if (!onPreviewFile || !fileRel) return
                      const baseDir =
                        diffData.pathScope === 'repo' ? diffData.gitRoot || diffData.rootPath : diffData.rootPath
                      const root = String(baseDir || '').replace(/[\\/]+$/, '')
                      const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
                      const fullPath = root
                        ? root +
                          sep +
                          String(fileRel)
                            .split(/[\\/]+/)
                            .join(sep)
                        : fileRel
                      patchWindow(win.id, {
                        previewDiffData: Object.assign({}, diffData, { relPath: fileRel, mode: 'file' }),
                      })
                      Promise.resolve(onPreviewFile(win.id, fullPath, { keepDiffData: true })).catch(() => {})
                    }

                    const defaultManifestExpandedSet = isManifestMode
                      ? new Set(
                          diffData.manifestFiles
                            .filter((f) => f && f.file && !f.generated && !f.binary)
                            .slice(0, 3)
                            .map((f) => f.file),
                        )
                      : null

                    const patchFiles = isManifestMode ? [] : parseUnifiedDiff(diffData.unifiedDiff, diffData.path)
                    const hasNativeDiffBlock = Boolean(
                      !isManifestMode &&
                      primitives &&
                      typeof primitives.DiffBlock === 'function' &&
                      Array.isArray(diffData.diffs) &&
                      diffData.diffs.length > 0,
                    )
                    const syntheticFiles =
                      !isManifestMode &&
                      patchFiles.length === 0 &&
                      !hasNativeDiffBlock &&
                      Array.isArray(diffData.diffs) &&
                      diffData.diffs.length > 0
                        ? diffData.diffs.map(buildSyntheticFileDiff).filter(Boolean)
                        : []
                    const structuredFiles = isManifestMode
                      ? diffData.manifestFiles.map((mf) => {
                          const patchEntry = filePatches[mf.file] || null
                          const parsedForFile =
                            patchEntry && patchEntry.status === 'loaded' && patchEntry.unifiedDiff
                              ? parseUnifiedDiff(patchEntry.unifiedDiff, mf.file)
                              : []
                          const parsedPrimary = parsedForFile[0] || null
                          const loadState = mf.binary
                            ? 'binary'
                            : patchEntry && patchEntry.status
                              ? patchEntry.status
                              : 'idle'
                          return {
                            file: mf.file,
                            oldFile: mf.oldFile || '',
                            status: mf.status || 'M',
                            added: Number(mf.added) || 0,
                            removed: Number(mf.removed) || 0,
                            binary: Boolean(mf.binary || (patchEntry && patchEntry.binary)),
                            generated: Boolean(mf.generated),
                            isPureAddOrDelete: Boolean(
                              mf.status === 'A' ||
                              mf.status === 'D' ||
                              (patchEntry && patchEntry.isPureAddOrDelete) ||
                              (parsedPrimary && parsedPrimary.isPureAddOrDelete),
                            ),
                            loadState,
                            loadError: (patchEntry && patchEntry.error) || '',
                            truncated: Boolean(patchEntry && patchEntry.truncated),
                            hunks: parsedPrimary && Array.isArray(parsedPrimary.hunks) ? parsedPrimary.hunks : [],
                            rawPatch: (patchEntry && patchEntry.unifiedDiff) || '',
                            defaultExpanded: Boolean(
                              defaultManifestExpandedSet && defaultManifestExpandedSet.has(mf.file),
                            ),
                            isManifestItem: true,
                          }
                        })
                      : (patchFiles.length > 0 ? patchFiles : syntheticFiles).map((df) =>
                          Object.assign({}, df, {
                            status: '',
                            oldFile: '',
                            binary: Boolean(diffData.binary),
                            generated: false,
                            loadState: diffData.binary ? 'binary' : 'loaded',
                            loadError: '',
                            truncated: Boolean(diffData.truncated),
                            rawPatch: diffData.unifiedDiff || '',
                            defaultExpanded: false,
                            isManifestItem: false,
                          }),
                        )

                    const renderPhaseDiffBanner = () => {
                      const scope = String(diffData.scope || '')
                      if (scope !== 'chapter-cumulative' && scope !== 'latest-turn-fallback') return null
                      const touched = Array.isArray(diffData.touchedTurns)
                        ? diffData.touchedTurns.map((n) => Number(n) || 0).filter((n) => n > 0)
                        : []
                      return h(
                        'div',
                        {
                          className: 'fm-diff-phase-banner' + (scope === 'latest-turn-fallback' ? ' is-fallback' : ''),
                          'data-diff-phase-scope': scope,
                        },
                        h(
                          'span',
                          { className: 'fm-diff-phase-badge' },
                          scope === 'latest-turn-fallback' ? '回退末次改动轮' : '整章累计净 Diff',
                        ),
                        diffData.chapterTitle
                          ? h('span', { className: 'fm-diff-phase-title' }, String(diffData.chapterTitle))
                          : null,
                        touched.length > 0
                          ? h(
                              'span',
                              { className: 'fm-diff-phase-turns' },
                              h('span', { className: 'fm-diff-phase-turns-lbl' }, '涉及轮次：'),
                              touched.map((tNum) =>
                                h(
                                  'button',
                                  {
                                    key: 'tt-' + tNum,
                                    type: 'button',
                                    className: 'fm-diff-turn-chip',
                                    'data-diff-jump-turn': String(tNum),
                                    onClick: () => onJumpToAiTurn && onJumpToAiTurn(win.id, tNum),
                                  },
                                  `#${tNum}`,
                                ),
                              ),
                            )
                          : null,
                      )
                    }
                    if (structuredFiles.length > 0) {
                      const diffScope =
                        diffData.diffScope ||
                        `${diffData.commit || ''}|${diffData.fromCommit || ''}..${diffData.toCommit || ''}|${diffData.path || ''}`
                      const targetStart = targetStartLineNum
                      const targetEnd = targetEndLineNum
                      const targetLabel = String(diffData.targetLabel || '').trim()
                      const rangeBadge =
                        diffData.fromCommit && diffData.toCommit && diffData.fromCommit !== diffData.toCommit
                          ? `${String(diffData.fromCommit).slice(0, 7)}..${String(diffData.toCommit).slice(0, 7)}`
                          : diffData.commit
                            ? String(diffData.commit).slice(0, 7)
                            : ''
                      const lineMatchesTarget = (ln) => {
                        if (!targetStart || !ln) return false
                        const newNo = Number(ln.newNo) || 0
                        const oldNo = Number(ln.oldNo) || 0
                        if (newNo > 0 && newNo >= targetStart && newNo <= targetEnd) return true
                        if (newNo === 0 && oldNo > 0 && oldNo >= targetStart && oldNo <= targetEnd) return true
                        return false
                      }
                      const listContainsTarget = (lines) =>
                        Boolean(
                          targetStart &&
                          Array.isArray(lines) &&
                          lines.some((ln) =>
                            ln && ln.type === 'fold' ? listContainsTarget(ln.hiddenLines) : lineMatchesTarget(ln),
                          ),
                        )
                      const fileContainsTarget = (df) =>
                        Boolean(
                          targetStart &&
                          df &&
                          Array.isArray(df.hunks) &&
                          df.hunks.some((hk) => listContainsTarget(hk.lines)),
                        )
                      const isFileCollapsed = (fileKey, fIdx, df) => {
                        if (Object.prototype.hasOwnProperty.call(collapsedFiles, fileKey)) {
                          return Boolean(collapsedFiles[fileKey])
                        }
                        if (df.isManifestItem) {
                          return !df.defaultExpanded
                        }
                        if (fileContainsTarget(df)) return false
                        return structuredFiles.length > 4 && fIdx >= 3
                      }
                      const toggleFile = (fileKey, fIdx, df) => {
                        const cur = isFileCollapsed(fileKey, fIdx, df)
                        const nextCollapsed = !cur
                        setCollapsedFiles((prev) => Object.assign({}, prev, { [fileKey]: nextCollapsed }))
                        if (
                          !nextCollapsed &&
                          df.isManifestItem &&
                          !df.binary &&
                          (df.loadState === 'idle' || df.loadState === 'error') &&
                          onLoadDiffFile
                        ) {
                          Promise.resolve(onLoadDiffFile(win.id, df.file, { expectedScope: diffData.diffScope })).catch(
                            () => {},
                          )
                        }
                      }
                      const BATCH_EXPAND_MAX = 10
                      const setAllFilesCollapsed = (collapsed) => {
                        const next = {}
                        if (collapsed || !isManifestMode) {
                          structuredFiles.forEach((df, idx) => {
                            next[`${diffScope}|${df.file}:${idx}`] = collapsed
                          })
                          setCollapsedFiles(next)
                          return
                        }
                        const unloadedHandwritten = []
                        let skippedNonHandwritten = 0
                        structuredFiles.forEach((df, idx) => {
                          const fKey = `${diffScope}|${df.file}:${idx}`
                          if (df.loadState === 'loaded' || df.loadState === 'loading') {
                            next[fKey] = false
                            return
                          }
                          if (df.generated || df.binary) {
                            skippedNonHandwritten += 1
                            next[fKey] = true
                            return
                          }
                          unloadedHandwritten.push({ df, fKey })
                        })
                        const batchTargets = unloadedHandwritten.slice(0, BATCH_EXPAND_MAX)
                        const overflowHandwritten = Math.max(0, unloadedHandwritten.length - batchTargets.length)
                        for (const item of batchTargets) next[item.fKey] = false
                        for (const item of unloadedHandwritten.slice(BATCH_EXPAND_MAX)) next[item.fKey] = true
                        setCollapsedFiles((prev) => Object.assign({}, prev, next))

                        const pathsToLoad = batchTargets.map((item) => item.df.file)
                        if (pathsToLoad.length > 0) {
                          if (onLoadDiffFiles) {
                            Promise.resolve(
                              onLoadDiffFiles(win.id, pathsToLoad, {
                                expectedScope: diffData.diffScope,
                                concurrency: 3,
                              }),
                            ).catch(() => {})
                          } else if (onLoadDiffFile) {
                            for (const p of pathsToLoad) {
                              Promise.resolve(onLoadDiffFile(win.id, p, { expectedScope: diffData.diffScope })).catch(
                                () => {},
                              )
                            }
                          }
                        }
                        if (overflowHandwritten > 0) {
                          setTip(
                            `已批量加载前 ${BATCH_EXPAND_MAX} 个手写文件（其余 ${overflowHandwritten} 个手写文件可单独点击加载）`,
                          )
                        } else if (skippedNonHandwritten > 0) {
                          setTip(
                            `已展开手写文件（已跳过 ${skippedNonHandwritten} 个构建产物/二进制文件，可单独点击查看）`,
                          )
                        }
                      }
                      const renderDiffLineRow = (ln, key) => {
                        if (ln.type === 'fold') {
                          const foldKey = `${key}:${ln.id}`
                          if (expandedFolds[foldKey] || listContainsTarget(ln.hiddenLines)) {
                            return ln.hiddenLines.map((sub, sIdx) => renderDiffLineRow(sub, `${foldKey}:${sIdx}`))
                          }
                          return h(
                            'button',
                            {
                              key: foldKey,
                              type: 'button',
                              className: 'fm-diff-fold-btn',
                              onClick: () => setExpandedFolds((prev) => Object.assign({}, prev, { [foldKey]: true })),
                            },
                            `⋯ 展开 ${ln.hiddenLines.length} 行未改动上下文`,
                          )
                        }
                        const prefix = ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '
                        const isTarget = lineMatchesTarget(ln)
                        const anchorLine =
                          ln.newNo !== '' && ln.newNo != null
                            ? ln.newNo
                            : ln.oldNo !== '' && ln.oldNo != null
                              ? ln.oldNo
                              : undefined
                        return h(
                          'div',
                          {
                            key,
                            className: `fm-diff-line ${ln.type}${isTarget ? ' fm-diff-line-target' : ''}`,
                            'data-line': anchorLine != null ? String(anchorLine) : undefined,
                            'data-diff-target': isTarget ? '1' : undefined,
                          },
                          h('span', { className: 'fm-diff-ln' }, ln.oldNo !== '' ? String(ln.oldNo) : ''),
                          h('span', { className: 'fm-diff-ln' }, ln.newNo !== '' ? String(ln.newNo) : ''),
                          h('span', { className: 'fm-diff-code' }, `${prefix} ${ln.text}`),
                        )
                      }

                      const generatedCount = isManifestMode ? structuredFiles.filter((f) => f.generated).length : 0
                      const totalShownCount =
                        isManifestMode && Number(diffData.totalFileCount) > structuredFiles.length
                          ? Number(diffData.totalFileCount)
                          : structuredFiles.length
                      const showToolbar = structuredFiles.length > 1 || targetStart > 0 || Boolean(rangeBadge)
                      return h(
                        'div',
                        { className: 'fm-diff-wrap', 'data-diff-manifest': isManifestMode ? '1' : undefined },
                        renderPhaseDiffBanner(),
                        showToolbar
                          ? h(
                              'div',
                              { className: 'fm-diff-toolbar' },
                              h(
                                'div',
                                { className: 'fm-diff-toolbar-meta' },
                                structuredFiles.length > 1 || isManifestMode
                                  ? h(
                                      'span',
                                      { className: 'fm-preview-size' },
                                      `共 ${totalShownCount} 个变更文件${generatedCount > 0 ? `（含 ${generatedCount} 个构建产物）` : ''}`,
                                    )
                                  : null,
                                rangeBadge
                                  ? h('span', { className: 'fm-diff-target-pill is-commit' }, `⎇ ${rangeBadge}`)
                                  : null,
                                targetStart > 0
                                  ? h(
                                      'span',
                                      { className: 'fm-diff-target-pill', title: targetLabel || undefined },
                                      `定位 L${targetStart}${targetEnd > targetStart ? '–L' + targetEnd : ''}${targetLabel ? ' · ' + targetLabel : ''}`,
                                    )
                                  : null,
                              ),
                              structuredFiles.length > 1
                                ? h(
                                    'div',
                                    { className: 'fm-diff-toolbar-btns' },
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'fm-preview-toggle',
                                        'data-diff-action': 'expand-all',
                                        onClick: () => setAllFilesCollapsed(false),
                                      },
                                      '全部展开',
                                    ),
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'fm-preview-toggle',
                                        'data-diff-action': 'collapse-all',
                                        onClick: () => setAllFilesCollapsed(true),
                                      },
                                      '全部折叠',
                                    ),
                                  )
                                : null,
                            )
                          : null,
                        structuredFiles.map((df, fIdx) => {
                          const fileKey = `${diffScope}|${df.file}:${fIdx}`
                          const collapsed = isFileCollapsed(fileKey, fIdx, df)
                          const statusLower = String(df.status || '').toLowerCase()
                          return h(
                            'div',
                            {
                              key: fileKey,
                              'data-diff-file': df.file,
                              'data-diff-generated': df.generated ? '1' : undefined,
                              'data-diff-load-state': df.loadState,
                              className:
                                'fm-diff-card' +
                                (df.isPureAddOrDelete ? ' is-single-column' : '') +
                                (df.generated ? ' is-generated' : ''),
                            },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-diff-head',
                                'aria-expanded': collapsed ? 'false' : 'true',
                                onClick: () => toggleFile(fileKey, fIdx, df),
                              },
                              h(
                                'span',
                                { className: 'fm-diff-file-title' },
                                h('span', { className: 'fm-diff-chev' }, collapsed ? '▸' : '▾'),
                                df.status
                                  ? h('span', { className: `fm-diff-status is-${statusLower || 'm'}` }, df.status)
                                  : null,
                                h(
                                  'span',
                                  {
                                    className: 'fm-diff-file-path',
                                    title: df.oldFile ? `${df.oldFile} → ${df.file}` : df.file,
                                  },
                                  df.file,
                                ),
                              ),
                              h(
                                'span',
                                { className: 'fm-diff-counts' },
                                df.generated ? h('span', { className: 'fm-diff-badge is-gen' }, '构建产物') : null,
                                df.binary
                                  ? h('span', { className: 'fm-diff-badge is-bin' }, '二进制')
                                  : [
                                      h('span', { key: 'add', className: 'prism-diff-add' }, `+${df.added}`),
                                      h('span', { key: 'del', className: 'prism-diff-del' }, `-${df.removed}`),
                                    ],
                                df.loadState === 'loading'
                                  ? h('span', { className: 'fm-preview-size' }, '加载中…')
                                  : null,
                                df.truncated ? h('span', { className: 'fm-preview-size' }, '已截断') : null,
                              ),
                            ),
                            collapsed
                              ? null
                              : df.binary
                                ? h('div', { className: 'fm-diff-state-note' }, '二进制文件不支持文本 Diff 展示')
                                : df.loadState === 'loading'
                                  ? h(
                                      'div',
                                      { className: 'fm-diff-state-note', 'data-diff-file-state': 'loading' },
                                      '正在加载文件 Diff…',
                                    )
                                  : df.loadState === 'error'
                                    ? h(
                                        'div',
                                        { className: 'fm-diff-state-note is-error', 'data-diff-file-state': 'error' },
                                        h('span', null, df.loadError || '读取单文件 Diff 失败'),
                                        onLoadDiffFile
                                          ? h(
                                              'button',
                                              {
                                                type: 'button',
                                                className: 'fm-preview-toggle',
                                                'data-diff-action': 'retry-file',
                                                onClick: () =>
                                                  Promise.resolve(
                                                    onLoadDiffFile(win.id, df.file, {
                                                      force: true,
                                                      expectedScope: diffData.diffScope,
                                                    }),
                                                  ).catch(() => {}),
                                              },
                                              '重试',
                                            )
                                          : null,
                                      )
                                    : df.loadState === 'idle'
                                      ? h(
                                          'div',
                                          { className: 'fm-diff-state-note', 'data-diff-file-state': 'idle' },
                                          onLoadDiffFile
                                            ? h(
                                                'button',
                                                {
                                                  type: 'button',
                                                  className: 'fm-preview-toggle',
                                                  'data-diff-action': 'load-file',
                                                  onClick: () =>
                                                    Promise.resolve(
                                                      onLoadDiffFile(win.id, df.file, {
                                                        expectedScope: diffData.diffScope,
                                                      }),
                                                    ).catch(() => {}),
                                                },
                                                '点击加载该文件 Diff',
                                              )
                                            : '等待加载 Diff',
                                        )
                                      : [
                                          df.hunks.length > 0
                                            ? df.hunks.map((hk, hIdx) => {
                                                const hunkKey = `${fileKey}:h:${hIdx}`
                                                const foldedLines = foldContextRuns(hk.lines)
                                                const hunkHasTarget = listContainsTarget(foldedLines)
                                                const isHunkExpanded = Boolean(expandedHunks[hunkKey] || hunkHasTarget)
                                                const cap = 30
                                                const visibleLines =
                                                  !isHunkExpanded && foldedLines.length > cap
                                                    ? foldedLines.slice(0, cap)
                                                    : foldedLines
                                                const hiddenTail = Math.max(0, foldedLines.length - visibleLines.length)
                                                return h(
                                                  'div',
                                                  { key: hunkKey, className: 'fm-diff-hunk-wrap' },
                                                  h('div', { className: 'fm-diff-hunk' }, hk.header),
                                                  visibleLines.map((ln, lIdx) =>
                                                    renderDiffLineRow(ln, `${hunkKey}:l:${lIdx}`),
                                                  ),
                                                  hiddenTail > 0
                                                    ? h(
                                                        'button',
                                                        {
                                                          type: 'button',
                                                          className: 'fm-diff-fold-btn',
                                                          onClick: () =>
                                                            setExpandedHunks((prev) =>
                                                              Object.assign({}, prev, { [hunkKey]: true }),
                                                            ),
                                                        },
                                                        `▾ 展开其余 ${hiddenTail} 行`,
                                                      )
                                                    : null,
                                                )
                                              })
                                            : h(
                                                'div',
                                                { key: 'empty', className: 'fm-diff-state-note' },
                                                df.rawPatch
                                                  ? h('pre', { className: 'fm-preview-pre' }, df.rawPatch)
                                                  : '无文本差异（可能仅权限或空文件变更）',
                                              ),
                                          df.truncated
                                            ? h(
                                                'div',
                                                {
                                                  key: 'trunc',
                                                  className: 'fm-diff-truncated-note',
                                                  'data-diff-truncated-note': '1',
                                                },
                                                h('span', null, '单文件 Diff 超过 256 KB 已安全截断'),
                                                onPreviewFile && df.status !== 'D'
                                                  ? h(
                                                      'button',
                                                      {
                                                        type: 'button',
                                                        className: 'fm-preview-toggle',
                                                        'data-diff-action': 'open-source-file',
                                                        onClick: () => openOriginalFile(df.file),
                                                      },
                                                      '查看原文件',
                                                    )
                                                  : null,
                                              )
                                            : null,
                                        ],
                          )
                        }),
                      )
                    }

                    if (hasNativeDiffBlock) {
                      return h(
                        'div',
                        { className: 'fm-diff-wrap' },
                        renderPhaseDiffBanner(),
                        h(primitives.DiffBlock, {
                          diffs: diffData.diffs,
                          labels: primitives.DIFF_BLOCK_LABELS,
                          maxLines: 400,
                          className: 'fm-prism-diff-block' + (diffData.isPureAddOrDelete ? ' is-single-column' : ''),
                        }),
                      )
                    }

                    return h(
                      'div',
                      { className: 'fm-diff-wrap' },
                      renderPhaseDiffBanner(),
                      h(
                        'div',
                        { className: 'fm-diff-card' + (diffData.isPureAddOrDelete ? ' is-single-column' : '') },
                        h(
                          'div',
                          { className: 'fm-diff-head' },
                          h('span', null, diffData.path || 'Diff'),
                          diffData.truncated ? h('span', { className: 'fm-preview-size' }, '已截断') : null,
                        ),
                        h('pre', { className: 'fm-preview-pre' }, diffData.unifiedDiff || '无文本差异'),
                      ),
                    )
                  })()
            : [
                diffData && diffData.fallbackNote
                  ? h(
                      'div',
                      { key: 'diff-fallback-note', className: 'fm-preview-diff-notice', role: 'status' },
                      String(diffData.fallbackNote),
                    )
                  : null,
                win.previewLoading ? h('div', { className: 'fm-note' }, '正在加载预览…') : null,
                !win.previewLoading && !data && displayReason
                  ? h(
                      'div',
                      { className: 'fm-preview-empty', 'data-preview-state': noticeKind },
                      h('div', { className: 'fm-preview-empty-icon' }, renderPreviewNoticeIcon(h, noticeKind)),
                      h('div', { className: 'fm-preview-empty-text' }, displayReason),
                    )
                  : null,
                !win.previewLoading && !data && !displayReason
                  ? h('div', { className: 'fm-note' }, '选中一个文件查看预览')
                  : null,
                !win.previewPdfUrl && data && data.kind === 'archive'
                  ? h(
                      'div',
                      { className: 'fm-preview-archive', 'data-fm-archive-preview': '1' },
                      h(
                        'div',
                        { className: 'fm-preview-archive-head' },
                        h('div', { className: 'fm-preview-archive-title', title: data.name }, data.name || '压缩包'),
                        h(
                          'div',
                          { className: 'fm-preview-archive-meta' },
                          data.error
                            ? data.error
                            : `共 ${Number(data.totalEntries) || 0} 项 · ${formatBytes(data.size || 0)}`,
                        ),
                        onExtractArchive && win.previewPath && !data.error
                          ? h(
                              'div',
                              { className: 'fm-preview-archive-actions' },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-preview-toggle',
                                  onClick: () => onExtractArchive(win.previewPath, 'folder'),
                                },
                                '解压到文件夹',
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-preview-toggle',
                                  onClick: () => onExtractArchive(win.previewPath, 'here'),
                                },
                                '解压到当前目录',
                              ),
                            )
                          : null,
                      ),
                      data.error
                        ? h('div', { className: 'fm-note' }, data.error)
                        : h(
                            'div',
                            { className: 'fm-preview-archive-list' },
                            (Array.isArray(data.entries) ? data.entries : []).map((entryName, idx) =>
                              h('div', { key: idx, className: 'fm-preview-archive-row', title: entryName }, entryName),
                            ),
                            data.truncated
                              ? h(
                                  'div',
                                  { className: 'fm-preview-archive-more' },
                                  `… 仅预览前 ${(data.entries || []).length} / ${data.totalEntries} 项`,
                                )
                              : null,
                          ),
                    )
                  : null,
                !win.previewPdfUrl && data && data.kind === 'dir'
                  ? (() => {
                      const stateNow = getState() || {}
                      const dirKey = workspacePathKey(data.path || win.previewPath || '')
                      const isWorkspace = Boolean(
                        dirKey &&
                        Array.isArray(stateNow.workspaces) &&
                        stateNow.workspaces.some((ws) => ws && workspacePathKey(ws.path) === dirKey),
                      )
                      const childItems = Array.isArray(data.children) ? data.children : []
                      const targetDirPath = data.path || win.previewPath || ''
                      return h(
                        'div',
                        { className: 'fm-preview-summary', 'data-fm-folder-summary': '1' },
                        h(
                          'div',
                          { className: 'fm-folder-sum-hero' },
                          h(
                            'div',
                            { className: 'fm-folder-sum-icon' + (isWorkspace ? ' fm-workspace-folder' : '') },
                            folderGlyphSvg(h, { workspace: isWorkspace }),
                          ),
                          h(
                            'div',
                            { className: 'fm-folder-sum-head' },
                            h(
                              'div',
                              { className: 'fm-folder-sum-name' },
                              data.name || baseName(targetDirPath) || '文件夹',
                            ),
                            isWorkspace ? h('span', { className: 'fm-folder-sum-badge' }, '工作区根目录') : null,
                            h('div', { className: 'fm-folder-sum-path' }, targetDirPath),
                          ),
                        ),
                        h(
                          'div',
                          { className: 'fm-folder-sum-stats' },
                          h(
                            'div',
                            { className: 'fm-folder-sum-stat' },
                            h('span', { className: 'fm-folder-sum-stat-val' }, String(Number(data.dirCount) || 0)),
                            h('span', { className: 'fm-folder-sum-stat-lbl' }, '子文件夹'),
                          ),
                          h(
                            'div',
                            { className: 'fm-folder-sum-stat' },
                            h('span', { className: 'fm-folder-sum-stat-val' }, String(Number(data.fileCount) || 0)),
                            h('span', { className: 'fm-folder-sum-stat-lbl' }, '文件'),
                          ),
                          h(
                            'div',
                            { className: 'fm-folder-sum-stat' },
                            h(
                              'span',
                              { className: 'fm-folder-sum-stat-val' },
                              formatBytes(Number(data.totalBytes) || 0),
                            ),
                            h('span', { className: 'fm-folder-sum-stat-lbl' }, '直属大小'),
                          ),
                        ),
                        data.mtime
                          ? h('div', { className: 'fm-folder-sum-path' }, '修改时间：' + formatDate(data.mtime))
                          : null,
                        childItems.length > 0
                          ? h(
                              'div',
                              { className: 'fm-folder-sum-list' },
                              h(
                                'div',
                                { className: 'fm-folder-sum-list-head' },
                                '内容概览' + (data.hasMoreChildren ? '（前 ' + childItems.length + ' 项）' : ''),
                              ),
                              ...childItems.map((child, idx) =>
                                h(
                                  'div',
                                  { key: (child && child.name) || 'c-' + idx, className: 'fm-folder-sum-row' },
                                  h('span', null, child && child.dir ? '📁' : '📄'),
                                  h('span', { className: 'fm-folder-sum-row-name' }, (child && child.name) || ''),
                                  h(
                                    'span',
                                    { className: 'fm-folder-sum-row-meta' },
                                    child && child.dir ? '文件夹' : formatBytes(Number(child && child.size) || 0),
                                  ),
                                ),
                              ),
                            )
                          : h('div', { className: 'fm-note' }, '此文件夹为空'),
                        h(
                          'div',
                          { className: 'fm-folder-sum-actions' },
                          onOpenFolderInWindow && targetDirPath
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-preview-open',
                                  'data-fm-folder-sum-open': '1',
                                  onClick: (event) => {
                                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                                    onOpenFolderInWindow(win.id, targetDirPath)
                                  },
                                },
                                '打开此文件夹',
                              )
                            : null,
                          onAskAiFolder && targetDirPath && stateNow.info && stateNow.info.ai
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'fm-preview-open',
                                  'data-fm-folder-sum-ai': '1',
                                  onClick: (event) => {
                                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                                    onAskAiFolder(win.id, targetDirPath)
                                  },
                                },
                                '用 AI 分析',
                              )
                            : null,
                        ),
                      )
                    })()
                  : null,
                !win.previewPdfUrl && data && data.kind === 'multi'
                  ? h(
                      'div',
                      { className: 'fm-preview-summary', 'data-fm-multi-summary': '1' },
                      h(
                        'div',
                        { className: 'fm-folder-sum-hero' },
                        h('div', { className: 'fm-folder-sum-icon', style: { fontSize: '26px' } }, '📦'),
                        h(
                          'div',
                          { className: 'fm-folder-sum-head' },
                          h(
                            'div',
                            { className: 'fm-folder-sum-name' },
                            '已选择 ' + (Number(data.count) || 0) + ' 个项目',
                          ),
                          h(
                            'div',
                            { className: 'fm-folder-sum-path' },
                            (Number(data.dirCount) || 0) + ' 个文件夹 · ' + (Number(data.fileCount) || 0) + ' 个文件',
                          ),
                        ),
                      ),
                      h(
                        'div',
                        { className: 'fm-folder-sum-stats' },
                        h(
                          'div',
                          { className: 'fm-folder-sum-stat' },
                          h('span', { className: 'fm-folder-sum-stat-val' }, String(Number(data.count) || 0)),
                          h('span', { className: 'fm-folder-sum-stat-lbl' }, '总计'),
                        ),
                        h(
                          'div',
                          { className: 'fm-folder-sum-stat' },
                          h('span', { className: 'fm-folder-sum-stat-val' }, String(Number(data.fileCount) || 0)),
                          h('span', { className: 'fm-folder-sum-stat-lbl' }, '文件'),
                        ),
                        h(
                          'div',
                          { className: 'fm-folder-sum-stat' },
                          h('span', { className: 'fm-folder-sum-stat-val' }, formatBytes(Number(data.totalBytes) || 0)),
                          h('span', { className: 'fm-folder-sum-stat-lbl' }, '总大小'),
                        ),
                      ),
                    )
                  : null,
                // Oversized PDF: no thumbnail, but the streaming viewer still works.
                !win.previewPdfUrl && data && data.kind === 'pdf'
                  ? h('div', { className: 'fm-note' }, reason || '未生成缩略图，可用阅读器打开')
                  : null,
                !win.previewPdfUrl && data && data.kind === 'pdf'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-preview-open',
                        onClick: () => {
                          previewActions.togglePdfViewer(win.id).catch(() => {})
                        },
                      },
                      '用阅读器打开',
                    )
                  : null,
                win.previewPdfUrl
                  ? h('iframe', {
                      className: 'fm-preview-frame',
                      src: win.previewPdfUrl,
                      title: data ? data.name : 'PDF',
                    })
                  : null,
                !win.previewPdfUrl && data && data.kind === 'image'
                  ? h('img', {
                      className: 'fm-preview-image',
                      'data-fm-context-image': '1',
                      'data-fm-image-kind': data.pages ? 'document-page' : 'preview',
                      'data-fm-image-path': win.previewPath || undefined,
                      'data-fm-image-name': data.name || undefined,
                      src: 'data:' + (data.mime || 'image/jpeg') + ';base64,' + data.bytes,
                      alt: data.name || '',
                    })
                  : null,
                data && data.kind === 'text' && data.windowed
                  ? h(
                      'div',
                      {
                        key: 'windowed-notice',
                        className: 'fm-preview-window-notice',
                        'data-preview-windowed': '1',
                        role: 'status',
                      },
                      data.reason || `已定位至第 ${Number(data.targetLine || data.lineOffset) || 1} 行附近片段`,
                    )
                  : null,
                data && data.kind === 'text' && isMarkdownName(data.name) && !mdSourceMode
                  ? h(
                      'div',
                      { key: 'md-wrap', className: 'fm-preview-md-wrap' },
                      upstreamTargetMatches && upstreamTarget && upstreamTarget.lineStart
                        ? h(
                            'div',
                            { className: 'fm-preview-md-jump-bar' },
                            h(
                              'span',
                              null,
                              `溯流定位：第 ${upstreamTarget.lineStart}${upstreamTarget.lineEnd > upstreamTarget.lineStart ? '–' + upstreamTarget.lineEnd : ''} 行`,
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-preview-toggle',
                                onClick: () => setMdSourceMode(true),
                              },
                              '查看原行号',
                            ),
                          )
                        : null,
                      h(
                        'div',
                        { className: 'fm-preview-md' },
                        markdownProvider.renderMarkdown(data.text || '', {
                          cwd: previewCwd,
                          onOpenFile: onOpenMarkdownLink,
                          onAnchor: onAnchorClick,
                        }),
                      ),
                    )
                  : null,
                data &&
                data.kind === 'text' &&
                ((isMarkdownName(data.name) && mdSourceMode) ||
                  (!isMarkdownName(data.name) && previewLanguage(data.name)))
                  ? markdownProvider.renderCode({
                      lang: isMarkdownName(data.name) ? 'markdown' : previewLanguage(data.name),
                      code: data.text || '',
                      className: 'fm-preview-code',
                      wrap: wrapped,
                      enableLineAttr: true,
                      lineOffset: Math.max(1, Math.round(Number(data.lineOffset) || 1)),
                      scrollToLine: upstreamTargetMatches ? upstreamTarget : null,
                      highlightRange: activeHitRange,
                    })
                  : null,
                data && data.kind === 'text' && !isMarkdownName(data.name) && !previewLanguage(data.name)
                  ? (() => {
                      const rawText = String(data.text || '')
                      const lineOffset = Math.max(1, Math.round(Number(data.lineOffset) || 1))
                      const textLines = rawText.split('\n')
                      if (textLines.length > 500) {
                        return markdownProvider.renderCode({
                          lang: 'text',
                          code: rawText,
                          className: 'fm-preview-code fm-preview-text-virtual',
                          wrap: wrapped,
                          forceVirtual: true,
                          enableLineAttr: true,
                          lineOffset,
                          scrollToLine: upstreamTargetMatches ? upstreamTarget : null,
                          highlightRange: activeHitRange,
                        })
                      }
                      const hitStart =
                        activeHitRange && Number.isFinite(Number(activeHitRange.start))
                          ? Number(activeHitRange.start)
                          : 0
                      const hitEnd =
                        activeHitRange && Number.isFinite(Number(activeHitRange.end))
                          ? Math.max(hitStart, Number(activeHitRange.end))
                          : hitStart
                      return h(
                        'pre',
                        { className: 'fm-preview-text' + (wrapped ? ' fm-preview-text-wrap' : '') },
                        textLines.map((ln, idx) => {
                          const absLine = lineOffset + idx
                          const isHit = hitStart > 0 && absLine >= hitStart && absLine <= hitEnd
                          return h(
                            'span',
                            {
                              key: idx,
                              className: 'fm-text-line' + (isHit ? ' is-upstream-line-hit' : ''),
                              'data-line': String(absLine),
                            },
                            idx < textLines.length - 1 ? ln + '\n' : ln,
                          )
                        }),
                      )
                    })()
                  : null,
              ],
        ),
      ),
    ]
  }

  return { PreviewPanel, isPreviewWrapped }
}
