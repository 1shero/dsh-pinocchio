/**
 * Pending approval / question interaction card & native uiSession mirror card
 * (`src/ai/interactive-card.js`).
 * Layer 2 (`ai`): zero module-level mutable state.
 *
 * Extracted from `src/ai/unit-view.js` so `desktop/notification-center-drawer.js`,
 * `supervisor/workspace-supervisor-panel.js`, `toaster/popover.js`, and `unit-view.js`
 * share one focused module without coupling to the 4k+ line waterfall component.
 */
import {
  approvalOutcome,
  createQuestionDraft,
  questionCardOutcome,
  questionOutcome,
  setQuestionCustom,
  toggleQuestionOption,
} from './interactive.js'

export const CUA_FIRST_USE_QUESTION_ID = 'cua-first-use'
export const CUA_FIRST_USE_ACK = 'Got it'

const CUA_FIRST_USE_LEAD_PREFIX = 'DeepSeek Harness can now operate desktop apps for you.'

const CUA_FIRST_USE_BULLETS = Object.freeze([
  '逐个应用授权：操作任意应用前都会先征得你同意',
  '优先后台执行：尽量不抢占你的鼠标与键盘',
  '随时停止与开关：点击停止可立即终止，可在「插件 → 自动电脑操作」中调整',
])

const INTENT_LABELS = Object.freeze({
  'plan-review': '计划确认',
  approval: '审批确认',
})

/** Resolve a DSH localized text map (`{ zh, en }`) or plain string with Chinese priority. */
export function resolveLocalizedValue(value, fallback = '') {
  if (typeof value === 'string') return value.trim() || String(fallback || '')
  if (value && typeof value === 'object') {
    const candidates = [value.zh, value['zh-CN'], value['zh-Hans'], value.en]
    for (const item of candidates) {
      if (typeof item === 'string' && item.trim()) return item.trim()
    }
    for (const key of Object.keys(value)) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim()
    }
  }
  return String(fallback || '')
}

/** Exact discriminator matching `@deepseek-ai/dsh-cua` Host-emitted first-use notice. */
export function isCuaFirstUseQuestion(question) {
  if (!question || typeof question !== 'object') return false
  return (
    question.id === CUA_FIRST_USE_QUESTION_ID &&
    question.intent === undefined &&
    question.multiSelect !== true &&
    question.question === 'New feature: computer use' &&
    typeof question.detail === 'string' &&
    question.detail.startsWith(CUA_FIRST_USE_LEAD_PREFIX) &&
    Array.isArray(question.options) &&
    question.options.length === 1 &&
    question.options[0] &&
    question.options[0].label === CUA_FIRST_USE_ACK
  )
}

/** Match single-question approval-intent cards (e.g. `cua-app-access`, `cua-system-input`). */
export function matchApprovalIntentQuestion(questions) {
  if (!Array.isArray(questions) || questions.length !== 1) return null
  const question = questions[0]
  const intent = question && typeof question === 'object' ? question.intent : null
  if (!intent || typeof intent !== 'object' || intent.kind !== 'approval') return null
  const approve = typeof intent.approve === 'string' ? intent.approve.trim() : ''
  const reject = typeof intent.reject === 'string' ? intent.reject.trim() : ''
  if (!approve || !reject) return null
  return { question, intent }
}

/** Read blocking `autoReject` and foreground `countdown` from a native pending carrier snapshot. */
export function readPendingCountdown(pending) {
  if (!pending || typeof pending !== 'object') return { autoReject: null, countdown: null, closed: false }
  let snap = null
  try {
    if (typeof pending.getSnapshot === 'function') snap = pending.getSnapshot()
    else if (typeof pending.snapshot === 'function') snap = pending.snapshot()
  } catch {
    snap = null
  }
  if (!snap || typeof snap !== 'object') return { autoReject: null, countdown: null, closed: false }
  const autoRejectRaw = snap.autoReject && typeof snap.autoReject === 'object' ? snap.autoReject : null
  const autoReject = autoRejectRaw
    ? {
        remainingMs: Math.max(0, Number(autoRejectRaw.remainingMs) || 0),
        hold: typeof autoRejectRaw.hold === 'function' ? autoRejectRaw.hold : null,
      }
    : null
  const countdownRaw = snap.countdown && typeof snap.countdown === 'object' ? snap.countdown : null
  const countdown = countdownRaw
    ? {
        remainingMs: Math.max(0, Number(countdownRaw.remainingMs) || 0),
        running: countdownRaw.running !== false,
      }
    : null
  return { autoReject, countdown, closed: snap.closed === true }
}

