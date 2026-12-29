const form = document.querySelector('form')
if (form) {
  const button = form.querySelector('button')
  const email = form.querySelector('input')
  const status = form.querySelector('output')
  form.onsubmit = async (event) => {
    event.preventDefault()
    if (button.disabled) return
    button.disabled = true
    status.value = 'Booking…'
    try {
      const response = await fetch(form.action, { method: 'POST', body: new URLSearchParams({ email: email.value }) })
      if (!response.ok) throw new Error('Rejected')
    } catch {
      status.value = 'Could not book. Try again.'
      button.disabled = false
      button.focus()
      return
    }
    email.readOnly = true
    status.value = 'Call booked.'
    status.focus()
    window.dispatchEvent(new Event('studio:booked'))
  }
  button.disabled = false
}
