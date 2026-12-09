/**
 * 3-Tab Settings & Real Token Usage Ledger modal for M9.8 Prism (`src/prism/settings-modal.js`).
 *
 * Tabs:
 * 1. `目录与刷新`: auto-refresh toggle, cooldown (60/180/300s), sample count N, model override
 * 2. `语义标签预设`: builtin & custom presets with 2-4 columns `{ title, focusNote <= 60 }` + live static demo preview
 * 3. `Token 消耗记录`: sortable numeric ledger table (`null => '—'`), path search, CSV/Markdown export
 *
 * Zero module-level mutable state.
 */
import { renderPrismRefreshIcon } from './icons.js'
import { diagnosticsPulseSvg, settingsGearSvg } from '../ui/chrome-icons.js'
import {
  DEFAULT_BRIEFING_LENS,
  DEFAULT_GAZETTE_LENS,
  PRISM_FALLBACK_EFFORTS,
  describePrismModelSpec,
  formatDiagnosticsReport,
  formatLedgerAsCsv,
  formatLedgerAsMarkdown,
  formatLedgerToken,
  formatLensTitle,
  formatPrismModelSpec,
  normalizePrismClientKey,
  nullableBoolFromTriState,
  parsePrismModelSpec,
  sortAndFilterLedgerRows,
  triStateFromNullableBool,
} from './state.js'

const COOLDOWN_OPTIONS = Object.freeze([
  { value: 60, label: '60 秒' },
  { value: 180, label: '180 秒（默认）' },
  { value: 300, label: '300 秒' },
])

const DEFAULT_FALLBACK_COLUMNS = Object.freeze([
  Object.freeze({ title: '核心进展', focusNote: '提炼近期已经落地的模块与关键结论' }),
  Object.freeze({ title: '待决风险', focusNote: '梳理待办任务、阻塞点与潜在隐患' }),
])

function cloneColumns(cols) {
  if (!Array.isArray(cols) || cols.length < 2) {
    return DEFAULT_FALLBACK_COLUMNS.map((c) => ({ title: c.title, focusNote: c.focusNote }))
  }
  return cols.slice(0, 4).map((c) => ({
    title: String((c && c.title) || '').trim(),
    focusNote: String((c && c.focusNote) || '').trim(),
  }))
}

function serializeColumns(cols) {
  if (!Array.isArray(cols)) return ''
  return JSON.stringify(
    cols
      .slice(0, 4)
      .map((c) => ({
        title: String((c && c.title) || '').trim(),
        focusNote: String((c && c.focusNote) || '').trim(),
      }))
      .filter((c) => Boolean(c.title)),
  )
}

function normalizeSettingsTab(tab) {
  if (tab === 'semantics') return 'lens'
  if (tab === 'runtime' || tab === 'lens' || tab === 'ledger' || tab === 'diagnostics') return tab
  return 'runtime'
}

function normalizeLensModelsMap(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const k of Object.keys(raw)) {
    const val = typeof raw[k] === 'string' ? raw[k].trim() : ''
    if (val) out[k] = val
  }
  return out
}

function deriveSettingsSeed({ modal, folderConfig, cachedBriefing, globalSettings, presets, activeWindowLens }) {
  const cfg = folderConfig && typeof folderConfig === 'object' ? folderConfig : {}
  const gSettings = globalSettings && typeof globalSettings === 'object' ? globalSettings : {}
  const presetList = Array.isArray(presets) ? presets : []
  const hasInlineCols = Array.isArray(cfg.customColumns) && cfg.customColumns.length >= 2
  const cfgPresetId = hasInlineCols ? 'custom-inline' : cfg.presetId || 'auto'
  const matchedPreset = !hasInlineCols && cfgPresetId !== 'auto' ? presetList.find((p) => p.id === cfgPresetId) : null
  const briefSections =
    cachedBriefing &&
    cachedBriefing.payload &&
    Array.isArray(cachedBriefing.payload.sections) &&
    cachedBriefing.payload.sections.length >= 2
      ? cachedBriefing.payload.sections
      : null

  let nextCols = cloneColumns(presetList[0] && presetList[0].columns)
  let nextApplied = '自动判定场景 (auto)'
  let nextPresetName = ''
  let nextEditingId = ''
  let hasAppliedCols = false
  if (hasInlineCols) {
    nextCols = cloneColumns(cfg.customColumns)
    nextApplied = '当前目录自定义栏目'
    hasAppliedCols = true
  } else if (matchedPreset) {
    nextCols = cloneColumns(matchedPreset.columns)
    nextApplied = `${matchedPreset.name}${matchedPreset.isBuiltin ? '（内置）' : ''}`
    nextEditingId = matchedPreset.isBuiltin ? '' : matchedPreset.id
    nextPresetName = matchedPreset.isBuiltin ? `${matchedPreset.name} 副本` : matchedPreset.name
    hasAppliedCols = true
  } else if (briefSections) {
    nextCols = cloneColumns(briefSections)
    nextApplied = '自动判定场景（当前简报已生效栏目）'
    hasAppliedCols = true
  }

  const rawLens = (modal && modal.activeLensId) || activeWindowLens || 'briefing'
  return {
    activeTab: normalizeSettingsTab(modal && modal.tab),
    activeLensTab: rawLens === 'gazette' ? 'gazette' : 'briefing',
    globalModelSpec: gSettings.modelSpec || '',
    globalLensModels: normalizeLensModelsMap(gSettings.lensModels),
    globalRefreshOnOpen: gSettings.refreshOnOpen === true,
    globalAutoEnterPrism: gSettings.autoEnterPrism === true,
    autoRefresh: Boolean(cfg.autoRefresh),
    cooldownSec: Number(cfg.cooldownSec) || 180,
    refreshOnOpenMode: triStateFromNullableBool(cfg.refreshOnOpen),
    autoEnterPrismMode: triStateFromNullableBool(cfg.autoEnterPrism),
    sampleCount: cfg.recentSampleCount !== undefined ? Number(cfg.recentSampleCount) : 5,
    includeGit: cfg.includeGit !== false,
    modelSpec: cfg.modelSpec || '',
    folderLensModels: normalizeLensModelsMap(cfg.lensModels),
    selectedPresetId: cfgPresetId,
    initialPresetId: cfgPresetId,
    appliedLabel: nextApplied,
    appliedColumnsKey: hasAppliedCols ? serializeColumns(nextCols) : '',
    columns: nextCols,
    editingPresetId: nextEditingId,
    presetName: nextPresetName,
  }
}

