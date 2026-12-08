/**
 * Lazy-loaded Wave 1.5 Organize / Resegment History modal dialog.
 * Offloaded into `client-ui-overlays.js` to keep eager `client.js` lean.
 * Layer 2 (ai): zero module-level mutable state.
 */
export function createPhaseOrganizeModal({ h }) {
  function PhaseOrganizeModal(props) {
    const organizeModal = props.organizeModal
    const sessionId = props.sessionId
    if (!organizeModal || !sessionId) return null
    const sessionPhases = Array.isArray(props.sessionPhases) ? props.sessionPhases : []
    const effectivePhaseChaptersEnabled = props.effectivePhaseChaptersEnabled !== false
    const setOrganizeModal = typeof props.setOrganizeModal === 'function' ? props.setOrganizeModal : () => {}
    const onSubmit = typeof props.onSubmit === 'function' ? props.onSubmit : () => {}

    return h(
      'div',
      {
        className: 'fm-phase-modal-backdrop',
        'data-phase-modal': organizeModal.mode,
        tabIndex: -1,
        onKeyDown: (event) => {
          if (event && event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            setOrganizeModal(null)
          }
        },
        onClick: (event) => {
          if (event && event.target === event.currentTarget) setOrganizeModal(null)
        },
      },
      h(
        'div',
        {
          className: 'fm-phase-modal-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label':
            organizeModal.mode === 'resegment'
              ? '重划章节'
              : effectivePhaseChaptersEnabled
                ? '整理历史（压缩 + 划分章节）'
                : '批量压缩历史',
        },
        h(
          'div',
          { className: 'fm-phase-modal-head' },
          h('strong', null, organizeModal.mode === 'resegment' ? '整理 / 重划章节' : '高精度 Agent 章节整理'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-icon-btn',
              'aria-label': '关闭',
              onClick: () => setOrganizeModal(null),
            },
            '×',
          ),
        ),
        h(
          'div',
          { className: 'fm-phase-modal-body' },
          h(
            'div',
            { className: 'fm-phase-modal-hint' },
            `使用高思考只读 Agent 结合完整用户输入与 AI 首段思考链语义分块（约 ${Math.max(1, organizeModal.estimatedTotal)} 轮），不确定时自动查阅 AI 原文；失败或取消绝不清空原有章节。`,
          ),
          sessionPhases.length > 0
            ? h(
                'label',
                { className: 'fm-phase-modal-opt' },
                h('input', {
                  type: 'radio',
                  name: 'fm-org-scope-' + sessionId,
                  checked: organizeModal.scope === 'incremental',
                  onChange: () => setOrganizeModal((m) => (m ? Object.assign({}, m, { scope: 'incremental' }) : m)),
                }),
                h('span', null, '仅续分未闭合轮次（防漂移，不重划前面已定章节）'),
              )
            : null,
          h(
            'label',
            { className: 'fm-phase-modal-opt' },
            h('input', {
              type: 'radio',
              name: 'fm-org-scope-' + sessionId,
              checked: organizeModal.scope === 'all',
              onChange: () => setOrganizeModal((m) => (m ? Object.assign({}, m, { scope: 'all' }) : m)),
            }),
            h('span', null, '整理全部历史轮次'),
          ),
          h(
            'label',
            { className: 'fm-phase-modal-opt' },
            h('input', {
              type: 'radio',
              name: 'fm-org-scope-' + sessionId,
              checked: organizeModal.scope === 'recent',
              onChange: () => setOrganizeModal((m) => (m ? Object.assign({}, m, { scope: 'recent' }) : m)),
            }),
            h('span', null, '仅整理最近'),
            h('input', {
              type: 'number',
              min: 2,
              max: 200,
              className: 'fm-phase-modal-num',
              value: organizeModal.recentCount,
              onChange: (event) => {
                const val = Number(event && event.target ? event.target.value : 20) || 20
                setOrganizeModal((m) => (m ? Object.assign({}, m, { scope: 'recent', recentCount: val }) : m))
              },
            }),
            h('span', null, '轮'),
          ),
          h(
            'label',
            { className: 'fm-phase-modal-opt' },
            h('input', {
              type: 'radio',
              name: 'fm-org-scope-' + sessionId,
              checked: organizeModal.scope === 'range',
              onChange: () => setOrganizeModal((m) => (m ? Object.assign({}, m, { scope: 'range' }) : m)),
            }),
            h('span', null, '从第'),
            h('input', {
              type: 'number',
              min: 1,
              max: 2000,
              className: 'fm-phase-modal-num',
              value: organizeModal.fromTurn,
              onChange: (event) => {
                const val = Number(event && event.target ? event.target.value : 1) || 1
                setOrganizeModal((m) => (m ? Object.assign({}, m, { scope: 'range', fromTurn: val }) : m))
              },
            }),
            h('span', null, '轮起至最新轮'),
          ),
          effectivePhaseChaptersEnabled
            ? h(
                'label',
                { className: 'fm-phase-modal-opt is-check' },
                h('input', {
                  type: 'checkbox',
                  checked: organizeModal.preserveManualLocks !== false,
                  onChange: (event) => {
                    const checked = Boolean(event && event.target && event.target.checked)
                    setOrganizeModal((m) => (m ? Object.assign({}, m, { preserveManualLocks: checked }) : m))
                  },
                }),
                h('span', null, '保留我手工锁定与修改的边界和标题'),
              )
            : null,
        ),
        h(
          'div',
          { className: 'fm-phase-modal-foot' },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-phase-btn',
              onClick: () => setOrganizeModal(null),
            },
            '取消',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-phase-btn is-primary',
              'data-phase-modal-confirm': '1',
              onClick: onSubmit,
            },
            organizeModal.mode === 'resegment' ? '开始重划' : '开始整理',
          ),
        ),
      ),
    )
  }

  return { PhaseOrganizeModal }
}
