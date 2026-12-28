# Publish a story and test a signup

Start in a fresh site after `bunx @byak/sttc@latest create my-site`, `cd my-site` and `bun install`. Copy each block into the named file, creating directories as needed. Keep the starter shell, styles and **required** `src/pages/404.html`. Its section ID and link home give missing URLs a way back. The build writes `dist/404.html`.

## Share the title

`src/data/story.json`

```json
{ "title": "The night train to Malmö" }
```

`src/pages/index.html`

```html
<head>
  <SEO title="Rail notes" description="Field notes from overnight train journeys across Scandinavia." />
</head>
<script type="application/json" data-snz src="story.json"></script>

<Section id="stories" c="sm">
  <h1>Rail notes</h1>
  <p><a href="/night-train/">{{title}}</a></p>
</Section>
```

`src/pages/night-train.html`

```html
<head>
  <SEO title="{{title}}" description="Crossing the bridge at dawn in a sleeper carriage." />
</head>
<script type="application/json" data-snz src="story.json"></script>

<Section id="night-train" c="sm">
  <h1>{{title}}</h1>
  <p>At five the wheels went quiet. We were on the bridge, with water on both sides and Sweden just ahead.</p>
  <Signup />
</Section>
```

Both routes read the same JSON at build time. The filename keeps the URL stable when you rename the story.

## Test a signup without sending mail

This synthetic endpoint runs in memory. It returns 503 on the first valid attempt and 201 on retry. It sends and stores nothing. Use only a test address. Keep the behavior in the component script, where `el` is the form. Leave `src/app.ts`, the shared browser entry, available for site-wide code such as a [tracking subscriber](./runtime.md).

`src/components/Signup.html`

```html
<!-- @desc Local signup rehearsal. -->
<form class="s" method="post">
  <h2>Get the next story</h2>
  <label for="email">Email address (required)</label>
  <input id="email" name="email" type="email" autocomplete="email" required>
  <p role="status"></p>
  <button type="submit" disabled>Subscribe</button>
  <noscript>Enable JavaScript to try this demo.</noscript>
</form>

<style>
  #night-train form { max-width: 40ch; }
  #night-train button { background: var(--text); color: var(--canvas); outline-color: var(--text); text-align: center; }
</style>

<script>
const button = el.querySelector('button')
const status = el.querySelector('[role="status"]')
let attempts = 0
async function send() {
  return new Response(null, { status: ++attempts === 1 ? 503 : 201 })
}
async function submit(event) {
  event.preventDefault()
  if (button.disabled) return
  button.disabled = true
  status.textContent = 'Signing up…'
  try {
    const response = await send()
    if (!response.ok) throw new Error('Signup failed')
  } catch {
    status.textContent = 'Could not sign up. Try again with the same address.'
    button.textContent = 'Try again'
    button.disabled = false
    button.focus()
    return
  }
  el.querySelector('input').readOnly = true
  button.textContent = 'Subscribed'
  status.textContent = 'Demo signup confirmed. No email was sent.'
  window.snz.track('signup_confirmed')
}
el.addEventListener('submit', submit)
button.disabled = false
return () => el.removeEventListener('submit', submit)
</script>
```

Run `bun run build` and `bun run preview`. Open `http://127.0.0.1:4173/`, follow the story link and paste this listener into the browser console on the story page.

```js
document.addEventListener('snz:track', event => console.log(event.detail))
```

Submit an empty or malformed address. The browser should focus the invalid field. Submit `reader@example.test` and check that the address survives the error. Select **Try again**. Expect a receipt and exactly one `signup_confirmed` event, with no email address. Reload to reset the demo.

## Rename and verify

Stop preview. Change only `title` in `src/data/story.json` to `Dawn on the bridge`. Run `bun run build` again. Check the home link, story heading, browser title and Open Graph title. Look for the new title in `dist/routes/night-train.md`, `dist/routes/night-train.json` and `dist/llms.txt`, and the unchanged URL in `dist/sitemap.xml`.

Before launch, replace `send()` with a POST to your own service, validate on the server and confirm delivery before counting a conversion. Replace the demo receipt and test failure and retry against that service. STTC supplies no delivery service or analytics provider.

Replace the starter name, description, URL and share image with real values. Run `bun run doctor -- --launch` for typechecking and [launch checks](./deploy-and-launch.md). The unchanged starter placeholders should fail this gate. For a machine-readable check, unset `SNZ_DEV` and run `bun run check --json --launch`. Require exit code zero and a successful JSON result.
