// Shared AI composer bar: attachment chips, file reference chips, native QueueDock,
// `+` command/file launcher, `/` skills/commands palette, `@` path mention palette,
// auto-growing textarea, send/stop primary actions, drag-drop/paste, and optional
// hover-floating entry capsule. Used by both WindowFrame and SidechatFloatCard.
import { baseName, samePath } from '../core/paths.js'
import { usePresence } from '../ui/presence.js'
import { attachmentView } from './attachments.js'
import { createDshPrimitives } from './dsh-primitives.js'
import { computeComposerHeight, createQueueDock, resolveComposerButtonState } from './queue-dock.js'
import { classifyAiDropItems, isExternalFileDrag, resolveLocalFilePath } from '../files/external-drop.js'

/** Native DSH command-menu localization & icon mapping (from ui-commands presentation.ts). */
const NATIVE_ADD_COMMANDS = Object.freeze(['goal', 'plan', 'feedback'])
const NATIVE_MAIN_COMMANDS = Object.freeze(['compact', 'permission', 'model', 'export'])
const NATIVE_COMMAND_FACES = Object.freeze({
  goal: Object.freeze({ label: '目标', description: '设置或查看长期任务目标', icon: 'goal-outline' }),
  plan: Object.freeze({ label: '计划', description: '进入或退出计划模式', icon: 'plan-outline' }),
  feedback: Object.freeze({ label: '反馈', description: '发送关于当前会话的反馈', icon: 'paper-plane-outline' }),
  compact: Object.freeze({ label: '压缩', description: '压缩以上对话内容', icon: 'compact-outline' }),
  permission: Object.freeze({ label: '权限', description: '切换权限预设（沙箱模式与审批策略）', icon: 'sparkle' }),
  model: Object.freeze({ label: '模型', description: '切换当前会话模型', icon: 'sparkle' }),
  export: Object.freeze({ label: '下载日志', description: '将当前会话内容导出为 ZIP', icon: 'download-outline' }),
})

export function buildCommandLauncherSections(catalog, options) {
  const opts = options || {}
  const commands = Array.isArray(catalog && catalog.commands) ? catalog.commands : []
  const skills = Array.isArray(catalog && catalog.skills) ? catalog.skills : []
  const byName = new Map()
  for (const cmd of commands) {
    if (cmd && cmd.name) byName.set(cmd.name, cmd)
  }
  const toCommandRow = (cmd) => {
    const face = NATIVE_COMMAND_FACES[cmd.name] || null
    const hint = cmd.input && cmd.input.hint ? cmd.input.hint : ''
    return {
      id: 'command:' + cmd.name,
      kind: 'command',
      name: cmd.name,
      label: face ? face.label : '/' + cmd.name,
      alias: face ? cmd.name : '',
      description: (face && face.description) || cmd.description || '',
      hint,
      executable: !hint,
      icon: (face && face.icon) || 'sparkle',
    }
  }
  const addItems = []
  if (opts.attachmentAvailable) {
    addItems.push({
      id: 'action:file',
      kind: 'file',
      name: 'file',
      label: '文件',
      alias: 'file',
      description: '添加文件或图片',
      icon: 'paperclip-outline',
    })
  }
  const listed = new Set()
  for (const name of NATIVE_ADD_COMMANDS) {
    const cmd = byName.get(name)
    if (!cmd) continue
    listed.add(name)
    addItems.push(toCommandRow(cmd))
  }
  const commandItems = []
  for (const name of NATIVE_MAIN_COMMANDS) {
    const cmd = byName.get(name)
    if (!cmd) continue
    listed.add(name)
    commandItems.push(toCommandRow(cmd))
  }
  for (const cmd of commands) {
    if (!cmd || !cmd.name || listed.has(cmd.name)) continue
    listed.add(cmd.name)
    commandItems.push(toCommandRow(cmd))
  }
  const skillItems = skills
    .filter((skill) => skill && skill.name)
    .map((skill) => ({
      id: 'skill:' + skill.name,
      kind: 'skill',
      name: skill.name,
      label: '/' + skill.name,
      alias: '',
      description: skill.description || '',
      hint: '',
      executable: false,
      modelInvocable: skill.modelInvocable !== false,
      icon: 'sparkle',
    }))
  const sections = []
  if (addItems.length > 0) sections.push({ id: 'add', title: '添加', items: addItems })
  if (commandItems.length > 0) sections.push({ id: 'commands', title: '指令', items: commandItems })
  if (skillItems.length > 0) sections.push({ id: 'skills', title: '技能', items: skillItems })
  return sections
}

