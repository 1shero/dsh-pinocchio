// Window geometry is pure maths, so it is tested without a DOM.
import { maximizeBounds, restoreBounds } from '../src/window-geometry.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

{
  const rect = maximizeBounds(1200, 800)
  check('inset-left', rect.x === 8, rect)
  check('inset-top', rect.y === 8, rect)
  check('fills-width', rect.w === 1184, rect)
  check('fills-height', rect.h === 784, rect)
}

{
  // A tiny canvas must not produce a negative or unusable window.
  const rect = maximizeBounds(200, 100)
  check('min-width', rect.w === 320, rect)
  check('min-height', rect.h === 240, rect)
  check('still-inset', rect.x === 8 && rect.y === 8, rect)
}

{
  // Missing canvas size falls back instead of producing NaN.
  const rect = maximizeBounds(undefined, undefined)
  check('fallback-finite', Number.isFinite(rect.w) && Number.isFinite(rect.h), rect)
}

{
  const restored = restoreBounds({ x: 100, y: 120, w: 640, h: 420 }, { x: 0, y: 0, w: 800, h: 600 })
  check('restore-saved', restored.x === 100 && restored.w === 640, restored)
  const fallback = restoreBounds(null, { x: 40, y: 50, w: 500, h: 400 })
  check('restore-fallback', fallback.x === 40 && fallback.h === 400, fallback)
}

if (failures.length > 0) {
  console.error('window geometry smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('window geometry smoke: ' + passed + ' checks passed')
