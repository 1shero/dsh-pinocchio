// Composer attachment flow: reading picked files into window state, removing
// them, and staging them for the one prompt that will carry them.
//
// Data ownership: the window record still stores the attachment list at
// `ai.attachments`, and the composer still decides when a prompt is sent. This
// factory owns every read/write of that list plus the Host upload calls, so
// `composer.js` keeps queue, draft and send orchestration and delegates all
// attachment state changes here. There is no module-level state: the Host
// capability is a live predicate because the composer is assembled before
// `boot()`'s `info` probe returns, and window state is read through injected
// accessors.
import {
  CLIENT_IMAGE_LIMITS,
  IMAGE_MEDIA_TYPES,
  addCandidates,
  applyUploadResult,
  buildPromptContent,
  describeAttachmentError,
  formatBytes,
  inferMediaType,
  readAttachmentFile,
  removeById,
  removeByIds,
  resolveLimits,
  setAttachmentStatus,
  validateCandidate,
} from './attachments.js'

/**
 * @param {object} deps
 * @param {(action:string, body?:object)=>Promise<any>} deps.rpc
 * @param {(id:string)=>object|null} deps.windowById
 * @param {(win:object)=>object|null} deps.aiOfWindow
 * @param {(id:string, patch:object)=>void} deps.patchWindowAi
 * @param {(text:string)=>void} deps.setTip
 * @param {(error:unknown)=>string} deps.describeError
 * @param {()=>object|null} deps.attachmentInfo live Host capability predicate
 */
