// UI strings and the two localization helpers.
//
// DICT is static data. Translators are factories: the plugin instance supplies the
// live locale/bound translator getters, so nothing here is mutable module state.
export const DICT = {
  en: {
    open: 'Desktop',
    openFile: 'Open',
    name: 'Name',
    modified: 'Modified',
    size: 'Size',
    type: 'Type',
    location: 'Location',
    preview: 'Preview',
    properties: 'Properties',
    gridView: 'Grid view',
    listView: 'List view',
    aiPanel: 'AI panel',
    filesPanel: 'Files panel',
    previewPanel: 'Preview panel',
    sortBy: 'Sort by',
    dirsFirst: 'Folders first',
    ascending: 'Ascending',
    descending: 'Descending',
    close: 'Close',
    up: 'Up one level',
    refresh: 'Refresh',
    wallpaper: 'Wallpaper',
    arrangeIcons: 'Arrange icons',
    verticalLayout: 'Vertical layout',
    horizontalLayout: 'Horizontal layout',
    empty: 'This folder is empty',
    loading: 'Loading…',
    items: 'items',
    hint: 'Ctrl+C/X/V · F2 rename · Del trash · Ctrl+A all',
    crash: 'The desktop view failed to render',
    copy: 'Copy',
    cut: 'Cut',
    paste: 'Paste',
    rename: 'Rename',
    delete: 'Delete',
    restore: 'Restore',
    trash: 'Trash',
    trashEmpty: 'Trash is empty',
    emptyTrash: 'Empty trash',
    confirmEmpty: 'Everything in the trash will be deleted permanently. This cannot be undone.',
    copied: 'Copied',
    moved: 'Moved',
    pasted: 'Pasted',
    trashed: 'Moved to trash',
    restored: 'Restored',
    renamed: 'Renamed',
    nothingSelected: 'Nothing selected',
    nothingToPaste: 'Clipboard is empty',
    conflictTitle: 'Name already exists',
    conflictText: 'The destination already contains an item with the same name.',
    keepBoth: 'Keep both',
    overwrite: 'Overwrite',
    skip: 'Skip',
    cancel: 'Cancel',
    ok: 'OK',
    selected: 'selected',
    permanent: 'Delete permanently',
    pasteFailed: 'Paste failed',
    deleteFailed: 'Delete failed',
  },
  zh: {
    open: '桌面',
    openFile: '打开',
    name: '名称',
    modified: '修改时间',
    size: '大小',
    type: '类型',
    location: '位置',
    preview: '预览',
    properties: '属性',
    gridView: '网格视图',
    listView: '列表视图',
    aiPanel: 'AI 面板',
    filesPanel: '文件面板',
    previewPanel: '预览面板',
    sortBy: '排序方式',
    dirsFirst: '目录永远置顶',
    ascending: '升序',
    descending: '降序',
    close: '关闭',
    up: '上一级',
    refresh: '刷新',
    wallpaper: '壁纸',
    arrangeIcons: '排列方式',
    verticalLayout: '纵向排版',
    horizontalLayout: '横向排版',
    empty: '这个文件夹是空的',
    loading: '加载中…',
    items: '项',
    hint: 'Ctrl+C/X/V 复制剪切粘贴 · F2 重命名 · Del 删除 · Ctrl+A 全选',
    crash: '桌面视图渲染失败',
    copy: '复制',
    cut: '剪切',
    paste: '粘贴',
    rename: '重命名',
    delete: '删除',
    restore: '还原',
    trash: '回收站',
    trashEmpty: '回收站是空的',
    emptyTrash: '清空回收站',
    confirmEmpty: '回收站里的内容会被永久删除，无法撤销。',
    copied: '已复制',
    moved: '已移动',
    pasted: '已粘贴',
    trashed: '已移入回收站',
    restored: '已还原',
    renamed: '已重命名',
    nothingSelected: '没有选中项目',
    nothingToPaste: '剪贴板是空的',
    conflictTitle: '目标已存在同名项目',
    conflictText: '目标文件夹里已经有同名的项目。',
    keepBoth: '保留两者',
    overwrite: '覆盖',
    skip: '跳过',
    cancel: '取消',
    ok: '确定',
    selected: '已选中',
    permanent: '永久删除',
    pasteFailed: '粘贴失败',
    deleteFailed: '删除失败',
  },
}

function normalizeLocale(id) {
  return String(id || '').toLowerCase()
}

/**
 * Build the `t()` used across the UI.
 * @param {{getBound?: () => ((key: string) => string) | null, getLocaleId?: () => string}} options
 * @returns {(key: string) => string} never throws; falls back to the key itself
 */
export function createTranslator(options) {
  const settings = options || {}
  return function translate(key) {
    const name = String(key || '')
    try {
      const bound = typeof settings.getBound === 'function' ? settings.getBound() : null
      if (bound) {
        const value = bound(name)
        if (value && value !== name) return value
      }
    } catch (error) {
      /* Fall through to the local dictionary. */
    }
    let localeId = 'en'
    try {
      localeId = String((typeof settings.getLocaleId === 'function' ? settings.getLocaleId() : '') || 'en')
    } catch (error) {
      localeId = 'en'
    }
    const dict = normalizeLocale(localeId).indexOf('zh') === 0 ? DICT.zh : DICT.en
    return dict[name] || DICT.en[name] || name
  }
}

/**
 * Display text may be a plain string or a localized map. The locale is read lazily
 * so this stays correct after a locale switch.
 * @param {() => string} getLocaleId
 * @returns {(value: unknown) => string | undefined}
 */
export function createLocalizedText(getLocaleId) {
  return function localizedText(value) {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      let localeId = ''
      try {
        localeId = String((typeof getLocaleId === 'function' ? getLocaleId() : '') || '')
      } catch (error) {
        localeId = ''
      }
      const order = [localeId, localeId.split('-')[0], 'zh', 'en']
      for (const key of order) {
        if (key && typeof value[key] === 'string' && value[key]) return value[key]
      }
      const first = Object.keys(value).find((key) => typeof value[key] === 'string')
      if (first) return value[first]
      return ''
    }
    return undefined
  }
}
