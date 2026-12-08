// Preview mode toggles: first-page image vs embedded PDF reader.
import { fmError } from '../core/errors.js'
import { aiOfWindow } from '../windows/window-ai.js'

export function createPreviewActions(deps) {
  if (typeof deps.rpc !== 'function' || typeof deps.getState !== 'function') {
    throw fmError('preview.actions', 'missing rpc/getState dependency')
  }
  const getState = deps.getState
  const patch = deps.patch
  const patchWindow = deps.patchWindow
  const rpc = deps.rpc
  const setTip = deps.setTip
  const describeError = deps.describeError
  const windowById = deps.windowById
  const clearPdfUrl = deps.clearPdfUrl
  async function toggleRawPdfDefault() {
    const next = !(getState().settings && getState().settings.preview.rawPdf)
    patch({ settings: { preview: { rawPdf: next } } })
    try {
      // Send the whole object: the host sanitises what it gets, and a partial
      // payload would reset the theme to defaults.
      const current = await rpc('settings')
      await rpc('saveSettings', {
        settings: Object.assign({}, current, {
          preview: Object.assign({}, current && current.preview, { rawPdf: next }),
        }),
      })
      setTip(next ? '以后 PDF 默认用阅读器打开' : '以后 PDF 默认显示首页图片')
      if (next) {
        for (const win of getState().windows) {
          if (win.previewOn && win.previewData && win.previewData.pages && !win.previewPdfUrl) {
            togglePdfViewer(win.id, { silent: true }).catch(() => {})
          }
        }
      }
    } catch (error) {
      setTip(describeError(error))
    }
  }

  /** Switch a PDF preview between the first-page image and the browser viewer. */
  async function togglePdfViewer(id, options) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    if (win.previewPdfUrl) {
      try {
        if (win.previewPdfUrl.indexOf('blob:') === 0) URL.revokeObjectURL(win.previewPdfUrl)
      } catch (error) {
        /* already revoked */
      }
      patchWindow(id, { previewPdfUrl: '' })
      return
    }
    const path = win.previewPath
    if (!path) return
    const silent = Boolean(options && options.silent)
    if (!silent) setTip('正在准备内嵌阅读器…')
    try {
      // Streamed by the host: no base64, no size cap, Range-capable.
      const url = 'api/pinocchio/pdf?path=' + encodeURIComponent(path)
      patchWindow(id, { previewPdfUrl: url })
      setTip('已切换为内嵌 PDF（可选中文字）')
    } catch (error) {
      setTip(describeError(error))
    }
  }

  /** Open (or close) the converted PDF of an Office document in the viewer. */
  async function toggleOfficeViewer(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    if (win.previewPdfUrl) {
      clearPdfUrl(id)
      patchWindow(id, { previewPdfUrl: '' })
      return
    }
    const path = win.previewPath
    if (!path) return
    setTip('正在转换为 PDF…')
    try {
      const value = await rpc('officeToPdf', { path })
      if (!value || !value.ok || !value.pdfPath) {
        setTip((value && value.reason) || '转换失败')
        return
      }
      const current = windowById(id)
      if (!current || !current.previewOn) return
      patchWindow(id, { previewPdfUrl: 'api/pinocchio/pdf?path=' + encodeURIComponent(value.pdfPath) })
      setTip('已打开完整文档')
    } catch (error) {
      setTip(describeError(error))
    }
  }

  return { toggleRawPdfDefault, togglePdfViewer, toggleOfficeViewer }
}
