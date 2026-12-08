// Optional component: image thumbnails. Toggling it off leaves glyph icons and
// never touches files.
import { setThumbsActive } from './thumbs.js'

export function apply() {
  setThumbsActive(true)
}
