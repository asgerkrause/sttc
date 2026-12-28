const form = document.querySelector('form')
if (form) {
  const send = form.querySelector('button')
  const message = form.querySelector('output')
  form.onsubmit = async (event) => {
    event.preventDefault()
    if (send.disabled) return
    send.disabled = true
    message.value = ''
    try {
      const response = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)) })
      if (!response.ok) throw new Error('Submission failed')
      message.value = (await response.json()).receipt
    } catch {
      message.value = 'Try again'
      send.disabled = false
      send.focus()
      return
    }
    send.textContent = 'Sent'
    form.querySelector('input').readOnly = true
    message.tabIndex = -1
    message.focus()
    navigator.sendBeacon('/events', 'lead')
  }
  send.disabled = false
}
