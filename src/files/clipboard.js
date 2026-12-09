// Clipboard and paste flow.
//
// The clipboard lives in the app store; this service owns the command flow:
// copy/cut bookkeeping, conflict detection, RPC execution and the toast/dialog
// reporting. Dropping files calls the same paste path.
import { guard, guardAsync } from '../core/errors.js'
import { pruneSelectionInState, surfaceSelection } from './selection.js'

export function createClipboard(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const t = deps.t
  const setTip = deps.setTip
  const describeError = deps.describeError
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const debugLog = typeof deps.debugLog === 'function' ? deps.debugLog : () => {}
  const baseName = deps.baseName
  const dirName = deps.dirName
  const samePath = deps.samePath
  const refreshPath = deps.refreshPath
  const refreshHistoryState = typeof deps.refreshHistoryState === 'function' ? deps.refreshHistoryState : null
  const onFilesMutated = typeof deps.onFilesMutated === 'function' ? deps.onFilesMutated : null
  const onPathsMoved = typeof deps.onPathsMoved === 'function' ? deps.onPathsMoved : null
  const beforePathsMove = typeof deps.beforePathsMove === 'function' ? deps.beforePathsMove : null
  const fileOps = deps.fileOps || null
  const reportFailures = deps.reportFailures
  const entriesIn = deps.entriesIn
  const pasteTarget = deps.pasteTarget

  function copySelection(mode, surfaceId) {
    const paths = surfaceSelection(getState(), surfaceId).slice()
    debugLog('action-copy', { mode, count: paths.length, focusId: getState().focusId, hoverId: getState().hoverId })
    if (paths.length === 0) {
      setTip(t('nothingSelected'))
      return
    }
    patch({ clipboard: { paths, mode } })
    setTip((mode === 'cut' ? t('cut') : t('copied')) + ' ' + paths.length + ' ' + t('items'))
  }

  async function runPaste(destination, sources, mode, conflict, options) {
    // "cut" is a clipboard concept; the host only knows copy and move.
    const operation = mode === 'cut' || mode === 'move' ? 'move' : 'copy'
    const fromClipboard = !(options && options.fromClipboard === false)
    const verb = operation === 'move' ? '移动' : '复制'
    trace('paste-run', { destination, count: sources.length, mode: operation, conflict })
    debugLog('action-paste-run', { destination, sources: sources.slice(0, 4), mode: operation, conflict })
    if (operation === 'move' && beforePathsMove) {
      const check = await beforePathsMove(sources)
      if (check && check.allowed === false) return
    }
    const managed = Boolean(fileOps && typeof fileOps.hasManagedCenter === 'function' && fileOps.hasManagedCenter())
    let activeJobId = ''
    try {
      let result = null
      if (fileOps && typeof fileOps.isSupported === 'function' && fileOps.isSupported()) {
        const job = await fileOps.run(
          { kind: 'paste', sources, destination, mode: operation, conflict },
          { keepOnComplete: managed },
        )
        if (!job) throw new Error('文件任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '操作失败')
        if (job.status === 'cancelled') {
          const rbFailed = Array.isArray(job.rollback && job.rollback.failed) ? job.rollback.failed : []
          const cancelText = '已取消' + verb + '并撤销变更' + (rbFailed.length ? ' · 回滚失败 ' + rbFailed.length : '')
          if (managed && activeJobId && typeof fileOps.settle === 'function') {
            fileOps.settle(activeJobId, {
              kind: 'paste',
              status: 'cancelled',
              label: '已取消' + verb,
              detailText: cancelText,
            })
          } else {
            setTip(cancelText)
          }
          if (rbFailed.length > 0) reportFailures('取消回滚失败', { failed: rbFailed })
          refreshPath(destination)
          const srcDirs = Array.from(new Set(sources.map((s) => dirName(s)).filter(Boolean)))
          for (const d of srcDirs) {
            if (!samePath(d, destination)) refreshPath(d)
          }
          if (refreshHistoryState) refreshHistoryState()
          if (onFilesMutated) onFilesMutated()
          return
        }
        result = job.result || { done: [], failed: [] }
      } else {
        result = await rpc('paste', { sources, destination, mode: operation, conflict })
      }
      debugLog('action-paste-done', {
        destination,
        done: result.done.length,
        failed: (result.failed || []).slice(0, 3).map((item) => ({ path: item.path, error: item.error })),
      })
      trace('paste-result', { destination, done: result.done.length, failed: result.failed.length })
      const rawDone = Array.isArray(result && result.done) ? result.done : []
      const nonSkippedDone = rawDone.filter((item) => !item || !item.skipped)
      const movedDone = rawDone.filter((item) => item && item.source && item.destination && !item.skipped)
      if (operation === 'move') {
        const movedFromDone = nonSkippedDone
          .map((item) => (typeof item === 'string' ? item : (item && (item.source || item.path)) || ''))
          .filter(Boolean)
        const movedSources =
          movedFromDone.length > 0
            ? movedFromDone
            : (!result.failed || result.failed.length === 0) && !rawDone.some((d) => d && d.skipped)
              ? sources
              : []
        const pruned = movedSources.length > 0 ? pruneSelectionInState(getState(), movedSources, samePath) : {}
        const clearClip = fromClipboard && (!result.failed || result.failed.length === 0)
        if (clearClip || movedSources.length > 0) {
          patch(clearClip ? Object.assign({ clipboard: null }, pruned) : pruned)
        }
      }
      const okCount = nonSkippedDone.length
      const fromName = baseName(dirName(sources[0]))
      const toName = baseName(destination) || destination
      const what = sources.length === 1 ? baseName(sources[0]) : okCount + ' 项文件'
      const message =
        sources.length === 1 && fromName
          ? what + ' 从 ' + fromName + ' ' + verb + '到 ' + toName
          : '已' + verb + ' ' + okCount + ' 项到 ' + toName
      if (managed && activeJobId && typeof fileOps.settle === 'function') {
        fileOps.settle(activeJobId, {
          kind: 'paste',
          status: result.failed.length > 0 ? 'error' : 'done',
          label: message,
          detailText: result.failed.length ? '失败 ' + result.failed.length + ' 项' : '操作已完成',
        })
      } else {
        setTip(message + (result.failed.length ? ' · 失败 ' + result.failed.length : ''))
      }
      if (result.failed.length > 0) reportFailures(t('pasteFailed'), result)
      refreshPath(destination)
      if (operation === 'move') {
        const moved = movedDone.map((item) => ({ from: item.source, to: item.destination }))
        if (moved.length > 0 && onPathsMoved) onPathsMoved(moved)
        // A move empties the source panels as well as filling the target.
        const srcDirs = Array.from(new Set(sources.map((s) => dirName(s)).filter(Boolean)))
        for (const dir of srcDirs) {
          if (!samePath(dir, destination)) refreshPath(dir)
        }
      }
      if (refreshHistoryState) refreshHistoryState()
      if (onFilesMutated) onFilesMutated()
      if (options && typeof options.onComplete === 'function') {
        await Promise.resolve(options.onComplete(result)).catch(() => {})
      }
    } catch (error) {
      const message = describeError(error)
      trace('paste-error', { destination, message })
      if (managed && activeJobId && typeof fileOps.settle === 'function') {
        fileOps.settle(activeJobId, {
          kind: 'paste',
          status: 'error',
          label: t('pasteFailed'),
          detailText: message,
        })
      } else {
        setTip(message)
      }
      patch({ dialog: { kind: 'confirm', title: t('pasteFailed'), text: message, confirmLabel: t('ok') } })
    }
  }

  function resolveConflict(policy) {
    const dialog = getState().dialog
    patch({ dialog: null })
    if (!dialog || dialog.kind !== 'conflict') return
    if (policy === 'cancel') return
    runPaste(dialog.destination, dialog.sources, dialog.mode, policy, {
      fromClipboard: dialog.fromClipboard !== false,
      onComplete: typeof dialog.onComplete === 'function' ? dialog.onComplete : undefined,
    })
  }

  function transferInto(destination, sources, mode, options) {
    const fromClipboard = !(options && options.fromClipboard === false)
    const onComplete = options && typeof options.onComplete === 'function' ? options.onComplete : undefined
    const taken = new Set(
      entriesIn(destination)
        .map((entry) => String((entry && entry.name) || '').toLowerCase())
        .filter(Boolean),
    )
    const clashes = sources.filter((path) => taken.has(String(baseName(path) || '').toLowerCase()))
    if (clashes.length > 0) {
      patch({
        dialog: {
          kind: 'conflict',
          sources: sources.slice(),
          destination,
          mode,
          count: clashes.length,
          fromClipboard,
          onComplete,
        },
      })
      return
    }
    runPaste(destination, sources.slice(), mode, 'rename', { fromClipboard, onComplete })
  }

  function pasteInto(destination) {
    const clipboard = getState().clipboard
    debugLog('action-paste', {
      destination: destination || null,
      focusId: getState().focusId,
      hoverId: getState().hoverId,
      clipboard: clipboard ? clipboard.paths.length : 0,
      mode: clipboard ? clipboard.mode : null,
    })
    if (!clipboard || clipboard.paths.length === 0) {
      trace('paste-empty')
      setTip(t('nothingToPaste'))
      return
    }
    if (!destination) {
      trace('paste-no-target', { focusId: getState().focusId, hoverId: getState().hoverId })
      setTip(t('nothingToPaste'))
      return
    }
    transferInto(destination, clipboard.paths.slice(), clipboard.mode, { fromClipboard: true })
  }

  function pasteFocused() {
    const directory = pasteTarget()
    if (!directory) {
      trace('paste-no-target', { focusId: getState().focusId, hoverId: getState().hoverId })
      setTip(t('nothingToPaste'))
      return
    }
    pasteInto(directory)
  }

  function dropPathsOn(paths, destination, mode, options) {
    const isCopy = mode === 'copy'
    const list = (paths || []).filter((path) => {
      if (!path) return false
      if (samePath(path, destination)) return false
      // Moving an item back into its own folder is a no-op; copying into it makes a copy.
      return isCopy || !samePath(dirName(path), destination)
    })
    if (list.length === 0) return
    if (!destination) return
    // Never overwrite or clear `state.clipboard` during drag-and-drop.
    transferInto(destination, list, mode === 'copy' ? 'copy' : 'move', {
      fromClipboard: false,
      onComplete: options && typeof options.onComplete === 'function' ? options.onComplete : undefined,
    })
  }

  return {
    copySelection: (...args) => guard('files.clipboard.copy', () => copySelection(...args), undefined),
    pasteInto: (...args) => guard('files.clipboard.pasteInto', () => pasteInto(...args), undefined),
    pasteFocused: (...args) => guard('files.clipboard.pasteFocused', () => pasteFocused(...args), undefined),
    resolveConflict: (...args) => guard('files.clipboard.resolveConflict', () => resolveConflict(...args), undefined),
    dropPathsOn: (...args) => guard('files.clipboard.drop', () => dropPathsOn(...args), undefined),
    runPaste: (...args) => guardAsync('files.clipboard.runPaste', () => runPaste(...args), null),
  }
}
