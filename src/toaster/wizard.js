// Streamlined 2-Step Non-Modal Floating Toaster Creation Wizard (v4):
// - Step 1 (指令与外观): icon/name/collapsed color picker, top event-mode toggle, prompt template chips
//   + textarea, model tier cards, default managed `outputDir` preview (`面包机工作区/<name>`) +
//   `更改目录…`, `常驻侧栏` & `固定桌面顶栏` switches, plus collapsible advanced details.
// - Step 2 (试运行与完成): true-scale 120px/128px 2-line card preview (neutral border, circular LED)
//   + live test-run 3-line stream + auto-cleanup on edit/close.
// Zero module-level mutable state.
import { formatBytes } from '../core/format.js'
import { attachWindowPointerDrag, clampFloatBounds } from './float-bounds.js'
import { renderToasterGlyph } from './icons.js'
import {
  WIZARD_MODEL_TIERS,
  WIZARD_PROMPT_TEMPLATES,
  applyModelTier,
  createInitialWizardDraft,
  draftToToasterPayload,
} from './presets.js'
import {
  TOASTER_COLOR_PRESETS,
  TOASTER_ICON_PRESETS,
  TOASTER_LED_SPECS,
  squircleBackground,
  toasterAccentInk,
} from './state.js'

const WIZARD_STEPS = Object.freeze([
  Object.freeze({ num: 1, title: '指令与外观' }),
  Object.freeze({ num: 2, title: '试运行与完成' }),
])

function initialWizardBounds() {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 760
  const width = Math.min(604, Math.max(460, vw - 40))
  const height = Math.min(568, Math.max(420, vh - 80))
  const left = Math.max(16, Math.round((vw - width) / 2))
  const top = Math.max(44, Math.round((vh - height) / 2))
  return { left, top, width, height }
}

function formatTestStreamLines(liveTestStream, testRun, testBusy) {
  if (!testBusy) return []
  if (liveTestStream && Array.isArray(liveTestStream.lines) && liveTestStream.lines.length > 0) {
    const out = liveTestStream.lines
      .slice(-3)
      .map((item) =>
        item && typeof item === 'object'
          ? { icon: String(item.icon || '·'), text: String(item.text || '') }
          : { icon: '·', text: String(item || '') },
      )
      .filter((item) => item.text)
    if (out.length > 0) return out
  }
  if (testRun && testRun.liveSnippet) {
    const out = String(testRun.liveSnippet)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(-3)
      .map((text) => ({ icon: '✎', text }))
    if (out.length > 0) return out
  }
  return [{ icon: '✦', text: '正在隔离沙箱中试运行…' }]
}

function renderLedDot(h, ledState, sizePx = 8) {
  if (!ledState || ledState === 'idle') return null
  const spec = TOASTER_LED_SPECS[ledState]
  if (!spec) return null
  const animCls = spec.blink === 'fast' ? ' is-fast' : spec.blink === 'pulse' ? ' is-pulse' : ''
  const shadow =
    spec.glow && spec.glow !== 'none'
      ? `0 0 0 2px var(--fm-rail-cutout, rgba(20,22,30,.85)), 0 0 8px ${spec.glow}`
      : '0 0 0 2px var(--fm-rail-cutout, rgba(20,22,30,.85))'
  return h('span', {
    className: 'fm-toaster-led' + animCls,
    title: spec.label,
    'data-fm-toaster-led': ledState,
    style: {
      width: sizePx + 'px',
      height: sizePx + 'px',
      background: spec.color,
      boxShadow: shadow,
    },
  })
}

