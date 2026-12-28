// Imported by the site only. Read public labels, never subtree text, URLs or form values.
const excluded = '[hidden], [inert], [aria-hidden="true" i], [data-agent-hidden], [data-agent-secret]'
const controls = 'button[data-snz-agent][aria-controls]:not([data-snz-ignore])'

/** @param {Element} element */
function publicName(element) {
  if (
    element.closest(excluded + ', :disabled, [aria-disabled="true" i]') ||
    !element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })
  )
    return
  return element.getAttribute('aria-label')?.trim() || undefined
}

/** @param {import("./agent.js").AgentOptions} options */
export function createAgent({ allow } = {}) {
  /** @type {WeakMap<Element, {panel: Element, id: string, name: string, open: boolean, ref: string}>} */
  const identities = new WeakMap()

  function disclosures() {
    const entries = []
    // showModal() makes the rest of the document inert without an inert attribute.
    const modals = document.querySelectorAll('dialog:modal')
    if (modals.length > 1) return []
    const scope = modals[0] ?? document
    for (const button of scope.querySelectorAll(controls)) {
      if (!(button instanceof HTMLButtonElement)) continue
      const name = publicName(button)
      const id = button.getAttribute('aria-controls')
      const state = button.getAttribute('aria-expanded')
      if (!name || !id || /\s/.test(id) || (state !== 'true' && state !== 'false')) continue
      const targets = document.querySelectorAll(`[id="${CSS.escape(id)}"]`)
      const panel = targets[0]
      if (
        targets.length !== 1 ||
        !scope.contains(panel) ||
        panel.contains(button) ||
        button.contains(panel) ||
        panel.closest(excluded)
      )
        continue
      const open = state === 'true'
      let identity = identities.get(button)
      if (
        !identity ||
        identity.panel !== panel ||
        identity.name !== name ||
        identity.open !== open ||
        identity.id !== id
      ) {
        identity = { panel, name, open, id, ref: crypto.randomUUID() }
        identities.set(button, identity)
      }
      entries.push({ button, panel, name, open, ref: identity.ref })
    }
    return entries
  }

  function snapshot() {
    return disclosures().map(({ ref, name, open, panel }) => ({
      ref,
      name,
      open,
      links: open
        ? Array.from(panel.querySelectorAll('a[href][data-snz-agent]'), publicName).filter(
            (name) => typeof name === 'string',
          )
        : [],
    }))
  }

  /** @param {string} name */
  function query(name) {
    return snapshot().filter((entry) => entry.name === name)
  }

  /** @param {import("./agent.js").Step} step */
  async function act(step) {
    if (
      !step ||
      typeof step !== 'object' ||
      Object.keys(step).length !== 2 ||
      !Object.hasOwn(step, 'ref') ||
      !Object.hasOwn(step, 'action')
    )
      return false
    const { ref, action } = step
    if (typeof ref !== 'string' || (action !== 'open' && action !== 'close') || !allow) return false
    const open = action === 'open'
    const resolve = () => {
      const entries = disclosures()
      const match = entries.find((entry) => entry.ref === ref)
      if (
        !match ||
        match.open === open ||
        entries.some((other) => other !== match && (other.name === match.name || other.panel === match.panel))
      )
        return
      return match
    }
    const match = resolve()
    if (!match) return false
    const detail = Object.freeze({ ref, action, name: match.name, source: 'agent' })
    try {
      if ((await allow(detail)) !== true || !resolve()) return false
    } catch {
      return false
    }
    const event = new CustomEvent('snz:before-disclosure', { detail, bubbles: true, cancelable: true })
    if (!match.button.dispatchEvent(event) || !resolve()) return false
    const restoreFocus = !open && match.panel.contains(document.activeElement)
    identities.delete(match.button)
    match.button.setAttribute('aria-expanded', String(open))
    if (restoreFocus) match.button.focus()
    return true
  }

  return { snapshot, query, act }
}
