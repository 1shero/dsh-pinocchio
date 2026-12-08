// Native-aligned QueueDock & Composer primary-button state machine.
//
// Ported/adapted from deepseek-harness (commit 4b399c39):
//   - packages/client/ui-conversation/src/client/queue/QueueDock.tsx
//   - packages/client/ui-conversation/src/client/skeleton/InputBar.tsx
// Copyright (c) DeepSeek — MIT. See THIRD_PARTY_NOTICES.md.
//
// Pure helpers + React factory component; zero module-level mutable state.
import { createDshPrimitives } from './dsh-primitives.js'
import { queueItemText } from './pending.js'

/** Native docked composer text bounds: 1 line (36px) up to 14 lines (336px). */
export const COMPOSER_MIN_HEIGHT = 36
export const COMPOSER_MAX_HEIGHT = 336

/**
 * Pure primary-button state machine mirroring native `InputBar.tsx` lines 376-394.
 *
 * - Busy + empty input + not submitting -> primary button is Stop (`■`).
 * - Busy + non-empty input -> primary button is Send (`↑`; Enter queues, Ctrl/Cmd+Enter steers).
 * - Busy + submitting (`sending`) -> primary button shows spinner + separate Stop button appears beside it.
 * - Idle -> primary button is Send (`↑`, disabled when empty).
 *
 * @param {{ running?: boolean, sending?: boolean, empty?: boolean, disabled?: boolean, canStop?: boolean }} state
 */
export function resolveComposerButtonState(state) {
  const s = state && typeof state === 'object' ? state : {}
  const running = s.running === true
  const sending = s.sending === true
  const empty = s.empty !== false
  const disabled = s.disabled === true
  const canStop = s.canStop !== false

  const primaryStops = running && !sending && empty
  const showSeparateStop = running && sending && canStop
  const primaryKind = primaryStops ? 'stop' : sending ? 'sending' : 'send'
  const primaryDisabled = primaryStops ? !canStop : empty || disabled || sending
  const primaryLabel = primaryStops
    ? '停止'
    : sending
      ? '发送中…'
      : running && !empty && !disabled
        ? '排队发送 (Enter) · 立即插话 (Ctrl+Enter)'
        : '发送 (Enter)'
  return {
    primaryKind,
    primaryStops,
    primaryDisabled,
    primaryLabel,
    showSeparateStop,
  }
}

/**
 * Pure auto-resize height calculation for the multiline composer textarea.
 *
 * @param {number} scrollHeight Measured content height of the textarea.
 * @returns {{ height: number, overflowY: 'auto'|'hidden' }}
 */
export function computeComposerHeight(scrollHeight, minHeight = COMPOSER_MIN_HEIGHT) {
  const floor = Number.isFinite(Number(minHeight)) && Number(minHeight) > 0 ? Number(minHeight) : COMPOSER_MIN_HEIGHT
  const measured = Number(scrollHeight)
  if (!Number.isFinite(measured) || measured <= 0) {
    return { height: floor, overflowY: 'hidden' }
  }
  const height = Math.max(floor, Math.min(COMPOSER_MAX_HEIGHT, Math.ceil(measured)))
  return {
    height,
    overflowY: measured > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden',
  }
}

