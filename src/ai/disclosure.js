// Shared disclosure wrapper aligned with native DeepSeek Harness `DisclosureRow`.
//
// Reuse strategy:
// - When running inside live DSH with `@deepseek-ai/dsh-client-ui-primitives`
//   and the caller supplies structured props (`title`, `icon`), renders DSH's own
//   `DisclosureRow` directly (native 24px row, in-place hover chevron swap,
//   `TextShimmer`, keyboard activation, `aria-expanded`, native CSS module).
// - Otherwise (Node smoke tests, legacy `summary` callers, or hosts without
//   `ui-primitives`), renders native `<details>`/`<summary>` with the same
//   single 16x16 leading icon/chevron swap box, synchronized `aria-expanded`,
//   `data-open`, and zero click/keydown interception.
//
// Hooks are called in a stable order on every render. Zero module-level state.
import { createDshPrimitives } from './dsh-primitives.js'

export function createDisclosure(deps) {
  const h = deps.h
  const React = deps.React
  const primitives = deps.primitives || createDshPrimitives({ h, React, uiPrimitives: deps.uiPrimitives })
  const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

  function Disclosure(props) {
    const isControlled = typeof props.controlledOpen === 'boolean'
    const initiallyOpen = isControlled ? props.controlledOpen : props.open === true
    const [open, setOpen] = React.useState(initiallyOpen)
    const effectiveOpen = isControlled ? props.controlledOpen : open
    const openRef = React.useRef(open)
    openRef.current = open
    const ref = React.useRef(null)
    const onOpenChangeRef = React.useRef(props.onOpenChange)
    onOpenChangeRef.current = props.onOpenChange

    const expandable = props.expandable !== false
    const useNative = Boolean(
      primitives.DisclosureRow &&
      props.useNative !== false &&
      typeof props.title === 'string' &&
      props.summary === undefined,
    )

    // Sync from the DOM `<details>` element when using the fallback path.
    // Hook is always registered so hook order never changes between renders.
    useLayoutEffect(() => {
      if (useNative) return undefined
      const node = ref.current
      if (!node || typeof node.addEventListener !== 'function') return undefined
      if (isControlled && Boolean(node.open) !== props.controlledOpen) {
        node.open = props.controlledOpen
      }
      const sync = () => {
        const next = Boolean(node.open)
        if (openRef.current !== next) {
          openRef.current = next
          setOpen(next)
          if (typeof onOpenChangeRef.current === 'function') {
            onOpenChangeRef.current(next)
          }
        }
      }
      node.addEventListener('toggle', sync)
      sync()
      return () => {
        if (typeof node.removeEventListener === 'function') node.removeEventListener('toggle', sync)
      }
    }, [useNative, isControlled, props.controlledOpen])

    const attrs = Object.assign({}, props.attributes, {
      className: props.className,
      'data-open': effectiveOpen ? 'true' : 'false',
    })
    if (props.rowKind) attrs['data-row-kind'] = props.rowKind

    if (useNative) {
      const toggle = () => {
        if (!expandable) return
        const next = !effectiveOpen
        setOpen(next)
        if (typeof onOpenChangeRef.current === 'function') onOpenChangeRef.current(next)
      }
      return h(
        'div',
        attrs,
        h(
          primitives.DisclosureRow,
          {
            icon: props.icon || null,
            title: props.title,
            open: expandable && effectiveOpen,
            expandable,
            running: props.running === true,
            expandOnRowClick: true,
            previewChevron: props.previewChevron !== false && expandable,
            keepContentWhenOpen: props.keepContentWhenOpen === true,
            collapsedContent: props.collapsedContent || null,
            className: props.innerClassName,
            rowClassName: props.rowClassName,
            leadingClassName: props.leadingClassName,
            titleClassName: props.titleClassName,
            onToggle: toggle,
          },
          effectiveOpen && props.children !== undefined ? props.children : null,
        ),
      )
    }

    // Fallback `<details>` / `<summary>` path: native browser semantics +
    // in-place 16x16 leading box swapping icon -> chevron-down on hover and
    // chevron-up while open (no side-by-side triangle + glyph).
    attrs.ref = ref
    if (initiallyOpen) attrs.open = true

    const hasStructuredSummary = typeof props.title === 'string' && props.summary === undefined
    let summaryChildren
    if (hasStructuredSummary) {
      const chevronGlyph = effectiveOpen ? 'chevron-up-outline' : 'chevron-down-outline'
      const leading = h(
        'span',
        { className: 'fm-ai-lead', 'aria-hidden': 'true' },
        props.icon ? h('span', { className: 'fm-ai-lead-icon' }, props.icon) : null,
        expandable
          ? h('span', { className: 'fm-ai-lead-chevron fm-ai-chevron' }, primitives.renderIcon(chevronGlyph, 14))
          : null,
      )
      const showCollapsed = props.keepContentWhenOpen === true || !effectiveOpen
      const titleNode = h('span', { className: props.titleClassName || 'fm-ai-disclosure-title' }, props.title)
      summaryChildren = [
        leading,
        h(
          primitives.TextShimmer,
          { active: props.running === true, className: 'fm-ai-disclosure-content' },
          titleNode,
          showCollapsed ? props.collapsedContent || null : null,
        ),
      ]
    } else {
      const summary = props.summary === undefined ? props.label : props.summary
      const summaryNodes = Array.isArray(summary) ? summary : [summary]
      summaryChildren = [h('span', { className: 'fm-ai-chevron', 'aria-hidden': 'true' }), ...summaryNodes]
    }

    return h(
      'details',
      attrs,
      h(
        'summary',
        {
          className: props.summaryClassName,
          'aria-expanded': effectiveOpen ? 'true' : 'false',
          'data-disclosure-summary': 'true',
          'data-expandable': expandable ? 'true' : 'false',
        },
        ...summaryChildren,
      ),
      props.children === undefined ? null : props.children,
    )
  }

  return Disclosure
}
