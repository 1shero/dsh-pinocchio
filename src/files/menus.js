// Context-menu definitions and the open/new-folder/reveal commands behind them.
//
// Registers all file, folder and blank-surface contributions into the unified
// context-menu registry (`ui/context-menu.js`), and keeps the `entryMenuItems`
// and `blankMenuItems` facades backed by the exact same registry rules so older
// unit tests and call sites stay consistent.
import { guard } from '../core/errors.js'
import { createContextMenuRegistry, capabilitiesOf } from '../ui/context-menu.js'
import { cardMatchesExtensions } from '../toaster/state.js'
import { DEFAULT_BRIEFING_LENS, DEFAULT_GAZETTE_LENS, isDriveRootClientPath } from '../prism/state.js'
import { SORT_OPTIONS, propertiesFields } from './file-info.js'
import { GRID_ZOOM_LEVELS } from '../core/appearance-state.js'

const ARCHIVE_MENU_EXTS = Object.freeze(['zip', 'tar', 'tgz', '7z'])
function isArchiveEntry(entry) {
  if (!entry || entry.dir) return false
  const lower = String(entry.name || '').toLowerCase()
  if (lower.endsWith('.tar.gz')) return true
  const dot = lower.lastIndexOf('.')
  return dot > 0 && ARCHIVE_MENU_EXTS.includes(lower.slice(dot + 1))
}
function stripArchiveStem(name) {
  const raw = String(name || '')
  if (raw.toLowerCase().endsWith('.tar.gz')) return raw.slice(0, -7) || raw
  const dot = raw.lastIndexOf('.')
  return dot > 0 ? raw.slice(0, dot) : raw
}