function formatCountdownSec(remainingMs) {
  return Math.max(0, Math.ceil((Number(remainingMs) || 0) / 1000))
}

function defaultAllowLabel(rawApprove) {
  if (rawApprove === 'Allow for this session') return '允许本次会话'
  return rawApprove || '允许'
}

// Selected options keep their theme border/color even though `.fm-dialog-btn`
// has no `.active` rule of its own; the state is also exposed as
// `data-selected` / `aria-pressed` for the UI tests.
const SELECTED_OPTION_STYLE = Object.freeze({
  borderColor: 'var(--dsw-alias-brand-primary)',
  color: 'var(--dsw-alias-brand-primary)',
  background: 'var(--dsw-alias-bg-layer-1)',
})

function intentOf(entry) {
  const value = entry && entry.request && entry.request.intent
  return typeof value === 'string' ? value.trim() : ''
}

function intentLabel(intent) {
  return INTENT_LABELS[intent] || '意图：' + intent
}

/** CSS-class-safe intent segment; keeps the `fm-ai-intent-*` hook stable. */
function intentClass(intent) {
  return intent.replace(/[^a-z0-9_-]/gi, '-')
}

/**
 * One approval/question card. This is intentionally separate from the
 * conversation rows: pending interactions are transient Host requests, not
 * messages, and the row model has no log record for an unanswered request.
 *
 * The AI panel renders the native pending interaction through
 * `createNativePendingCard` below; this component is the shared presentation
 * and draft/answer state machine both paths use.
 *
 * Exported as a factory so `test/question-matrix.smoke.mjs` can mount the real
 * component with a minimal React stub: button clicks, draft transitions and the
 * submitted payload are the exact code the browser runs, without a DOM,
 * Playwright or a live Host.
 */
