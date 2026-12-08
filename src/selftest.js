/**
 * Self-test component. Ships inside the plugin but is inert unless switched on:
 *
 *   localStorage.setItem('dsh-file-manager.selftest', 'on')  // then reload
 *
 * It drives the UI through the same internals the app uses, works only inside a
 * throwaway temp directory, and always cleans up.
 */

export function selftestEnabled() {
  try {
    return localStorage.getItem('dsh-file-manager.selftest') === 'on'
  } catch (error) {
    return false
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runSelfTest(api) {
  const results = []
  const record = (name, pass, detail) => {
    results.push({ name, pass: Boolean(pass), detail: detail === undefined ? '' : String(detail) })
  }
  let openedId = null
  try {
    const prepared = await api.rpc('selftestPrepare')
    const dir = prepared && prepared.dir ? prepared.dir : ''
    record('prepare', Boolean(dir), dir)
    if (!dir) throw new Error('no fixture directory')

    api.openWindow(dir)
    await sleep(700)
    const win = api.findWindow(dir)
    record('open-window', Boolean(win), win ? win.id : 'missing')
    if (!win) throw new Error('window missing')
    openedId = win.id
    const entries = win.entries || []
    record('entries-listed', entries.length === 4, entries.length)

    const node = api.bodyNode(win.id)
    record('body-node', Boolean(node))
    if (node) {
      const rect = node.getBoundingClientRect()
      node.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: rect.left + 6, clientY: rect.top + 6 }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, clientX: rect.left + 180, clientY: rect.top + 180 }),
      )
      await sleep(80)
      window.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, clientX: rect.left + 180, clientY: rect.top + 180 }),
      )
      await sleep(120)
      const selected = (api.state().selection || []).length
      record('marquee-selects', selected > 0, selected)

      node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      const retained = (api.state().selection || []).length
      record('marquee-selection-retained', retained === selected && selected > 0, retained)
    }

    const before = (api.state().toasts || []).length
    api.setTip('自检提示')
    record('toast-pushed', (api.state().toasts || []).length > before, (api.state().toasts || []).length)

    record(
      'entry-paths',
      entries.some((entry) => api.samePath(entry.path, dir + '\\alpha.txt')),
      entries.length,
    )

    // M6.1: file references attached to the next message.
    if (openedId) {
      const fileA = dir + '\\alpha.txt'
      const fileB = dir + '\\beta.txt'
      api.addAiReferences(openedId, [fileA, fileA])
      const afterAdd = (api.state().windows.find((win) => win.id === openedId).composer.references || []).length
      record('reference-added', afterAdd === 1, afterAdd)

      api.addAiReferences(openedId, [fileB])
      const afterSecond = (api.state().windows.find((win) => win.id === openedId).composer.references || []).length
      record('reference-appended', afterSecond === 2, afterSecond)

      api.removeAiReference(openedId, fileA)
      const afterRemove = (api.state().windows.find((win) => win.id === openedId).composer.references || []).length
      record('reference-removed', afterRemove === 1, afterRemove)
    }
  } catch (error) {
    record('suite-error', false, String((error && error.message) || error))
  } finally {
    try {
      if (openedId) api.closeWindow(openedId)
      await api.rpc('selftestCleanup', { disarm: true })
      record('cleanup', true)
    } catch (error) {
      record('cleanup', false, String((error && error.message) || error))
    }
    const failed = results.filter((item) => !item.pass)
    api.trace('selftest', { passed: results.length - failed.length, failed: failed.length, results })
    api.setTip('自检：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败')
  }
}
