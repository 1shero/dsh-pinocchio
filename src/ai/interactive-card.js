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
  setQuestionCustom,
  toggleQuestionOption,
} from './interactive.js'

const INTENT_LABELS = Object.freeze({
  'plan-review': '计划确认',
  approval: '审批确认',
})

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
    // Draft transitions are pure functions from interactive.js, so the option,
    // custom-text and submit paths are covered by Node tests without React.
    const [draft, setDraft] = React.useState(() => createQuestionDraft(entry && entry.request))
    const busy = entry.status === 'submitting'
    const status = busy ? '发送中…' : entry.status === 'failed' ? entry.error || '上一次应答失败，可重试' : ''
    const send = (outcome) => {
      if (busy) return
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
      return h(
        'div',
        {
          className: 'fm-ai-card fm-ai-approval',
          'data-event-id': entry.eventId,
          'data-interactive-kind': 'approval',
          'data-interactive-status': entry.status,
          'aria-busy': busy ? 'true' : 'false',
        },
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
            '拒绝',
          ),
        ),
      )
    }

    const questions = Array.isArray(entry.request && entry.request.questions) ? entry.request.questions : []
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
    return h(
      'div',
      {
        className: 'fm-ai-card fm-ai-question' + (intent ? ' fm-ai-intent-' + intentClass(intent) : ''),
        'data-event-id': entry.eventId,
        'data-interactive-kind': 'question',
        'data-interactive-status': entry.status,
        'data-intent': intent || undefined,
        'data-question-count': questions.length,
        'aria-busy': busy ? 'true' : 'false',
      },
      h('div', { className: 'fm-ai-card-title' }, entry.title || '提问'),
      intent ? h('div', { className: 'fm-ai-card-intent' }, intentLabel(intent)) : null,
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
                      onClick: () => setDraft((previous) => toggleQuestionOption(previous, question, option.label)),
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
            onChange: (event) => setDraft((previous) => setQuestionCustom(previous, question.id, event.target.value)),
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
    if (submitLock.key !== pendingKey) {
      submitLock.key = pendingKey
      submitLock.active = false
    }
    const effectiveStatus =
      status && status.key === pendingKey ? status : { key: pendingKey, status: 'pending', error: '' }
    if (status && status.key !== pendingKey) {
      setStatus(effectiveStatus)
    }
    const questions = Array.isArray(pending && pending.questions) ? pending.questions : []
    const busy = effectiveStatus.status === 'submitting'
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
    return h('div', { className: 'fm-ai-native-pending' }, h(InteractiveCard, { entry, respond, mirror: true }))
  }

  return NativePendingCard
}