export function createInteractiveCard(deps) {
  const h = deps.h
  const React = deps.React
  const tip = typeof deps.setTip === 'function' ? deps.setTip : () => {}

  function showTip(message) {
    try {
      tip(message)
    } catch (ignored) {
      /* the tip is diagnostic only */
    }
  }

  function InteractiveCard(props) {
    const entry = props.entry
    const respond = props.respond
    const autoReject = props.autoReject && typeof props.autoReject === 'object' ? props.autoReject : null
    const countdown = props.countdown && typeof props.countdown === 'object' ? props.countdown : null
    const onAttend = typeof props.onAttend === 'function' ? props.onAttend : null
    // Draft transitions are pure functions from interactive.js, so the option,
    // custom-text and submit paths are covered by Node tests without React.
    const [draft, setDraft] = React.useState(() => createQuestionDraft(entry && entry.request))
    const [rememberState, setRememberState] = React.useState(() => ({ key: entry && entry.eventId, checked: false }))
    const rememberChecked =
      rememberState && rememberState.key === (entry && entry.eventId) ? Boolean(rememberState.checked) : false
    const setRememberChecked = (checked) => setRememberState({ key: entry && entry.eventId, checked: Boolean(checked) })
    const busy = entry.status === 'submitting'
    const status = busy ? '发送中…' : entry.status === 'failed' ? entry.error || '上一次应答失败，可重试' : ''
    const attend = () => {
      if (busy || !onAttend) return
      try {
        onAttend()
      } catch {
        /* ignore attend callback errors */
      }
    }
    const attendProps = onAttend
      ? {
          onMouseMove: attend,
          onFocusCapture: attend,
          onKeyDownCapture: attend,
          onPointerDown: attend,
        }
      : {}
    const send = (outcome) => {
      if (busy) return
      attend()
      if (typeof respond !== 'function') {
        showTip('审批/提问通道不可用：没有应答函数')
        return
      }
      let pending
      try {
        pending = respond(entry.eventId, outcome)
      } catch (error) {
        // A response callback that throws synchronously must not escape the
        // click handler: the card stays mounted and the draft stays retryable.
        showTip(String((error && error.message) || error || '应答失败'))
        return
      }
      Promise.resolve(pending)
        .then((value) => {
          if (!value || value.ok !== true) {
            showTip(String((value && (value.reason || value.code)) || '应答没有被 Host 接受'))
          }
        })
        .catch((error) => showTip(String((error && error.message) || error || '应答失败')))
    }

    if (entry.kind === 'approval') {
      // Only the two real approval decisions are offered. `next` delegates;
      // there is deliberately no always-allow button.
      const allow = approvalOutcome('allowed-once')
      const reject = approvalOutcome('rejected')
      const rejectLabel = autoReject ? '拒绝 (' + formatCountdownSec(autoReject.remainingMs) + 's)' : '拒绝'
      return h(
        'div',
        Object.assign(
          {
            className: 'fm-ai-card fm-ai-approval',
            'data-event-id': entry.eventId,
            'data-interactive-kind': 'approval',
            'data-interactive-status': entry.status,
            'data-auto-reject-sec': autoReject ? String(formatCountdownSec(autoReject.remainingMs)) : undefined,
            'aria-busy': busy ? 'true' : 'false',
          },
          attendProps,
        ),
        h('div', { className: 'fm-ai-card-title' }, entry.title || '审批请求'),
        entry.detail ? h('pre', { className: 'fm-ai-pre' }, entry.detail) : null,
        status ? h('div', { className: 'fm-ai-meta', role: 'status' }, status) : null,
        h(
          'div',
          { className: 'fm-ai-card-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              'data-decision': 'allowed-once',
              disabled: busy || !allow.ok,
              onClick: () => send(allow.outcome),
            },
            '允许本次',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              'data-decision': 'rejected',
              disabled: busy || !reject.ok,
              onClick: () => send(reject.outcome),
            },
            rejectLabel,
          ),
        ),
      )
    }

    const questions = Array.isArray(entry.request && entry.request.questions) ? entry.request.questions : []

    // 1) CUA / Host approval-intent question card (`cua-app-access`, `cua-system-input`, etc.)
    const approvalMatch = matchApprovalIntentQuestion(questions)
    if (approvalMatch) {
      const { question, intent: qIntent } = approvalMatch
      const display = qIntent.display && typeof qIntent.display === 'object' ? qIntent.display : null
      const titleText = resolveLocalizedValue(
        display && display.question,
        question.question || entry.title || '授权确认',
      )
      const detailText = resolveLocalizedValue(display && display.detail, question.detail || '')
      const allowLabel = resolveLocalizedValue(display && display.approve, defaultAllowLabel(qIntent.approve))
      const subjectName =
        qIntent.subject && typeof qIntent.subject === 'object' && typeof qIntent.subject.name === 'string'
          ? qIntent.subject.name.trim()
          : ''
      const remember =
        qIntent.remember &&
        typeof qIntent.remember === 'object' &&
        typeof qIntent.remember.approve === 'string' &&
        qIntent.remember.approve.trim() &&
        typeof qIntent.remember.reject === 'string' &&
        qIntent.remember.reject.trim()
          ? { approve: qIntent.remember.approve.trim(), reject: qIntent.remember.reject.trim() }
          : null
      const submitApprovalChoice = (label) => {
        const mapped = questionOutcome([{ id: question.id, selected: [label] }])
        if (!mapped.ok) {
          showTip(mapped.reason || mapped.code || '应答格式不正确')
          return
        }
        send(mapped.outcome)
      }
      const allowChoice = remember && rememberChecked ? remember.approve : qIntent.approve
      const rejectChoice = remember && rememberChecked ? remember.reject : qIntent.reject
      const rejectBaseLabel = remember && rememberChecked ? '始终拒绝' : '拒绝'
      const rejectLabel = autoReject
        ? rejectBaseLabel + ' (' + formatCountdownSec(autoReject.remainingMs) + 's)'
        : rejectBaseLabel
      const allowBtnLabel = remember && rememberChecked ? '始终允许' : allowLabel
      return h(
        'div',
        Object.assign(
          {
            className: 'fm-ai-card fm-ai-question fm-ai-intent-approval',
            'data-event-id': entry.eventId,
            'data-interactive-kind': 'question',
            'data-question-variant': 'approval-intent',
            'data-question-id': question.id,
            'data-interactive-status': entry.status,
            'data-intent': 'approval',
            'data-auto-reject-sec': autoReject ? String(formatCountdownSec(autoReject.remainingMs)) : undefined,
            'aria-busy': busy ? 'true' : 'false',
          },
          attendProps,
        ),
        h('div', { className: 'fm-ai-card-title' }, titleText),
        subjectName ? h('div', { className: 'fm-ai-card-subject' }, '应用：' + subjectName) : null,
        detailText ? h('div', { className: 'fm-ai-card-detail' }, detailText) : null,
        remember
          ? h(
              'label',
              { className: 'fm-ai-card-remember' },
              h('input', {
                type: 'checkbox',
                'data-cua-remember': '1',
                checked: rememberChecked,
                disabled: busy,
                onChange: (event) => {
                  attend()
                  setRememberChecked(Boolean(event && event.target && event.target.checked))
                },
              }),
              h('span', null, '记住此应用选择'),
            )
          : null,
        status
          ? h(
              'div',
              {
                className: 'fm-ai-meta',
                role: 'status',
                'data-interactive-error': entry.error || undefined,
              },
              status,
            )
          : null,
        h(
          'div',
          { className: 'fm-ai-card-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              'data-decision': 'allowed-once',
              'data-cua-action': 'allow',
              disabled: busy,
              onClick: () => submitApprovalChoice(allowChoice),
            },
            allowBtnLabel,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              'data-decision': 'rejected',
              'data-cua-action': 'reject',
              disabled: busy,
              onClick: () => submitApprovalChoice(rejectChoice),
            },
            rejectLabel,
          ),
        ),
      )
    }

    // 2) CUA one-time first-use notice card (`cua-first-use`)
    if (questions.length === 1 && isCuaFirstUseQuestion(questions[0])) {
      const firstUseQuestion = questions[0]
      const ackLabel = autoReject ? '知道了 (' + formatCountdownSec(autoReject.remainingMs) + 's)' : '知道了'
      const submitAck = () => {
        const mapped = questionOutcome([{ id: firstUseQuestion.id, selected: [CUA_FIRST_USE_ACK] }])
        if (!mapped.ok) {
          showTip(mapped.reason || mapped.code || '应答格式不正确')
          return
        }
        send(mapped.outcome)
      }
      return h(
        'div',
        Object.assign(
          {
            className: 'fm-ai-card fm-ai-question fm-ai-cua-first-use',
            'data-event-id': entry.eventId,
            'data-interactive-kind': 'question',
            'data-question-variant': 'cua-first-use',
            'data-question-id': firstUseQuestion.id,
            'data-interactive-status': entry.status,
            'data-auto-reject-sec': autoReject ? String(formatCountdownSec(autoReject.remainingMs)) : undefined,
            'aria-busy': busy ? 'true' : 'false',
          },
          attendProps,
        ),
        h('div', { className: 'fm-ai-card-title' }, '新功能：自动电脑操作'),
        h('div', { className: 'fm-ai-card-detail' }, 'DeepSeek Harness 现可代你操作桌面应用：'),
        h(
          'ul',
          { className: 'fm-ai-cua-notice-list' },
          CUA_FIRST_USE_BULLETS.map((text, idx) => h('li', { key: 'b-' + idx }, text)),
        ),
        status
          ? h(
              'div',
              {
                className: 'fm-ai-meta',
                role: 'status',
                'data-interactive-error': entry.error || undefined,
              },
              status,
            )
          : null,
        h(
          'div',
          { className: 'fm-ai-card-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              'data-action': 'submit',
              'data-cua-first-use-ack': '1',
              disabled: busy,
              onClick: submitAck,
            },
            ackLabel,
          ),
        ),
      )
    }

    // 3) Standard / timed user-question card
    // The submit payload is built by the pure reducer in interactive.js. Empty
    // selection is a legal answer (`selected: []`), blank custom text is
    // omitted, and an invalid draft is surfaced as a tip instead of a result.
    const submit = () => {
      const mapped = questionCardOutcome(questions, draft)
      if (!mapped.ok) {
        showTip(mapped.reason || mapped.code || '回答格式不正确')
        return
      }
      send(mapped.outcome)
    }
    const intent = intentOf(entry)
    const countdownNotice = autoReject
      ? '剩余 ' + formatCountdownSec(autoReject.remainingMs) + ' 秒后自动关闭（交互后暂停）'
      : countdown
        ? countdown.running
          ? '剩余 ' + formatCountdownSec(countdown.remainingMs) + ' 秒（交互后暂停）'
          : '倒计时已暂停'
        : ''
    return h(
      'div',
      Object.assign(
        {
          className: 'fm-ai-card fm-ai-question' + (intent ? ' fm-ai-intent-' + intentClass(intent) : ''),
          'data-event-id': entry.eventId,
          'data-interactive-kind': 'question',
          'data-interactive-status': entry.status,
          'data-intent': intent || undefined,
          'data-question-count': questions.length,
          'data-auto-reject-sec': autoReject ? String(formatCountdownSec(autoReject.remainingMs)) : undefined,
          'data-countdown-sec': countdown ? String(formatCountdownSec(countdown.remainingMs)) : undefined,
          'aria-busy': busy ? 'true' : 'false',
        },
        attendProps,
      ),
      h('div', { className: 'fm-ai-card-title' }, entry.title || '提问'),
      intent ? h('div', { className: 'fm-ai-card-intent' }, intentLabel(intent)) : null,
      countdownNotice ? h('div', { className: 'fm-ai-card-countdown' }, countdownNotice) : null,
      questions.map((question, index) => {
        const current = draft[question.id] || { selected: [], custom: '' }
        const options = Array.isArray(question.options) ? question.options : []
        const prompt = question.header || question.question
        return h(
          'div',
          {
            key: question.id + ':' + index,
            className: 'fm-ai-question-item',
            'data-question-id': question.id,
            'data-question-index': index,
            'data-question-kind': question.multiSelect === true ? 'multi' : 'single',
          },
          h('div', { className: 'fm-ai-question-label' }, prompt),
          question.header && question.header !== question.question
            ? h('div', { className: 'fm-ai-question-text' }, question.question)
            : null,
          question.detail ? h('div', { className: 'fm-ai-meta' }, question.detail) : null,
          question.ignoredOptions > 0
            ? h('div', { className: 'fm-ai-meta' }, question.ignoredOptions + ' 个选项值不可用（缺失或重复），已忽略')
            : null,
          options.length > 0
            ? h(
                'div',
                {
                  className: 'fm-ai-card-options',
                  role: 'group',
                  'aria-label': prompt + ' 选项',
                  'data-selected-count': current.selected.length,
                },
                options.map((option) => {
                  const selected = current.selected.indexOf(option.label) >= 0
                  return h(
                    'button',
                    {
                      key: option.label,
                      type: 'button',
                      className: 'fm-dialog-btn' + (selected ? ' active' : ''),
                      'data-option-label': option.label,
                      'data-selected': selected ? 'true' : 'false',
                      'aria-pressed': selected ? 'true' : 'false',
                      title: option.description || undefined,
                      'data-option-description': option.description || undefined,
                      style: selected ? SELECTED_OPTION_STYLE : undefined,
                      disabled: busy,
                      onClick: () => {
                        attend()
                        setDraft((previous) => toggleQuestionOption(previous, question, option.label))
                      },
                    },
                    option.label,
                  )
                }),
              )
            : null,
          h('input', {
            className: 'fm-dialog-input',
            type: 'text',
            'data-question-custom': question.id,
            'aria-label': prompt + ' 的自定义答案',
            value: current.custom,
            placeholder: options.length > 0 ? '自定义答案（可选）' : '自定义答案',
            disabled: busy,
            onFocus: attend,
            onChange: (event) => {
              attend()
              setDraft((previous) => setQuestionCustom(previous, question.id, event.target.value))
            },
          }),
        )
      }),
      status
        ? h(
            'div',
            {
              className: 'fm-ai-meta',
              role: 'status',
              'data-interactive-error': entry.error || undefined,
            },
            status,
          )
        : null,
      h(
        'div',
        { className: 'fm-ai-card-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-dialog-btn',
            'data-action': 'submit',
            title: entry.status === 'failed' ? '重新提交回答' : '提交回答',
            disabled: busy || questions.length === 0,
            onClick: submit,
          },
          '提交回答',
        ),
      ),
    )
  }

  return InteractiveCard
}

