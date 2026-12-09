// Focus shows only to the keyboard, and only while it is being used to move: Tab, the arrows, Home and End, Page Up and
// Page Down. A click leaves no ring (the browser sees to that), and neither does a key pressed after it that isn't a
// move: Escape closing a menu or a dialog hands focus back to what opened it, which would otherwise wear a ring nobody
// asked for. The stylesheet (styles/app.css, data-focus-quiet) hides the ring until the next move.
const MOVES = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])
export function watchFocusRing(root: HTMLElement = document.documentElement) {
  document.addEventListener('keydown', event => { root.toggleAttribute('data-focus-quiet', !MOVES.has(event.key)) }, true)
}