function renderFloatCloseDot(h, onClose) {
  return h(
    'div',
    { className: 'fm-traffic-lights is-single', role: 'group', 'aria-label': '窗口控制' },
    h(
      'button',
      {
        type: 'button',
        className: 'fm-tl-btn is-close',
        title: '关闭',
        'aria-label': '关闭',
        onClick: (event) => {
          event.stopPropagation()
          onClose()
        },
      },
      h(
        'svg',
        {
          className: 'fm-tl-glyph',
          width: 7,
          height: 7,
          viewBox: '0 0 10 10',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M2.3 2.3l5.4 5.4M7.7 2.3l-5.4 5.4' }),
      ),
    ),
  )
}

export function createToasterWizard(deps) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const toasterClient = deps.toasterClient
  const liveStream = deps.liveStream || null
  const drag = deps.drag || null
  const focusedWindow = typeof deps.focusedWindow === 'function' ? deps.focusedWindow : () => null
  const getMarkdownProvider = typeof deps.getMarkdownProvider === 'function' ? deps.getMarkdownProvider : () => null
  const onOpenFileLink = typeof deps.onOpenFileLink === 'function' ? deps.onOpenFileLink : null

  function ToasterWizardModal(props) {
    const modal = props.modal || {}
    const state = getState()
    const toasterState = state.toaster || {}
    const testRun = toasterState.testRun || null
    const isGlass = state.wmTheme === 'glass'
    const isLight = state.effectiveAppearance === 'light'
    const wsKey = modal.workspaceKey || ''

    const [step, setStep] = React.useState(1)
    const [draft, setDraft] = React.useState(() => createInitialWizardDraft({ inputMode: modal.inputMode }))
    const [showMoreDetails, setShowMoreDetails] = React.useState(false)
    const [showIconPicker, setShowIconPicker] = React.useState(false)
    const [showColorPicker, setShowColorPicker] = React.useState(false)
    const [testDragOver, setTestDragOver] = React.useState(false)
    const [manualTestPath, setManualTestPath] = React.useState('')
    const [saving, setSaving] = React.useState(false)
    const [pickingDir, setPickingDir] = React.useState(false)
    const [bounds, setBounds] = React.useState(initialWizardBounds)
    const [, setStreamTick] = React.useState(0)

    const floatDragCleanupRef = React.useRef(null)
    const localTestPendingRef = React.useRef(false)

    React.useEffect(() => {
      if (!liveStream) return undefined
      return liveStream.subscribe(() => setStreamTick((n) => (n + 1) % 100000))
    }, [liveStream])

    React.useEffect(() => {
      return () => {
        if (typeof floatDragCleanupRef.current === 'function') {
          floatDragCleanupRef.current()
          floatDragCleanupRef.current = null
        }
        toasterClient.cleanupTestRun({ force: true }).catch(() => {})
      }
    }, [])

    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
      const onResize = () => setBounds((prev) => clampFloatBounds(prev, { minW: 460, minH: 380 }))
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }, [])

    React.useEffect(() => {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
      const onKey = (event) => {
        if (!event || event.key !== 'Escape') return
        const st = getState()
        if (!st || st.dialog || st.menu || st.toasterPopover) return
        event.preventDefault()
        event.stopPropagation()
        handleClose()
      }
      document.addEventListener('keydown', onKey, true)
      return () => document.removeEventListener('keydown', onKey, true)
    }, [])

    function cleanupIfNeeded() {
      const liveTest = getState().toaster && getState().toaster.testRun
      if (liveTest || localTestPendingRef.current) {
        toasterClient.cleanupTestRun({ force: true }).catch(() => {})
      }
    }

    function updateDraft(patchOrFn) {
      cleanupIfNeeded()
      setDraft((prev) => (typeof patchOrFn === 'function' ? patchOrFn(prev) : Object.assign({}, prev, patchOrFn)))
    }

    function goToStep(nextStep) {
      const clamped = Math.max(1, Math.min(2, nextStep))
      if (clamped !== step) {
        cleanupIfNeeded()
        setStep(clamped)
      }
    }

    async function browseOutputDirectory() {
      if (pickingDir || typeof toasterClient.pickDirectory !== 'function') return
      setPickingDir(true)
      try {
        const res = await toasterClient.pickDirectory(
          { title: '选择产出文件夹', initialPath: draft.outputDir || modal.workspacePath || '' },
          focusedWindow(),
        )
        if (res && res.ok && !res.cancelled && res.path) {
          updateDraft({ outputDir: res.path, managedOutputDir: false })
        }
      } finally {
        setPickingDir(false)
      }
    }

    function startFloatDrag(event) {
      if (!event || event.button !== 0) return
      if (
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('button, input, select, textarea')
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      const startX = event.clientX
      const startY = event.clientY
      const origLeft = bounds.left
      const origTop = bounds.top
      const onMove = (e) => {
        setBounds((prev) =>
          clampFloatBounds(
            Object.assign({}, prev, { left: origLeft + (e.clientX - startX), top: origTop + (e.clientY - startY) }),
            { minW: 460, minH: 380 },
          ),
        )
      }
      attachWindowPointerDrag(floatDragCleanupRef, onMove)
    }

    function startFloatResize(event) {
      if (!event || event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      const startX = event.clientX
      const startY = event.clientY
      const origW = bounds.width
      const origH = bounds.height
      const onMove = (e) => {
        setBounds((prev) =>
          clampFloatBounds(
            Object.assign({}, prev, { width: origW + (e.clientX - startX), height: origH + (e.clientY - startY) }),
            { minW: 460, minH: 380 },
          ),
        )
      }
      attachWindowPointerDrag(floatDragCleanupRef, onMove)
    }

    function toggleInputMode() {
      const nextMode = draft.inputMode === 'event' ? 'file' : 'event'
      const matchingTpls = WIZARD_PROMPT_TEMPLATES.filter((t) => t.inputMode === nextMode)
      const firstTpl = matchingTpls[0]
      updateDraft((prev) => ({
        ...prev,
        inputMode: nextMode,
        deliveryMode: nextMode === 'event' ? 'notification' : 'file',
        name:
          prev.name === '论文精读助手' ||
          prev.name === '我的面包机' ||
          WIZARD_PROMPT_TEMPLATES.some((t) => t.name === prev.name)
            ? (firstTpl && firstTpl.name) || (nextMode === 'event' ? '每日早报简讯' : '论文精读助手')
            : prev.name,
        icon: firstTpl ? firstTpl.icon : prev.icon,
        color: firstTpl ? firstTpl.color : prev.color,
        prompt: firstTpl ? firstTpl.prompt : prev.prompt,
        trigger: Object.assign({}, prev.trigger, {
          kind: nextMode === 'event' ? (firstTpl && firstTpl.triggerKind) || 'manual' : 'manual',
          intervalMinutes: (firstTpl && firstTpl.intervalMinutes) || 60,
        }),
      }))
    }

    function applyTemplate(tpl) {
      if (!tpl) return
      updateDraft((prev) => ({
        ...prev,
        name: tpl.name || prev.name,
        icon: tpl.icon || prev.icon,
        color: tpl.color || prev.color,
        prompt: tpl.prompt || prev.prompt,
        deliveryMode: tpl.deliveryMode || prev.deliveryMode,
        extensionsText: tpl.extensions !== undefined ? tpl.extensions : prev.extensionsText,
        outputFilenameTemplate: tpl.outputFilenameTemplate || prev.outputFilenameTemplate,
        trigger:
          tpl.inputMode === 'event'
            ? Object.assign({}, prev.trigger, {
                kind: tpl.triggerKind || 'manual',
                intervalMinutes: tpl.intervalMinutes || prev.trigger.intervalMinutes || 60,
              })
            : prev.trigger,
      }))
    }

    async function runTestWithPaths(paths) {
      if (testBusy || localTestPendingRef.current) return
      localTestPendingRef.current = true
      try {
        const payload = draftToToasterPayload(draft)
        await toasterClient.startTestRun(payload, paths, focusedWindow())
      } finally {
        localTestPendingRef.current = false
      }
    }

    async function finishCreate() {
      if (saving) return
      setSaving(true)
      try {
        await toasterClient.cleanupTestRun({ force: true })
        const toaster = draftToToasterPayload(draft)
        const res = await toasterClient.saveToaster(
          {
            op: 'upsert',
            toaster,
            workspaceKey: wsKey,
          },
          focusedWindow(),
        )
        if (res && res.ok) {
          const createdId = res.toaster && res.toaster.id ? res.toaster.id : ''
          toasterClient.closeWizard()
          if (modal.returnToManager && createdId) {
            toasterClient.openManager({ tab: 'config', selectedId: createdId, workspaceKey: wsKey })
          }
        }
      } finally {
        setSaving(false)
      }
    }

    function handleClose() {
      toasterClient.closeWizard()
    }

    const filteredTemplates = WIZARD_PROMPT_TEMPLATES.filter((t) => t.inputMode === draft.inputMode)
    const mdProvider = getMarkdownProvider()
    const testBusy = Boolean(testRun && (testRun.status === 'running' || testRun.status === 'pending'))
    const liveTestStream = liveStream && testRun && testRun.jobId ? liveStream.getJobStream(testRun.jobId) : null
    const liveTestAct = liveStream && testBusy ? liveStream.getCardActivity('__test_run__') : ''
    const testLedState = testBusy ? liveTestAct || 'thinking' : testRun && testRun.status === 'error' ? 'error' : 'idle'
    const safeName = (draft.name || '未命名').trim() || '未命名'
    const effectiveDirPreview = draft.outputDir ? draft.outputDir : `面包机工作区/${safeName}`
    const isRailPinned = draft.railPinned !== undefined ? Boolean(draft.railPinned) : Boolean(draft.pinned)
    const activeStep = step >= 2 ? 2 : 1

    function renderToggleSwitch(checked, onToggle, attrs = {}) {
      return h(
        'button',
        Object.assign(
          {
            type: 'button',
            role: 'switch',
            'aria-checked': checked ? 'true' : 'false',
            className: 'fm-toaster-switch' + (checked ? ' is-on' : ''),
            onClick: onToggle,
          },
          attrs,
        ),
        h('span', { className: 'fm-toaster-switch-thumb' }),
      )
    }

    function renderStep1() {
      return h(
        'div',
        { className: 'fm-toaster-wiz-stage', 'data-fm-toaster-wiz-step': '1' },
        // Identity Row: Icon + Name + Collapsed Color Picker
        h(
          'div',
          { className: 'fm-toaster-wiz-identity' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-wiz-icon-btn',
              title: '选择图标',
              style: {
                background: squircleBackground(draft.color || '#f59e0b', { isGlass, isLight }),
                color: toasterAccentInk(draft.color || '#f59e0b', isLight),
              },
              onClick: () => {
                setShowColorPicker(false)
                setShowIconPicker((v) => !v)
              },
            },
            renderToasterGlyph(h, draft.icon, { size: 17 }),
          ),
          h('input', {
            className: 'fm-dialog-input fm-toaster-wiz-name-input',
            'data-fm-wiz-name': '1',
            value: draft.name,
            placeholder: '给面包机起个名字…',
            onChange: (event) => updateDraft({ name: event.target.value }),
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-color-trigger' + (showColorPicker ? ' is-open' : ''),
              'data-fm-wiz-color-btn': '1',
              'aria-expanded': showColorPicker ? 'true' : 'false',
              title: `卡片外观颜色 (${draft.color})`,
              onClick: () => {
                setShowIconPicker(false)
                setShowColorPicker((v) => !v)
              },
            },
            h('span', { className: 'fm-toaster-color-trigger-dot', style: { background: draft.color } }),
            h('span', null, '颜色'),
            h('span', { className: 'fm-toaster-color-trigger-chev' }, showColorPicker ? '▴' : '▾'),
          ),
        ),
        showIconPicker
          ? h(
              'div',
              { className: 'fm-toaster-wiz-icon-grid' },
              TOASTER_ICON_PRESETS.map((ico) =>
                h(
                  'button',
                  {
                    key: ico,
                    type: 'button',
                    className: 'fm-toaster-wiz-icon-opt' + (draft.icon === ico ? ' active' : ''),
                    style:
                      draft.icon === ico ? { color: toasterAccentInk(draft.color || '#f59e0b', isLight) } : undefined,
                    onClick: () => {
                      updateDraft({ icon: ico })
                      setShowIconPicker(false)
                    },
                  },
                  renderToasterGlyph(h, ico, { size: 15 }),
                ),
              ),
            )
          : null,
        showColorPicker
          ? h(
              'div',
              { className: 'fm-toaster-color-popover' },
              h(
                'div',
                { className: 'fm-toaster-color-row' },
                TOASTER_COLOR_PRESETS.map((hex) =>
                  h('button', {
                    key: hex,
                    type: 'button',
                    className: 'fm-toaster-color-dot' + (draft.color === hex ? ' active' : ''),
                    style: { background: hex },
                    title: hex,
                    onClick: () => {
                      updateDraft({ color: hex })
                      setShowColorPicker(false)
                    },
                  }),
                ),
                h(
                  'label',
                  { className: 'fm-toaster-custom-color-chip', title: '自由拾取自定义颜色' },
                  h('input', {
                    type: 'color',
                    className: 'fm-toaster-color-picker',
                    value: draft.color,
                    onChange: (event) => updateDraft({ color: event.target.value }),
                  }),
                  h('span', null, '自定义'),
                ),
              ),
            )
          : null,
        // Event schedule selector when in event mode
        draft.inputMode === 'event'
          ? h(
              'div',
              { className: 'fm-toaster-wiz-subcard' },
              h('div', { className: 'fm-toaster-wiz-field-title' }, '⚡ 触发时机'),
              h(
                'div',
                { className: 'fm-toaster-wiz-seg' },
                [
                  { id: 'manual', label: '🖱️ 仅手动点击' },
                  { id: 'daily-open', label: '☀️ 每日首次打开' },
                  { id: 'interval', label: '⏱️ 定时自动运行' },
                ].map((opt) =>
                  h(
                    'button',
                    {
                      key: opt.id,
                      type: 'button',
                      className:
                        'fm-toaster-wiz-seg-btn' +
                        (((draft.trigger && draft.trigger.kind) || 'manual') === opt.id ? ' active' : ''),
                      onClick: () =>
                        updateDraft((prev) => ({
                          ...prev,
                          trigger: Object.assign({}, prev.trigger, {
                            kind: opt.id,
                            dailyOnOpen: opt.id === 'daily-open',
                          }),
                        })),
                    },
                    opt.label,
                  ),
                ),
              ),
              draft.trigger && draft.trigger.kind === 'interval'
                ? h(
                    'div',
                    { className: 'fm-toaster-wiz-inline-row', style: { marginTop: '6px' } },
                    h('span', { className: 'fm-toaster-wiz-inline-label' }, '每隔'),
                    h('input', {
                      type: 'number',
                      min: '5',
                      max: '10080',
                      className: 'fm-dialog-input fm-toaster-wiz-num',
                      value: String((draft.trigger && draft.trigger.intervalMinutes) ?? ''),
                      onChange: (event) =>
                        updateDraft((prev) => ({
                          ...prev,
                          trigger: Object.assign({}, prev.trigger, {
                            intervalMinutes: event.target.value,
                          }),
                        })),
                      onBlur: (event) =>
                        updateDraft((prev) => ({
                          ...prev,
                          trigger: Object.assign({}, prev.trigger, {
                            intervalMinutes: Math.max(5, Math.min(10080, Number(event.target.value) || 60)),
                          }),
                        })),
                    }),
                    h('span', { className: 'fm-toaster-wiz-inline-label' }, '分钟运行一次'),
                  )
                : null,
            )
          : null,
        // Prompt templates + Textarea
        h(
          'div',
          { className: 'fm-toaster-wiz-tpl-sec' },
          h('div', { className: 'fm-toaster-wiz-field-title' }, '任务指令（点参考模板一键填入，可自由改写）'),
          h(
            'div',
            { className: 'fm-toaster-wiz-chips' },
            filteredTemplates.map((tpl) =>
              h(
                'button',
                {
                  key: tpl.id,
                  type: 'button',
                  className: 'fm-toaster-wiz-chip' + (draft.prompt === tpl.prompt ? ' active' : ''),
                  title: tpl.desc,
                  'data-fm-wiz-tpl': tpl.id,
                  onClick: () => applyTemplate(tpl),
                },
                `${tpl.icon} ${tpl.name}`,
              ),
            ),
          ),
          h('textarea', {
            className: 'fm-dialog-input fm-toaster-wiz-textarea',
            rows: 4,
            'data-fm-wiz-prompt': '1',
            value: draft.prompt,
            placeholder: '用自然语言描述你希望这台面包机做什么…',
            onChange: (event) => updateDraft({ prompt: event.target.value }),
          }),
        ),
        // Model Tiers
        h(
          'div',
          { className: 'fm-toaster-wiz-cards-3' },
          WIZARD_MODEL_TIERS.map((tier) =>
            h(
              'button',
              {
                key: tier.id,
                type: 'button',
                className: 'fm-toaster-wiz-tier' + (draft.modelTier === tier.id ? ' is-selected' : ''),
                'data-fm-wiz-tier': tier.id,
                onClick: () => updateDraft((prev) => applyModelTier(prev, tier.id)),
              },
              h(
                'div',
                { className: 'fm-toaster-wiz-tier-head' },
                h('span', { className: 'fm-toaster-wiz-tier-ico' }, tier.icon),
                h('strong', null, tier.title),
                h('span', { className: 'fm-toaster-wiz-badge' }, tier.badge),
              ),
              h('div', { className: 'fm-toaster-wiz-tier-desc' }, tier.desc),
            ),
          ),
        ),
        // Default managed Output Folder + Display Switches (常驻侧栏 & 固定桌面顶栏)
        h(
          'div',
          { className: 'fm-toaster-wiz-subcard' },
          draft.deliveryMode !== 'notification'
            ? h(
                'div',
                { className: 'fm-toaster-wiz-dir-row' },
                h(
                  'div',
                  { className: 'fm-toaster-wiz-dir-copy' },
                  h('div', { className: 'fm-toaster-wiz-field-title' }, '📁 产出文件夹（即托盘目录）'),
                  h('div', { className: 'fm-toaster-wiz-hint', title: effectiveDirPreview }, effectiveDirPreview),
                ),
                draft.outputDir
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-mini-btn',
                        onClick: () => updateDraft({ outputDir: '', managedOutputDir: true }),
                      },
                      '恢复默认',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-toaster-browse-btn',
                    disabled: pickingDir,
                    'data-fm-wiz-browse-output': '1',
                    onClick: browseOutputDirectory,
                  },
                  pickingDir ? '打开中…' : '📁 更改目录…',
                ),
              )
            : null,
          h(
            'div',
            { className: 'fm-toaster-wiz-pin-switches' },
            h(
              'div',
              { className: 'fm-toaster-wiz-pin-item' },
              renderToggleSwitch(
                isRailPinned,
                () => updateDraft({ railPinned: !isRailPinned, pinned: !isRailPinned }),
                { 'data-fm-wiz-rail-switch': '1' },
              ),
              h('span', null, '常驻侧栏'),
            ),
            h(
              'div',
              { className: 'fm-toaster-wiz-pin-item' },
              renderToggleSwitch(
                Boolean(draft.topbarPinned),
                () => updateDraft({ topbarPinned: !draft.topbarPinned }),
                { 'data-fm-wiz-topbar-switch': '1' },
              ),
              h('span', null, '固定桌面顶栏'),
            ),
          ),
        ),
        // Collapsible advanced details (extensions, batchMode, filename template, deliveryMode)
        h(
          'div',
          { className: 'fm-toaster-wiz-collapse' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-wiz-collapse-btn',
              onClick: () => setShowMoreDetails((v) => !v),
            },
            (showMoreDetails ? '▾ ' : '▸ ') + '更多细节设置（后缀过滤 / 批量方式 / 输出命名 / 交付形式）',
          ),
          showMoreDetails
            ? h(
                'div',
                { className: 'fm-toaster-wiz-collapse-body' },
                h(
                  'div',
                  { className: 'fm-toaster-ed-row' },
                  h(
                    'label',
                    { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                    h('span', { className: 'fm-balance-field-label' }, '交付形式'),
                    h(
                      'select',
                      {
                        className: 'fm-dialog-input',
                        value: draft.deliveryMode,
                        onChange: (event) => updateDraft({ deliveryMode: event.target.value }),
                      },
                      h('option', { value: 'file' }, '输出文件'),
                      h('option', { value: 'notification' }, '仅发送通知'),
                      h('option', { value: 'hybrid' }, '文件 + 通知'),
                    ),
                  ),
                  draft.inputMode === 'file'
                    ? h(
                        'label',
                        { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                        h('span', { className: 'fm-balance-field-label' }, '多文件处理方式'),
                        h(
                          'select',
                          {
                            className: 'fm-dialog-input',
                            value: draft.batchMode,
                            onChange: (event) => updateDraft({ batchMode: event.target.value }),
                          },
                          h('option', { value: 'per-file' }, '逐文件独立处理'),
                          h('option', { value: 'merged' }, '合并为一次总分析'),
                        ),
                      )
                    : null,
                ),
                draft.inputMode === 'file'
                  ? h(
                      'div',
                      { className: 'fm-toaster-ed-row' },
                      h(
                        'label',
                        { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                        h('span', { className: 'fm-balance-field-label' }, '允许后缀（留空不限）'),
                        h('input', {
                          className: 'fm-dialog-input',
                          value: draft.extensionsText,
                          placeholder: '.pdf, .md, .txt',
                          onChange: (event) => updateDraft({ extensionsText: event.target.value }),
                        }),
                      ),
                      draft.deliveryMode !== 'notification'
                        ? h(
                            'label',
                            { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
                            h('span', { className: 'fm-balance-field-label' }, '输出文件名模板'),
                            h('input', {
                              className: 'fm-dialog-input',
                              value: draft.outputFilenameTemplate,
                              placeholder: '{{stem}}.summary.md',
                              onChange: (event) => updateDraft({ outputFilenameTemplate: event.target.value }),
                            }),
                          )
                        : null,
                    )
                  : null,
              )
            : null,
        ),
      )
    }

    function renderStep2() {
      const accent = draft.color || '#f59e0b'
      const isNotifOnly = draft.deliveryMode === 'notification'
      const isFileOnly = draft.deliveryMode === 'file'
      const testOutputs = !isNotifOnly && Array.isArray(testRun && testRun.outputs) ? testRun.outputs : []
      const testNotif = !isFileOnly && testRun && testRun.notification ? testRun.notification : null
      const testStreamLines = formatTestStreamLines(liveTestStream, testRun, testBusy)
      const placementsText =
        [isRailPinned ? '常驻侧栏' : '', draft.topbarPinned ? '固定桌面顶栏' : ''].filter(Boolean).join(' · ') ||
        '保留在「全部卡片」，触发时自动临时上顶栏'

      return h(
        'div',
        { className: 'fm-toaster-wiz-stage', 'data-fm-toaster-wiz-step': '2' },
        h(
          'div',
          { className: 'fm-toaster-wiz-summary-card' },
          h(
            'div',
            { className: 'fm-toaster-wiz-sum-row' },
            h('span', { className: 'fm-toaster-wiz-sum-k' }, '产出目录'),
            h(
              'span',
              { className: 'fm-toaster-wiz-sum-v' },
              isNotifOnly ? '仅推送 Markdown 通知摘要' : `${effectiveDirPreview}（托盘即真实文件夹，直接落地）`,
            ),
          ),
          h(
            'div',
            { className: 'fm-toaster-wiz-sum-row' },
            h('span', { className: 'fm-toaster-wiz-sum-k' }, '展示位置'),
            h('span', { className: 'fm-toaster-wiz-sum-v' }, placementsText),
          ),
        ),
        // True-scale 120px/128px Live Test Run Card + 3-line stream
        h(
          'div',
          { className: 'fm-toaster-wiz-testbox', 'data-fm-toaster-testbox': '1' },
          h(
            'div',
            { className: 'fm-toaster-wiz-testbox-head' },
            h('strong', null, '🧪 真实尺寸卡片预览 & 实时试运行'),
            h('span', { className: 'fm-toaster-wiz-test-note' }, '改设置或关闭时自动彻底清理试运行文件'),
          ),
          h(
            'div',
            { className: 'fm-toaster-wiz-test-row' },
            h(
              'div',
              { className: 'fm-toaster-wiz-preview-col' },
              h(
                'div',
                { className: 'fm-toaster-wiz-mini-rail' },
                h(
                  'div',
                  {
                    className:
                      'fm-toaster-card fm-toaster-wiz-live-card' +
                      (testBusy ? ' is-busy' : '') +
                      (testDragOver ? ' is-drop-over' : ''),
                    'data-fm-wiz-test-card': '1',
                    style: {
                      background: squircleBackground(accent, { isGlass, isLight }),
                      color: toasterAccentInk(accent, isLight),
                    },
                    onDragEnter: (event) => {
                      if (draft.inputMode === 'event' || !drag || drag.isEmpty()) return
                      event.preventDefault()
                      event.stopPropagation()
                      setTestDragOver(true)
                    },
                    onDragOver: (event) => {
                      if (draft.inputMode === 'event' || !drag || drag.isEmpty()) return
                      event.preventDefault()
                      event.stopPropagation()
                      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                      if (!testDragOver) setTestDragOver(true)
                    },
                    onDragLeave: (event) => {
                      const related = event.relatedTarget
                      if (related && event.currentTarget && event.currentTarget.contains(related)) return
                      setTestDragOver(false)
                    },
                    onDrop: (event) => {
                      if (testBusy || localTestPendingRef.current) return
                      if (draft.inputMode === 'event' || !drag || drag.isEmpty()) return
                      event.preventDefault()
                      event.stopPropagation()
                      setTestDragOver(false)
                      const dropped = drag.getSelection().slice()
                      if (typeof drag.reset === 'function') drag.reset()
                      else drag.hideTip()
                      if (dropped.length > 0) runTestWithPaths(dropped)
                    },
                  },
                  renderToasterGlyph(h, draft.icon, { size: 17, className: 'fm-toaster-card-svg' }),
                  testLedState !== 'idle'
                    ? h('div', { className: 'fm-toaster-card-led-corner' }, renderLedDot(h, testLedState, 8))
                    : null,
                ),
              ),
              h('div', { className: 'fm-toaster-wiz-preview-name' }, draft.name || '未命名面包机'),
              draft.inputMode === 'event'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-mini-btn primary',
                      'data-fm-wiz-test-run-btn': '1',
                      disabled: testBusy,
                      onClick: () => runTestWithPaths([]),
                    },
                    testBusy ? '试运行中…' : '▶ 试运行',
                  )
                : h('div', { className: 'fm-toaster-wiz-scale-note' }, testBusy ? '试运行中…' : '1:1 真实侧栏尺寸'),
            ),
            h(
              'div',
              { className: 'fm-toaster-wiz-test-detail' },
              draft.inputMode === 'file'
                ? h(
                    'div',
                    { className: 'fm-toaster-wiz-test-path-row' },
                    h('input', {
                      className: 'fm-dialog-input',
                      value: manualTestPath,
                      placeholder: '可直接拖文件到左侧卡片，或输入路径…',
                      onChange: (event) => setManualTestPath(event.target.value),
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-mini-btn primary',
                        disabled: testBusy || !manualTestPath.trim(),
                        'data-fm-wiz-test-path-btn': '1',
                        onClick: () => runTestWithPaths([manualTestPath.trim()]),
                      },
                      testBusy ? '运行中…' : '试运行',
                    ),
                  )
                : null,
              testStreamLines.length > 0
                ? h(
                    'div',
                    { className: 'fm-toaster-stream-box' },
                    testStreamLines.map((line, i) =>
                      h(
                        'div',
                        {
                          key: i + '-' + line.text,
                          className: 'fm-toaster-stream-line' + (i === testStreamLines.length - 1 ? ' is-latest' : ''),
                        },
                        h('span', { className: 'fm-toaster-stream-ico' }, line.icon || '·'),
                        h('span', { className: 'fm-toaster-stream-txt' }, line.text),
                      ),
                    ),
                  )
                : null,
              testRun && testRun.error
                ? h('div', { className: 'fm-toaster-watch-error' }, '⚠️ ' + testRun.error)
                : null,
              testRun && testRun.silent
                ? h('div', { className: 'fm-toaster-wiz-hint' }, '本次试运行返回静默信号（[NO_UPDATE]）。')
                : null,
              testOutputs.length > 0
                ? h(
                    'div',
                    { className: 'fm-toaster-wiz-test-outputs', 'data-fm-wiz-test-outputs': '1' },
                    testOutputs.map((out) =>
                      h(
                        'div',
                        { key: out.id, className: 'fm-toaster-wiz-test-out-row' },
                        h('span', { className: 'fm-toaster-out-name', title: out.path }, '📄 ' + out.name),
                        h('span', { className: 'fm-toaster-out-meta' }, formatBytes(out.size || 0)),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'fm-toaster-mini-btn primary',
                            onClick: () => toasterClient.previewOutput(out, focusedWindow()),
                          },
                          '预览',
                        ),
                      ),
                    ),
                  )
                : null,
              testNotif
                ? h(
                    'div',
                    {
                      className: 'fm-toaster-notif-card' + (testNotif.level === 'error' ? ' is-error' : ''),
                      'data-fm-wiz-test-notif': '1',
                    },
                    h('strong', { className: 'fm-toaster-notif-title' }, testNotif.title || draft.name),
                    mdProvider && typeof mdProvider.renderMarkdown === 'function'
                      ? h(
                          'div',
                          { className: 'fm-toaster-notif-body fm-ai-md' },
                          mdProvider.renderMarkdown(testNotif.body || '', {
                            sessionId: 'toaster-test',
                            messageId: testNotif.id || 't',
                            blockIndex: 0,
                            cwd: modal.workspacePath || '',
                            onOpenFile: onOpenFileLink
                              ? (filePath, line) => onOpenFileLink(filePath, line, focusedWindow())
                              : undefined,
                          }),
                        )
                      : h('div', { className: 'fm-toaster-notif-body is-plain' }, testNotif.body || ''),
                  )
                : null,
              testRun
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-toaster-mini-btn',
                      style: { alignSelf: 'flex-start' },
                      onClick: () => toasterClient.cleanupTestRun(),
                    },
                    '清除试运行结果',
                  )
                : null,
            ),
          ),
        ),
      )
    }

    return h(
      'div',
      {
        className: 'fm-toaster-float-win fm-toaster-wiz-win',
        role: 'dialog',
        'aria-modal': 'false',
        'data-fm-toaster-wizard': '1',
        'data-fm-toaster-floating': '1',
        style: {
          left: bounds.left + 'px',
          top: bounds.top + 'px',
          width: bounds.width + 'px',
          height: bounds.height + 'px',
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            handleClose()
          }
        },
      },
      h(
        'div',
        {
          className: 'fm-toaster-float-head fm-toaster-wiz-head',
          'data-fm-float-drag-handle': '1',
          onPointerDown: startFloatDrag,
        },
        renderFloatCloseDot(h, handleClose),
        h(
          'div',
          { className: 'fm-toaster-wiz-title-col' },
          h(
            'div',
            { className: 'fm-toaster-wiz-head-row' },
            h('strong', null, '新建面包机'),
            h(
              'div',
              { className: 'fm-toaster-wiz-steps' },
              WIZARD_STEPS.map((s) =>
                h(
                  'button',
                  {
                    key: s.num,
                    type: 'button',
                    className:
                      'fm-toaster-wiz-step-pill' +
                      (activeStep === s.num ? ' is-current' : activeStep > s.num ? ' is-done' : ''),
                    onClick: () => goToStep(s.num),
                  },
                  h('span', { className: 'fm-toaster-wiz-step-num' }, activeStep > s.num ? '✓' : String(s.num)),
                  h('span', null, s.title),
                ),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'fm-toaster-wiz-head-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-mini-btn',
              'data-fm-wiz-mode-toggle': '1',
              title: '切换文件加工型 / 无文件定时型',
              onClick: toggleInputMode,
            },
            draft.inputMode === 'file' ? '⚡ 切至无文件定时型' : '📁 切回文件加工型',
          ),
        ),
      ),
      h('div', { className: 'fm-toaster-wiz-body' }, activeStep === 1 ? renderStep1() : renderStep2()),
      h(
        'div',
        { className: 'fm-toaster-wiz-foot' },
        activeStep === 2
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                'data-fm-wiz-prev': '1',
                onClick: () => goToStep(1),
              },
              '← 上一步',
            )
          : h('span', { className: 'fm-toaster-wiz-hint' }, '非模态窗口 · 可拖动标题栏'),
        h('span', { className: 'fm-spacer' }),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-dialog-btn',
            onClick: handleClose,
          },
          '取消',
        ),
        activeStep === 1
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn primary',
                'data-fm-wiz-next': '1',
                onClick: () => goToStep(2),
              },
              '下一步：试运行 →',
            )
          : h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn primary',
                disabled: saving,
                'data-fm-wiz-finish': '1',
                onClick: finishCreate,
              },
              saving ? '创建中…' : '✓ 完成创建',
            ),
      ),
      h('div', {
        className: 'fm-toaster-float-resize',
        title: '拖动调整窗口大小',
        onPointerDown: startFloatResize,
      }),
    )
  }

  return { ToasterWizardModal }
}