export function createMenus(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const t = deps.t
  const setTip = deps.setTip
  const describeError = deps.describeError
  const baseName = deps.baseName
  const dirName = deps.dirName
  const refreshPath = deps.refreshPath
  const refreshHistoryState = deps.refreshHistoryState
  const selection = deps.selection
  const clipboard = deps.clipboard
  const mutations = deps.mutations
  const addAiReferences = deps.addAiReferences
  const focusWindowInput = deps.focusWindowInput
  const showAiPanel = deps.showAiPanel
  const panelDefs = Array.isArray(deps.panelDefs) ? deps.panelDefs : []
  const windowById = deps.windowById
  const openWindow = deps.openWindow
  const navigateWindow = deps.navigateWindow
  const togglePreview = deps.togglePreview
  const undoLast = deps.undoLast
  const redoLast = deps.redoLast
  const openWallpaperPanel = typeof deps.openWallpaperPanel === 'function' ? deps.openWallpaperPanel : null
  const cycleWallpaper = deps.cycleWallpaper
  const workspaceFolders = deps.workspaceFolders || null
  const workspaceActions = deps.workspaceActions || null
  const showInFiles = typeof deps.showInFiles === 'function' ? deps.showInFiles : null
  const revealInFileView = typeof deps.revealInFileView === 'function' ? deps.revealInFileView : null
  const onPreviewMutate = typeof deps.onPreviewMutate === 'function' ? deps.onPreviewMutate : null
  const onFilesMutated = typeof deps.onFilesMutated === 'function' ? deps.onFilesMutated : null
  const onAddToSupervisor = typeof deps.onAddToSupervisor === 'function' ? deps.onAddToSupervisor : null
  const onPinToDock = typeof deps.onPinToDock === 'function' ? deps.onPinToDock : null
  const onDropToToaster = typeof deps.onDropToToaster === 'function' ? deps.onDropToToaster : null
  const desktopLayoutActions = deps.desktopLayoutActions || null
  const buildToasterDropMenuItems =
    typeof deps.buildToasterDropMenuItems === 'function' ? deps.buildToasterDropMenuItems : null
  const buildFolderWatchMenuItems =
    typeof deps.buildFolderWatchMenuItems === 'function' ? deps.buildFolderWatchMenuItems : null
  const openFolderInLens = typeof deps.openFolderInLens === 'function' ? deps.openFolderInLens : null
  const getPrismLenses = typeof deps.getPrismLenses === 'function' ? deps.getPrismLenses : null
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : null
  const openTabForFolder = typeof deps.openTabForFolder === 'function' ? deps.openTabForFolder : null
  const duplicatePaths = typeof deps.duplicatePaths === 'function' ? deps.duplicatePaths : null
  const groupPathsIntoFolder = typeof deps.groupPathsIntoFolder === 'function' ? deps.groupPathsIntoFolder : null
  const openBatchRename = typeof deps.openBatchRename === 'function' ? deps.openBatchRename : null
  const compressPaths = typeof deps.compressPaths === 'function' ? deps.compressPaths : null
  const extractArchive = typeof deps.extractArchive === 'function' ? deps.extractArchive : null
  const openPropertiesPro = typeof deps.openPropertiesPro === 'function' ? deps.openPropertiesPro : null
  const gridZoomActions = deps.gridZoomActions || null

  function isPrismMenuEnabled() {
    const info = getState().info
    return Boolean(openFolderInLens && info && info.prism === true)
  }

  function resolvePrismLensList() {
    const custom = getPrismLenses ? getPrismLenses() : null
    if (Array.isArray(custom) && custom.length > 0) return custom
    return [DEFAULT_BRIEFING_LENS, DEFAULT_GAZETTE_LENS]
  }

  function openEntry(entry, target) {
    if (!entry) return
    if (!entry.dir) {
      // Double-clicking an archive inside a window previews its contents without extracting.
      if (isArchiveEntry(entry) && target && target.id && getState().info && getState().info.preview) {
        selection.selectOnly(entry.path, target.id)
        openPreview(target)
        return
      }
      const sessionId = target && target.kind === 'window' ? windowById(target.id)?.ai?.sessionId || '' : ''
      rpc('openFile', { path: entry.path, sessionId })
        .then(() => setTip('已打开 ' + entry.name))
        .catch((error) => setTip(describeError(error)))
      return
    }
    if (!target || target.kind === 'desktop') openWindow(entry.path)
    else navigateWindow(target.id, entry.path)
  }

  function surfaceIdOf(ctx) {
    if (!ctx || !ctx.surface) return undefined
    if (ctx.surface.kind === 'wm-preview') return 'wm-preview'
    if (ctx.surface.windowId) return ctx.surface.windowId
    if (ctx.surface.kind === 'desktop') return 'desktop'
    return undefined
  }

  function selectionFor(surfaceId) {
    if (typeof selection.getSelection === 'function') return selection.getSelection(surfaceId) || []
    return getState().selection || []
  }

  function askAi(entry, target) {
    const targetWindow = target && target.id ? target.id : null
    if (!targetWindow) {
      setTip('请在文件夹窗口中右键使用「问 AI」')
      return
    }
    selection.ensureSelected(entry.path, targetWindow)
    const paths = selectionFor(targetWindow).slice()
    if (paths.length === 0) {
      setTip('请选择要引用的文件或文件夹')
      return
    }
    addAiReferences(targetWindow, paths)
    if (typeof showAiPanel === 'function') showAiPanel(targetWindow)
    focusWindowInput(targetWindow)
    if (paths.length > 1) setTip('已引用 ' + paths.length + ' 项')
  }

  function openPreview(target) {
    const targetWindow = target && target.id ? windowById(target.id) : null
    if (!targetWindow || targetWindow.kind === 'trash') {
      setTip('请在文件夹窗口中使用「预览」')
      return
    }
    if (!targetWindow.previewOn) togglePreview(targetWindow.id)
  }

  /** Ask for a name, then create a folder or an empty text file. */
  function createEntry(directory, kind) {
    const fallback = kind === 'folder' ? '新建文件夹' : '新建文本文档.txt'
    patch({
      dialog: {
        kind: 'input',
        title: kind === 'folder' ? '新建文件夹' : '新建文本文档',
        value: fallback,
        onConfirm: (name) => {
          const action = kind === 'folder' ? 'newFolder' : 'newFile'
          rpc(action, { dir: directory, name })
            .then((value) => {
              refreshPath(directory)
              refreshHistoryState()
              if (onFilesMutated) onFilesMutated([(value && value.path) || directory])
              setTip((kind === 'folder' ? '已新建文件夹 ' : '已新建文件 ') + baseName((value && value.path) || name))
            })
            .catch((error) => setTip(describeError(error)))
        },
      },
    })
  }

  /** Open the current directory itself in the OS file manager (not its parent). */
  function openDirectoryInFileManager(targetPath, sessionId) {
    const target = String(targetPath || '')
    if (!target) return
    rpc('openFile', { path: target, sessionId: sessionId || undefined }).catch((error) => setTip(describeError(error)))
  }

  /** Reveal a specific file or folder in the OS file manager (same path as AI DeliveredFileCard). */
  function revealInFileManager(targetPath, sessionId) {
    const target = String(targetPath || '')
    if (!target) return
    rpc('openFile', { path: target, sessionId: sessionId || undefined, action: 'reveal' }).catch((error) =>
      setTip(describeError(error)),
    )
  }

  function openTerminalHere(directory) {
    rpc('openTerminal', { path: directory })
      .then((value) => setTip(value && value.ok ? '已在此处打开 ' + (value.shell || 'shell') : '无法启动终端'))
      .catch((error) => setTip(describeError(error)))
  }

  function workspaceFor(entry) {
    return workspaceFolders && typeof workspaceFolders.workspaceForEntry === 'function'
      ? workspaceFolders.workspaceForEntry(entry)
      : null
  }

  function workspaceTargetsForContext(ctx) {
    if (!workspaceFolders || typeof workspaceFolders.workspaceForEntry !== 'function') return []
    const items = ctx && ctx.selection && Array.isArray(ctx.selection.items) ? ctx.selection.items : []
    const entries =
      items.length > 0 && typeof items[0] === 'object'
        ? items
        : items.length > 0
          ? items.map((p) => ({ path: String(p), dir: true }))
          : ctx && ctx.target && ctx.target.entry
            ? [ctx.target.entry]
            : []
    const out = []
    const seen = new Set()
    for (const item of entries) {
      const ws = workspaceFor(item)
      if (ws && ws.id && !seen.has(ws.id)) {
        seen.add(ws.id)
        out.push(ws)
      }
    }
    return out
  }

  function hasPanelContribution(panelId, actionName) {
    for (const def of panelDefs) {
      if (!def || def.id !== panelId) continue
      for (const item of def.menu || []) {
        if (item && item.action === actionName) return item
      }
    }
    return null
  }

  function registerMenuItems(registry) {
    const defs = []
    const previewDef = hasPanelContribution('preview', 'open-preview')
    const aiDef = hasPanelContribution('ai', 'ask-ai')

    // ---- File & Folder entries ----
    defs.push({
      id: 'open',
      group: 'primary',
      order: 10,
      targets: ['file', 'folder'],
      surfaces: ['desktop', 'files-panel', 'wm-preview', 'prism-canvas'],
      selectionMode: 'single',
      label: () => t('openFile'),
      kbd: '↵',
      execute: (ctx) => {
        const winTarget =
          (ctx.surface.kind === 'files-panel' || ctx.surface.kind === 'prism-canvas') && ctx.surface.windowId
            ? ctx.surface.window || { kind: 'window', id: ctx.surface.windowId }
            : { kind: ctx.surface.kind === 'wm-preview' ? 'workspace-preview' : 'desktop' }
        openEntry(ctx.target.entry, winTarget)
      },
    })

    if (openTabForFolder) {
      defs.push({
        id: 'file.open-in-new-tab',
        group: 'primary',
        order: 15,
        targets: ['folder'],
        surfaces: ['files-panel'],
        selectionMode: 'single',
        when: (ctx) =>
          Boolean(ctx.surface && ctx.surface.windowId && ctx.target && ctx.target.entry && ctx.target.entry.dir),
        label: '在新标签页中打开',
        execute: (ctx) => openTabForFolder(ctx.surface.windowId, ctx.target.entry.path),
      })
    }

    defs.push({
      id: 'prism.reveal-in-files',
      group: 'primary',
      order: 22,
      targets: ['file', 'folder'],
      surfaces: ['prism-canvas'],
      selectionMode: 'single',
      when: (ctx) => Boolean(revealInFileView && ctx.target && ctx.target.entry),
      label: '在网格/列表中定位',
      execute: (ctx) => revealInFileView(ctx.surface.windowId, ctx.target.entry.path),
    })

    defs.push({
      id: 'prism.open-lens',
      group: 'workbench',
      order: 12,
      targets: ['folder'],
      surfaces: ['desktop', 'files-panel'],
      selectionMode: 'single',
      when: (ctx) =>
        Boolean(
          isPrismMenuEnabled() &&
          ctx.target &&
          ctx.target.entry &&
          ctx.target.entry.dir &&
          ctx.target.entry.path &&
          !isDriveRootClientPath(ctx.target.entry.path),
        ),
      label: '棱镜',
      children: (ctx) =>
        resolvePrismLensList().map((lens) => ({
          id: `prism.open-lens.${lens.id}`,
          label: lens.title,
          execute: () =>
            openFolderInLens(ctx.target.entry.path, lens.id, {
              surfaceId: surfaceIdOf(ctx),
              win: ctx.surface && ctx.surface.window ? ctx.surface.window : null,
            }),
        })),
    })

    defs.push({
      id: 'show-in-files',
      group: 'primary',
      order: 20,
      targets: ['file'],
      surfaces: ['wm-preview'],
      selectionMode: 'single',
      when: (ctx) => Boolean(showInFiles && ctx.target.entry && !ctx.target.entry.dir),
      label: '在文件视图显示',
      execute: (ctx) => showInFiles(ctx.target.entry, ctx.target.workspace || null),
    })

    if (previewDef) {
      defs.push({
        id: previewDef.id || 'open-preview',
        group: 'primary',
        order: 30,
        targets: ['file', 'folder'],
        surfaces: ['files-panel', 'prism-canvas'],
        capabilities: ['preview'],
        selectionMode: 'single',
        label: () => (previewDef.labelKey ? t(previewDef.labelKey) : previewDef.label || t('preview')),
        kbd: 'Space',
        execute: (ctx) => openPreview(ctx.surface.window || { id: ctx.surface.windowId }),
      })
    }

    if (aiDef) {
      defs.push({
        id: aiDef.id || 'ask-ai',
        group: 'workbench',
        order: 10,
        targets: ['file', 'folder'],
        surfaces: ['files-panel', 'prism-canvas'],
        capabilities: ['ai'],
        selectionMode: 'any',
        label: () => (aiDef.labelKey ? t(aiDef.labelKey) : aiDef.label || '问 AI'),
        execute: (ctx) => askAi(ctx.target.entry, ctx.surface.window || { id: ctx.surface.windowId }),
      })
    }

    const canPinToDockInCtx = (ctx) =>
      Boolean(
        onPinToDock &&
        ctx &&
        ctx.surface &&
        (ctx.surface.kind === 'files-panel' || ctx.surface.kind === 'prism-canvas'),
      )

    const hasDropToasters = () => {
      if (buildToasterDropMenuItems) return true
      if (!onDropToToaster) return false
      const st = getState()
      const list = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
      return list.some((t) => t && !t.archived && t.inputMode !== 'event')
    }

    defs.push({
      id: 'file.toaster-drop',
      group: 'workbench',
      order: 14,
      targets: ['file', 'folder'],
      surfaces: ['desktop', 'files-panel', 'prism-canvas'],
      capabilities: ['toaster'],
      selectionMode: 'any',
      when: (ctx) => hasDropToasters() || canPinToDockInCtx(ctx),
      label: '🍞 用面包机处理',
      children: (ctx) => {
        const sid = surfaceIdOf(ctx)
        const entry = ctx.target && ctx.target.entry
        const currentSel = selectionFor(sid)
        const paths =
          entry && currentSel.includes(entry.path) && currentSel.length > 0
            ? currentSel.slice()
            : entry && entry.path
              ? [entry.path]
              : []
        const win = ctx.surface.window || windowById(ctx.surface.windowId)
        const out = []
        if (buildToasterDropMenuItems) {
          out.push(...(buildToasterDropMenuItems(paths, win) || []))
        } else if (onDropToToaster && paths.length > 0) {
          const st = getState()
          const list = (st && st.toaster && (st.toaster.toasters || st.toaster.instances)) || []
          const eligible = list.filter((t) => t && !t.archived && t.inputMode !== 'event')
          if (eligible.length > 0) {
            const matching = []
            const nonMatching = []
            for (const card of eligible) {
              if (cardMatchesExtensions(card, paths)) matching.push(card)
              else nonMatching.push(card)
            }
            if (matching.length > 0) {
              for (const card of matching) {
                out.push({
                  id: 'file.toaster-drop.' + card.id,
                  toasterId: card.id,
                  label: `${card.icon || '🍞'} ${card.name}`,
                  execute: () => onDropToToaster(card.id, paths, win),
                })
              }
            } else {
              out.push({
                id: 'file.toaster-drop.empty',
                label: '无可用面包机',
                disabled: true,
              })
            }
            if (nonMatching.length > 0) {
              out.push({ separator: true })
              for (const card of nonMatching) {
                out.push({
                  id: 'file.toaster-drop.' + card.id,
                  toasterId: card.id,
                  label: `${card.icon || '🍞'} ${card.name}（扩展名不匹配）`,
                  disabled: true,
                })
              }
            }
          }
        }
        if (canPinToDockInCtx(ctx)) {
          if (out.length > 0) out.push({ separator: true })
          out.push({
            id: 'file.pin-to-dock',
            label: '固定到停放区',
            execute: () => {
              if (!onPinToDock) return
              if (entry) selection.ensureSelected(entry.path, sid)
              const selected = selectionFor(sid).slice()
              const finalPaths = selected.length > 0 ? selected : entry ? [entry.path] : []
              if (finalPaths.length > 0) {
                onPinToDock(finalPaths, ctx.surface.window || windowById(ctx.surface.windowId))
              }
            },
          })
        }
        return out
      },
    })

    defs.push({
      id: 'folder.toaster-watch',
      group: 'workbench',
      order: 16,
      targets: ['folder'],
      surfaces: ['desktop', 'files-panel'],
      capabilities: ['toaster'],
      selectionMode: 'single',
      when: (ctx) => Boolean(buildFolderWatchMenuItems && ctx.target && ctx.target.entry && ctx.target.entry.dir),
      label: '🍞 面包机自动监听',
      children: (ctx) =>
        buildFolderWatchMenuItems(ctx.target.entry, ctx.surface.window || windowById(ctx.surface.windowId)) || [],
    })

    defs.push({
      id: 'file.add-to-supervisor',
      group: 'workbench',
      order: 20,
      targets: ['file'],
      surfaces: ['wm-preview'],
      capabilities: ['supervisor'],
      selectionMode: 'any',
      when: (ctx) => Boolean((ctx.target && typeof ctx.target.onAddToSupervisor === 'function') || onAddToSupervisor),
      label: '加入 AI 总管',
      execute: (ctx) => {
        const handler = (ctx.target && ctx.target.onAddToSupervisor) || onAddToSupervisor
        if (!handler || !ctx.target.entry) return
        const entry = ctx.target.entry
        const ws = ctx.target.workspace || null
        handler({
          kind: 'file',
          path: entry.path,
          name: entry.name || baseName(entry.path),
          workspaceId: (ws && ws.id) || '',
          title: entry.name || baseName(entry.path),
        })
      },
    })

    defs.push(
      {
        id: 'file.copy',
        group: 'clipboard',
        order: 10,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel', 'wm-preview'],
        selectionMode: 'any',
        label: () => t('copy'),
        kbd: 'Ctrl+C',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry) return
          const sid = surfaceIdOf(ctx)
          if (ctx.surface.kind === 'wm-preview') selection.selectOnly(entry.path, 'wm-preview')
          else selection.ensureSelected(entry.path, sid)
          clipboard.copySelection('copy', sid)
        },
      },
      {
        id: 'file.cut',
        group: 'clipboard',
        order: 20,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel', 'wm-preview'],
        selectionMode: 'any',
        label: () => t('cut'),
        kbd: 'Ctrl+X',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry) return
          const sid = surfaceIdOf(ctx)
          if (ctx.surface.kind === 'wm-preview') selection.selectOnly(entry.path, 'wm-preview')
          else selection.ensureSelected(entry.path, sid)
          clipboard.copySelection('cut', sid)
        },
      },
      {
        id: 'file.paste',
        group: 'clipboard',
        order: 25,
        targets: ['folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'single',
        when: () => {
          const clip = getState().clipboard
          return Boolean(clip && Array.isArray(clip.paths) && clip.paths.length > 0)
        },
        label: () => t('paste'),
        kbd: 'Ctrl+V',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry || !entry.dir) return
          selection.selectOnly(entry.path, surfaceIdOf(ctx))
          clipboard.pasteInto(entry.path)
        },
      },
      {
        id: 'file.copy-path',
        group: 'clipboard',
        order: 30,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel', 'wm-preview', 'prism-canvas'],
        selectionMode: 'any',
        when: (ctx) => Boolean(copyText && ctx.target && ctx.target.entry && ctx.target.entry.path),
        label: '复制路径',
        execute: (ctx) => {
          const entry = ctx.target && ctx.target.entry
          if (!entry || !entry.path || !copyText) return
          const sid = surfaceIdOf(ctx)
          const currentSel =
            ctx.surface.kind === 'wm-preview' || ctx.surface.kind === 'prism-canvas' ? [] : selectionFor(sid)
          const paths = currentSel.length > 1 && currentSel.includes(entry.path) ? currentSel.slice() : [entry.path]
          Promise.resolve(copyText(paths.join('\n')))
            .then((ok) => {
              if (ok === false) setTip('复制路径失败')
              else setTip(paths.length > 1 ? '已复制 ' + paths.length + ' 条路径' : '已复制路径')
            })
            .catch(() => setTip('复制路径失败'))
        },
      },
    )

    defs.push({
      id: 'file.rename',
      group: 'mutate',
      order: 10,
      targets: ['file', 'folder'],
      surfaces: ['desktop', 'files-panel', 'wm-preview'],
      selectionMode: 'single',
      label: () => t('rename'),
      kbd: 'F2',
      execute: (ctx) => {
        const entry = ctx.target.entry
        if (!entry) return
        if (ctx.surface.kind !== 'wm-preview') {
          mutations.beginRename(entry)
          return
        }
        patch({
          dialog: {
            kind: 'input',
            title: t('rename'),
            value: baseName(entry.path),
            onConfirm: (name) => {
              const trimmed = String(name == null ? '' : name).trim()
              if (!trimmed || trimmed === baseName(entry.path)) return
              rpc('rename', { path: entry.path, name: trimmed })
                .then((value) => {
                  refreshPath(dirName((value && value.destination) || entry.path))
                  if (onPreviewMutate) onPreviewMutate()
                  if (onFilesMutated) onFilesMutated()
                  setTip(t('renamed') + '：' + trimmed)
                })
                .catch((error) => setTip(describeError(error)))
            },
          },
        })
      },
    })

    if (openBatchRename) {
      defs.push({
        id: 'file.batch-rename',
        group: 'mutate',
        order: 11,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'multi',
        label: (ctx) => `重命名 ${(ctx.selection && ctx.selection.count) || 2} 个项目…`,
        kbd: 'F2',
        execute: (ctx) => openBatchRename(surfaceIdOf(ctx), ctx.selection && ctx.selection.items),
      })
    }

    if (duplicatePaths) {
      defs.push({
        id: 'file.duplicate',
        group: 'mutate',
        order: 14,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'any',
        label: '创建副本',
        kbd: 'Ctrl+D',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry) return
          const sid = surfaceIdOf(ctx)
          selection.ensureSelected(entry.path, sid)
          const paths = selectionFor(sid).slice()
          duplicatePaths(paths.length > 0 ? paths : [entry.path], sid)
        },
      })
    }

    if (groupPathsIntoFolder) {
      defs.push({
        id: 'file.group-into-folder',
        group: 'mutate',
        order: 15,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'multi',
        label: (ctx) =>
          ctx.selection && ctx.selection.count > 1
            ? `用所选项目新建文件夹 (${ctx.selection.count})`
            : '用所选项目新建文件夹',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry) return
          const sid = surfaceIdOf(ctx)
          selection.ensureSelected(entry.path, sid)
          const paths = selectionFor(sid).slice()
          const targetPaths = paths.length > 0 ? paths : [entry.path]
          const parentDir = dirName(targetPaths[0])
          groupPathsIntoFolder(parentDir, targetPaths, sid)
        },
      })
    }

    if (compressPaths) {
      defs.push({
        id: 'file.compress-zip',
        group: 'mutate',
        order: 16,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'any',
        label: (ctx) =>
          ctx.selection && ctx.selection.count > 1 ? `压缩 ${ctx.selection.count} 个项目为 ZIP` : '压缩为 ZIP',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry) return
          const sid = surfaceIdOf(ctx)
          selection.ensureSelected(entry.path, sid)
          const paths = selectionFor(sid).slice()
          compressPaths(paths.length > 0 ? paths : [entry.path], sid)
        },
      })
    }

    if (extractArchive) {
      defs.push({
        id: 'file.extract',
        group: 'mutate',
        order: 17,
        targets: ['file'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'single',
        when: (ctx) => isArchiveEntry(ctx.target && ctx.target.entry),
        label: '解压',
        children: (ctx) => [
          {
            id: 'file.extract-folder',
            label: `解压到「${stripArchiveStem(ctx.target && ctx.target.entry && ctx.target.entry.name)}」`,
            execute: () => {
              const entry = ctx.target.entry
              if (entry && entry.path) extractArchive(entry.path, 'folder', surfaceIdOf(ctx))
            },
          },
          {
            id: 'file.extract-here',
            label: '解压到当前目录',
            execute: () => {
              const entry = ctx.target.entry
              if (entry && entry.path) extractArchive(entry.path, 'here', surfaceIdOf(ctx))
            },
          },
        ],
      })
    }

    defs.push(
      {
        id: 'file.delete',
        group: 'danger',
        order: 10,
        targets: ['file', 'folder'],
        surfaces: ['desktop', 'files-panel', 'wm-preview'],
        selectionMode: 'any',
        label: () => t('delete'),
        kbd: 'Del',
        execute: (ctx) => {
          const entry = ctx.target.entry
          if (!entry) return
          const sid = surfaceIdOf(ctx)
          const inPreview = ctx.surface.kind === 'wm-preview'
          if (inPreview) selection.selectOnly(entry.path, 'wm-preview')
          else selection.ensureSelected(entry.path, sid)
          const result = mutations.trashSelection(sid)
          if (inPreview && onPreviewMutate) {
            Promise.resolve(result).finally(() => onPreviewMutate())
          }
        },
      },
      {
        id: 'create-workspace',
        group: 'workbench',
        order: 28,
        targets: ['folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'single',
        when: (ctx) =>
          Boolean(
            workspaceActions &&
            typeof workspaceActions.createWorkspaceAtPath === 'function' &&
            ctx.target &&
            ctx.target.entry &&
            ctx.target.entry.dir &&
            ctx.target.entry.path &&
            !isDriveRootClientPath(ctx.target.entry.path) &&
            !(workspaceFolders && workspaceFolders.isWorkspaceRoot(ctx.target.entry)),
          ),
        label: '设为工作区',
        execute: (ctx) => {
          const entry = ctx.target && ctx.target.entry
          if (entry && entry.path) workspaceActions.createWorkspaceAtPath(entry.path)
        },
      },
      {
        id: 'delete-workspace',
        group: 'danger',
        order: 20,
        targets: ['folder'],
        surfaces: ['desktop', 'files-panel'],
        selectionMode: 'any',
        when: (ctx) => {
          if (!workspaceActions || typeof workspaceActions.removeWorkspace !== 'function') return false
          return workspaceTargetsForContext(ctx).length > 0
        },
        label: '删除工作区',
        execute: (ctx) => {
          const targets = workspaceTargetsForContext(ctx)
          if (targets.length === 0) return
          if (targets.length > 1 && typeof workspaceActions.removeWorkspaces === 'function') {
            workspaceActions.removeWorkspaces(targets)
          } else {
            workspaceActions.removeWorkspace(targets[0])
          }
        },
      },
    )

    defs.push({
      id: 'file.properties',
      group: 'meta',
      order: 10,
      targets: ['file', 'folder'],
      surfaces: ['desktop', 'files-panel', 'wm-preview', 'prism-canvas'],
      selectionMode: 'any',
      when: (ctx) => Boolean(openPropertiesPro) || !(ctx.selection && ctx.selection.mode === 'multi'),
      label: () => (openPropertiesPro ? '显示简介' : t('properties')),
      kbd: openPropertiesPro ? 'Alt+Enter' : undefined,
      execute: (ctx) => {
        const entry = ctx.target.entry
        if (!entry) return
        if (openPropertiesPro) {
          const sid = surfaceIdOf(ctx)
          const sel =
            ctx.selection && Array.isArray(ctx.selection.items) && ctx.selection.items.length > 0
              ? ctx.selection.items
              : [entry.path]
          openPropertiesPro(sel, entry, sid)
          return
        }
        patch({ dialog: { kind: 'properties', title: entry.name, fields: propertiesFields(entry) } })
      },
    })

    // ---- Blank areas: desktop & files-panel ----
    defs.push(
      {
        id: 'blank.paste',
        group: 'blankEdit',
        order: 10,
        targets: ['blank'],
        surfaces: ['desktop', 'files-panel'],
        when: () => {
          const clip = getState().clipboard
          return Boolean(clip && Array.isArray(clip.paths) && clip.paths.length > 0)
        },
        label: () => t('paste'),
        kbd: 'Ctrl+V',
        execute: (ctx) => {
          const directory = ctx.target.directory
          if (directory) clipboard.pasteInto(directory)
        },
      },
      {
        id: 'blank.undo',
        group: 'blankEdit',
        order: 20,
        targets: ['blank'],
        surfaces: ['desktop', 'files-panel'],
        when: () => Boolean((getState().history || {}).undo),
        label: '撤销',
        kbd: 'Ctrl+Z',
        execute: () => {
          const history = getState().history || { undo: 0 }
          if (!history.undo) return
          undoLast().catch(() => {})
        },
      },
      {
        id: 'blank.redo',
        group: 'blankEdit',
        order: 30,
        targets: ['blank'],
        surfaces: ['desktop', 'files-panel'],
        when: () => Boolean((getState().history || {}).redo),
        label: '重做',
        kbd: 'Ctrl+Y',
        execute: () => {
          const history = getState().history || { redo: 0 }
          if (!history.redo) return
          redoLast().catch(() => {})
        },
      },
      {
        id: 'blank.new-folder',
        group: 'blankCreate',
        order: 10,
        targets: ['blank'],
        surfaces: ['desktop', 'files-panel'],
        when: (ctx) => Boolean(ctx.target.directory),
        label: '新建文件夹',
        execute: (ctx) => createEntry(ctx.target.directory, 'folder'),
      },
      {
        id: 'blank.new-file',
        group: 'blankCreate',
        order: 20,
        targets: ['blank'],
        surfaces: ['desktop', 'files-panel'],
        when: (ctx) => Boolean(ctx.target.directory),
        label: '新建文本文档',
        execute: (ctx) => createEntry(ctx.target.directory, 'file'),
      },
      {
        id: 'blank.create-workspace',
        group: 'blankWorkbench',
        order: 20,
        targets: ['blank'],
        surfaces: ['files-panel'],
        when: (ctx) =>
          Boolean(
            workspaceActions &&
            typeof workspaceActions.createWorkspaceAtPath === 'function' &&
            ctx.target &&
            ctx.target.directory &&
            !isDriveRootClientPath(ctx.target.directory) &&
            !(workspaceFolders && workspaceFolders.rootForPath(ctx.target.directory)),
          ),
        label: '将当前文件夹设为工作区',
        execute: (ctx) => {
          if (ctx.target.directory) workspaceActions.createWorkspaceAtPath(ctx.target.directory)
        },
      },
      {
        id: 'blank.reveal-in-explorer',
        group: 'blankSystem',
        order: 10,
        targets: ['blank'],
        surfaces: ['files-panel'],
        when: (ctx) => Boolean(ctx.target.directory),
        label: '在系统文件管理器中显示',
        execute: (ctx) => {
          const sessionId = ctx.surface.window && ctx.surface.window.ai ? ctx.surface.window.ai.sessionId || '' : ''
          openDirectoryInFileManager(ctx.target.directory, sessionId)
        },
      },
      {
        id: 'blank.open-terminal',
        group: 'blankSystem',
        order: 20,
        targets: ['blank'],
        surfaces: ['files-panel'],
        when: (ctx) => Boolean(ctx.target.directory),
        label: '在此处打开 PowerShell',
        execute: (ctx) => openTerminalHere(ctx.target.directory),
      },
      {
        id: 'prism.open-lens-blank',
        group: 'blankWorkbench',
        order: 10,
        targets: ['blank'],
        surfaces: ['files-panel'],
        when: (ctx) =>
          Boolean(
            isPrismMenuEnabled() && ctx.target && ctx.target.directory && !isDriveRootClientPath(ctx.target.directory),
          ),
        label: '棱镜',
        children: (ctx) =>
          resolvePrismLensList().map((lens) => ({
            id: `prism.open-lens-blank.${lens.id}`,
            label: lens.title,
            execute: () =>
              openFolderInLens(ctx.target.directory, lens.id, {
                surfaceId: surfaceIdOf(ctx),
                win: ctx.surface && ctx.surface.window ? ctx.surface.window : null,
              }),
          })),
      },
      {
        id: 'blank.desktop-stacks',
        group: 'blankView',
        order: 1,
        targets: ['blank'],
        surfaces: ['desktop'],
        when: () => Boolean(desktopLayoutActions && typeof desktopLayoutActions.toggleStacks === 'function'),
        label: () => {
          const layout = desktopLayoutActions.getLayout ? desktopLayoutActions.getLayout() : {}
          return (layout && layout.stacksEnabled ? '✓ ' : '') + '使用叠放'
        },
        checked: () => {
          const layout = desktopLayoutActions.getLayout ? desktopLayoutActions.getLayout() : {}
          return Boolean(layout && layout.stacksEnabled)
        },
        execute: () => desktopLayoutActions.toggleStacks(),
      },
      {
        id: 'blank.desktop-arrange',
        group: 'blankView',
        order: 2,
        targets: ['blank'],
        surfaces: ['desktop'],
        when: () => Boolean(desktopLayoutActions && typeof desktopLayoutActions.setFlow === 'function'),
        label: () => t('arrangeIcons'),
        children: () => {
          const layout = desktopLayoutActions.getLayout ? desktopLayoutActions.getLayout() : {}
          const flow = layout && layout.flow === 'horizontal' ? 'horizontal' : 'vertical'
          return [
            {
              id: 'desktop.arrange.vertical',
              label: () => (flow === 'vertical' ? '✓ ' : '') + t('verticalLayout'),
              checked: () => flow === 'vertical',
              execute: () => desktopLayoutActions.setFlow('vertical'),
            },
            {
              id: 'desktop.arrange.horizontal',
              label: () => (flow === 'horizontal' ? '✓ ' : '') + t('horizontalLayout'),
              checked: () => flow === 'horizontal',
              execute: () => desktopLayoutActions.setFlow('horizontal'),
            },
          ]
        },
      },
      {
        id: 'blank.desktop-sort',
        group: 'blankView',
        order: 5,
        targets: ['blank'],
        surfaces: ['desktop'],
        when: () => Boolean(desktopLayoutActions && typeof desktopLayoutActions.setSort === 'function'),
        label: () => t('sortBy'),
        children: () => {
          const layout = desktopLayoutActions.getLayout ? desktopLayoutActions.getLayout() : {}
          const sortKey = (layout && layout.sortKey) || 'name'
          const sortDir = layout && layout.sortDir === 'desc' ? 'desc' : 'asc'
          const dirsFirst = !(layout && layout.dirsFirst === false)
          const items = SORT_OPTIONS.map((option) => ({
            id: 'desktop.sort.' + option.key,
            label:
              (sortKey === option.key ? '✓ ' : '') +
              t(option.labelKey) +
              (sortKey === option.key ? (sortDir === 'desc' ? ' ↓' : ' ↑') : ''),
            checked: sortKey === option.key,
            execute: () => desktopLayoutActions.setSort(option.key),
          }))
          if (typeof desktopLayoutActions.toggleDirsFirst === 'function') {
            items.push({ separator: true })
            items.push({
              id: 'desktop.sort.dirs-first',
              label: (dirsFirst ? '✓ ' : '') + t('dirsFirst'),
              checked: dirsFirst,
              execute: () => desktopLayoutActions.toggleDirsFirst(),
            })
          }
          return items
        },
      },
      {
        id: 'blank.refresh',
        group: 'blankView',
        order: 10,
        targets: ['blank'],
        surfaces: ['desktop', 'files-panel'],
        when: (ctx) => Boolean(ctx.target.directory),
        label: () => t('refresh'),
        kbd: 'F5',
        execute: (ctx) => refreshPath(ctx.target.directory),
      },
      ...(gridZoomActions
        ? [
            {
              id: 'blank.grid-zoom',
              group: 'blankView',
              order: 12,
              targets: ['blank'],
              surfaces: ['desktop', 'files-panel'],
              when: (ctx) =>
                ctx.surface.kind === 'desktop' ||
                !ctx.surface.window ||
                (ctx.surface.window.viewMode || 'grid') === 'grid',
              label: '图标大小',
              children: (ctx) => {
                const scope = ctx.surface.kind === 'desktop' ? 'desktop' : 'window'
                const curIdx = gridZoomActions.getZoomIdx(scope)
                return GRID_ZOOM_LEVELS.map((lvl) => ({
                  id: `blank.grid-zoom.${scope}.${lvl.idx}`,
                  label: (curIdx === lvl.idx ? '✓ ' : '') + `${lvl.label} (${lvl.ico}px)`,
                  checked: curIdx === lvl.idx,
                  execute: () => gridZoomActions.setZoomIdx(scope, lvl.idx),
                }))
              },
            },
          ]
        : []),
      {
        id: 'blank.wallpaper',
        group: 'blankView',
        order: 20,
        targets: ['blank'],
        surfaces: ['desktop'],
        label: () => t('wallpaper'),
        execute: () => {
          if (openWallpaperPanel) openWallpaperPanel()
          else if (typeof cycleWallpaper === 'function') cycleWallpaper()
        },
      },
    )

    return registry.registerMany(defs)
  }

  // Shared internal registry for direct facade callers (`entryMenuItems` / `blankMenuItems`).
  const localRegistry = deps.contextMenu || createContextMenuRegistry({ getState, patch })
  registerMenuItems(localRegistry)

  function entryMenuItems(entry, target) {
    if (!entry) return []
    const isDesktop = !target || target.kind === 'desktop'
    const inPreview = Boolean(target && target.kind === 'workspace-preview')
    const inPrism = Boolean(target && target.kind === 'prism-canvas')
    const surfaceKind = inPreview ? 'wm-preview' : inPrism ? 'prism-canvas' : isDesktop ? 'desktop' : 'files-panel'
    const sid = inPreview
      ? 'wm-preview'
      : isDesktop
        ? 'desktop'
        : target && (target.windowId || target.id)
          ? target.windowId || target.id
          : undefined
    const currentSel = selectionFor(sid)
    const multiCount = !inPreview && !inPrism && currentSel.includes(entry.path) ? currentSel.length : 1
    const selItems = !inPreview && !inPrism && multiCount > 1 ? currentSel.slice() : [entry.path]
    const ctx = {
      state: getState(),
      target: {
        kind: entry.dir ? 'folder' : 'file',
        entry,
        workspace: (target && target.workspace) || null,
        onAddToSupervisor: target && target.onAddToSupervisor,
      },
      surface: {
        kind: surfaceKind,
        windowId:
          !isDesktop && !inPreview && target && (target.windowId || target.id) ? target.windowId || target.id : null,
        window: !isDesktop && !inPreview ? (target && target.window) || target : null,
        viewMode: (target && target.viewMode) || '',
      },
      selection: {
        mode: multiCount > 1 ? 'multi' : 'single',
        count: multiCount,
        items: selItems,
      },
      capabilities: capabilitiesOf(getState().info),
    }
    return localRegistry.resolve(ctx)
  }

  function blankMenuItems(directory, options) {
    const desktop = Boolean(options && options.desktop)
    const ctx = {
      state: getState(),
      target: { kind: 'blank', directory: String(directory || '') },
      surface: {
        kind: desktop ? 'desktop' : 'files-panel',
        windowId: options && options.window ? options.window.id : null,
        window: (options && options.window) || null,
        viewMode: '',
      },
      selection: { mode: 'single', count: 0, items: [] },
      capabilities: capabilitiesOf(getState().info),
    }
    return localRegistry.resolve(ctx)
  }

  return {
    openEntry: (...args) => guard('files.menus.openEntry', () => openEntry(...args), undefined),
    entryMenuItems: (...args) => guard('files.menus.entry', () => entryMenuItems(...args), []),
    createEntry: (...args) => guard('files.menus.createEntry', () => createEntry(...args), undefined),
    openDirectoryInFileManager: (...args) =>
      guard('files.menus.openDir', () => openDirectoryInFileManager(...args), undefined),
    revealInFileManager: (...args) => guard('files.menus.reveal', () => revealInFileManager(...args), undefined),
    openTerminalHere: (...args) => guard('files.menus.terminal', () => openTerminalHere(...args), undefined),
    blankMenuItems: (...args) => guard('files.menus.blank', () => blankMenuItems(...args), []),
    registerMenuItems: (...args) =>
      guard(
        'files.menus.register',
        () => registerMenuItems(...args),
        () => {},
      ),
  }
}
