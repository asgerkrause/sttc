# Publish a story and test signup and booking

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
  <p><a href="/booking/">Book a reading</a></p>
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

## Add the forms

Copy the [component](../examples/forms/Signup.html) into your project. Its lifecycle script handles both forms. Keep `src/app.ts` unchanged.

```sh
cp node_modules/@byak/sttc/framework/docs/examples/forms/Signup.html src/components/Signup.html
```

`src/pages/booking.html`

```html
<head>
  <SEO title="Rail notes readings" description="Choose a morning or evening reading of Rail notes." />
</head>
<Section id="readings" c="sm">
  <h1>Rail notes readings</h1>
  <Signup booking="true" />
</Section>
```

## Rehearse on loopback

Use synthetic addresses only. The [local server](../examples/forms/server.ts) serves the build and validates submissions in memory. A receipt means the rehearsal server accepted the fields. It sends no mail and books no seats.

```sh
bun run build
bun node_modules/@byak/sttc/framework/docs/examples/forms/server.ts
```

Open the printed loopback URL and follow either link. On the destination page, paste this [event listener](./runtime.md) into the browser console.

```js
document.addEventListener('snz:track', event => console.log(event.detail))
```

1. Tab to the email field. Press Enter with an empty or malformed address. Focus stays on the invalid field.
2. Enter `other@example.test`. Booking also requires a session. Tab to the picker and use the arrow keys to choose one.
3. Submit. The server rejects the address with HTTP 422. Check the live message, preserved fields and focus on **Try again**.
4. Shift+Tab back and change the address to `reader@example.test`. To test network failure, go offline in developer tools, submit and restore the connection.
5. Press Enter on **Try again**. Expect focus on the receipt and one `signup_confirmed` or `booking_confirmed` event with empty data. Repeat on the other route.

The status starts empty. Keep pending, failure and receipt text in the lifecycle script so discovery never presents those states as page content.

## Connect your service

You own the endpoints. Replace the form actions and session choices to match your service. STTC preview and static hosting alone cannot process POSTs. Keep credentials on the server.

Both endpoints take URL-encoded `email`. Booking also takes `session`. Validate fields, reject duplicates and unexpected input, and check availability on the server. Return 422 for invalid details. Send HTTP 201 with `{"confirmed":"signup"}` or `{"confirmed":"booking"}` only after durable acceptance. A queued response or missing receipt leaves the form retryable.

The button blocks repeat submits in this page. A lost response can still cause a second POST. Before launch, enforce idempotency on the server, for example with a unique subscription per list and address or reservation per reading, session and attendee. Return the original receipt on retry. Deduplicate downstream work in the same transaction. Keep submitted values out of tracking.

## Rename and verify

Stop the rehearsal server. Change only `title` in `src/data/story.json` to `Dawn on the bridge`. Run `bun run build` again. Check the home link, story heading, browser title and Open Graph title. Look for the new title in `dist/routes/night-train.md`, `dist/routes/night-train.json` and `dist/llms.txt`, and the unchanged URL in `dist/sitemap.xml`.

Replace the starter name, description, URL and share image with owner-approved values. Run `bun run typecheck` separately, then `bunx --no-install sttc verify --launch --json`. The unchanged starter fails launch. Verification runs trusted loaders, publishes the checked production build locally and audits discovery and feeds. A failed audit leaves that build in place.

Require both exits zero and one [v1 verification result](./cli-output.md#verify-a-production-handoff) with success, empty errors, a warnings array, `published: true` and completed route and post counts. Review each warning. Run `bun run preview` and open the story and booking routes directly in a browser. Check the renamed heading, links and keyboard access. Leave claims, delivery and deployment approval with the owner.