export function createPrismSettingsModal(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const prismClient = deps.prismClient
  const copyText = typeof deps.copyText === 'function' ? deps.copyText : () => {}

  function PrismModelCascader(props) {
    const value = props.value || ''
    const onChange = props.onChange
    const models = Array.isArray(props.models) ? props.models : []
    const emptyLabel = props.emptyLabel || '默认 · 自动匹配 Flash 低思考'
    const scope = props.scope || 'folder'

    const [open, setOpen] = React.useState(false)
    const [hoverModelVal, setHoverModelVal] = React.useState('')
    const [l1Coords, setL1Coords] = React.useState({ left: 240, top: 140 })
    const [subAnchor, setSubAnchor] = React.useState(null)
    const [l2Coords, setL2Coords] = React.useState(null)
    const triggerRef = React.useRef(null)
    const l1Ref = React.useRef(null)
    const l2Ref = React.useRef(null)

    const parsed = parsePrismModelSpec(value)
    const activeModelVal =
      hoverModelVal === '__none__'
        ? ''
        : hoverModelVal || parsed.modelValue || (models[0] ? models[0].value || models[0].id : '')
    const activeModel = models.find((m) => (m.value || m.id) === activeModelVal) || null
    const efforts =
      activeModel && Array.isArray(activeModel.efforts) && activeModel.efforts.length > 0
        ? activeModel.efforts.map((e) => (typeof e === 'string' ? { id: e, name: e } : e))
        : PRISM_FALLBACK_EFFORTS

    const useLayout = React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

    useLayout(() => {
      if (!open || !l1Ref.current || typeof l1Ref.current.getBoundingClientRect !== 'function') return
      const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
      const tRect =
        triggerRef.current && typeof triggerRef.current.getBoundingClientRect === 'function'
          ? triggerRef.current.getBoundingClientRect()
          : { left: l1Coords.left, right: l1Coords.left + 210, top: l1Coords.top - 32, bottom: l1Coords.top }
      const rect = l1Ref.current.getBoundingClientRect()
      const menuW = Math.max(rect.width || 0, 196)
      const menuH = Math.max(rect.height || 0, 48)
      const nextLeft = Math.max(8, Math.min(tRect.left, vw - menuW - 8))
      const nextTop =
        tRect.bottom + 4 + menuH <= vh - 8
          ? tRect.bottom + 4
          : Math.max(8, Math.min(tRect.top - menuH - 4, vh - menuH - 8))
      setL1Coords((prev) => (prev.left === nextLeft && prev.top === nextTop ? prev : { left: nextLeft, top: nextTop }))
    }, [open, models.length])

    useLayout(() => {
      if (!open || !activeModel) {
        setL2Coords(null)
        return
      }
      const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
      const l1Rect =
        l1Ref.current && typeof l1Ref.current.getBoundingClientRect === 'function'
          ? l1Ref.current.getBoundingClientRect()
          : { left: l1Coords.left, right: l1Coords.left + 196, top: l1Coords.top }
      const subRect =
        l2Ref.current && typeof l2Ref.current.getBoundingClientRect === 'function'
          ? l2Ref.current.getBoundingClientRect()
          : { width: 176, height: 150 }
      const subW = Math.max(subRect.width || 0, 168)
      const subH = Math.max(subRect.height || 0, 44)
      const anchorLeft = subAnchor ? subAnchor.left : l1Rect.left
      const anchorRight = subAnchor ? subAnchor.right : l1Rect.right
      const anchorTop = subAnchor ? subAnchor.top : l1Rect.top
      const preferRight = anchorRight + 4
      const left = preferRight + subW <= vw - 8 ? preferRight : Math.max(8, anchorLeft - subW - 4)
      const top = Math.max(8, Math.min(anchorTop - 4, Math.max(8, vh - subH - 8)))
      setL2Coords({ left, top })
    }, [open, activeModelVal, subAnchor, l1Coords.left, l1Coords.top])

    React.useEffect(() => {
      if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
      const onDown = (event) => {
        if (
          triggerRef.current &&
          typeof triggerRef.current.contains === 'function' &&
          triggerRef.current.contains(event.target)
        ) {
          return
        }
        if (l1Ref.current && typeof l1Ref.current.contains === 'function' && l1Ref.current.contains(event.target)) {
          return
        }
        if (l2Ref.current && typeof l2Ref.current.contains === 'function' && l2Ref.current.contains(event.target)) {
          return
        }
        setOpen(false)
      }
      const onKey = (event) => {
        if (event && event.key === 'Escape') setOpen(false)
      }
      const onResize = () => setOpen(false)
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', onResize, true)
      }
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('resize', onResize, true)
        }
      }
    }, [open])

    const activateModelRow = (mVal, event) => {
      setHoverModelVal(mVal)
      const target = event && event.currentTarget
      if (target && typeof target.getBoundingClientRect === 'function') {
        const rect = target.getBoundingClientRect()
        setSubAnchor({ left: rect.left, right: rect.right, top: rect.top })
      }
    }

    return h(
      'div',
      { className: 'prism-model-cascader' },
      h(
        'button',
        {
          ref: triggerRef,
          type: 'button',
          className: 'form-select prism-model-trigger' + (open ? ' is-open' : ''),
          'data-prism-model-scope': scope,
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => {
            if (!open && triggerRef.current && typeof triggerRef.current.getBoundingClientRect === 'function') {
              const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
              const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
              const rect = triggerRef.current.getBoundingClientRect()
              setL1Coords({
                left: Math.max(8, Math.min(rect.left, vw - 220)),
                top: Math.max(8, Math.min(rect.bottom + 4, vh - 240)),
              })
            }
            setSubAnchor(null)
            setHoverModelVal(parsed.modelValue || (models[0] ? models[0].value || models[0].id : ''))
            setOpen((v) => !v)
          },
        },
        h('span', { className: 'prism-model-trigger-label' }, describePrismModelSpec(value, models, emptyLabel)),
        h('span', { className: 'prism-model-trigger-chev' }, open ? '▴' : '▾'),
      ),
      open
        ? h(
            'div',
            {
              ref: l1Ref,
              className: 'fm-menu prism-model-l1',
              role: 'menu',
              'aria-label': '模型列表',
              style: {
                left: `${l1Coords.left}px`,
                top: `${l1Coords.top}px`,
              },
              onPointerDown: (event) => event && event.stopPropagation && event.stopPropagation(),
            },
            h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                className: !parsed.modelValue ? 'checked' : '',
                'data-prism-model-option': '',
                onPointerEnter: () => {
                  setHoverModelVal('__none__')
                  setSubAnchor(null)
                },
                onMouseEnter: () => {
                  setHoverModelVal('__none__')
                  setSubAnchor(null)
                },
                onClick: () => {
                  onChange('')
                  setOpen(false)
                },
              },
              h('span', { className: 'fm-menu-label' }, `${!parsed.modelValue ? '✓ ' : '　'}${emptyLabel}`),
            ),
            models.length === 0
              ? null
              : models.map((m) => {
                  const mVal = m.value || m.id
                  const mLabel = m.label || m.name || m.model || mVal
                  const isActive = activeModelVal === mVal
                  const isSelected = parsed.modelValue === mVal
                  return h(
                    'button',
                    {
                      key: mVal,
                      type: 'button',
                      role: 'menuitem',
                      'aria-haspopup': 'menu',
                      'aria-expanded': isActive ? 'true' : 'false',
                      className: 'fm-menu-sub-trigger' + (isActive ? ' active' : '') + (isSelected ? ' checked' : ''),
                      'data-prism-model-option': mVal,
                      onPointerEnter: (event) => activateModelRow(mVal, event),
                      onMouseEnter: (event) => activateModelRow(mVal, event),
                      onClick: (event) => activateModelRow(mVal, event),
                    },
                    h('span', { className: 'fm-menu-label' }, `${isSelected ? '✓ ' : '　'}${mLabel}`),
                    h('span', { className: 'fm-menu-arrow', 'aria-hidden': 'true' }, '▸'),
                  )
                }),
          )
        : null,
      open && activeModel
        ? h(
            'div',
            {
              ref: l2Ref,
              className: 'fm-menu fm-submenu prism-model-l2',
              role: 'menu',
              'aria-label': '思考强度列表',
              style: {
                left: `${(l2Coords && l2Coords.left) || l1Coords.left + 200}px`,
                top: `${(l2Coords && l2Coords.top) || l1Coords.top}px`,
              },
              onPointerDown: (event) => event && event.stopPropagation && event.stopPropagation(),
            },
            h(
              'button',
              {
                type: 'button',
                role: 'menuitem',
                className: parsed.modelValue === activeModelVal && !parsed.effort ? 'checked' : '',
                'data-prism-effort-option': '',
                onClick: () => {
                  onChange(formatPrismModelSpec(activeModelVal, ''))
                  setOpen(false)
                },
              },
              h(
                'span',
                { className: 'fm-menu-label' },
                `${parsed.modelValue === activeModelVal && !parsed.effort ? '✓ ' : '　'}默认最低思考`,
              ),
            ),
            efforts.map((eff) => {
              const isChosen = parsed.modelValue === activeModelVal && parsed.effort === eff.id
              return h(
                'button',
                {
                  key: eff.id,
                  type: 'button',
                  role: 'menuitem',
                  className: isChosen ? 'checked' : '',
                  'data-prism-effort-option': eff.id,
                  onClick: () => {
                    onChange(formatPrismModelSpec(activeModelVal, eff.id))
                    setOpen(false)
                  },
                },
                h('span', { className: 'fm-menu-label' }, `${isChosen ? '✓ ' : '　'}${eff.name || eff.id}`),
              )
            }),
          )
        : null,
    )
  }

  function PrismSettingsModal() {
    const modal = getState().prismSettings
    const prismSlice = getState().prism || {}
    const presets = Array.isArray(prismSlice.presets) ? prismSlice.presets : []
    const usageLogs = Array.isArray(prismSlice.usageLogs) ? prismSlice.usageLogs : []
    const globalSettings = prismSlice.globalSettings || { modelSpec: '' }
    const models = Array.isArray(getState().models) ? getState().models : []
    const winState = (modal && prismSlice.byWindow && prismSlice.byWindow[modal.winId]) || {}
    const rawWinData = (winState && winState.data) || null
    const matchesModalPath = Boolean(
      rawWinData &&
      (!rawWinData.rootPath ||
        !modal ||
        !modal.path ||
        normalizePrismClientKey(rawWinData.rootPath) === normalizePrismClientKey(modal.path)),
    )
    const folderConfig =
      modal && modal.folderConfig !== undefined
        ? modal.folderConfig || {}
        : matchesModalPath && rawWinData.config
          ? rawWinData.config
          : {}
    const cachedBriefing = matchesModalPath && rawWinData.cachedBriefing ? rawWinData.cachedBriefing : null
    const hasFolderContext = Boolean(modal && modal.path)
    const windowsList = Array.isArray(getState().windows) ? getState().windows : []
    const activeWin = modal && modal.winId ? windowsList.find((w) => w.id === modal.winId) : null
    const activeWindowLens = (activeWin && activeWin.prismLens) || ''
    const initialSeed = deriveSettingsSeed({
      modal,
      folderConfig,
      cachedBriefing,
      globalSettings,
      presets,
      activeWindowLens,
    })

    const [activeTab, setActiveTab] = React.useState(initialSeed.activeTab)
    const [activeLensTab, setActiveLensTab] = React.useState(initialSeed.activeLensTab)
    const [globalModelSpec, setGlobalModelSpec] = React.useState(initialSeed.globalModelSpec)
    const [globalLensModels, setGlobalLensModels] = React.useState(initialSeed.globalLensModels)
    const [globalRefreshOnOpen, setGlobalRefreshOnOpen] = React.useState(initialSeed.globalRefreshOnOpen)
    const [globalAutoEnterPrism, setGlobalAutoEnterPrism] = React.useState(initialSeed.globalAutoEnterPrism)
    const [autoRefresh, setAutoRefresh] = React.useState(initialSeed.autoRefresh)
    const [cooldownSec, setCooldownSec] = React.useState(initialSeed.cooldownSec)
    const [refreshOnOpenMode, setRefreshOnOpenMode] = React.useState(initialSeed.refreshOnOpenMode)
    const [autoEnterPrismMode, setAutoEnterPrismMode] = React.useState(initialSeed.autoEnterPrismMode)
    const [sampleCount, setSampleCount] = React.useState(initialSeed.sampleCount)
    const [includeGit, setIncludeGit] = React.useState(initialSeed.includeGit)
    const [modelSpec, setModelSpec] = React.useState(initialSeed.modelSpec)
    const [folderLensModels, setFolderLensModels] = React.useState(initialSeed.folderLensModels)

    const [selectedPresetId, setSelectedPresetId] = React.useState(initialSeed.selectedPresetId)
    const [initialPresetId, setInitialPresetId] = React.useState(initialSeed.initialPresetId)
    const [appliedLabel, setAppliedLabel] = React.useState(initialSeed.appliedLabel)
    const [appliedColumnsKey, setAppliedColumnsKey] = React.useState(initialSeed.appliedColumnsKey)
    const [columnsEdited, setColumnsEdited] = React.useState(false)
    const [editingPresetId, setEditingPresetId] = React.useState(initialSeed.editingPresetId)
    const [presetName, setPresetName] = React.useState(initialSeed.presetName)
    const [columns, setColumns] = React.useState(initialSeed.columns)

    const [ledgerSortKey, setLedgerSortKey] = React.useState('createdAt')
    const [ledgerSortDir, setLedgerSortDir] = React.useState('desc')
    const [ledgerFilter, setLedgerFilter] = React.useState('')
    const [ledgerLensFilter, setLedgerLensFilter] = React.useState('all')
    const [diagExpandedId, setDiagExpandedId] = React.useState('')
    const [diagBusy, setDiagBusy] = React.useState(false)
    const [confirmResetOpen, setConfirmResetOpen] = React.useState(false)
    const [resetBusy, setResetBusy] = React.useState(false)
    const lastOpenKey = React.useRef('')

    const openKey =
      modal && modal.open
        ? `${modal.winId}|${modal.path || ''}|${modal.scope || 'folder'}|${modal.tab || 'runtime'}|${modal.activeLensId || activeWindowLens || ''}|${modal.loading ? 'loading' : 'ready'}`
        : ''
    React.useEffect(() => {
      if (!modal || !modal.open) return
      if (lastOpenKey.current === openKey) return
      lastOpenKey.current = openKey
      const nextSeed = deriveSettingsSeed({
        modal,
        folderConfig,
        cachedBriefing,
        globalSettings,
        presets,
        activeWindowLens,
      })
      setActiveTab(nextSeed.activeTab)
      setActiveLensTab(nextSeed.activeLensTab)
      setGlobalModelSpec(nextSeed.globalModelSpec)
      setGlobalLensModels(nextSeed.globalLensModels)
      setGlobalRefreshOnOpen(nextSeed.globalRefreshOnOpen)
      setGlobalAutoEnterPrism(nextSeed.globalAutoEnterPrism)
      setAutoRefresh(nextSeed.autoRefresh)
      setCooldownSec(nextSeed.cooldownSec)
      setRefreshOnOpenMode(nextSeed.refreshOnOpenMode)
      setAutoEnterPrismMode(nextSeed.autoEnterPrismMode)
      setSampleCount(nextSeed.sampleCount)
      setIncludeGit(nextSeed.includeGit)
      setModelSpec(nextSeed.modelSpec)
      setFolderLensModels(nextSeed.folderLensModels)
      setSelectedPresetId(nextSeed.selectedPresetId)
      setInitialPresetId(nextSeed.initialPresetId)
      setAppliedLabel(nextSeed.appliedLabel)
      setAppliedColumnsKey(nextSeed.appliedColumnsKey)
      setColumns(nextSeed.columns)
      setColumnsEdited(false)
      setEditingPresetId(nextSeed.editingPresetId)
      setPresetName(nextSeed.presetName)
      setConfirmResetOpen(false)
      setResetBusy(false)
    }, [openKey])

    if (!modal || !modal.open) return null

    const toggleLedgerSort = (key) => {
      if (ledgerSortKey === key) {
        setLedgerSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
      } else {
        setLedgerSortKey(key)
        setLedgerSortDir('desc')
      }
    }

    const sortedRows = sortAndFilterLedgerRows(usageLogs, {
      sortKey: ledgerSortKey,
      sortDir: ledgerSortDir,
      pathFilter: ledgerFilter,
      lensFilter: ledgerLensFilter,
    })

    const updateCol = (idx, field, value) => {
      setColumnsEdited(true)
      setColumns((prev) => prev.map((c, i) => (i === idx ? Object.assign({}, c, { [field]: value }) : c)))
    }

    const selectPresetTemplate = (pid) => {
      setColumnsEdited(false)
      setSelectedPresetId(pid)
      if (pid === 'auto') {
        const briefSections =
          cachedBriefing &&
          cachedBriefing.payload &&
          Array.isArray(cachedBriefing.payload.sections) &&
          cachedBriefing.payload.sections.length >= 2
            ? cachedBriefing.payload.sections
            : null
        setColumns(cloneColumns(briefSections || (presets[0] && presets[0].columns)))
        setEditingPresetId('')
        setPresetName('')
        return
      }
      const hit = presets.find((p) => p.id === pid)
      if (hit) {
        setEditingPresetId(hit.isBuiltin ? '' : hit.id)
        setPresetName(hit.isBuiltin ? `${hit.name} 副本` : hit.name)
        setColumns(cloneColumns(hit.columns))
      }
    }

    const renderRuntimeTab = () =>
      h(
        'div',
        { className: 'prism-settings-pane' },
        !hasFolderContext
          ? h(
              'div',
              { className: 'form-card' },
              h(
                'div',
                { className: 'form-row' },
                h('strong', null, '棱镜全局默认设置'),
                h('span', { className: 'tree-stat' }, '未单独覆盖的目录均继承以下全局默认配置'),
              ),
              h(
                'div',
                { className: 'form-row' },
                h('span', null, '默认模型与思考强度'),
                h(PrismModelCascader, {
                  scope: 'global',
                  models,
                  value: globalModelSpec,
                  emptyLabel: '默认 · 自动匹配 Flash 低思考',
                  onChange: (val) => setGlobalModelSpec(val),
                }),
              ),
              h(
                'div',
                { className: 'form-row' },
                h('span', null, '打开棱镜视图且有文件变动时立即刷新'),
                h(
                  'select',
                  {
                    className: 'form-select',
                    'data-prism-global-refresh-on-open': '1',
                    value: globalRefreshOnOpen ? 'on' : 'off',
                    onChange: (e) => setGlobalRefreshOnOpen(Boolean(e && e.target && e.target.value === 'on')),
                  },
                  h('option', { value: 'off' }, '默认关闭'),
                  h('option', { value: 'on' }, '默认开启'),
                ),
              ),
              h(
                'div',
                { className: 'form-row' },
                h('span', null, '进入目录默认打开棱镜视图'),
                h(
                  'select',
                  {
                    className: 'form-select',
                    'data-prism-global-auto-enter': '1',
                    value: globalAutoEnterPrism ? 'on' : 'off',
                    onChange: (e) => setGlobalAutoEnterPrism(Boolean(e && e.target && e.target.value === 'on')),
                  },
                  h('option', { value: 'off' }, '默认关闭'),
                  h('option', { value: 'on' }, '默认开启'),
                ),
              ),
              h(
                'div',
                { className: 'form-row' },
                h('span', { className: 'tree-stat' }, '单目录可独立设置“跟随全局默认 / 单独开启 / 单独关闭”覆盖'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'prism-action-btn primary',
                    'data-prism-action': 'save-global-settings',
                    onClick: () =>
                      prismClient &&
                      typeof prismClient.saveGlobalSettings === 'function' &&
                      prismClient.saveGlobalSettings({
                        modelSpec: globalModelSpec,
                        refreshOnOpen: globalRefreshOnOpen,
                        autoEnterPrism: globalAutoEnterPrism,
                      }),
                  },
                  '保存全局设置',
                ),
              ),
            )
          : null,
        hasFolderContext
          ? [
              h(
                'div',
                { key: 'folder-card', className: 'form-card' },
                h(
                  'div',
                  { className: 'form-row' },
                  h('strong', null, '当前目录绑定路径'),
                  h('span', { className: 'tree-stat' }, modal.path || '未选择目录'),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h(
                    'label',
                    { className: 'prism-check-label' },
                    h('input', {
                      type: 'checkbox',
                      checked: includeGit,
                      onChange: (e) => setIncludeGit(Boolean(e.target.checked)),
                    }),
                    '纳入 Git 提交与 Diff 统计',
                  ),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h(
                    'label',
                    { className: 'prism-check-label' },
                    h('input', {
                      type: 'checkbox',
                      checked: autoRefresh,
                      onChange: (e) => setAutoRefresh(Boolean(e.target.checked)),
                    }),
                    '窗口可见时定时自动刷新简报（默认关闭以节省 Token）',
                  ),
                  h(
                    'select',
                    {
                      className: 'form-select',
                      value: String(cooldownSec),
                      disabled: !autoRefresh,
                      onChange: (e) => setCooldownSec(Number(e.target.value) || 180),
                    },
                    COOLDOWN_OPTIONS.map((opt) => h('option', { key: opt.value, value: String(opt.value) }, opt.label)),
                  ),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h('span', null, '最近修改抽样文件数 (N)'),
                  h('input', {
                    type: 'number',
                    min: 0,
                    max: 30,
                    className: 'form-input prism-num-input',
                    value: String(sampleCount),
                    onChange: (e) => setSampleCount(Math.max(0, Math.min(30, Number(e.target.value) || 0))),
                  }),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h('span', null, '当前目录模型覆盖'),
                  h(PrismModelCascader, {
                    scope: 'folder',
                    models,
                    value: modelSpec,
                    emptyLabel: '跟随棱镜全局默认模型',
                    onChange: (val) => setModelSpec(val),
                  }),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h('span', null, '打开棱镜视图且有文件变动时立即刷新'),
                  h(
                    'select',
                    {
                      className: 'form-select',
                      'data-prism-folder-refresh-on-open': '1',
                      value: refreshOnOpenMode,
                      onChange: (e) => setRefreshOnOpenMode((e && e.target && e.target.value) || 'inherit'),
                    },
                    h(
                      'option',
                      { value: 'inherit' },
                      `跟随棱镜全局默认（当前：${globalRefreshOnOpen ? '开启' : '关闭'}）`,
                    ),
                    h('option', { value: 'on' }, '单独开启（覆盖全局）'),
                    h('option', { value: 'off' }, '单独关闭（覆盖全局）'),
                  ),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h('span', null, '进入目录默认打开棱镜视图'),
                  h(
                    'select',
                    {
                      className: 'form-select',
                      'data-prism-folder-auto-enter': '1',
                      value: autoEnterPrismMode,
                      onChange: (e) => setAutoEnterPrismMode((e && e.target && e.target.value) || 'inherit'),
                    },
                    h(
                      'option',
                      { value: 'inherit' },
                      `跟随棱镜全局默认（当前：${globalAutoEnterPrism ? '开启' : '关闭'}）`,
                    ),
                    h('option', { value: 'on' }, '单独开启（覆盖全局）'),
                    h('option', { value: 'off' }, '单独关闭（覆盖全局）'),
                  ),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h('span', { className: 'tree-stat' }, '配置仅绑定规范化精确路径，不向被浏览目录写入隐藏文件'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-action-btn primary',
                      'data-prism-action': 'save-folder-settings',
                      onClick: () =>
                        prismClient &&
                        prismClient.saveFolderConfig(modal.winId, modal.path, {
                          includeGit,
                          autoRefresh,
                          cooldownSec,
                          refreshOnOpen: nullableBoolFromTriState(refreshOnOpenMode),
                          autoEnterPrism: nullableBoolFromTriState(autoEnterPrismMode),
                          recentSampleCount: sampleCount,
                          modelSpec,
                        }),
                    },
                    '保存目录设置',
                  ),
                ),
              ),
              h(
                'div',
                { key: 'manual-refresh-card', className: 'form-card' },
                h(
                  'div',
                  { className: 'form-row' },
                  h('strong', null, '手动重新生成简报'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-action-btn primary',
                      'data-prism-action': 'manual-refresh',
                      disabled: Boolean(winState.generating || !modal.path || winState.blockedReason),
                      onClick: () => {
                        if (!prismClient || !modal.path) return
                        prismClient.closeSettings()
                        prismClient.generateBriefing(modal.winId, {
                          path: modal.path,
                          includeGit,
                          recentSampleCount: sampleCount,
                          modelSpec,
                          force: true,
                          forceFull: true,
                        })
                      },
                    },
                    renderPrismRefreshIcon(h, Boolean(winState.generating)),
                    winState.generating ? '生成中…' : '强制重新生成简报',
                  ),
                ),
                h(
                  'span',
                  { className: 'tree-stat' },
                  '目录文件未变化时默认直接读取缓存；如需忽略缓存重新调用模型生成，可在此手动触发。',
                ),
              ),
              h(
                'div',
                { key: 'danger-reset-card', className: 'form-card prism-danger-card' },
                h(
                  'div',
                  { className: 'form-row' },
                  h(
                    'div',
                    null,
                    h('strong', { className: 'prism-danger-title' }, '移除此目录棱镜状态'),
                    h(
                      'div',
                      { className: 'tree-stat prism-danger-desc' },
                      '清除当前目录的棱镜配置、浏览历史与简报缓存，移除文件夹左上角棱镜徽章；保留真实 Token 账本流水。',
                    ),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-action-btn danger',
                      'data-prism-action': 'reset-folder-state',
                      disabled: Boolean(winState.generating || resetBusy || !modal.path),
                      onClick: () => setConfirmResetOpen(true),
                    },
                    '移除此目录棱镜状态…',
                  ),
                ),
              ),
            ]
          : h(
              'div',
              { className: 'form-card' },
              h(
                'div',
                { className: 'fm-note' },
                '当前为棱镜全局设置模式；进入具体目录的棱镜视图后，可针对单目录配置抽样数与自动刷新策略。',
              ),
            ),
      )

    const validColumns = columns.filter((c) => String((c && c.title) || '').trim())
    const currentColumnsKey = serializeColumns(validColumns)
    const isSemanticsDirty = (() => {
      if (!hasFolderContext || validColumns.length < 2) return false
      if (!columnsEdited && selectedPresetId === initialPresetId) return false
      if (!columnsEdited && selectedPresetId === 'auto') return initialPresetId !== 'auto'
      if (appliedColumnsKey && currentColumnsKey === appliedColumnsKey) return false
      return true
    })()

    const saveLensModelOverride = async (lensId, nextSpec) => {
      if (hasFolderContext) {
        const nextMap = Object.assign({}, folderLensModels)
        if (nextSpec) nextMap[lensId] = nextSpec
        else delete nextMap[lensId]
        setFolderLensModels(nextMap)
        if (prismClient && typeof prismClient.saveFolderConfig === 'function') {
          await prismClient.saveFolderConfig(modal.winId, modal.path, { lensModels: nextMap })
        }
      } else {
        const nextMap = Object.assign({}, globalLensModels)
        if (nextSpec) nextMap[lensId] = nextSpec
        else delete nextMap[lensId]
        setGlobalLensModels(nextMap)
        if (prismClient && typeof prismClient.saveGlobalSettings === 'function') {
          await prismClient.saveGlobalSettings({
            modelSpec: globalModelSpec,
            refreshOnOpen: globalRefreshOnOpen,
            autoEnterPrism: globalAutoEnterPrism,
            lensModels: nextMap,
          })
        }
      }
    }

    const renderBriefingLensPane = () => [
      h(
        'div',
        { key: 'briefing-presets', className: 'form-card' },
        h(
          'div',
          { className: 'form-row' },
          h('strong', null, '选择语义标签预设'),
          hasFolderContext
            ? h('span', { className: 'prism-pill' }, `当前正在应用：${appliedLabel}`)
            : h('span', { className: 'tree-stat' }, '管理全局语义预设模板'),
        ),
        h(
          'div',
          { className: 'prism-preset-chips' },
          hasFolderContext
            ? h(
                'div',
                { className: 'prism-preset-chip' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'prism-action-btn' + (selectedPresetId === 'auto' && !columnsEdited ? ' primary' : ''),
                    'data-prism-preset-select': 'auto',
                    onClick: () => selectPresetTemplate('auto'),
                  },
                  '自动判定场景 (auto)',
                ),
              )
            : null,
          presets.map((p) =>
            h(
              'div',
              { key: p.id, className: 'prism-preset-chip' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn' + (selectedPresetId === p.id && !columnsEdited ? ' primary' : ''),
                  'data-prism-preset-select': p.id,
                  onClick: () => selectPresetTemplate(p.id),
                },
                `${p.name}${p.isBuiltin ? '（内置）' : ''}`,
              ),
              !p.isBuiltin
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-icon-btn',
                      title: '删除预设',
                      onClick: () => prismClient && prismClient.deletePreset(p.id),
                    },
                    '✕',
                  )
                : null,
            ),
          ),
        ),
      ),
      h(
        'div',
        { key: 'briefing-columns', className: 'form-card' },
        h(
          'div',
          { className: 'form-row' },
          h('strong', null, '当前栏目名称与侧重点（可即时修改或另存为模板）'),
          h(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn',
              disabled: columns.length >= 4,
              onClick: () => {
                setColumnsEdited(true)
                setColumns((prev) =>
                  prev.length >= 4 ? prev : prev.concat([{ title: `栏目 ${prev.length + 1}`, focusNote: '' }]),
                )
              },
            },
            '+ 添加栏目 (2–4)',
          ),
        ),
        columns.map((col, idx) =>
          h(
            'div',
            { key: `col-${idx}`, className: 'col-editor-row' },
            h('input', {
              type: 'text',
              className: 'form-input',
              placeholder: '栏目标题',
              maxLength: 32,
              value: col.title,
              onChange: (e) => updateCol(idx, 'title', e.target.value),
            }),
            h('input', {
              type: 'text',
              className: 'form-input',
              placeholder: '每栏独立侧重点（≤60字）',
              maxLength: 60,
              value: col.focusNote,
              onChange: (e) => updateCol(idx, 'focusNote', e.target.value),
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-icon-btn',
                disabled: columns.length <= 2,
                onClick: () => {
                  setColumnsEdited(true)
                  setColumns((prev) => prev.filter((_, i) => i !== idx))
                },
              },
              '删',
            ),
          ),
        ),
        h(
          'div',
          { className: 'form-row' },
          h('input', {
            type: 'text',
            className: 'form-input',
            placeholder: '自定义模板名称（另存为全局模板时填写）',
            value: presetName,
            onChange: (e) => setPresetName(e.target.value),
          }),
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                'data-prism-action': 'save-preset-template',
                disabled: validColumns.length < 2,
                onClick: async () => {
                  if (!prismClient) return
                  const unchangedFromApplied = Boolean(
                    hasFolderContext && appliedColumnsKey && currentColumnsKey === appliedColumnsKey,
                  )
                  const res = await prismClient.savePreset(
                    {
                      id: editingPresetId || undefined,
                      name: presetName || '自定义模板',
                      columns: validColumns,
                    },
                    unchangedFromApplied ? { bindPath: modal.path, winId: modal.winId } : undefined,
                  )
                  if (res && res.ok && res.preset && res.preset.id) {
                    setEditingPresetId(res.preset.id)
                    setSelectedPresetId(res.preset.id)
                    setColumnsEdited(false)
                    if (unchangedFromApplied) {
                      setInitialPresetId(res.preset.id)
                      setAppliedLabel(res.preset.name || presetName || '自定义模板')
                    }
                  }
                },
              },
              '另存为自定义模板',
            ),
            isSemanticsDirty
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'prism-action-btn primary',
                    'data-prism-action': 'apply-semantics',
                    disabled: Boolean(winState.generating || validColumns.length < 2),
                    onClick: () => {
                      if (!prismClient || !modal.path || typeof prismClient.applyFolderSemantics !== 'function') return
                      prismClient.applyFolderSemantics(modal.winId, modal.path, {
                        presetId: columnsEdited ? 'custom-inline' : selectedPresetId,
                        customColumns: columnsEdited ? validColumns : [],
                      })
                    },
                  },
                  winState.generating ? '应用中…' : '应用',
                )
              : null,
          ),
        ),
        h(
          'span',
          { className: 'tree-stat' },
          '修改栏目或切换预设后点击「应用」即可立即对当前目录生效（复用已缓存时间线与文件导览）；也可按需另存为全局自定义模板。',
        ),
      ),
      h(
        'div',
        { key: 'briefing-demo', className: 'form-card' },
        h('strong', null, '静态 Demo 排版预览（所见即所得）'),
        h(
          'div',
          { className: 'prism-sec-grid' },
          columns.map((col, idx) =>
            h(
              'div',
              { key: `demo-${idx}`, className: 'prism-sec-box' },
              h('div', { className: 'prism-sec-title' }, col.title || `栏目 ${idx + 1}`),
              col.focusNote ? h('div', { className: 'prism-sec-focus' }, col.focusNote) : null,
              h('div', { className: 'prism-sec-item' }, '• 示例要点陈述将按此栏目侧重点生成并挂载证据胶囊'),
            ),
          ),
        ),
      ),
    ]

    const renderLensTab = () => {
      const activeLensTitle = formatLensTitle(activeLensTab)
      const currentLensModel = hasFolderContext
        ? folderLensModels[activeLensTab] || ''
        : globalLensModels[activeLensTab] || ''
      return h(
        'div',
        { className: 'prism-settings-pane' },
        h(
          'div',
          { className: 'prism-lens-switcher', role: 'tablist', 'aria-label': '选择透镜专属配置' },
          [DEFAULT_BRIEFING_LENS, DEFAULT_GAZETTE_LENS].map((lens) =>
            h(
              'button',
              {
                key: lens.id,
                type: 'button',
                role: 'tab',
                'aria-selected': activeLensTab === lens.id ? 'true' : 'false',
                'data-prism-settings-lens': lens.id,
                className: 'prism-action-btn' + (activeLensTab === lens.id ? ' primary' : ''),
                onClick: () => setActiveLensTab(lens.id),
              },
              `${lens.icon || ''} ${lens.title}`.trim(),
            ),
          ),
        ),
        h(
          'div',
          { className: 'form-card' },
          h(
            'div',
            { className: 'form-row' },
            h('strong', null, `${activeLensTitle} · 独立模型与思考强度覆盖`),
            h(PrismModelCascader, {
              scope: hasFolderContext ? `folder-lens-${activeLensTab}` : `global-lens-${activeLensTab}`,
              models,
              value: currentLensModel,
              emptyLabel: hasFolderContext ? '跟随目录 / 透镜全局默认模型' : '跟随棱镜全局默认模型',
              onChange: (val) => {
                void saveLensModelOverride(activeLensTab, val)
              },
            }),
          ),
          h(
            'span',
            { className: 'tree-stat' },
            `优先级：目录内「${activeLensTitle}」覆盖 > 目录默认模型 > 全局「${activeLensTitle}」覆盖 > 棱镜全局默认 > 自动匹配 Flash 低思考。`,
          ),
        ),
        activeLensTab === 'briefing'
          ? renderBriefingLensPane()
          : typeof deps.renderGazetteSettingsPane === 'function'
            ? deps.renderGazetteSettingsPane({
                h,
                React,
                modal,
                folderConfig,
                globalSettings,
                hasFolderContext,
                winState,
                prismClient,
                getState,
              })
            : h(
                'div',
                { className: 'form-card' },
                h('strong', null, '专属报道编辑部配置'),
                h(
                  'div',
                  { className: 'fm-note' },
                  '在编辑部配置刊头名称、叙事立场、语言风格、点名选题、持续追踪目录与黑名单。',
                ),
              ),
        hasFolderContext
          ? h(
              'div',
              { className: 'form-card prism-danger-card' },
              h(
                'div',
                { className: 'form-row' },
                h(
                  'div',
                  null,
                  h('strong', { className: 'prism-danger-title' }, `仅重置「${activeLensTitle}」当前目录数据`),
                  h(
                    'div',
                    { className: 'tree-stat prism-danger-desc' },
                    activeLensTab === 'gazette'
                      ? '清空当前目录的专属报道历史期刊、已报道去重指纹与编辑部配置；不影响目录简报缓存与真实 Token 账本。'
                      : '清空当前目录的目录简报缓存与栏目定制；不影响专属报道期刊与真实 Token 账本。',
                  ),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'prism-action-btn danger',
                    'data-prism-action': 'reset-lens-state',
                    disabled: Boolean(winState.generating || resetBusy || !modal.path),
                    onClick: async () => {
                      if (!prismClient || typeof prismClient.resetLensState !== 'function' || !modal.path) return
                      setResetBusy(true)
                      try {
                        await prismClient.resetLensState(modal.winId, modal.path, activeLensTab)
                      } finally {
                        setResetBusy(false)
                      }
                    },
                  },
                  resetBusy ? '重置中…' : `仅重置「${activeLensTitle}」数据`,
                ),
              ),
            )
          : null,
      )
    }

    const renderLedgerTab = () =>
      h(
        'div',
        { className: 'prism-settings-pane' },
        h(
          'div',
          { className: 'tree-controls' },
          h('input', {
            type: 'text',
            className: 'form-input',
            placeholder: '按目录或模型过滤…',
            value: ledgerFilter,
            onChange: (e) => setLedgerFilter(e.target.value),
          }),
          h(
            'select',
            {
              className: 'form-select',
              'data-prism-ledger-lens-filter': '1',
              value: ledgerLensFilter,
              onChange: (e) => setLedgerLensFilter((e && e.target && e.target.value) || 'all'),
            },
            h('option', { value: 'all' }, '全部透镜'),
            h('option', { value: 'briefing' }, '目录简报'),
            h('option', { value: 'gazette' }, '专属报道'),
          ),
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () =>
                  prismClient &&
                  prismClient.queryUsageLogs({
                    path: ledgerFilter,
                    lensId: ledgerLensFilter === 'all' ? '' : ledgerLensFilter,
                  }),
              },
              '↻ 刷新账本',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () => copyText(formatLedgerAsCsv(sortedRows), '已复制 CSV 账本'),
              },
              '复制 CSV',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () => copyText(formatLedgerAsMarkdown(sortedRows), '已复制 Markdown 账本'),
              },
              '复制 Markdown',
            ),
          ),
        ),
        h(
          'div',
          { className: 'tree-box' },
          sortedRows.length === 0
            ? h('div', { className: 'fm-note' }, '暂无真实 Token 消耗记录')
            : h(
                'table',
                { className: 'ledger-table' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { onClick: () => toggleLedgerSort('createdAt') }, '时间'),
                    h('th', null, '目录'),
                    h('th', null, '透镜'),
                    h('th', null, '通道 / 模型'),
                    h('th', { onClick: () => toggleLedgerSort('uncachedInputTokens') }, '未命中输入'),
                    h('th', { onClick: () => toggleLedgerSort('cacheReadTokens') }, '缓存命中'),
                    h('th', { onClick: () => toggleLedgerSort('outputTokens') }, '输出'),
                    h('th', { onClick: () => toggleLedgerSort('totalTokens') }, '总计'),
                    h('th', null, '状态'),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  sortedRows.map((row) =>
                    h(
                      'tr',
                      { key: String(row.id || `${row.createdAt}-${row.pathKey}`) },
                      h('td', null, row.createdAt ? new Date(row.createdAt).toLocaleString() : '—'),
                      h('td', { title: row.rawPath || row.pathKey }, row.rawPath || row.pathKey || '—'),
                      h('td', null, formatLensTitle(row.lensId)),
                      h('td', null, `${row.channel || '—'} · ${row.model || '—'}`),
                      h('td', null, formatLedgerToken(row.uncachedInputTokens)),
                      h('td', null, formatLedgerToken(row.cacheReadTokens)),
                      h('td', null, formatLedgerToken(row.outputTokens)),
                      h('td', null, formatLedgerToken(row.totalTokens)),
                      h('td', null, row.status === 'ok' ? '成功' : row.errorCode || row.status || '失败'),
                    ),
                  ),
                ),
              ),
        ),
      )

    const renderDiagnosticsTab = () => {
      const diag = prismSlice.diagnostics || {}
      const env = diag.env || null
      const probe = diag.probe || null
      const runs = Array.isArray(diag.runs) ? diag.runs : []
      const defaultExpandId = runs.length > 0 && runs[0] ? runs[0].runId || 'run-0' : ''
      const activeRunId = diagExpandedId || defaultExpandId
      const caps = (env && env.capabilities) || {}
      const storeInfo = (env && env.store) || {}
      const defSpec = (env && env.defaultModelSpec) || {}

      return h(
        'div',
        { className: 'prism-settings-pane' },
        h(
          'div',
          { className: 'tree-controls' },
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                disabled: diagBusy,
                onClick: async () => {
                  if (!prismClient || typeof prismClient.loadDiagnostics !== 'function') return
                  setDiagBusy(true)
                  try {
                    await prismClient.loadDiagnostics({ limit: 20 })
                  } finally {
                    setDiagBusy(false)
                  }
                },
              },
              '↻ 刷新诊断',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn primary',
                disabled: diagBusy,
                onClick: async () => {
                  if (!prismClient || typeof prismClient.runDiagnosticsProbe !== 'function') return
                  setDiagBusy(true)
                  try {
                    await prismClient.runDiagnosticsProbe(modal.path || '')
                  } finally {
                    setDiagBusy(false)
                  }
                },
              },
              diagBusy ? null : diagnosticsPulseSvg(h, { size: 12 }),
              diagBusy ? '检查中…' : '运行环境自检（零 Token）',
            ),
          ),
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () => copyText(formatDiagnosticsReport(diag), '已复制棱镜诊断报告'),
              },
              '📋 复制诊断报告',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                disabled: diagBusy || runs.length === 0,
                onClick: async () => {
                  if (!prismClient || typeof prismClient.clearDiagnostics !== 'function') return
                  setDiagBusy(true)
                  try {
                    await prismClient.clearDiagnostics()
                    setDiagExpandedId('')
                  } finally {
                    setDiagBusy(false)
                  }
                },
              },
              '🧹 清空记录',
            ),
          ),
        ),
        h(
          'div',
          { className: 'form-card' },
          h('strong', null, '宿主环境与能力自检'),
          env
            ? h(
                'div',
                { className: 'prism-diag-kv-grid' },
                h(
                  'div',
                  { className: 'prism-diag-kv' },
                  h('span', { className: 'tree-stat' }, '默认模型'),
                  h(
                    'span',
                    null,
                    defSpec.model
                      ? `${defSpec.provider || '(default)'}::${defSpec.model}${defSpec.reasoningEffort ? ` (${defSpec.reasoningEffort})` : ''}`
                      : '未解析到可用模型',
                  ),
                ),
                h(
                  'div',
                  { className: 'prism-diag-kv' },
                  h('span', { className: 'tree-stat' }, 'SQLite 双库'),
                  h(
                    'span',
                    null,
                    storeInfo.ok
                      ? `正常 · 配置 ${storeInfo.folderConfigsCount ?? 0} / 预设 ${storeInfo.presetsCount ?? 0} / 账本 ${storeInfo.usageLogsCount ?? 0} / 简报 ${storeInfo.cachedBriefingsCount ?? 0}（基础 ${storeInfo.baseCacheCount ?? 0} / 语义 ${storeInfo.semanticCacheCount ?? 0}）`
                      : `异常 (${storeInfo.error || 'unknown'})`,
                  ),
                ),
                h(
                  'div',
                  { className: 'prism-diag-kv' },
                  h('span', { className: 'tree-stat' }, 'Channel 1 / 2'),
                  h(
                    'span',
                    null,
                    `llm.stream=${caps.llmStream ? '✓' : '✕'} · sessionController=${caps.sessionController ? '✓' : '✕'} [${Array.isArray(caps.sessionControllerMethods) ? caps.sessionControllerMethods.join(',') : ''}]`,
                  ),
                ),
                h(
                  'div',
                  { className: 'prism-diag-kv' },
                  h('span', { className: 'tree-stat' }, '权限与监听器'),
                  h(
                    'span',
                    null,
                    `permissionPresets=${caps.permissionPresets ? '✓' : '✕'} · internalWs=${caps.internalWorkspaces ? '✓' : '✕'} · watchers=${env.watcherCount ?? 0}`,
                  ),
                ),
              )
            : h('div', { className: 'fm-note' }, '正在读取宿主诊断状态，或点击上方「运行环境自检」。'),
          probe && Array.isArray(probe.checks)
            ? h(
                'div',
                { className: 'prism-diag-checks' },
                probe.checks.map((c) =>
                  h(
                    'div',
                    { key: c.id, className: `prism-diag-check is-${c.status || 'ok'}` },
                    h(
                      'span',
                      { className: 'prism-diag-check-badge' },
                      c.status === 'ok' ? '✅' : c.status === 'warn' ? '⚠️' : '❌',
                    ),
                    h('strong', null, c.label),
                    h('span', { className: 'tree-stat' }, c.detail || ''),
                  ),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'form-card' },
          h('strong', null, `最近生成调用追踪（保留最新 ${runs.length} 条）`),
          runs.length === 0
            ? h(
                'div',
                { className: 'fm-note' },
                '尚无生成记录。触发一次简报生成或刷新后，这里会显示每一步耗时、会话事件统计与错误栈。',
              )
            : h(
                'div',
                { className: 'prism-diag-runs' },
                runs.map((run, idx) => {
                  const rid = run.runId || `run-${idx}`
                  const isOpen = activeRunId === rid
                  const st = run.sessionTrace || null
                  const lt = run.streamTrace || null
                  const spec = run.modelSpec || {}
                  return h(
                    'div',
                    { key: rid, className: `prism-diag-run ${run.status === 'error' ? 'is-error' : 'is-ok'}` },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'prism-diag-run-head',
                        onClick: () => setDiagExpandedId(isOpen ? '__none__' : rid),
                      },
                      h(
                        'span',
                        { className: 'prism-diag-run-title' },
                        `${run.status === 'error' ? '❌' : '✅'} [${formatLensTitle(run.lensId)}${run.mode ? `·${run.mode}` : ''}] ${run.errorCode || run.status} · ${run.channel || '—'}${run.baseCacheHit ? ' · 复用基础缓存' : ''} · ${spec.model || '—'}`,
                      ),
                      h(
                        'span',
                        { className: 'tree-stat' },
                        `${run.startedAt ? new Date(run.startedAt).toLocaleTimeString() : '—'} · ${run.durationMs ?? 0}ms ${isOpen ? '▾' : '▸'}`,
                      ),
                    ),
                    isOpen
                      ? h(
                          'div',
                          { className: 'prism-diag-run-body' },
                          h('div', { className: 'tree-stat' }, `目录: ${run.rawPath || run.pathKey || '—'}`),
                          run.error ? h('div', { className: 'prism-diag-err-line' }, `错误: ${run.error}`) : null,
                          st
                            ? h(
                                'div',
                                { className: 'prism-diag-block' },
                                h(
                                  'div',
                                  null,
                                  `会话: ${st.sessionId || '—'} · 权限: ${st.permissionPreset || '—'} · 轮询: ${st.pollCount ?? 0} 次 (sawRunning=${st.sawRunning ? '是' : '否'})`,
                                ),
                                h(
                                  'div',
                                  null,
                                  `事件: records=${st.recordCount ?? 0} · assistant=${st.assistantMessageCount ?? 0} · usageSource=${st.usageSource || 'none'}`,
                                ),
                                Array.isArray(st.stagedFiles) && st.stagedFiles.length > 0
                                  ? h(
                                      'div',
                                      null,
                                      `沙箱入站文件: ${st.stagedFiles.map((f) => `${f.relPath}(${f.staged ? 'staged' : 'fallback'})`).join(', ')}`,
                                    )
                                  : null,
                                st.eventsError
                                  ? h('div', { className: 'prism-diag-err-line' }, `events() 报错: ${st.eventsError}`)
                                  : null,
                                Array.isArray(st.stateErrors) && st.stateErrors.length > 0
                                  ? h(
                                      'div',
                                      { className: 'prism-diag-err-line' },
                                      `state() 报错: ${st.stateErrors.join(' | ')}`,
                                    )
                                  : null,
                                st.pendingInput
                                  ? h(
                                      'div',
                                      { className: 'prism-diag-err-line' },
                                      `pendingInput: ${JSON.stringify(st.pendingInput)}`,
                                    )
                                  : null,
                                st.lastErrorEvent
                                  ? h(
                                      'div',
                                      { className: 'prism-diag-err-line' },
                                      `会话错误事件: ${JSON.stringify(st.lastErrorEvent)}`,
                                    )
                                  : null,
                                Array.isArray(st.toolCalls) && st.toolCalls.length > 0
                                  ? h(
                                      'div',
                                      null,
                                      `工具调用(${st.toolCalls.length}): ${st.toolCalls.map((t) => `${t.name}${t.isError ? '[ERR]' : ''}`).join(' -> ')}`,
                                    )
                                  : null,
                                st.outputPreview ? h('pre', { className: 'prism-diag-pre' }, st.outputPreview) : null,
                              )
                            : null,
                          lt
                            ? h(
                                'div',
                                { className: 'prism-diag-block' },
                                h(
                                  'div',
                                  null,
                                  `流通道: chunks=${lt.chunkCount ?? 0} · fallback=${lt.fallbackUsed ? '是' : '否'} · outputChars=${lt.outputChars ?? 0}`,
                                ),
                                lt.outputPreview ? h('pre', { className: 'prism-diag-pre' }, lt.outputPreview) : null,
                              )
                            : null,
                          Array.isArray(run.steps) && run.steps.length > 0
                            ? h(
                                'div',
                                { className: 'prism-diag-steps' },
                                run.steps.map((s, sIdx) =>
                                  h(
                                    'div',
                                    { key: `step-${sIdx}`, className: 'prism-diag-step' },
                                    `[${s.status}] ${s.step}: ${s.detail}`,
                                  ),
                                ),
                              )
                            : null,
                        )
                      : null,
                  )
                }),
              ),
        ),
      )
    }

    return h(
      'div',
      {
        className: 'prism-modal-backdrop open',
        onClick: (event) => {
          if (event && event.target === event.currentTarget && prismClient) prismClient.closeSettings()
        },
      },
      h(
        'div',
        { className: 'prism-modal-card', role: 'dialog', 'aria-label': '棱镜设置与真实 Token 账本' },
        h(
          'div',
          { className: 'prism-modal-head' },
          h('div', { className: 'prism-modal-title' }, settingsGearSvg(h, { size: 14 }), '棱镜设置与真实 Token 账本'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-icon-btn',
              onClick: () => prismClient && prismClient.closeSettings(),
            },
            '✕',
          ),
        ),
        h(
          'div',
          { className: 'settings-tabs' },
          [
            ['runtime', '全局与目录'],
            ['lens', '透镜专属配置'],
            ['ledger', 'Token 消耗记录'],
            ['diagnostics', '诊断与调试'],
          ].map(([tabId, label]) =>
            h(
              'button',
              {
                key: tabId,
                type: 'button',
                className: 'settings-tab' + (activeTab === tabId ? ' active' : ''),
                onClick: () => setActiveTab(tabId),
              },
              label,
            ),
          ),
        ),
        h(
          'div',
          { className: 'prism-modal-body' },
          activeTab === 'runtime'
            ? renderRuntimeTab()
            : activeTab === 'lens'
              ? renderLensTab()
              : activeTab === 'diagnostics'
                ? renderDiagnosticsTab()
                : renderLedgerTab(),
        ),
        h(
          'div',
          { className: 'prism-modal-foot' },
          h('span', { className: 'tree-stat' }, '配置与真实账本持久化至 <DATA_DIR>/prism/prism.db（缺失字段严格记 —）'),
          h(
            'button',
            {
              type: 'button',
              className: 'prism-action-btn primary',
              onClick: () => prismClient && prismClient.closeSettings(),
            },
            '完成',
          ),
        ),
        confirmResetOpen && hasFolderContext
          ? h(
              'div',
              {
                className: 'prism-confirm-overlay',
                'data-prism-confirm-reset': '1',
                onClick: (event) => {
                  if (event && event.target === event.currentTarget && !resetBusy) setConfirmResetOpen(false)
                },
              },
              h(
                'div',
                { className: 'prism-confirm-card', role: 'alertdialog', 'aria-label': '确认移除此目录棱镜状态' },
                h(
                  'div',
                  { className: 'prism-modal-head' },
                  h('span', { className: 'prism-danger-title' }, '确认移除此目录棱镜状态'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-icon-btn',
                      disabled: resetBusy,
                      onClick: () => setConfirmResetOpen(false),
                    },
                    '✕',
                  ),
                ),
                h(
                  'div',
                  { className: 'prism-confirm-body' },
                  h('div', null, '确定要移除目录 ', h('strong', null, modal.path), ' 的棱镜状态吗？'),
                  h(
                    'div',
                    { className: 'tree-stat' },
                    '移除后文件夹左上角的棱镜徽章将消失；若当前正处于该目录的棱镜视图，将自动退回普通文件视图；历史 Token 账本流水会被保留。',
                  ),
                ),
                h(
                  'div',
                  { className: 'prism-modal-foot' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-action-btn',
                      disabled: resetBusy,
                      onClick: () => setConfirmResetOpen(false),
                    },
                    '取消',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'prism-action-btn danger',
                      'data-prism-action': 'confirm-reset-folder-state',
                      disabled: resetBusy,
                      onClick: async () => {
                        if (!prismClient || typeof prismClient.resetFolderState !== 'function') return
                        setResetBusy(true)
                        try {
                          await prismClient.resetFolderState(modal.winId, modal.path)
                        } finally {
                          setResetBusy(false)
                          setConfirmResetOpen(false)
                        }
                      },
                    },
                    resetBusy ? '移除中…' : '确认移除',
                  ),
                ),
              ),
            )
          : null,
      ),
    )
  }

  return { PrismSettingsModal }
}
