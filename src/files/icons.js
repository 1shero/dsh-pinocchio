// Icon and thumbnail pipeline for file entries.
//
// Imperative on purpose: one <img> swapped into a rendered glyph is far cheaper
// than a component per item. All caches and pending queues live in this instance.
import { fmError, guard } from '../core/errors.js'

export function createIconPipeline(deps) {
  if (typeof deps.rpc !== 'function' || typeof deps.getState !== 'function') {
    throw fmError('files.icons', 'missing rpc/getState dependency')
  }
  const rpc = deps.rpc
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const getState = deps.getState
  const patch = typeof deps.patch === 'function' ? deps.patch : () => {}
  const imageExt = Array.isArray(deps.imageExt) ? deps.imageExt : []
  const iconCache = new Map()
  // Fallback glyphs live apart so they never block real shell icons.
  // Icons depend on the extension, not the path: caching per extension makes a
  // reload instant and keeps localStorage small.
  const EXT_ICON_KEY = 'dsh-file-manager.ext-icons-v3'
  // Types whose shell icon belongs to the individual file. A shared per-ext icon
  // here is not just imprecise — every .url on screen would show the same favicon.
  const PER_FILE_ICON_EXTS = new Set(['exe', 'lnk', 'url'])
  const extIcons = (() => {
    const table = Object.create(null)
    try {
      const raw = localStorage.getItem(EXT_ICON_KEY)
      const parsed = raw ? JSON.parse(raw) : null
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(parsed)) {
          if (typeof parsed[key] === 'string' && parsed[key]) table[key] = parsed[key]
        }
      }
    } catch (error) {
      /* corrupt ext icon cache is non-fatal */
    }
    return table
  })()

  function iconKeyFor(entry) {
    const name = String((entry && (entry.name || entry.path)) || '')
    const base = name.split(/[\\/]/).pop().toLowerCase()
    const dot = base.lastIndexOf('.')
    const ext = dot > 0 ? base.slice(dot + 1) : base || 'file'
    // These carry an icon of their own (embedded resource, shortcut icon or a
    // favicon), so caching by type would paint the first one everywhere.
    if (PER_FILE_ICON_EXTS.has(ext)) return ''
    return ext
  }

  function putIconCache(filePath, url) {
    if (!filePath || !url) return
    if (iconCache.has(filePath)) iconCache.delete(filePath)
    iconCache.set(filePath, url)
    while (iconCache.size > 80) {
      const oldest = iconCache.keys().next().value
      if (oldest === undefined) break
      iconCache.delete(oldest)
    }
  }

  function saveExtIconsToStorage() {
    try {
      localStorage.setItem(EXT_ICON_KEY, JSON.stringify(extIcons))
    } catch (error) {
      /* Quota is not fatal: the in-memory copy still helps this session. */
    }
  }

  function rememberExtIcon(entry, url, opts) {
    const key = iconKeyFor(entry)
    if (!key || !url) return
    // '' means "do not cache by type" (see iconKeyFor).
    extIcons[key] = url
    const keys = Object.keys(extIcons)
    if (keys.length > 120) delete extIcons[keys[0]]
    if (!(opts && opts.deferSave)) saveExtIconsToStorage()
  }
  // Nodes waiting for their shell icon, flushed as one request per batch.
  const pendingIconNodes = new Map()
  let iconFlushTimer = 0

  /** Thumbnails are offered only while the host component is enabled. */
  function thumbsEnabled() {
    return Boolean(getState().info && getState().info.thumbs)
  }
  // At most two icon requests in flight: a folder of images would otherwise
  // fire one request per file and stall the whole page.
  const iconQueue = { active: 0, waiting: [] }

  function queueIconTask(task, isAlive) {
    return new Promise((resolve) => {
      const dispatchNext = () => {
        while (iconQueue.active < 2 && iconQueue.waiting.length > 0) {
          const entry = iconQueue.waiting.shift()
          if (!entry) continue
          if (typeof entry.isAlive === 'function' && !entry.isAlive()) {
            entry.resolve(null)
            continue
          }
          entry.run()
        }
      }
      const run = () => {
        if (typeof isAlive === 'function' && !isAlive()) {
          resolve(null)
          dispatchNext()
          return
        }
        iconQueue.active += 1
        Promise.resolve()
          .then(task)
          .then(resolve, () => resolve(null))
          .finally(() => {
            iconQueue.active -= 1
            dispatchNext()
          })
      }
      if (iconQueue.active < 2) run()
      else iconQueue.waiting.push({ run, isAlive, resolve })
    })
  }

  /** True when the path looks like an image we can thumbnail. */
  function isImagePath(filePath) {
    const base =
      String(filePath || '')
        .split(/[\\/]/)
        .pop() || ''
    const dot = base.lastIndexOf('.')
    if (dot <= 0 || dot >= base.length - 1) return false
    const ext = base.slice(dot + 1).toLowerCase()
    return imageExt.indexOf(ext) >= 0
  }

  /**
   * Attach a thumbnail to an already-rendered glyph node.
   * Imperative on purpose: creating one component per item crashed the renderer.
   */
  /** Replace the glyph inside a node with an image. */
  function paintIcon(node, url) {
    if (!node || node.isConnected === false || !url) return
    const first = node.firstElementChild
    if (
      node.dataset &&
      node.dataset.fmIconUrl === url &&
      first &&
      String(first.tagName || '').toUpperCase() === 'IMG'
    ) {
      return
    }
    node.textContent = ''
    const img = document.createElement('img')
    img.className = 'fm-thumb'
    img.src = url
    img.draggable = false
    if (node.dataset) node.dataset.fmIconUrl = url
    node.appendChild(img)
  }

  /** Request every queued icon in one go, then paint (or fall back). */
  async function flushIconBatch() {
    const batch = Array.from(pendingIconNodes.entries())
    pendingIconNodes.clear()
    const liveEntries = []
    for (const [file, nodesSet] of batch) {
      const liveNodes = []
      if (nodesSet) {
        for (const n of nodesSet) {
          if (n && n.isConnected !== false) liveNodes.push(n)
        }
      }
      if (liveNodes.length > 0) liveEntries.push([file, liveNodes])
    }
    if (liveEntries.length === 0) return
    const paths = liveEntries.map(([file]) => file)
    let icons = {}
    try {
      const value = await rpc('iconBatch', { paths })
      icons = (value && value.icons) || {}
    } catch (error) {
      icons = {}
    }
    let extDirty = false
    for (const [file, liveNodes] of liveEntries) {
      const icon = icons[file]
      if (icon && icon.bytes) {
        const url = 'data:' + (icon.mime || 'image/png') + ';base64,' + icon.bytes
        putIconCache(file, url)
        if (iconKeyFor({ path: file })) {
          rememberExtIcon({ path: file }, url, { deferSave: true })
          extDirty = true
        }
        for (const node of liveNodes) paintIcon(node, url)
        continue
      }
      // No system icon: keep the built-in glyph.
      trace('icon-miss', { name: String(file).split(/[\\/]/).pop() })
    }
    if (extDirty) saveExtIconsToStorage()
  }

  const PRELOAD_EXTS = [
    'txt',
    'md',
    'pdf',
    'doc',
    'docx',
    'xls',
    'xlsx',
    'csv',
    'ppt',
    'pptx',
    'json',
    'zip',
    'rar',
    '7z',
    'png',
    'jpg',
    'svg',
    'webp',
    'mp3',
    'wav',
    'mp4',
    'mkv',
    'js',
    'ts',
    'py',
    'go',
    'rs',
    'sh',
    'ttf',
    'yml',
    'toml',
    'ini',
    'env',
    'html',
    'css',
  ]
  let extPreloaded = false

  /** Warm the per-type cache so the first paint already has icons. */
  async function preloadExtIcons() {
    if (extPreloaded) return
    extPreloaded = true
    const missing = PRELOAD_EXTS.filter((ext) => !extIcons[ext])
    if (missing.length === 0) return
    try {
      const paths = missing.map((ext) => 'C:\\__fm_icon_probe__\\probe.' + ext)
      const value = await rpc('iconBatch', { paths })
      const icons = (value && value.icons) || {}
      let changed = false
      for (let index = 0; index < missing.length; index += 1) {
        const icon = icons[paths[index]]
        if (!icon || !icon.bytes) continue
        extIcons[missing[index]] = 'data:' + (icon.mime || 'image/png') + ';base64,' + icon.bytes
        changed = true
      }
      if (!changed) return
      const keys = Object.keys(extIcons)
      if (keys.length > 120) delete extIcons[keys[0]]
      try {
        localStorage.setItem(EXT_ICON_KEY, JSON.stringify(extIcons))
      } catch (error) {
        /* quota */
      }
      // Repaint whatever is already on screen with the warmed cache.
      patch({ tip: getState().tip })
    } catch (error) {
      /* Preload is best effort. */
    }
  }

  /** Fetch exe icons for a freshly listed directory before it paints. */
  function prefetchExeIcons(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return
    if (!getState().info || !getState().info.shellIcons) return
    const wanted = []
    for (const entry of entries) {
      if (!entry || entry.dir || !entry.path) continue
      if (!/\.exe$/i.test(entry.path)) continue
      if (iconCache.has(entry.path)) continue
      wanted.push(entry.path)
      if (wanted.length >= 40) break
    }
    if (wanted.length === 0) return
    rpc('iconBatch', { paths: wanted })
      .then((value) => {
        const icons = (value && value.icons) || {}
        for (const file of wanted) {
          const icon = icons[file]
          if (!icon || !icon.bytes) continue
          putIconCache(file, 'data:' + (icon.mime || 'image/png') + ';base64,' + icon.bytes)
        }
        // Repaint whatever is on screen; cached paths now paint immediately.
        patch({ tip: getState().tip })
      })
      .catch(() => {})
  }

  function attachIcon(node, entry) {
    if (!node || !entry || entry.dir || !entry.path) return
    if (!thumbsEnabled()) return
    // Wait for the capability flags: an early fallback would be repainted later.
    if (!getState().info) return
    if (getState().info.shellIcons) preloadExtIcons().catch(() => {})
    const isImage = isImagePath(entry.path)
    const isExe = /\.exe$/i.test(entry.path)
    const shellIcons = Boolean(getState().info.shellIcons)
    // Warm start: a known extension paints immediately, before any request.
    const warmKey = iconKeyFor(entry)
    const remembered = warmKey ? extIcons[warmKey] : ''
    if (!isImage && remembered) {
      paintIcon(node, remembered)
      return
    }
    if (!isImage && (isExe || shellIcons)) {
      const typed = iconCache.get(entry.path)
      if (typed) {
        paintIcon(node, typed)
        return
      }
      let nodesSet = pendingIconNodes.get(entry.path)
      if (!nodesSet) {
        nodesSet = new Set()
        pendingIconNodes.set(entry.path, nodesSet)
      }
      nodesSet.add(node)
      if (!iconFlushTimer) {
        // One RPC per directory instead of one per file: a round trip costs
        // ~20ms, which is why icons used to appear one after another.
        iconFlushTimer = setTimeout(() => {
          iconFlushTimer = 0
          flushIconBatch()
        }, 16)
      }
      return
    }
    if (!isImage && !isExe) {
      // Only reached when shell icons are unavailable: keep the glyph.
      return
    }
    const cached = iconCache.get(entry.path)
    if (cached) {
      paintIcon(node, cached)
      return
    }
    if (node.dataset && node.dataset.fmIconPending === '1') return
    if (node.dataset) node.dataset.fmIconPending = '1'
    queueIconTask(
      () => rpc(isImage ? 'thumbSmall' : 'icon', { path: entry.path }),
      () => Boolean(node && node.isConnected !== false),
    )
      .then((value) => {
        if (!value || !value.bytes) return
        const url = 'data:' + (value.mime || 'image/jpeg') + ';base64,' + value.bytes
        putIconCache(entry.path, url)
        paintIcon(node, url)
      })
      .catch(() => {})
      .finally(() => {
        if (node && node.dataset) node.dataset.fmIconPending = ''
      })
  }

  /** Paint the small icon inside an AI reference chip. */
  function paintChipIcon(node, item) {
    if (!node || !item || !item.path) return
    const entry = { path: item.path, name: item.name, dir: false }
    const key = iconKeyFor(entry)
    const paint = (url) => {
      if (node.isConnected === false) return
      node.textContent = ''
      const image = document.createElement('img')
      image.className = 'fm-chip-icon'
      image.alt = ''
      image.src = url
      node.appendChild(image)
    }
    const cached = key ? extIcons[key] : ''
    if (cached) {
      paint(cached)
      return
    }
    if (node.dataset && node.dataset.fmChipPending === '1') return
    if (node.dataset) node.dataset.fmChipPending = '1'
    rpc('icon', { path: item.path })
      .then((value) => {
        if (node.dataset) node.dataset.fmChipPending = ''
        if (!value || !value.bytes) return
        const url = 'data:' + (value.mime || 'image/png') + ';base64,' + value.bytes
        rememberExtIcon(entry, url)
        paint(url)
      })
      .catch(() => {
        if (node.dataset) node.dataset.fmChipPending = ''
      })
  }

  return {
    stats: () => {
      let urlChars = 0
      for (const value of iconCache.values()) urlChars += String(value || '').length
      for (const value of Object.values(extIcons)) urlChars += String(value || '').length
      return { entries: iconCache.size, ext: Object.keys(extIcons).length, urlChars }
    },
    attachIcon: (node, entry) => guard('files.icons.attach', () => attachIcon(node, entry), undefined),
    prefetchExeIcons: (entries) => guard('files.icons.prefetch', () => prefetchExeIcons(entries), undefined),
    preloadExtIcons,
    isImagePath,
    paintChipIcon: (node, item) => guard('files.icons.chip', () => paintChipIcon(node, item), undefined),
  }
}