export function createComposerAttachments(deps) {
  const config = deps || {}
  const rpc = config.rpc
  const windowById = config.windowById
  const aiOfWindow = config.aiOfWindow
  const patchWindowAi = config.patchWindowAi
  const setTip = config.setTip
  const describeError = config.describeError
  // Attachment capability is a live predicate for the same reason as queue
  // actions: the composer is built before boot()'s `info` probe returns. It
  // reports the real Host upload channel and its image limits, never a guess.
  const attachmentInfo = typeof config.attachmentInfo === 'function' ? config.attachmentInfo : () => null

  function attachmentCapability() {
    let value = null
    try {
      value = attachmentInfo()
    } catch (error) {
      value = null
    }
    if (!value || typeof value !== 'object' || value.available !== true) return null
    return value
  }

  function attachmentListOf(win) {
    return win && aiOfWindow(win) && Array.isArray(aiOfWindow(win).attachments) ? aiOfWindow(win).attachments : []
  }

  /**
   * Patch one attachment only when the window still shows the session that is
   * uploading. A tab switch during the upload must not paint this prompt's
   * receipt onto another session's composer.
   */
  function patchAttachmentEntry(id, sessionId, entryId, patch) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    if (sessionId && aiOfWindow(win).sessionId && String(aiOfWindow(win).sessionId) !== String(sessionId)) return
    const list = attachmentListOf(win)
    let changed = false
    const next = list.map((entry) => {
      if (!entry || entry.id !== entryId) return entry
      changed = true
      return Object.assign({}, entry, patch)
    })
    if (changed) patchWindowAi(id, { attachments: next })
  }

  function removeSentAttachments(id, sessionId, sentIds) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    // A tab switch during the prompt must not remove an identical image from
    // the composer of the session the user is looking at now.
    if (sessionId && aiOfWindow(win).sessionId && String(aiOfWindow(win).sessionId) !== String(sessionId)) return
    const list = attachmentListOf(win)
    const next = removeByIds(list, sentIds)
    if (next !== list) patchWindowAi(id, { attachments: next })
  }

  function restoreAttachments(id, sessionId, items) {
    const restoreList = Array.isArray(items) ? items.filter((entry) => entry && entry.id) : []
    if (restoreList.length === 0) return
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    if (sessionId && aiOfWindow(win).sessionId && String(aiOfWindow(win).sessionId) !== String(sessionId)) return
    const current = attachmentListOf(win)
    const existingIds = new Set(current.map((entry) => entry && entry.id).filter(Boolean))
    const additions = restoreList.filter((entry) => !existingIds.has(entry.id)).map((entry) => Object.assign({}, entry))
    if (additions.length === 0) return
    patchWindowAi(id, { attachments: current.concat(additions) })
  }

  /** Optimistic bubble text for an attachment-only prompt; never sent on the wire. */
  function attachmentPendingText(list) {
    const names = list.map((entry) => String((entry && entry.name) || '')).filter(Boolean)
    const icon = list.some((entry) => entry && entry.kind === 'file') ? '📎 ' : '🖼 '
    return names.length > 0 ? icon + names.join('、') : '📎 附件'
  }

  /**
   * Add picked images to the window's composer state. Reading and validation
   * happen here; the Host upload itself is deferred to send, because a brand-new
   * Session does not exist until the prompt creates it.
   *
   * A missing Host upload channel is reported `blocked`: no image chip is added
   * and no made-up endpoint is called.
   */
  async function addAttachmentFiles(id, files) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) {
      return { ok: false, blocked: false, error: '窗口已关闭', added: [], rejected: [] }
    }
    const capability = attachmentCapability()
    if (!capability) {
      const message = '宿主没有可用的附件上传通道，附件不能进入模型上下文'
      setTip(message)
      return {
        ok: false,
        blocked: true,
        reason: 'host-attachment-unavailable',
        error: message,
        added: [],
        rejected: [],
      }
    }
    const picked = files && typeof files[Symbol.iterator] === 'function' ? Array.from(files) : []
    if (picked.length === 0) {
      return { ok: false, blocked: false, error: '没有选择附件', added: [], rejected: [] }
    }
    const limits = resolveLimits(capability.limits)
    const current = attachmentListOf(win)
    const candidates = []
    const rejected = []
    // A provisional list lets each read be judged against the files already
    // accepted from this same pick. Duplicates never consume a slot or bytes.
    let working = current.slice()
    let workingBytes = current.reduce((sum, entry) => sum + (Number(entry && entry.size) || 0), 0)
    for (const file of picked) {
      const name = String((file && file.name) || '附件')
      const mediaType = inferMediaType(name, file && file.type)
      const isImage = mediaType.indexOf('image/') === 0
      if (isImage && limits.mediaTypes.indexOf(mediaType) < 0) {
        rejected.push({
          name,
          code: 'UNSUPPORTED_TYPE',
          error: '图片「' + name + '」类型不支持（仅 PNG/JPEG/WebP/GIF）',
        })
        continue
      }
      if (mediaType.indexOf('image/') === 0 && !isImage) {
        rejected.push({
          name,
          code: 'UNSUPPORTED_TYPE',
          error: '图片「' + name + '」类型不支持（仅 PNG/JPEG/WebP/GIF）',
        })
        continue
      }
      const size = Number(file && file.size) || 0
      const maxBytes = isImage ? limits.maxImageBytes : limits.maxFileBytes || CLIENT_IMAGE_LIMITS.maxFileBytes
      if (size > maxBytes) {
        rejected.push({
          name,
          code: isImage ? 'IMAGE_TOO_LARGE' : 'FILE_TOO_LARGE',
          error:
            (isImage ? '图片「' + name + '」超过单张上限 ' : '附件「' + name + '」超过单个上限 ') +
            formatBytes(maxBytes),
        })
        continue
      }
      const maxCount = isImage
        ? limits.maxImagesPerMessage
        : limits.maxFilesPerMessage || CLIENT_IMAGE_LIMITS.maxFilesPerMessage
      const fileCount = working.filter((entry) => entry && entry.kind === 'file').length
      if (isImage ? working.length >= maxCount : fileCount >= maxCount) {
        rejected.push({
          name,
          code: isImage ? 'TOO_MANY_IMAGES' : 'TOO_MANY_FILES',
          error: isImage ? '一条消息最多附加 ' + maxCount + ' 张图片' : '一条消息最多附加 ' + maxCount + ' 个文件',
        })
        continue
      }
      const maxTotal = isImage
        ? limits.maxMessageImageBytes
        : limits.maxMessageFileBytes || CLIENT_IMAGE_LIMITS.maxMessageFileBytes
      const usedBytes = isImage
        ? workingBytes
        : working
            .filter((entry) => entry && entry.kind === 'file')
            .reduce((sum, entry) => sum + (Number(entry && entry.size) || 0), 0)
      if (usedBytes + size > maxTotal) {
        rejected.push({
          name,
          code: isImage ? 'IMAGES_TOO_LARGE' : 'FILES_TOO_LARGE',
          error: '附件合计超过 ' + formatBytes(maxTotal) + ' 上限',
        })
        continue
      }
      try {
        const candidate = await readAttachmentFile(file)
        // The re-check catches a duplicate (no slot/bytes) and the real byte
        // length differing from the declared `File.size`.
        const verdict = validateCandidate(candidate, working, limits)
        if (!verdict.ok) {
          rejected.push({ name, code: verdict.code, error: verdict.error })
          continue
        }
        candidates.push(candidate)
        working = working.concat([
          {
            id: verdict.candidate.fingerprint,
            size: verdict.candidate.size,
          },
        ])
        workingBytes += verdict.candidate.size
      } catch (error) {
        rejected.push({
          name,
          code: 'READ_FAILED',
          error: '读取图片「' + name + '」失败：' + String((error && error.message) || error),
        })
      }
    }
    const latest = windowById(id)
    if (!latest) {
      return { ok: false, blocked: false, error: '窗口已关闭', added: [], rejected }
    }
    const result = addCandidates(attachmentListOf(latest), candidates, limits)
    const allRejected = rejected.concat(result.rejected)
    if (result.added.length > 0) patchWindowAi(id, { active: true, attachments: result.list })
    const error = allRejected.length > 0 ? String(allRejected[0].error || '部分图片未能添加') : ''
    if (error) setTip(error)
    return {
      ok: result.added.length > 0 && allRejected.length === 0,
      blocked: false,
      added: result.added.map((entry) => entry.id),
      rejected: allRejected,
      error,
    }
  }

  function removeAttachment(id, attachmentId) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return { ok: false, error: '窗口已关闭' }
    const list = attachmentListOf(win)
    const next = removeById(list, attachmentId)
    if (next === list) return { ok: false, error: '图片不在待发送列表里' }
    patchWindowAi(id, { attachments: next })
    return { ok: true, removed: String(attachmentId || '') }
  }

  function clearAttachments(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return { ok: false, error: '窗口已关闭' }
    patchWindowAi(id, { attachments: [] })
    return { ok: true }
  }

  /**
   * Upload every not-yet-staged image for `sessionId`, then build the exact
   * `sessionPrompt.content` array.
   *
   * The upload endpoint is the real `fileUploads.uploadImageStream` reached
   * through the Host half. We never answer a failed upload by falling back to a
   * path reference or by sending the text alone: that would pretend the image
   * entered the model context when it did not.
   */
  async function preparePromptContent(id, sessionId, text, options = {}) {
    const snapshotList = Array.isArray(options && options.snapshotAttachments) ? options.snapshotAttachments : null
    let attachments = snapshotList ? snapshotList : attachmentListOf(windowById(id) || {})
    const syncSnapshot = () => {
      if (snapshotList) snapshotList.splice(0, snapshotList.length, ...attachments)
    }
    const failWithAttachments = (failure) => {
      if (snapshotList) failure.attachments = attachments.slice()
      return failure
    }
    if (attachments.length > 0) {
      const capability = attachmentCapability()
      if (!capability) {
        const failure = new Error('宿主没有可用的图片上传通道，图片没有发送')
        failure.blocked = true
        throw failWithAttachments(failure)
      }
      const limits = resolveLimits(capability.limits)
      // Index loop, not for...of: replacing `attachments` after each upload
      // lets the earlier base64 payloads be collected instead of pinning the
      // whole snapshot for the length of the send.
      for (let index = 0; index < attachments.length; index += 1) {
        const source = attachments[index]
        if (source.receiptId) continue
        if (!source.data) {
          const failure = new Error('附件「' + source.name + '」的本地数据已释放，请重新选择')
          failure.attachmentId = source.id
          throw failWithAttachments(failure)
        }
        const isImage = source.kind === 'image' || IMAGE_MEDIA_TYPES.indexOf(source.mediaType) >= 0
        const maxBytes = isImage ? limits.maxImageBytes : limits.maxFileBytes
        if (source.size > maxBytes) {
          const failure = new Error('附件「' + source.name + '」超过单个上限 ' + formatBytes(maxBytes))
          failure.attachmentId = source.id
          throw failWithAttachments(failure)
        }
        // Show the real in-flight state before awaiting the Host.
        attachments = setAttachmentStatus(attachments, source.id, 'uploading', { error: '' })
        syncSnapshot()
        patchAttachmentEntry(id, sessionId, source.id, { status: 'uploading', error: '' })
        let value
        try {
          value = await rpc(isImage ? 'sessionUploadImage' : 'sessionUploadFile', {
            sessionId,
            name: source.name,
            ...(isImage ? { mediaType: source.mediaType } : {}),
            data: source.data,
          })
        } catch (error) {
          const failure = new Error(describeAttachmentError(describeError(error)))
          failure.attachmentId = source.id
          throw failWithAttachments(failure)
        }
        // A reply without a receipt is not an upload: the Host never confirmed
        // that a durable attachment exists, so the prompt must not be sent.
        if (!value || typeof value.receiptId !== 'string' || !value.receiptId) {
          const failure = new Error('宿主没有确认附件上传（缺少 receiptId），附件没有进入模型上下文')
          failure.attachmentId = source.id
          throw failWithAttachments(failure)
        }
        attachments = applyUploadResult(attachments, source.id, value)
        syncSnapshot()
        patchAttachmentEntry(id, sessionId, source.id, {
          status: 'uploaded',
          receiptId: String(value.receiptId),
          image: value.image && typeof value.image === 'object' ? value.image : null,
          error: '',
          data: '',
        })
      }
    }
    const built = buildPromptContent(attachments, text)
    if (!built.ok) {
      const failure = new Error(built.error)
      throw failWithAttachments(failure)
    }
    return built.content
  }

  return {
    // Send orchestration reads the same list and cleans up after acceptance
    // through these accessors; it never mutates `ai.attachments` itself.
    attachmentCapability,
    attachmentListOf,
    removeSentAttachments,
    restoreAttachments,
    attachmentPendingText,
    // Composer-facing attachment operations.
    addAttachmentFiles,
    removeAttachment,
    clearAttachments,
    preparePromptContent,
  }
}
