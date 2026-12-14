/**
 * Held Messages ("待发") 4-tab anchored popover, double-click inline editor,
 * and closed-popover undo toast. Lazy-loaded via `client-ui-overlays.js`.
 *
 * Mounted at `.fm-root` top level (Pitfall #54), bottom-anchored directly above
 * the capsule trigger (no floating gap), with streaming attachment upload/preview.
 * Zero module-level mutable state.
 */
import { normalizePathKey } from '../core/paths.js'
import { HELD_BLOB_ENDPOINT, isExternalFileDrag, resolveLocalFilePath } from '../files/external-drop.js'
import { IMAGE_MEDIA_TYPES, formatBytes, inferMediaType, resolveLimits } from './attachments.js'
import {
  filterAndSortHeldItems,
  resolveEditExitAction,
  resolveNewItemBinding,
  validateHeldPayload,
} from './held-model.js'

const POPOVER_WIDTH = 420
const POPOVER_MIN_HEADROOM = 220
const EMPTY_ITEMS = Object.freeze([])
const EMPTY_CTX = Object.freeze({})

function finiteTs(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function formatRelativeTime(ts) {
  const ms = finiteTs(ts)
  if (!ms) return ''
  const diff = Math.max(0, Date.now() - ms)
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return min + ' 分钟前'
  const hr = Math.floor(min / 60)
  if (hr < 24) return hr + ' 小时前'
  const day = Math.floor(hr / 24)
  if (day < 30) return day + ' 天前'
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * Compute bottom-anchored popover coordinates directly above the trigger rect,
 * flipping below only when headroom is too tight.
 */
export function computeHeldPopoverPosition(anchor, viewport) {
  const vw = Math.max(320, Number((viewport && viewport.width) || 1280))
  const vh = Math.max(280, Number((viewport && viewport.height) || 760))
  const width = Math.min(POPOVER_WIDTH, vw - 24)
  const rect = anchor && typeof anchor === 'object' ? anchor : {}
  const anchorLeft = Number.isFinite(Number(rect.left)) ? Number(rect.left) : Math.round((vw - width) / 2)
  const anchorTop = Number.isFinite(Number(rect.top)) ? Number(rect.top) : Math.round(vh * 0.72)
  const anchorHeight = Number.isFinite(Number(rect.height)) ? Number(rect.height) : 26

  const left = Math.max(12, Math.min(vw - width - 12, Math.round(anchorLeft - 32)))
  const headroom = anchorTop - 16
  if (headroom >= POPOVER_MIN_HEADROOM) {
    const bottom = Math.max(12, Math.round(vh - anchorTop + 10))
    const maxHeight = Math.min(480, Math.max(200, Math.round(anchorTop - 24)))
    return { left, bottom, top: null, width, maxHeight }
  }
  const top = Math.min(vh - 180, Math.round(anchorTop + anchorHeight + 10))
  const maxHeight = Math.min(480, Math.max(180, Math.round(vh - top - 16)))
  return { left, top, bottom: null, width, maxHeight }
}

export function createHeldPopover(deps) {
  const h = deps.h
  const React = deps.React

  function HeldUndoToast(props) {
    const undo = props && props.undo
    if (!undo || !undo.id) return null
    const onRestore = typeof props.onRestore === 'function' ? props.onRestore : () => {}
    const onDismiss = typeof props.onDismiss === 'function' ? props.onDismiss : () => {}
    return h(
      'div',
      {
        className: 'fm-held-floating-undo',
        role: 'status',
        'data-fm-held-undo': '1',
      },
      h('span', { className: 'fm-held-floating-undo-text' }, String(undo.label || '已移除待发')),
      h(
        'button',
        {
          type: 'button',
          className: 'fm-held-btn fm-held-btn-warn',
          onClick: () => onRestore(),
        },
        '撤销',
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'fm-held-icon-btn',
          'aria-label': '关闭提示',
          onClick: () => onDismiss(),
        },
        '×',
      ),
    )
  }

  function HeldPopover(props) {
    const p = props || {}
    const open = Boolean(p.open)
    const items = Array.isArray(p.items) ? p.items : EMPTY_ITEMS
    const activeTab = String(p.activeTab || 'session')
    const anchorRect = p.anchorRect || null
    const ctx = p.classificationCtx || EMPTY_CTX
    const isArchived = Boolean(p.isArchived)
    const activeSessionBusy = Boolean(p.activeSessionBusy)
    const imageLimits = p.imageLimits || null
    const undo = p.undo || null
    const drag = p.drag || null
    const onChangeTab = typeof p.onChangeTab === 'function' ? p.onChangeTab : () => {}
    const onClose = typeof p.onClose === 'function' ? p.onClose : () => {}
    const onCreate = typeof p.onCreate === 'function' ? p.onCreate : async () => ({ ok: false })
    const onUpdate = typeof p.onUpdate === 'function' ? p.onUpdate : async () => ({ ok: false })
    const onDelete = typeof p.onDelete === 'function' ? p.onDelete : async () => ({ ok: false })
    const onRestore = typeof p.onRestore === 'function' ? p.onRestore : async () => ({ ok: false })
    const onSend = typeof p.onSend === 'function' ? p.onSend : async () => ({ ok: false })
    const onLoadToComposer = typeof p.onLoadToComposer === 'function' ? p.onLoadToComposer : async () => ({ ok: false })
    const onReassign = typeof p.onReassign === 'function' ? p.onReassign : async () => ({ ok: false })
    const onJumpSession = typeof p.onJumpSession === 'function' ? p.onJumpSession : () => {}
    const onUploadBlob = typeof p.onUploadBlob === 'function' ? p.onUploadBlob : null
    const onCheckRefs = typeof p.onCheckRefs === 'function' ? p.onCheckRefs : null
    const onTip = typeof p.onTip === 'function' ? p.onTip : () => {}
    const flushRef = p.flushRef || null

    const popRef = React.useRef(null)
    const editCardRef = React.useRef(null)
    const editTextareaRef = React.useRef(null)
    const fileInputRef = React.useRef(null)
    const lastOtherTapRef = React.useRef({ id: '', at: 0 })
    const saveChainRef = React.useRef(Promise.resolve())
    const latestRef = React.useRef(null)
    latestRef.current = {
      items,
      activeTab,
      ctx,
      imageLimits,
      onClose,
      onCreate,
      onUpdate,
      onTip,
      onCheckRefs,
    }

    const [editing, setEditing] = React.useState(null)
    const [sendingIds, setSendingIds] = React.useState(() => new Set())
    const [uploadingEdit, setUploadingEdit] = React.useState(false)
    const [refExistsMap, setRefExistsMap] = React.useState(() => ({}))

    const editingRef = React.useRef(editing)
    editingRef.current = editing

    const viewModel = React.useMemo(() => filterAndSortHeldItems(items, activeTab, ctx), [items, activeTab, ctx])

    const visibleRefPaths = React.useMemo(() => {
      const seen = new Set()
      const list = []
      for (const row of viewModel.rows) {
        const refs = Array.isArray(row.item && row.item.references) ? row.item.references : []
        for (const r of refs) {
          if (!r || !r.path) continue
          const k = normalizePathKey(r.path)
          if (!k || seen.has(k)) continue
          seen.add(k)
          list.push(r.path)
        }
      }
      return list
    }, [viewModel])
    const visibleRefKey = visibleRefPaths.join('\0')

    // Non-blocking reference liveness check for visible tab items (re-runs on in-place ref edits too).
    React.useEffect(() => {
      const checkFn = latestRef.current && latestRef.current.onCheckRefs
      if (!open || !checkFn || visibleRefPaths.length === 0) return undefined
      let alive = true
      Promise.resolve(checkFn(visibleRefPaths))
        .then((res) => {
          if (!alive || !res || !res.exists) return
          setRefExistsMap((prev) => Object.assign({}, prev, res.exists))
        })
        .catch(() => {})
      return () => {
        alive = false
      }
    }, [open, visibleRefKey])

    const focusEditTextarea = React.useCallback(() => {
      const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0)
      schedule(() => {
        const node = editTextareaRef.current
        if (!node) return
        try {
          node.focus()
          node.setSelectionRange(node.value.length, node.value.length)
        } catch {
          /* unmounted */
        }
      })
    }, [])

    const commitEditExit = React.useCallback(async (trigger) => {
      const live = latestRef.current
      const cur = editingRef.current
      if (!cur) {
        if (trigger === 'outside-popover') live.onClose()
        return { ok: true }
      }
      const decision = resolveEditExitAction(cur.before, cur.draft, trigger, cur.isNew)
      editingRef.current = null
      setEditing(null)

      let savePromise = Promise.resolve({ ok: true })
      if (decision.action === 'save') {
        const check = validateHeldPayload(cur.draft, live.imageLimits)
        if (!check.ok) {
          live.onTip(check.error)
          editingRef.current = cur
          setEditing(cur)
          return { ok: false, error: check.error }
        }
        const runPersist = async () => {
          const curLive = latestRef.current
          if (cur.isNew) {
            const binding = resolveNewItemBinding(cur.tabAtStart || curLive.activeTab, curLive.ctx)
            return curLive.onCreate({
              text: cur.draft.text,
              references: cur.draft.references,
              blobRefs: cur.draft.attachments,
              ...binding,
            })
          }
          const keepAttachmentIds = cur.draft.attachments
            .filter((a) => cur.originalBlobIds.has(a.blobId))
            .map((a) => a.blobId)
          const addBlobRefs = cur.draft.attachments.filter((a) => !cur.originalBlobIds.has(a.blobId))
          return curLive.onUpdate({
            id: cur.id,
            text: cur.draft.text,
            references: cur.draft.references,
            keepAttachmentIds,
            addBlobRefs,
          })
        }
        savePromise = saveChainRef.current.then(runPersist, runPersist)
        saveChainRef.current = savePromise.catch(() => {})
      } else if (decision.action === 'revert' && decision.notify) {
        live.onTip(decision.notify)
      }

      if (decision.closePopover) live.onClose()
      const result = await savePromise.catch((err) => ({ ok: false, error: String((err && err.message) || err) }))
      if (result && result.ok === false && result.error) latestRef.current.onTip(result.error)
      return result || { ok: true }
    }, [])

    // Allow app.js (window close / Workspace Manager open) to flush active edits safely.
    React.useEffect(() => {
      if (!flushRef) return undefined
      flushRef.current = () => commitEditExit('outside-popover')
      return () => {
        if (flushRef.current) flushRef.current = null
      }
    }, [flushRef, commitEditExit])

    const startEditItem = React.useCallback(
      async (item) => {
        if (!item || !item.id) return
        if (editingRef.current && editingRef.current.id !== item.id) {
          await commitEditExit('outside-card')
        }
        const snap = {
          text: String(item.text || ''),
          references: Array.isArray(item.references) ? item.references.map((r) => ({ ...r })) : [],
          attachments: Array.isArray(item.attachments) ? item.attachments.map((a) => ({ ...a })) : [],
        }
        const next = {
          id: item.id,
          isNew: false,
          tabAtStart: latestRef.current.activeTab,
          originalBlobIds: new Set(snap.attachments.map((a) => a.blobId)),
          before: snap,
          draft: {
            text: snap.text,
            references: snap.references.map((r) => ({ ...r })),
            attachments: snap.attachments.map((a) => ({ ...a })),
          },
        }
        editingRef.current = next
        setEditing(next)
        focusEditTextarea()
      },
      [commitEditExit, focusEditTextarea],
    )

    const startNewItem = React.useCallback(async () => {
      if (editingRef.current) {
        await commitEditExit('outside-card')
      }
      const empty = { text: '', references: [], attachments: [] }
      const next = {
        id: '__new__',
        isNew: true,
        tabAtStart: activeTab,
        originalBlobIds: new Set(),
        before: empty,
        draft: { text: '', references: [], attachments: [] },
      }
      editingRef.current = next
      setEditing(next)
      focusEditTextarea()
    }, [activeTab, commitEditExit, focusEditTextarea])

    // Outside click auto-save + popover dismiss (never uses textarea.blur so file picker never closes editor!)
    React.useEffect(() => {
      if (!open || typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const target = event && event.target
        if (!target || typeof target.closest !== 'function') return
        if (target.closest('[data-held-entry="1"]')) return
        const popEl = popRef.current
        if (!popEl) return
        if (!popEl.contains(target)) {
          commitEditExit('outside-popover').catch(() => {})
          return
        }
        if (editingRef.current) {
          const cardEl = editCardRef.current
          if (cardEl && !cardEl.contains(target)) {
            if (target.closest('button')) return
            const otherCard = target.closest('.fm-held-card[data-held-id]')
            const otherId = otherCard ? String(otherCard.getAttribute('data-held-id') || '') : ''
            commitEditExit('outside-card').catch(() => {})
            if (otherId) lastOtherTapRef.current = { id: otherId, at: Date.now() }
          }
          return
        }
        const tappedCard = target.closest('.fm-held-card[data-held-id]')
        if (tappedCard && !target.closest('button')) {
          const id = String(tappedCard.getAttribute('data-held-id') || '')
          if (id && lastOtherTapRef.current.id === id && Date.now() - lastOtherTapRef.current.at < 380) {
            lastOtherTapRef.current = { id: '', at: 0 }
            const found = latestRef.current.items.find((it) => it && it.id === id)
            if (found) startEditItem(found).catch(() => {})
          }
        }
      }
      const onKeyDown = (event) => {
        const composing =
          Boolean(event.nativeEvent && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) ||
          event.isComposing === true
        if (composing) return
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (editingRef.current) {
          commitEditExit('escape').catch(() => {})
        } else {
          latestRef.current.onClose()
        }
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      window.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        window.removeEventListener('keydown', onKeyDown, true)
      }
    }, [open, commitEditExit, startEditItem])

    if (!open) return null

    const viewport =
      typeof window !== 'undefined'
        ? { width: window.innerWidth, height: window.innerHeight }
        : { width: 1280, height: 760 }
    const pos = computeHeldPopoverPosition(anchorRect, viewport)
    const style = {
      left: pos.left + 'px',
      width: pos.width + 'px',
      maxHeight: pos.maxHeight + 'px',
      ...(pos.bottom !== null ? { bottom: pos.bottom + 'px' } : { top: pos.top + 'px' }),
    }

    const addFilesToEditDraft = async (fileList) => {
      const cur = editingRef.current
      if (!cur) return
      const picked = Array.from(fileList || []).filter(Boolean)
      if (picked.length === 0) return
      if (!onUploadBlob) {
        onTip('当前环境不支持附件流式写入')
        return
      }
      const limits = resolveLimits(imageLimits)
      setUploadingEdit(true)
      try {
        const added = []
        let workingImages = cur.draft.attachments.filter((a) => a && a.kind === 'image')
        let workingImageBytes = workingImages.reduce((s, a) => s + (Number(a.size) || 0), 0)
        for (const file of picked) {
          const name = String(file.name || '附件')
          const mediaType = inferMediaType(name, file.type)
          const isImage = IMAGE_MEDIA_TYPES.indexOf(mediaType) >= 0
          if (!isImage && mediaType.indexOf('image/') === 0) {
            onTip(`图片「${name}」格式不支持（仅 PNG/JPEG/WebP/GIF）`)
            continue
          }
          const size = Number(file.size) || 0
          if (isImage) {
            if (limits.mediaTypes.indexOf(mediaType) < 0) {
              onTip(`图片「${name}」格式不支持`)
              continue
            }
            if (size <= 0) {
              onTip(`图片「${name}」内容为空`)
              continue
            }
            if (size > limits.maxImageBytes) {
              onTip(`图片「${name}」超过单张上限 ${formatBytes(limits.maxImageBytes)}`)
              continue
            }
            if (workingImages.length >= limits.maxImagesPerMessage) {
              onTip(`单条消息最多附加 ${limits.maxImagesPerMessage} 张图片`)
              continue
            }
            if (workingImageBytes + size > limits.maxMessageImageBytes) {
              onTip(`图片合计超过 ${formatBytes(limits.maxMessageImageBytes)} 上限`)
              continue
            }
          }
          const stored = await onUploadBlob({
            body: file,
            name,
            mediaType: isImage ? mediaType : mediaType || 'application/octet-stream',
            kind: isImage ? 'image' : 'file',
          })
          if (stored && stored.blobId) {
            added.push(stored)
            if (stored.kind === 'image') {
              workingImages = workingImages.concat([stored])
              workingImageBytes += Number(stored.size) || 0
            }
          }
        }
        if (added.length > 0 && editingRef.current && editingRef.current.id === cur.id) {
          setEditing((prev) => {
            if (!prev || prev.id !== cur.id) return prev
            const next = {
              ...prev,
              draft: {
                ...prev.draft,
                attachments: prev.draft.attachments.concat(added),
              },
            }
            editingRef.current = next
            return next
          })
          focusEditTextarea()
        }
      } catch (error) {
        onTip(String((error && error.message) || error || '添加附件失败'))
      } finally {
        setUploadingEdit(false)
      }
    }

    const runActionAfterFlush = async (fn) => {
      if (editingRef.current) {
        const res = await commitEditExit('outside-card')
        if (res && res.ok === false) return
      }
      await fn()
    }

    const handleSendClick = (item) => {
      runActionAfterFlush(async () => {
        setSendingIds((prev) => {
          const next = new Set(prev)
          next.add(item.id)
          return next
        })
        try {
          await onSend(item)
        } finally {
          setSendingIds((prev) => {
            if (!prev.has(item.id)) return prev
            const next = new Set(prev)
            next.delete(item.id)
            return next
          })
        }
      }).catch(() => {})
    }

    const appendRefsToEditDraft = (editId, incomingRefs) => {
      if (!Array.isArray(incomingRefs) || incomingRefs.length === 0) return
      setEditing((prev) => {
        if (!prev || prev.id !== editId) return prev
        const seen = new Set(prev.draft.references.map((r) => normalizePathKey(r.path)))
        const nextRefs = prev.draft.references.slice()
        for (const r of incomingRefs) {
          const rawPath = String((r && r.path) || '').trim()
          const k = normalizePathKey(rawPath)
          if (!k || seen.has(k)) continue
          seen.add(k)
          const name =
            String((r && r.name) || '') ||
            rawPath
              .split(/[\\/]+/)
              .filter(Boolean)
              .pop() ||
            rawPath
          nextRefs.push({ path: rawPath, name })
        }
        const next = { ...prev, draft: { ...prev.draft, references: nextRefs } }
        editingRef.current = next
        return next
      })
    }

    const renderEditCard = (editState, labelText) => {
      const draft = editState.draft
      return h(
        'div',
        {
          key: 'edit:' + editState.id,
          ref: editCardRef,
          className: 'fm-held-card is-editing',
          'data-held-edit-card': '1',
          onDragOver: (event) => {
            const hasInternal = Boolean(drag && typeof drag.isEmpty === 'function' && !drag.isEmpty())
            if (!hasInternal && !isExternalFileDrag(event, false)) return
            event.preventDefault()
            event.stopPropagation()
          },
          onDrop: (event) => {
            event.preventDefault()
            event.stopPropagation()
            const hasInternal = Boolean(drag && typeof drag.isEmpty === 'function' && !drag.isEmpty())
            if (hasInternal) {
              const paths = drag.getSelection().slice()
              appendRefsToEditDraft(
                editState.id,
                paths.map((rawPath) => ({ path: String(rawPath) })),
              )
              return
            }
            const files = event.dataTransfer && event.dataTransfer.files ? Array.from(event.dataTransfer.files) : []
            const localRefs = []
            const uploadFiles = []
            for (const f of files) {
              const localPath = resolveLocalFilePath(f)
              const mediaType = inferMediaType(f.name, f.type)
              const isImg = IMAGE_MEDIA_TYPES.indexOf(mediaType) >= 0
              if (localPath && !isImg) {
                localRefs.push({ path: localPath, name: f.name || localPath })
              } else {
                uploadFiles.push(f)
              }
            }
            appendRefsToEditDraft(editState.id, localRefs)
            if (uploadFiles.length > 0) addFilesToEditDraft(uploadFiles).catch(() => {})
          },
        },
        h(
          'div',
          { className: 'fm-held-card-top' },
          h(
            'span',
            { className: 'fm-held-prov is-current' },
            (editState.isNew ? '新建待发 · ' : '编辑中 · ') + labelText,
          ),
          h('span', { className: 'fm-held-time' }, 'Enter 换行'),
        ),
        h('textarea', {
          ref: editTextareaRef,
          className: 'fm-held-edit-input',
          value: draft.text,
          placeholder: '输入待发内容… 支持直接粘贴图片或拖入文件',
          onChange: (event) => {
            const val = event.currentTarget.value
            setEditing((prev) => {
              if (!prev || prev.id !== editState.id) return prev
              const next = { ...prev, draft: { ...prev.draft, text: val } }
              editingRef.current = next
              return next
            })
          },
          onPaste: (event) => {
            const cd = event && event.clipboardData
            if (!cd) return
            const files =
              cd.files && cd.files.length > 0
                ? Array.from(cd.files)
                : cd.items
                  ? Array.from(cd.items)
                      .filter((it) => it && it.kind === 'file')
                      .map((it) => it.getAsFile())
                      .filter(Boolean)
                  : []
            if (files.length === 0) return
            event.preventDefault()
            event.stopPropagation()
            addFilesToEditDraft(files).catch(() => {})
          },
        }),
        draft.references.length > 0 || draft.attachments.length > 0
          ? h(
              'div',
              { className: 'fm-held-media-row' },
              draft.references.map((r, idx) =>
                h(
                  'span',
                  {
                    key: 'ref:' + r.path,
                    className: 'fm-held-chip fm-held-ref-chip' + (refExistsMap[r.path] === false ? ' is-missing' : ''),
                    title: refExistsMap[r.path] === false ? '本地路径已不存在，仍可按文本发送' : r.path,
                  },
                  h('span', { className: 'fm-held-chip-name' }, '@' + r.name),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-held-chip-x',
                      'aria-label': '移除引用',
                      onClick: () => {
                        setEditing((prev) => {
                          if (!prev || prev.id !== editState.id) return prev
                          const nextRefs = prev.draft.references.filter((_, i) => i !== idx)
                          const next = { ...prev, draft: { ...prev.draft, references: nextRefs } }
                          editingRef.current = next
                          return next
                        })
                        focusEditTextarea()
                      },
                    },
                    '×',
                  ),
                ),
              ),
              draft.attachments.map((a, idx) =>
                h(
                  'span',
                  { key: 'att:' + a.blobId, className: 'fm-held-chip fm-held-att-chip', title: a.name },
                  a.kind === 'image'
                    ? h('img', {
                        className: 'fm-held-thumb',
                        loading: 'lazy',
                        alt: a.name,
                        src: `${HELD_BLOB_ENDPOINT}?id=${encodeURIComponent(a.blobId)}`,
                      })
                    : h('span', { 'aria-hidden': 'true' }, '📎'),
                  h('span', { className: 'fm-held-chip-name' }, a.name),
                  h('span', { className: 'fm-held-chip-size' }, formatBytes(a.size)),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-held-chip-x',
                      'aria-label': '移除附件',
                      onClick: () => {
                        setEditing((prev) => {
                          if (!prev || prev.id !== editState.id) return prev
                          const nextAtts = prev.draft.attachments.filter((_, i) => i !== idx)
                          const next = { ...prev, draft: { ...prev.draft, attachments: nextAtts } }
                          editingRef.current = next
                          return next
                        })
                        focusEditTextarea()
                      },
                    },
                    '×',
                  ),
                ),
              ),
            )
          : null,
        // Hidden file input stays INSIDE editCardRef so opening OS dialog never counts as outside click.
        h('input', {
          ref: fileInputRef,
          type: 'file',
          multiple: true,
          style: { display: 'none' },
          onChange: (event) => {
            const files = event.currentTarget.files ? Array.from(event.currentTarget.files) : []
            event.currentTarget.value = ''
            if (files.length > 0) addFilesToEditDraft(files).catch(() => {})
          },
        }),
        h(
          'div',
          { className: 'fm-held-edit-foot' },
          h(
            'div',
            { className: 'fm-held-edit-tools' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-held-btn',
                disabled: uploadingEdit,
                onClick: () => {
                  if (fileInputRef.current) fileInputRef.current.click()
                },
              },
              uploadingEdit ? '上传中…' : '+ 图片/文件',
            ),
            h('span', { className: 'fm-held-edit-hint' }, '点外侧或按 Esc 自动保存'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-held-btn fm-held-btn-danger',
              'data-held-edit-cancel': '1',
              onClick: () => {
                commitEditExit('cancel-button').catch(() => {})
              },
            },
            '取消',
          ),
        ),
      )
    }

    const targetLabel = isArchived
      ? '当前会话已归档（仅查看/编辑，禁发）'
      : ctx.activeSessionId
        ? `发往：${ctx.activeSessionTitle || '当前会话'}${activeSessionBusy ? '（运行中 · 进排队）' : '（空闲 · 直发）'}`
        : ctx.currentWorkspacePath
          ? `发往：${ctx.currentWorkspaceTitle || '当前工作区'} · 新建会话`
          : '发往：当前目录（首次发送自动建会话）'

    const tabDefs = [
      { id: 'session', label: '当前会话', count: viewModel.counts.session },
      { id: 'workspace', label: '本工作区', count: viewModel.counts.workspace },
      { id: 'detached', label: '独立', count: viewModel.counts.detached },
      { id: 'all', label: '全部', count: viewModel.counts.all },
    ]

    const newBindingLabel = (() => {
      if (!editing || !editing.isNew) return ''
      const b = resolveNewItemBinding(editing.tabAtStart || activeTab, ctx)
      return b.sessionId ? '当前会话' : b.workspacePath ? '本工作区' : '独立备忘'
    })()

    return h(
      'div',
      {
        ref: popRef,
        className: 'fm-held-popover',
        'data-fm-held-popover': '1',
        role: 'dialog',
        'aria-label': '待发消息管理',
        style,
      },
      h(
        'div',
        { className: 'fm-held-head' },
        h(
          'div',
          { className: 'fm-held-title-wrap' },
          h('div', { className: 'fm-held-title' }, '待发'),
          h('div', { className: 'fm-held-target', title: targetLabel }, targetLabel),
        ),
        h(
          'div',
          { className: 'fm-held-head-acts' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-held-btn fm-held-btn-accent',
              'data-held-action': 'new',
              onClick: () => {
                startNewItem().catch(() => {})
              },
            },
            '+ 新建',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-held-icon-btn',
              'aria-label': '关闭待发面板',
              onClick: () => {
                commitEditExit('outside-popover').catch(() => {})
              },
            },
            '×',
          ),
        ),
      ),
      h(
        'div',
        { className: 'fm-held-tabs', role: 'tablist' },
        tabDefs.map((t) =>
          h(
            'button',
            {
              key: t.id,
              type: 'button',
              role: 'tab',
              'aria-selected': activeTab === t.id ? 'true' : 'false',
              className: 'fm-held-tab' + (activeTab === t.id ? ' is-active' : ''),
              'data-held-tab': t.id,
              onClick: () => {
                runActionAfterFlush(() => onChangeTab(t.id)).catch(() => {})
              },
            },
            h('span', null, t.label),
            h('span', { className: 'fm-held-tab-count' }, String(t.count)),
          ),
        ),
      ),
      h(
        'div',
        { className: 'fm-held-body' },
        editing && editing.isNew ? renderEditCard(editing, newBindingLabel) : null,
        viewModel.rows.length === 0 && !(editing && editing.isNew)
          ? h(
              'div',
              { className: 'fm-held-empty' },
              activeTab === 'session'
                ? '当前会话暂无待发。输入框写字或贴图后，点「存入待发」或按 Alt+Enter 即可收进来。'
                : activeTab === 'detached'
                  ? '暂无独立条目。会话移动或工作区迁移后，原有待发会自动留在这里并保持可用。'
                  : '该视图下暂无待发消息，可点右上角「+ 新建」。',
            )
          : viewModel.rows.map(({ item, meta }) => {
              if (editing && !editing.isNew && editing.id === item.id) {
                return renderEditCard(editing, meta.provenanceLabel)
              }
              const sending = sendingIds.has(item.id)
              const refs = Array.isArray(item.references) ? item.references : []
              const atts = Array.isArray(item.attachments) ? item.attachments : []
              return h(
                'div',
                {
                  key: item.id,
                  className: 'fm-held-card' + (item.pinned ? ' is-pinned' : ''),
                  'data-held-id': item.id,
                  onDoubleClick: (event) => {
                    if (
                      event &&
                      event.target &&
                      typeof event.target.closest === 'function' &&
                      event.target.closest('button')
                    ) {
                      return
                    }
                    startEditItem(item).catch(() => {})
                  },
                },
                h(
                  'div',
                  { className: 'fm-held-card-top' },
                  h(
                    'div',
                    { className: 'fm-held-prov-row' },
                    item.pinned ? h('span', { className: 'fm-held-pin-flag', title: '已置顶' }, '📌') : null,
                    h(
                      'span',
                      {
                        className:
                          'fm-held-prov' + (meta.isDetached ? ' is-detached' : meta.inSession ? ' is-current' : ''),
                        title: meta.provenanceLabel,
                      },
                      meta.provenanceLabel,
                    ),
                  ),
                  h('span', { className: 'fm-held-time' }, formatRelativeTime(item.createdAt)),
                ),
                h(
                  'div',
                  {
                    className: 'fm-held-text' + (!String(item.text || '').trim() ? ' is-empty-text' : ''),
                    title: '双击就地编辑',
                  },
                  String(item.text || '').trim() ? item.text : '（无文本，双击可补充说明）',
                ),
                refs.length > 0 || atts.length > 0
                  ? h(
                      'div',
                      { className: 'fm-held-media-row' },
                      refs.map((r) => {
                        const missing = refExistsMap[r.path] === false
                        return h(
                          'span',
                          {
                            key: 'ref:' + r.path,
                            className: 'fm-held-chip fm-held-ref-chip' + (missing ? ' is-missing' : ''),
                            title: missing ? '本地路径已不存在，仍可按 @"path" 发出' : r.path,
                          },
                          h('span', { className: 'fm-held-chip-name' }, (missing ? '⚠ @' : '@') + r.name),
                        )
                      }),
                      atts.map((a) =>
                        h(
                          'span',
                          { key: 'att:' + a.blobId, className: 'fm-held-chip fm-held-att-chip', title: a.name },
                          a.kind === 'image'
                            ? h('img', {
                                className: 'fm-held-thumb',
                                loading: 'lazy',
                                alt: a.name,
                                src: `${HELD_BLOB_ENDPOINT}?id=${encodeURIComponent(a.blobId)}`,
                              })
                            : h('span', { 'aria-hidden': 'true' }, '📎'),
                          h('span', { className: 'fm-held-chip-name' }, a.name),
                          h('span', { className: 'fm-held-chip-size' }, formatBytes(a.size)),
                        ),
                      ),
                    )
                  : null,
                h(
                  'div',
                  { className: 'fm-held-card-acts' },
                  h(
                    'div',
                    { className: 'fm-held-acts-group' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-held-btn fm-held-btn-primary',
                        'data-held-action': 'send',
                        disabled: isArchived || sending,
                        title: isArchived ? '已归档会话无法发消息' : '一键发送到当前激活会话',
                        onClick: () => handleSendClick(item),
                      },
                      sending ? '发送中…' : '↑ 发送',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-held-btn',
                        'data-held-action': 'load',
                        disabled: isArchived || sending,
                        title: isArchived ? '已归档会话不可载入输入框' : '载入输入框（原内容将先自动暂存防丢）',
                        onClick: () => {
                          runActionAfterFlush(() => onLoadToComposer(item)).catch(() => {})
                        },
                      },
                      '载入',
                    ),
                    meta.canReassignToCurrent
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-held-btn',
                            'data-held-action': 'reassign',
                            disabled: sending,
                            title: '归属到当前打开的会话',
                            onClick: () => {
                              runActionAfterFlush(() => onReassign(item.id)).catch(() => {})
                            },
                          },
                          '归属当前',
                        )
                      : null,
                    meta.canJumpToOriginSession
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-held-btn',
                            'data-held-action': 'jump',
                            title: '切换到原属会话',
                            onClick: () => {
                              runActionAfterFlush(() => onJumpSession(item.sessionId)).catch(() => {})
                            },
                          },
                          '跳原会话',
                        )
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'fm-held-acts-group' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-held-icon-btn' + (item.pinned ? ' is-pinned' : ''),
                        'data-held-action': 'pin',
                        title: item.pinned ? '取消置顶' : '置顶',
                        'aria-label': item.pinned ? '取消置顶' : '置顶',
                        onClick: () => {
                          runActionAfterFlush(() => onUpdate({ id: item.id, pinned: !item.pinned })).catch(() => {})
                        },
                      },
                      '📌',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-held-icon-btn',
                        'data-held-action': 'edit',
                        title: '编辑（也可双击条目）',
                        'aria-label': '编辑待发',
                        onClick: () => {
                          startEditItem(item).catch(() => {})
                        },
                      },
                      '✎',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-held-icon-btn',
                        'data-held-action': 'delete',
                        disabled: sending,
                        title: '划掉 / 删除（5 秒内可撤销）',
                        'aria-label': '删除待发',
                        onClick: () => {
                          runActionAfterFlush(() => onDelete(item.id)).catch(() => {})
                        },
                      },
                      '✓',
                    ),
                  ),
                ),
              )
            }),
      ),
      undo && undo.id
        ? h(
            'div',
            { className: 'fm-held-undo-bar', role: 'status' },
            h('span', null, String(undo.label || '已移除待发')),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-held-btn fm-held-btn-warn',
                'data-held-action': 'undo',
                onClick: () => {
                  onRestore().catch(() => {})
                },
              },
              '撤销',
            ),
          )
        : null,
    )
  }

  return { HeldPopover, HeldUndoToast }
}