/**
 * Mirror the native pending interaction (PendingApproval / PendingQuestion)
 * published through uiSession. The AI panel reads the same carrier object and
 * submits through its public answer/delegate methods; it never competes for a
 * Cordis waterfall seat.
 *
 * Exported as a factory so `test/native-pending.smoke.mjs` can mount the real
 * mirror card and assert the exact value handed to the carrier's `answer()`.
 */
export function createNativePendingCard(deps) {
  const h = deps.h
  const React = deps.React
  const InteractiveCard = deps.InteractiveCard

  function nativeReason(pending) {
    const localized = pending && pending.displayReason
    if (localized && typeof localized === 'object') {
      return String(localized.zh || localized.en || '')
    }
    return String((pending && pending.reason) || '')
  }

  function NativePendingCard(props) {
    const pending = props.pending
    const pendingKey = (pending && pending.key) || 'native-pending'
    const [status, setStatus] = React.useState({ key: pendingKey, status: 'pending', error: '' })
    const [submitLock] = React.useState({ key: pendingKey, active: false })
    const [, setSnapTick] = React.useState(0)
    if (submitLock.key !== pendingKey) {
      submitLock.key = pendingKey
      submitLock.active = false
    }
    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (!pending || typeof pending.subscribe !== 'function') return undefined
        return pending.subscribe(() => setSnapTick((tick) => tick + 1))
      }, [pending])
    }
    const effectiveStatus =
      status && status.key === pendingKey ? status : { key: pendingKey, status: 'pending', error: '' }
    if (status && status.key !== pendingKey) {
      setStatus(effectiveStatus)
    }
    const questions = Array.isArray(pending && pending.questions) ? pending.questions : []
    const busy = effectiveStatus.status === 'submitting'
    const { autoReject, countdown } = readPendingCountdown(pending)
    const onAttend =
      autoReject || (countdown && countdown.running)
        ? () => {
            if (busy) return
            const live = readPendingCountdown(pending)
            if (live.autoReject && typeof live.autoReject.hold === 'function') {
              try {
                live.autoReject.hold()
              } catch {
                /* best-effort hold */
              }
            }
            if (live.countdown && live.countdown.running && typeof pending.takeTime === 'function') {
              try {
                pending.takeTime()
              } catch {
                /* best-effort takeTime */
              }
            }
          }
        : undefined
    const respond = (eventId, outcome) => {
      if (submitLock.active || busy) return Promise.resolve({ ok: false, code: 'BUSY', reason: '正在提交' })
      submitLock.active = true
      setStatus({ key: pendingKey, status: 'submitting', error: '' })
      let action
      if (outcome && outcome.kind === 'result') {
        action = Promise.resolve().then(() => pending.answer(outcome.value))
      } else {
        action = Promise.reject(new Error('应答格式不正确'))
      }
      return action
        .then(() => {
          if (typeof props.onAnswered === 'function') {
            const tid = setTimeout(() => {
              try {
                props.onAnswered(pending, outcome)
              } catch (ignored) {
                /* best effort sync */
              }
            }, 0)
            if (tid && typeof tid.unref === 'function') tid.unref()
          }
          return { ok: true }
        })
        .catch((error) => {
          if (submitLock.key === pendingKey) submitLock.active = false
          const reason = String((error && error.message) || error || '应答失败')
          setStatus({ key: pendingKey, status: 'failed', error: reason })
          return { ok: false, code: 'NATIVE_PENDING_ANSWER_FAILED', reason }
        })
    }
    const entry = {
      eventId: pendingKey,
      kind: pending.kind === 'approval' ? 'approval' : 'question',
      status: effectiveStatus.status,
      error: effectiveStatus.error,
      title:
        pending.kind === 'approval'
          ? pending.toolName || '审批请求'
          : pending.kind === 'plan-review'
            ? '计划确认'
            : '宿主提问',
      detail: pending.kind === 'approval' ? nativeReason(pending) : '',
      request: { questions },
      mirror: true,
    }
    return h(
      'div',
      { className: 'fm-ai-native-pending' },
      h(InteractiveCard, { entry, respond, mirror: true, autoReject, countdown, onAttend }),
    )
  }

  return NativePendingCard
}