export function createQueueDock(deps) {
  const h = deps.h
  const React = deps.React
  const primitives = deps.primitives || createDshPrimitives({ h, React, uiPrimitives: deps.uiPrimitives })
  const useEffectSafe = React && typeof React.useEffect === 'function' ? React.useEffect : null
  const useLayoutEffectSafe =
    React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffectSafe
  const useRefSafe = React && typeof React.useRef === 'function' ? React.useRef : (v) => ({ current: v })

  /** Fallback inline editor when native `uiPrimitives.InlineEditor` is absent. */
  function FallbackInlineEditor(props) {
    const ref = useRefSafe(null)
    if (useLayoutEffectSafe) {
      useLayoutEffectSafe(() => {
        const node = ref.current
        if (!node) return undefined
        const fit = () => {
          node.style.height = 'auto'
          const next = Math.min(144, Math.max(24, node.scrollHeight + (node.offsetHeight - node.clientHeight)))
          node.style.height = next + 'px'
        }
        fit()
        if (typeof ResizeObserver === 'undefined') return undefined
        const observer = new ResizeObserver(fit)
        observer.observe(node)
        return () => observer.disconnect()
      }, [props.value])
    }
    return h('textarea', {
      ref,
      autoFocus: true,
      rows: 1,
      className: 'fm-queue-inline-editor',
      'aria-label': props.label,
      value: props.value,
      onChange: (event) => props.onChange(event.currentTarget.value),
      onKeyDown: (event) => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          props.onCancel()
          return
        }
        const composing =
          Boolean(event.nativeEvent && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) ||
          event.isComposing === true
        if (event.key !== 'Enter' || event.shiftKey || composing) return
        event.preventDefault()
        props.onSave()
      },
    })
  }

  /**
   * Queue strip docked directly above the bottom composer card.
   * - 1 item renders directly with `queue-outline` leading icon.
   * - >1 items collapse into a 36px count header (`N 条排队消息`) expandable to 180px list.
   * - Actions per row: Edit (`edit-outline`), Remove (`trash-outline`), Steer (`send-outline`).
   */
  function QueueDock(props) {
    const queue = Array.isArray(props.queue) ? props.queue : []
    const pendingQueue = Array.isArray(props.pendingQueue) ? props.pendingQueue : []
    const running = props.running === true
    const onEdit = typeof props.onEdit === 'function' ? props.onEdit : null
    const onRemove = typeof props.onRemove === 'function' ? props.onRemove : null
    const onSteer = typeof props.onSteer === 'function' ? props.onSteer : null
    const rowCount = queue.length + pendingQueue.length

    const [editing, setEditing] = React.useState(null)
    const [busyId, setBusyId] = React.useState(null)
    const [collapsed, setCollapsed] = React.useState(true)

    if (useEffectSafe) {
      useEffectSafe(() => {
        if (rowCount === 0 && !collapsed) setCollapsed(true)
        if (editing !== null && !queue.some((item) => item && item.id === editing.id)) setEditing(null)
      }, [collapsed, editing, queue, rowCount])
    }

    if (rowCount === 0) return null

    const interactionActive = editing !== null || busyId !== null
    const expanded = !collapsed || interactionActive
    const listVisible = rowCount === 1 || expanded
    const EditorComponent = primitives.InlineEditor || FallbackInlineEditor

    const run = async (itemId, fn) => {
      if (!fn || busyId !== null) return false
      setBusyId(itemId)
      try {
        const res = await fn()
        return Boolean(res && res.ok !== false)
      } catch {
        return false
      } finally {
        setBusyId((current) => (current === itemId ? null : current))
      }
    }

    const saveEdit = async () => {
      if (!editing || !editing.text.trim() || !onEdit) return
      const ok = await run(editing.id, () => onEdit(editing.id, editing.text))
      if (ok) setEditing(null)
    }

    return h(
      'div',
      { className: 'fm-queue-dock', 'data-queue-dock': '' },
      h(
        'div',
        { className: 'fm-queue-panel' },
        rowCount > 1
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-queue-header',
                'aria-expanded': expanded ? 'true' : 'false',
                disabled: interactionActive,
                onClick: () => setCollapsed((prev) => !prev),
              },
              h(
                'span',
                { className: 'fm-queue-lead', 'aria-hidden': 'true' },
                primitives.renderIcon('queue-outline', 14),
              ),
              h('span', { className: 'fm-queue-count' }, rowCount + ' 条排队消息'),
              !listVisible && pendingQueue.length > 0
                ? h('span', { className: 'fm-queue-status', role: 'status' }, '发送中…')
                : null,
              h(
                'span',
                { className: 'fm-queue-chevron', 'aria-hidden': 'true' },
                primitives.renderIcon(expanded ? 'chevron-down-outline' : 'chevron-up-outline', 14),
              ),
            )
          : null,
        listVisible
          ? h(
              'ul',
              { className: 'fm-queue-list' },
              queue.map((item) => {
                const text = queueItemText(item)
                const isEditing = editing !== null && editing.id === item.id
                const isEditable = Boolean(
                  onEdit &&
                  item.id &&
                  (!Array.isArray(item.content) || item.content.every((b) => !b || b.type === 'text')),
                )
                return h(
                  'li',
                  {
                    key: item.id || item.rpcId || text,
                    className: 'fm-queue-row',
                    'data-queue-item-id': item.id || '',
                  },
                  rowCount === 1
                    ? h(
                        'span',
                        { className: 'fm-queue-lead', 'aria-hidden': 'true' },
                        primitives.renderIcon('queue-outline', 14),
                      )
                    : null,
                  isEditing
                    ? h(EditorComponent, {
                        value: editing.text,
                        label: '编辑排队消息',
                        onChange: (nextText) => setEditing({ id: item.id, text: nextText }),
                        onSave: () => {
                          saveEdit().catch(() => {})
                        },
                        onCancel: () => setEditing(null),
                      })
                    : h('span', { className: 'fm-queue-preview', title: text || '（无文本）' }, text || '（无文本）'),
                  h(
                    'div',
                    { className: 'fm-queue-actions' },
                    isEditing
                      ? [
                          h(
                            'button',
                            {
                              key: 'save',
                              type: 'button',
                              className: 'fm-queue-action',
                              'aria-label': '保存编辑',
                              title: '保存 (Enter)',
                              disabled: busyId !== null || !editing.text.trim(),
                              onClick: () => {
                                saveEdit().catch(() => {})
                              },
                            },
                            primitives.renderIcon('check-outline', 14),
                          ),
                          h(
                            'button',
                            {
                              key: 'cancel',
                              type: 'button',
                              className: 'fm-queue-action',
                              'aria-label': '取消编辑',
                              title: '取消 (Esc)',
                              disabled: busyId !== null,
                              onClick: () => setEditing(null),
                            },
                            primitives.renderIcon('close-outline', 14),
                          ),
                        ]
                      : [
                          h(
                            'button',
                            {
                              key: 'edit',
                              type: 'button',
                              className: 'fm-queue-action',
                              'data-queue-action': 'edit',
                              'aria-label': '编辑排队消息',
                              title: isEditable ? '编辑' : '含附件消息暂不支持编辑',
                              disabled: busyId !== null || !isEditable,
                              onClick: () => {
                                if (isEditable) setEditing({ id: item.id, text })
                              },
                            },
                            primitives.renderIcon('edit-outline', 14),
                          ),
                          h(
                            'button',
                            {
                              key: 'remove',
                              type: 'button',
                              className: 'fm-queue-action',
                              'data-queue-action': 'remove',
                              'aria-label': '撤回排队消息',
                              title: '撤回',
                              disabled: busyId !== null || !onRemove || !item.id,
                              onClick: () => {
                                run(item.id, () => onRemove(item.id)).catch(() => {})
                              },
                            },
                            primitives.renderIcon('trash-outline', 14),
                          ),
                          h(
                            'button',
                            {
                              key: 'steer',
                              type: 'button',
                              className: 'fm-queue-action',
                              'data-queue-action': 'steer',
                              'aria-label': '立即插话发送',
                              title: running ? '立即插话发送' : '当前无运行中回合，无法插话',
                              disabled: busyId !== null || !running || !onSteer || !item.id,
                              onClick: () => {
                                run(item.id, () => onSteer(item.id)).catch(() => {})
                              },
                            },
                            primitives.renderIcon('send-outline', 14),
                          ),
                        ],
                  ),
                )
              }),
              pendingQueue.map((item) =>
                h(
                  'li',
                  {
                    key: 'pending:' + item.requestId,
                    className: 'fm-queue-row fm-queue-row-pending',
                    'data-submission-echo': '',
                  },
                  rowCount === 1
                    ? h(
                        'span',
                        { className: 'fm-queue-lead', 'aria-hidden': 'true' },
                        primitives.renderIcon('queue-outline', 14),
                      )
                    : null,
                  h('span', { className: 'fm-queue-preview', title: item.text || '' }, item.text || '（无文本）'),
                  h('span', { className: 'fm-queue-status', role: 'status' }, '发送中…'),
                  h(
                    'div',
                    { className: 'fm-queue-actions' },
                    h(
                      'button',
                      { type: 'button', className: 'fm-queue-action', 'aria-label': '编辑排队消息', disabled: true },
                      primitives.renderIcon('edit-outline', 14),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'fm-queue-action', 'aria-label': '撤回排队消息', disabled: true },
                      primitives.renderIcon('trash-outline', 14),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'fm-queue-action', 'aria-label': '立即插话发送', disabled: true },
                      primitives.renderIcon('send-outline', 14),
                    ),
                  ),
                ),
              ),
            )
          : null,
      ),
    )
  }

  return { QueueDock }
}