export function createComposerBar(deps) {
  const h = deps.h
  const React = deps.React
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const inputNodes = deps.inputNodes instanceof Map ? deps.inputNodes : new Map()
  const drag = deps.drag || null
  const icons = deps.icons || null
  const references = deps.references || null
  const viewState = deps.viewState || null
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const setWindowInput = typeof deps.setWindowInput === 'function' ? deps.setWindowInput : () => {}
  const submitWindowInput = typeof deps.submitWindowInput === 'function' ? deps.submitWindowInput : () => {}
  const onStashHeld = typeof deps.onStashHeld === 'function' ? deps.onStashHeld : null
  const stopWindow = typeof deps.stopWindow === 'function' ? deps.stopWindow : null
  const addAttachments = typeof deps.addAttachments === 'function' ? deps.addAttachments : null
  const removeAttachment = typeof deps.removeAttachment === 'function' ? deps.removeAttachment : null
  const withdrawQueued = typeof deps.withdrawQueued === 'function' ? deps.withdrawQueued : null
  const sendQueuedNow = typeof deps.sendQueuedNow === 'function' ? deps.sendQueuedNow : null
  const editQueued = typeof deps.editQueued === 'function' ? deps.editQueued : null
  const mentionView = typeof deps.mentionView === 'function' ? deps.mentionView : () => null
  const mentionCaret = typeof deps.mentionCaret === 'function' ? deps.mentionCaret : () => null
  const mentionKeyDown = typeof deps.mentionKeyDown === 'function' ? deps.mentionKeyDown : () => ({ handled: false })
  const mentionAccept = typeof deps.mentionAccept === 'function' ? deps.mentionAccept : () => null
  const mentionDrill = typeof deps.mentionDrill === 'function' ? deps.mentionDrill : () => null
  const mentionClose = typeof deps.mentionClose === 'function' ? deps.mentionClose : () => undefined
  const slashView = typeof deps.slashView === 'function' ? deps.slashView : () => null
  const slashCaret = typeof deps.slashCaret === 'function' ? deps.slashCaret : () => null
  const slashKeyDown = typeof deps.slashKeyDown === 'function' ? deps.slashKeyDown : () => ({ handled: false })
  const slashAccept = typeof deps.slashAccept === 'function' ? deps.slashAccept : () => null
  const slashClose = typeof deps.slashClose === 'function' ? deps.slashClose : () => undefined
  const slashCatalog = typeof deps.slashCatalog === 'function' ? deps.slashCatalog : () => null
  const slashTriggerItem = typeof deps.slashTriggerItem === 'function' ? deps.slashTriggerItem : () => null

  const primitives = deps.primitives || createDshPrimitives({ h, React, uiPrimitives: deps.uiPrimitives })
  const queueDock = deps.queueDock || createQueueDock({ h, React, primitives, uiPrimitives: deps.uiPrimitives })
  const useLayoutEffectSafe =
    React && typeof React.useLayoutEffect === 'function'
      ? React.useLayoutEffect
      : React && typeof React.useEffect === 'function'
        ? React.useEffect
        : null

  /**
   * Hook owning composer interactive state (`+` menu, auto-height, drop/paste,
   * `/` & `@` popups) and returning the flat `[attachments, chips, queueDock, cmd]`
   * element list so `.fm-cmd` can remain a direct child of `.fm-win` or a float.
   */
  function useComposerBar(options) {
    const opts = options || {}
    const enabled = opts.enabled !== false
    const targetId = String(opts.targetId || '')
    const targetUnitId = String(opts.targetUnitId || targetId)
    const targetPath = String(opts.targetPath || '')
    const inputText = String(opts.inputText === undefined || opts.inputText === null ? '' : opts.inputText)
    const composerState = opts.composerState && typeof opts.composerState === 'object' ? opts.composerState : {}
    const activeAi = opts.activeAi && typeof opts.activeAi === 'object' ? opts.activeAi : {}
    const activeSessionId = String(opts.activeSessionId || activeAi.sessionId || '')
    const isArchivedSession = Boolean(opts.isArchivedSession)
    const compactComposer = Boolean(opts.compactComposer)
    const widthKey = opts.widthKey || 0
    const floatingEntry = opts.floatingEntry || null
    const hasSessionTabs = Boolean(opts.hasSessionTabs)
    const stashHeldHandler = typeof opts.onStashHeld === 'function' ? opts.onStashHeld : onStashHeld
    const emptySessionPlaceholder = opts.emptySessionPlaceholder || ''

    const attachmentInputRef = React.useRef(null)
    const composerInputRef = React.useRef(null)
    const cmdRef = React.useRef(null)
    const addMenuRef = React.useRef(null)
    const addBtnRef = React.useRef(null)
    const slashMenuListRef = React.useRef(null)
    const mentionMenuListRef = React.useRef(null)
    const [addMenuOpen, setAddMenuOpen] = React.useState(false)
    const [cmdFocused, setCmdFocused] = React.useState(false)

    // Blur the composer when pointerdown lands outside `.fm-cmd` (and outside
    // its sibling chip/attachment/queue rows). Desktop canvas & file-list
    // marquee call `preventDefault()` on pointerdown, which would otherwise
    // keep `.fm-cmd:focus-within` stuck open and prevent the floating Sidechat
    // entry capsule from hiding when clicking outside the AI panel.
    React.useEffect(() => {
      if (!enabled || !cmdFocused || typeof document === 'undefined') return undefined
      const onOutsidePointerDown = (event) => {
        const cmdEl = cmdRef.current
        if (!cmdEl) return
        const target = event && event.target
        if (target && typeof cmdEl.contains === 'function' && cmdEl.contains(target)) return
        const parent = cmdEl.parentNode
        if (
          target &&
          typeof target.closest === 'function' &&
          parent &&
          typeof parent.contains === 'function' &&
          parent.contains(target) &&
          target.closest('.fm-chips, .fm-attachments, .fm-queue-dock')
        ) {
          return
        }
        const active = document.activeElement
        if (
          active &&
          typeof cmdEl.contains === 'function' &&
          cmdEl.contains(active) &&
          typeof active.blur === 'function'
        ) {
          active.blur()
        }
        setCmdFocused(false)
      }
      document.addEventListener('pointerdown', onOutsidePointerDown, true)
      return () => document.removeEventListener('pointerdown', onOutsidePointerDown, true)
    }, [enabled, cmdFocused])

    // Dismiss the `+` command launcher menu on outside pointerdown (native MenuView rule).
    React.useEffect(() => {
      if (!addMenuOpen || typeof document === 'undefined') return undefined
      const onPointerDown = (event) => {
        const target = event && event.target
        if (addMenuRef.current && addMenuRef.current.contains(target)) return
        if (addBtnRef.current && addBtnRef.current.contains(target)) return
        setAddMenuOpen(false)
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      return () => document.removeEventListener('pointerdown', onPointerDown, true)
    }, [addMenuOpen])

    // Auto-grow the multiline composer textarea between 1 line (28px) and 14 lines (336px),
    // matching native DSH InputBar behavior.
    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        const node = composerInputRef.current
        if (!node) return undefined
        const fit = () => {
          node.style.height = 'auto'
          const sized = computeComposerHeight(node.scrollHeight, 28)
          node.style.height = sized.height + 'px'
          node.style.overflowY = sized.overflowY
        }
        fit()
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(fit)
        observer.observe(node)
        return () => observer.disconnect()
      }, [inputText, targetId, widthKey])

      // Keep the hover-floating capsule dock strictly above any QueueDock /
      // reference chips / attachments / SessionTabs siblings preceding `.fm-cmd`
      // so pinned capsules never occlude session tabs (Spec C2).
      useLayoutEffectSafe(() => {
        const node = cmdRef.current
        if (!node || !node.style || typeof node.style.setProperty !== 'function') return undefined
        if (!enabled || !floatingEntry) {
          node.style.setProperty('--fm-above-cmd-h', '0px')
          return undefined
        }
        const measureAbove = () => {
          const watched = []
          let prev = node.previousElementSibling
          while (
            prev &&
            prev.classList &&
            (prev.classList.contains('fm-queue-dock') ||
              prev.classList.contains('fm-chips') ||
              prev.classList.contains('fm-attachments') ||
              prev.classList.contains('fm-tabs-wrap'))
          ) {
            watched.push(prev)
            prev = prev.previousElementSibling
          }
          let above = 0
          if (watched.length > 0) {
            const cmdRect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
            if (cmdRect && Number.isFinite(cmdRect.top)) {
              let topY = cmdRect.top
              for (const el of watched) {
                const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
                if (r && r.height > 0 && r.top < topY) topY = r.top
              }
              above = Math.max(0, Math.round(cmdRect.top - topY))
            }
            if (above === 0) {
              above = watched.reduce((sum, el) => sum + Math.max(0, Number(el.offsetHeight) || 0), 0)
            }
          }
          node.style.setProperty('--fm-above-cmd-h', above + 'px')
          return watched
        }
        const watched = measureAbove()
        if (watched.length === 0 || typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(measureAbove)
        for (const el of watched) observer.observe(el)
        return () => observer.disconnect()
      }, [
        enabled,
        Boolean(floatingEntry),
        hasSessionTabs,
        Array.isArray(composerState.attachments) ? composerState.attachments.length : 0,
        Array.isArray(composerState.references) ? composerState.references.length : 0,
        Array.isArray(activeAi.queue) ? activeAi.queue.length : 0,
        Array.isArray(activeAi.pending) ? activeAi.pending.length : 0,
        widthKey,
      ])
    }

    const slashMenu = enabled && targetId ? slashView(targetId) : null
    const mentionMenu = enabled && targetId ? mentionView(targetId) : null
    const composerMenu = slashMenu || mentionMenu
    const activeCmdPopup = enabled
      ? slashMenu
        ? { kind: 'slash', menu: slashMenu }
        : mentionMenu
          ? { kind: 'mention', menu: mentionMenu }
          : addMenuOpen
            ? { kind: 'add' }
            : null
      : null
    const cmdPopupPres = usePresence(React, Boolean(activeCmdPopup), 130, activeCmdPopup)

    React.useEffect(() => {
      const host = slashMenu ? slashMenuListRef.current : mentionMenu ? mentionMenuListRef.current : null
      if (!host || typeof host.querySelector !== 'function') return
      const active = host.querySelector('.fm-mention-item.fm-active')
      if (active && typeof active.scrollIntoView === 'function') {
        try {
          active.scrollIntoView({ block: 'nearest' })
        } catch {
          /* ignore in headless stubs */
        }
      }
    }, [composerMenu && composerMenu.key, composerMenu && composerMenu.index])

    const stateSnap = getState() || {}
    const attachmentAvailable = Boolean(
      stateSnap.info && stateSnap.info.attachments && stateSnap.info.attachments.available === true,
    )
    const attachmentItems = enabled ? attachmentView(composerState.attachments) : []
    const refsList = Array.isArray(composerState.references) ? composerState.references : []

    function focusComposer() {
      try {
        if (viewState && typeof viewState.focusInput === 'function') {
          viewState.focusInput(targetId)
          return
        }
        const node = inputNodes.get(targetId) || composerInputRef.current
        if (node && typeof node.focus === 'function') node.focus()
      } catch {
        /* ignore if closed */
      }
    }

    function openAttachmentPicker() {
      const node = attachmentInputRef.current
      if (node && typeof node.click === 'function') node.click()
    }

    function onAttachmentFiles(event) {
      const input = event && event.currentTarget
      const files = input && input.files ? Array.from(input.files) : []
      if (input) input.value = ''
      if (!addAttachments || files.length === 0) return
      Promise.resolve(addAttachments(targetId, files))
        .then((result) => {
          if (!result) return
          if (result.blocked) {
            setTip(result.error || '宿主没有可用的图片上传通道')
            return
          }
          if (result.rejected && result.rejected.length > 0) {
            setTip(result.error || (result.rejected[0] && result.rejected[0].error) || '部分图片未添加')
          } else if (result.error) {
            setTip(result.error)
          }
          if (result.added && result.added.length > 0) focusComposer()
        })
        .catch((error) => setTip(String((error && error.message) || error || '添加图片失败')))
    }

    function restoreMentionCaret(result) {
      if (!result || typeof result.caret !== 'number') return
      const caret = result.caret
      const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0)
      schedule(() => {
        const node = inputNodes.get(targetId) || composerInputRef.current
        if (!node) return
        try {
          node.focus()
          node.setSelectionRange(caret, caret)
        } catch {
          /* The target closed between insertion and the next frame. */
        }
      })
    }

    function pickMention(index) {
      restoreMentionCaret(mentionAccept(targetId, index))
    }

    function drillMention(index) {
      restoreMentionCaret(mentionDrill(targetId, index))
    }

    function pickSlash(index) {
      restoreMentionCaret(slashAccept(targetId, index))
    }

    async function handleExternalDropOrPaste(filesInput, archivedHere, isPaste) {
      if (archivedHere) {
        setTip('已归档会话无法发消息')
        return
      }
      const rawFiles = Array.from(filesInput || []).filter(Boolean)
      if (rawFiles.length === 0) return
      const descriptors = rawFiles.map((file) => ({
        file,
        name: file.name || 'image.png',
        type: file.type || '',
        size: Number(file.size) || 0,
        localPath: resolveLocalFilePath(file),
        isClipboardImage: Boolean(
          isPaste &&
          String(file.type || '')
            .toLowerCase()
            .startsWith('image/'),
        ),
      }))
      const currentState = getState()
      const hostImageLimit =
        currentState &&
        currentState.info &&
        currentState.info.attachments &&
        currentState.info.attachments.limits &&
        Number(currentState.info.attachments.limits.maxImageBytes) > 0
          ? Number(currentState.info.attachments.limits.maxImageBytes)
          : undefined
      const plan = classifyAiDropItems(descriptors, hostImageLimit ? { maxImageBytes: hostImageLimit } : undefined)
      const uploadFiles = plan.imageAttachments.concat(plan.fileAttachments).map((d) => d.file)
      if (plan.pathRefs.length > 0 && references && typeof references.add === 'function') {
        references.add(
          targetId,
          plan.pathRefs.map((r) => r.path),
        )
      }
      let attachmentResult = null
      let attachmentFailed = false
      if (uploadFiles.length > 0 && addAttachments) {
        try {
          attachmentResult = await addAttachments(targetId, uploadFiles)
          if (attachmentResult && attachmentResult.error) {
            attachmentFailed = true
            setTip(attachmentResult.error)
          }
        } catch (err) {
          attachmentFailed = true
          setTip(String((err && err.message) || err || '添加附件失败'))
        }
      } else if (uploadFiles.length > 0 && !addAttachments) {
        attachmentFailed = true
        setTip('宿主暂不支持直接上传附件')
      }
      const addedCount =
        attachmentResult && Array.isArray(attachmentResult.added)
          ? attachmentResult.added.length
          : !attachmentFailed && uploadFiles.length > 0
            ? uploadFiles.length
            : 0
      if (plan.rejected.length > 0) {
        setTip(plan.rejected[0].name + '：' + plan.rejected[0].reason)
      } else if (!attachmentFailed) {
        if (plan.pathRefs.length > 0 && addedCount === 0) {
          setTip('已引用 ' + plan.pathRefs.length + ' 个文件')
        } else if (addedCount > 0 && plan.pathRefs.length === 0) {
          setTip('已添加 ' + addedCount + ' 个附件')
        } else if (addedCount > 0 && plan.pathRefs.length > 0) {
          setTip(`已添加 ${addedCount} 个附件并引用 ${plan.pathRefs.length} 个文件`)
        }
      }
      focusComposer()
    }

    if (!enabled) {
      return {
        nodes: [],
        handleExternalDropOrPaste,
        activeCmdPopup: null,
      }
    }

    const keepFocus = (event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault()
    }
    const notifyArchivedBlocked = () => {
      setTip('已归档会话无法发消息')
    }

    function renderSlashMenu(menu, closing) {
      const children = []
      let lastKind = ''
      const items = Array.isArray(menu && menu.items) ? menu.items : []
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        const secKind = item.kind === 'command' ? 'command' : 'skill'
        if (secKind !== lastKind) {
          lastKind = secKind
          children.push(
            h(
              'div',
              {
                key: 'sec-' + secKind + '-' + index,
                className: 'fm-mention-section',
                role: 'presentation',
              },
              secKind === 'command' ? '命令' : '技能',
            ),
          )
        }
        children.push(
          h(
            'button',
            {
              key: item.id,
              type: 'button',
              role: 'option',
              'aria-selected': index === menu.index ? 'true' : 'false',
              className: 'fm-mention-item fm-slash-item' + (index === menu.index ? ' fm-active' : ''),
              title: '/' + item.name + (item.description ? ' — ' + item.description : ''),
              onMouseDown: keepFocus,
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                pickSlash(index)
              },
            },
            h('span', { className: 'fm-mention-glyph', 'aria-hidden': true }, item.kind === 'command' ? '⌘' : '✦'),
            h('span', { className: 'fm-mention-name' }, '/' + item.name),
            item.description ? h('span', { className: 'fm-mention-path' }, item.description) : null,
            item.kind === 'command' && item.hint ? h('span', { className: 'fm-slash-hint' }, item.hint) : null,
            item.kind === 'skill'
              ? h('span', { className: 'fm-slash-badge' }, item.modelInvocable === false ? '仅用户' : '技能')
              : null,
          ),
        )
      }
      return h(
        'div',
        {
          ref: closing ? undefined : slashMenuListRef,
          className: 'fm-mention-menu fm-slash-menu' + (closing ? ' is-closing' : ''),
          role: 'listbox',
          'aria-label': '技能与命令',
          onMouseDown: keepFocus,
        },
        children,
      )
    }

    function renderMentionMenu(menu, closing) {
      const basePrefix = String((menu && menu.dirPath) || targetPath || '').replace(/[\\/]+$/, '')
      const baseLower = basePrefix.toLowerCase()
      const displayPath = (rawPath) => {
        const s = String(rawPath || '')
        if (basePrefix && s.toLowerCase().startsWith(baseLower)) {
          const rest = s.slice(basePrefix.length).replace(/^[\\/]+/, '')
          if (rest && rest.toLowerCase() !== String(baseName(s) || '').toLowerCase()) return rest
          return ''
        }
        return s
      }
      const items = Array.isArray(menu && menu.items) ? menu.items : []
      const dirLabel = String((menu && menu.dirLabel) || '')
      const hasDir = items.some((it) => it && it.dir === true)
      const showHeader = items.length > 0 || Boolean(dirLabel) || Boolean(menu && (menu.loading || menu.emptyDir))
      return h(
        'div',
        {
          ref: closing ? undefined : mentionMenuListRef,
          className: 'fm-mention-menu' + (closing ? ' is-closing' : ''),
          role: 'listbox',
          'aria-label': '路径候选',
          onMouseDown: keepFocus,
        },
        showHeader
          ? h(
              'div',
              { className: 'fm-mention-section fm-mention-section-row', role: 'presentation' },
              h(
                'span',
                { className: 'fm-mention-section-title' },
                dirLabel ? '文件与目录 · ' + dirLabel : '文件与目录',
              ),
              hasDir ? h('span', { className: 'fm-mention-section-hint' }, 'Tab 进入目录') : null,
            )
          : null,
        items.length === 0 && menu && menu.loading
          ? h('div', { className: 'fm-mention-empty', role: 'status' }, '正在读取目录…')
          : items.length === 0 && menu && menu.emptyDir
            ? h('div', { className: 'fm-mention-empty', role: 'status' }, '空目录')
            : null,
        items.map((item, index) => {
          const relHint = displayPath(item.path)
          return h(
            'button',
            {
              key: item.path,
              type: 'button',
              role: 'option',
              'aria-selected': index === menu.index ? 'true' : 'false',
              className: 'fm-mention-item' + (index === menu.index ? ' fm-active' : ''),
              title: item.dir ? item.path + '（Tab 进入目录，Enter 插入）' : item.path,
              onMouseDown: keepFocus,
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                pickMention(index)
              },
            },
            h('span', { className: 'fm-mention-glyph', 'aria-hidden': true }, item.dir ? '📁' : '📄'),
            h('span', { className: 'fm-mention-name' }, item.dir ? item.name + '/' : item.name),
            relHint ? h('span', { className: 'fm-mention-path' }, relHint) : null,
            item.dir
              ? h(
                  'span',
                  {
                    role: 'button',
                    className: 'fm-mention-drill',
                    title: '进入目录 (Tab)',
                    'aria-label': '进入目录 ' + item.name,
                    onMouseDown: (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                    },
                    onClick: (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      drillMention(index)
                    },
                  },
                  '›',
                )
              : null,
          )
        }),
      )
    }

    const activePending = (Array.isArray(activeAi.pending) ? activeAi.pending : []).filter(
      (entry) => entry && entry.requestId && (!entry.sessionId || entry.sessionId === activeSessionId),
    )
    const queueMatchesSession = Boolean(
      activeAi.queueSessionId && activeSessionId && activeAi.queueSessionId === activeSessionId,
    )
    const hostQueue =
      queueMatchesSession && Array.isArray(activeAi.queue)
        ? activeAi.queue.filter((item) => item && (!item.placement || item.placement === 'queued'))
        : []
    const admittedIds = new Set(
      (queueMatchesSession && Array.isArray(activeAi.queue) ? activeAi.queue : [])
        .map((item) => (item && typeof item.rpcId === 'string' ? item.rpcId : ''))
        .filter(Boolean),
    )
    const pendingQueue = activePending.filter(
      (entry) => entry.placement === 'queued' && !admittedIds.has(entry.requestId),
    )
    const autoFolderRef = String(composerState.autoFolderRef || '')
    const manualRefCount = refsList.filter(
      (item) => item && !(autoFolderRef && samePath(item.path, autoFolderRef)),
    ).length
    const isEmpty = inputText.trim() === '' && attachmentItems.length === 0 && manualRefCount === 0
    const running = Boolean(activeAi.busy)
    const sending = Boolean(activeAi.sending)
    const canStop = Boolean(activeSessionId && stopWindow && !isArchivedSession)
    const buttonState = resolveComposerButtonState({
      running,
      sending,
      empty: isEmpty,
      disabled: isArchivedSession,
      canStop,
    })

    const onPrimaryClick = () => {
      if (isArchivedSession) {
        notifyArchivedBlocked()
        return
      }
      if (buttonState.primaryStops) {
        if (stopWindow) stopWindow(targetUnitId)
        return
      }
      if (!buttonState.primaryDisabled) {
        submitWindowInput(targetId)
      }
    }

    const steerAllQueued = () => {
      if (isArchivedSession || !running || !sendQueuedNow || hostQueue.length === 0) return
      ;(async () => {
        for (const item of hostQueue) {
          if (!item || !item.id) continue
          const res = await sendQueuedNow(targetUnitId, item.id)
          if (!res || !res.ok) break
        }
      })().catch(() => {})
    }

    const placeholderText = isArchivedSession
      ? '已归档会话无法发消息'
      : running && hostQueue.length > 0 && isEmpty
        ? compactComposer
          ? 'Ctrl+Enter 插话发送'
          : 'Ctrl+Enter 插话发送全部排队消息'
        : activeSessionId
          ? compactComposer
            ? '发消息、/ 指令、@ 文件'
            : '发消息或创建任务, / 调用指令, @ 引用文件'
          : emptySessionPlaceholder ||
            (compactComposer ? '问 AI 关于这个文件夹…' : '问 AI 关于这个文件夹…（Enter 发送，Shift+Enter 换行）')

    const catalogInfo = !isArchivedSession && addMenuOpen ? slashCatalog(targetId, { warm: true }) : null
    const launcherSections =
      !isArchivedSession && addMenuOpen ? buildCommandLauncherSections(catalogInfo, { attachmentAvailable }) : []

    const onToggleAddMenu = () => {
      if (isArchivedSession) {
        notifyArchivedBlocked()
        return
      }
      setAddMenuOpen((prev) => {
        const next = !prev
        if (next) {
          mentionClose(targetId)
          slashClose(targetId)
          slashCatalog(targetId, { warm: true })
        }
        return next
      })
    }

    const onPickLauncherItem = (item) => {
      setAddMenuOpen(false)
      if (!item) return
      if (item.kind === 'file') {
        openAttachmentPicker()
        return
      }
      const result = slashTriggerItem(targetId, item)
      restoreMentionCaret(result)
    }

    const renderAddMenu = (closing) =>
      h(
        'div',
        {
          ref: addMenuRef,
          className: 'fm-cmd-add-menu' + (closing ? ' is-closing' : ''),
          role: 'listbox',
          'aria-label': '添加文件或调用指令',
          onMouseDown: keepFocus,
        },
        launcherSections.map((section) =>
          h(
            'div',
            { key: section.id, className: 'fm-cmd-add-group' },
            h('div', { className: 'fm-cmd-add-section', role: 'presentation' }, section.title),
            section.items.map((item) =>
              h(
                'button',
                {
                  key: item.id,
                  type: 'button',
                  role: 'option',
                  className: 'fm-cmd-add-item',
                  'data-cmd-add-item': item.id,
                  title: item.description ? item.label + ' — ' + item.description : item.label,
                  onMouseDown: keepFocus,
                  onClick: (event) => {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    onPickLauncherItem(item)
                  },
                },
                h(
                  'span',
                  { className: 'fm-cmd-add-icon', 'aria-hidden': 'true' },
                  primitives.renderIcon(item.icon || 'sparkle', 14),
                ),
                h('span', { className: 'fm-cmd-add-label' }, item.label),
                item.alias ? h('span', { className: 'fm-cmd-add-alias' }, item.alias) : null,
                item.description ? h('span', { className: 'fm-cmd-add-desc' }, item.description) : null,
                item.kind === 'skill'
                  ? h('span', { className: 'fm-slash-badge' }, item.modelInvocable === false ? '仅用户' : '技能')
                  : null,
              ),
            ),
          ),
        ),
        catalogInfo && catalogInfo.loading
          ? h('div', { className: 'fm-cmd-add-note', role: 'status' }, '正在加载指令与技能…')
          : !activeSessionId
            ? h('div', { className: 'fm-cmd-add-note' }, '发送首条消息后可调用会话指令与技能')
            : launcherSections.length === 0
              ? h('div', { className: 'fm-cmd-add-note' }, '当前暂无可用文件上传或指令')
              : null,
      )

    const attachmentsNode =
      attachmentItems.length === 0
        ? null
        : h(
            'div',
            {
              key: 'attachments',
              className: 'fm-attachments',
              onWheel: (event) => {
                if (!event.currentTarget || event.deltaY === 0) return
                event.currentTarget.scrollLeft += event.deltaY
                event.preventDefault()
              },
            },
            attachmentItems.map((item) =>
              h(
                'span',
                {
                  key: item.id,
                  className: 'fm-attachment',
                  'data-attachment-id': item.id,
                  'data-kind': item.kind,
                  'data-status': item.status,
                  title: item.error || item.name + ' · ' + item.sizeLabel,
                },
                h('span', { className: 'fm-attachment-glyph', 'aria-hidden': true }, item.kind === 'file' ? '📎' : '🖼'),
                h('span', { className: 'fm-attachment-name' }, item.name),
                h('span', { className: 'fm-attachment-size' }, item.sizeLabel),
                h('span', { className: 'fm-attachment-status' }, item.statusLabel),
                item.error ? h('span', { className: 'fm-attachment-error' }, item.error) : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-attachment-close',
                    title: '移除附件',
                    onClick: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                      if (removeAttachment) removeAttachment(targetId, item.id)
                    },
                  },
                  '✕',
                ),
              ),
            ),
          )

    const chipsNode =
      refsList.length === 0
        ? null
        : h(
            'div',
            {
              key: 'chips',
              className: 'fm-chips',
              onWheel: (event) => {
                if (!event.currentTarget || event.deltaY === 0) return
                event.currentTarget.scrollLeft += event.deltaY
                event.preventDefault()
              },
            },
            refsList.map((item) =>
              h(
                'span',
                { key: item.path, className: 'fm-chip', title: item.path },
                h(
                  'span',
                  {
                    className: 'fm-chip-glyph',
                    ref: (node) => {
                      if (icons && typeof icons.paintChipIcon === 'function') icons.paintChipIcon(node, item)
                    },
                  },
                  '📄',
                ),
                h('span', { className: 'fm-chip-name' }, item.name),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fm-chip-close',
                    onClick: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                      if (references && typeof references.remove === 'function') references.remove(targetId, item.path)
                    },
                  },
                  '✕',
                ),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-chip-clear',
                title: '清除全部引用',
                onClick: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  if (references && typeof references.clear === 'function') references.clear(targetId)
                },
              },
              '清除',
            ),
          )

    const queueDockNode = h(queueDock.QueueDock, {
      key: 'queue-dock',
      queue: hostQueue,
      pendingQueue,
      running,
      onEdit: editQueued ? (itemId, text) => editQueued(targetUnitId, itemId, text) : null,
      onRemove: withdrawQueued ? (itemId) => withdrawQueued(targetUnitId, itemId) : null,
      onSteer: sendQueuedNow ? (itemId) => sendQueuedNow(targetUnitId, itemId) : null,
    })

    const cmdNode = h(
      'div',
      {
        key: 'cmd',
        ref: cmdRef,
        className: 'fm-cmd' + (isArchivedSession ? ' is-archived' : ''),
        'data-archived': isArchivedSession ? '1' : undefined,
        'data-has-queue': hostQueue.length + pendingQueue.length > 0 ? 'true' : undefined,
        onFocus: () => setCmdFocused(true),
        onBlur: (event) => {
          const next = event && event.relatedTarget
          if (
            !next ||
            !cmdRef.current ||
            typeof cmdRef.current.contains !== 'function' ||
            !cmdRef.current.contains(next)
          ) {
            setCmdFocused(false)
          }
        },
        onClick: isArchivedSession
          ? (event) => {
              event.stopPropagation()
              notifyArchivedBlocked()
            }
          : undefined,
        onDragOver: (event) => {
          if (isArchivedSession) return
          const hasInternal = Boolean(drag && typeof drag.isEmpty === 'function' && !drag.isEmpty())
          const isExt = isExternalFileDrag(event, hasInternal)
          if (!hasInternal && !isExt) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
          if (hasInternal && drag && typeof drag.setTarget === 'function') {
            drag.setTarget(event.currentTarget, '问 AI', 'fm-drop-cmd')
          } else if (event.currentTarget && event.currentTarget.classList) {
            event.currentTarget.classList.add('fm-drop-cmd')
          }
        },
        onDragLeave: (event) => {
          const related = event.relatedTarget
          if (related && event.currentTarget && event.currentTarget.contains(related)) return
          if (event.currentTarget && event.currentTarget.classList) {
            event.currentTarget.classList.remove('fm-drop-cmd')
          }
          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
        },
        onDrop: (event) => {
          if (event.currentTarget && event.currentTarget.classList) {
            event.currentTarget.classList.remove('fm-drop-cmd')
          }
          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
          const hasInternal = Boolean(drag && typeof drag.isEmpty === 'function' && !drag.isEmpty())
          if (hasInternal) {
            event.preventDefault()
            event.stopPropagation()
            if (isArchivedSession) {
              notifyArchivedBlocked()
              return
            }
            const paths = drag.getSelection().slice()
            if (references && typeof references.add === 'function') references.add(targetId, paths)
            focusComposer()
            setTip('已引用 ' + paths.length + ' 个文件')
            return
          }
          if (isExternalFileDrag(event, false)) {
            event.preventDefault()
            event.stopPropagation()
            const files = event.dataTransfer && event.dataTransfer.files ? Array.from(event.dataTransfer.files) : []
            handleExternalDropOrPaste(files, isArchivedSession, false).catch(() => {})
          }
        },
      },
      floatingEntry
        ? h(
            'div',
            {
              key: 'sidechat-float-entry',
              className: 'fm-cmd-sidechat-float',
              'data-menu-open': activeCmdPopup ? '1' : undefined,
            },
            floatingEntry,
          )
        : null,
      isArchivedSession
        ? null
        : cmdPopupPres.mounted && cmdPopupPres.value
          ? cmdPopupPres.value.kind === 'slash'
            ? renderSlashMenu(cmdPopupPres.value.menu, cmdPopupPres.closing)
            : cmdPopupPres.value.kind === 'mention'
              ? renderMentionMenu(cmdPopupPres.value.menu, cmdPopupPres.closing)
              : renderAddMenu(cmdPopupPres.closing)
          : null,
      attachmentAvailable
        ? h('input', {
            key: 'attachment-picker',
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            ref: attachmentInputRef,
            onChange: onAttachmentFiles,
          })
        : null,
      h(
        'button',
        {
          key: 'add-commands-button',
          ref: addBtnRef,
          type: 'button',
          className: 'fm-cmd-add',
          'data-cmd-add': '1',
          title: isArchivedSession ? '已归档会话无法发消息' : '添加文件或调用指令',
          'aria-label': isArchivedSession ? '已归档会话无法发消息' : '添加文件或调用指令',
          'aria-haspopup': 'listbox',
          'aria-expanded': !isArchivedSession && addMenuOpen ? 'true' : 'false',
          'aria-disabled': isArchivedSession ? 'true' : undefined,
          disabled: isArchivedSession,
          onMouseDown: keepFocus,
          onClick: onToggleAddMenu,
        },
        primitives.renderIcon('plus-outline', 14, undefined, 'medium'),
      ),
      h('textarea', {
        className: 'fm-cmd-input',
        rows: 1,
        readOnly: isArchivedSession,
        tabIndex: isArchivedSession ? -1 : undefined,
        'aria-disabled': isArchivedSession ? 'true' : undefined,
        'data-archived-disabled': isArchivedSession ? '1' : undefined,
        ref: (node) => {
          composerInputRef.current = node
          if (node) inputNodes.set(targetId, node)
          else inputNodes.delete(targetId)
        },
        value: inputText,
        placeholder: placeholderText,
        onMouseDown: isArchivedSession
          ? (event) => {
              event.preventDefault()
            }
          : undefined,
        onClick: isArchivedSession
          ? (event) => {
              event.stopPropagation()
              notifyArchivedBlocked()
            }
          : undefined,
        onChange: (event) => {
          if (isArchivedSession) return
          if (addMenuOpen) setAddMenuOpen(false)
          setWindowInput(targetId, event.target.value, event.target.selectionStart)
        },
        onSelect: (event) => {
          if (isArchivedSession) return
          mentionCaret(targetId, event.currentTarget.selectionStart)
          slashCaret(targetId, event.currentTarget.selectionStart)
        },
        onBlur: () => {
          mentionClose(targetId)
          slashClose(targetId)
        },
        onPaste: (event) => {
          const cd = event && event.clipboardData ? event.clipboardData : null
          if (!cd) return
          const files = []
          if (cd.files && cd.files.length > 0) {
            files.push(...Array.from(cd.files))
          } else if (cd.items && cd.items.length > 0) {
            for (const item of Array.from(cd.items)) {
              if (item && item.kind === 'file') {
                const f = item.getAsFile()
                if (f) files.push(f)
              }
            }
          }
          if (files.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          handleExternalDropOrPaste(files, isArchivedSession, true).catch(() => {})
        },
        onKeyDown: (event) => {
          event.stopPropagation()
          if (isArchivedSession) {
            event.preventDefault()
            notifyArchivedBlocked()
            return
          }
          const composing =
            Boolean(event.nativeEvent && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) ||
            event.isComposing === true
          if (composing) return
          if (addMenuOpen && event.key === 'Escape') {
            event.preventDefault()
            setAddMenuOpen(false)
            return
          }
          // Spec M1: Intercept Alt+Enter BEFORE slash/mention menus so it never
          // accepts a popup item or accidentally submits in SidechatFloatCard.
          if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === 'Enter') {
            event.preventDefault()
            if (stashHeldHandler && !isEmpty) stashHeldHandler(targetId)
            return
          }
          const slash = slashKeyDown(targetId, event.key)
          if (slash && slash.handled) {
            event.preventDefault()
            restoreMentionCaret(slash)
            return
          }
          const mention = mentionKeyDown(targetId, event.key)
          if (mention && mention.handled) {
            event.preventDefault()
            restoreMentionCaret(mention)
            return
          }
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            if (isEmpty && running && hostQueue.length > 0) {
              steerAllQueued()
              return
            }
            if (!isEmpty) submitWindowInput(targetId, { mode: running ? 'steer' : 'queue' })
            return
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
            event.preventDefault()
            if (!isEmpty) submitWindowInput(targetId, { mode: 'queue' })
          }
        },
      }),
      h(
        'div',
        { className: 'fm-cmd-actions' },
        buttonState.showSeparateStop
          ? h(
              'button',
              {
                key: 'stop-separate',
                type: 'button',
                className: 'fm-cmd-primary fm-cmd-stop',
                'data-cmd-action': 'stop',
                'aria-label': '停止',
                title: '停止',
                onMouseDown: keepFocus,
                onClick: () => stopWindow && stopWindow(targetUnitId),
              },
              h(primitives.StopSquareIcon, { size: 15 }),
            )
          : null,
        h(
          'button',
          {
            key: 'primary',
            type: 'button',
            className: 'fm-cmd-primary' + (buttonState.primaryKind === 'stop' ? ' fm-cmd-stop' : ''),
            'data-cmd-action': buttonState.primaryKind,
            'data-sending': buttonState.primaryKind === 'sending' ? '' : undefined,
            'aria-label': buttonState.primaryLabel,
            'aria-busy': buttonState.primaryKind === 'sending' ? 'true' : undefined,
            title: buttonState.primaryLabel,
            disabled: buttonState.primaryDisabled,
            onMouseDown: keepFocus,
            onClick: onPrimaryClick,
          },
          buttonState.primaryKind === 'stop'
            ? h(primitives.StopSquareIcon, { size: 15 })
            : buttonState.primaryKind === 'sending'
              ? h(primitives.SendingSpinnerIcon, { size: 15 })
              : h(primitives.SendArrowIcon, { size: 15 }),
        ),
      ),
    )

    return {
      nodes: [attachmentsNode, chipsNode, queueDockNode, cmdNode],
      handleExternalDropOrPaste,
      activeCmdPopup,
    }
  }

  function ComposerBar(props) {
    const bar = useComposerBar(props)
    return h(
      'div',
      {
        className: 'fm-composer-bar' + (props && props.className ? ' ' + props.className : ''),
      },
      bar.nodes,
    )
  }

  return { useComposerBar, ComposerBar }
}
