import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const KILL_SWITCH = path.join(here, '..', '.thumbs-off')

/** Diagnostic switch: a marker file disables sharp entirely, no rebuild needed. */
export function thumbsKilled() {
  try {
    return fs.existsSync(KILL_SWITCH)
  } catch (error) {
    return false
  }
}
