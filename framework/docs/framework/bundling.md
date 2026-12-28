# Lazy browser imports

Use a literal dynamic import in `src/app.ts` or `src/app.js` to defer a module until a visitor needs it.

```ts
document.querySelector('#book')?.addEventListener('click', async () => {
  const { openBooking } = await import('./lib/booking')
  openBooking()
})
```

STTC keeps the import lazy when it bundles the app and again when it adds shell, component and route scripts. The browser resolves chunk URLs relative to the importing module, including on nested routes. Imports of the same URL share one module instance per document.

## When splitting is unsafe

STTC checks each output in both bundle passes. It retries the affected pass without splitting in these cases.

- A static import joins local chunks and either side contains multiple modules, the importer needs multiple local chunks, or it also imports an external script statically. Bun can change setup order in these cases.
- A module dynamically imports itself or another module in the same output. Bun can generate a call to an undefined function.
- Bun generates a separate CSS chunk for a dynamic import, which would leave a reference to a temporary stylesheet.

The retry can put other lazy modules from that pass in the initial download. External imports alone and dynamic cycles across separate chunks can stay split. Keep deferred features independent of startup code and use the project CSS entry for styles.

## Deploy the bundles

Deploy the entire `dist/assets/js/` directory. STTC writes `app.<hash>.js` and any `app-chunk.<hash>.js` files there. Identical builds keep the same URLs across temporary build directories. Changes to a dependency invalidate the chunks that import it and the app entry. A rebuild removes obsolete bundles.

## Measure the tradeoff

Run `bun run browser:install` once, then `bun framework/tests/browser/lazy.ts`. The synthetic fixture loads `/docs/` with reduced motion and activates a button twice by keyboard. The check requires one deferred request and one module evaluation.

The report sums the gzip sizes of requested JS files. It separates initial app bytes, all JS through idle, extra bytes on first activation and total JS through both activations. The first activation time includes local preview and browser automation until the button label changes. Deferring a module can reduce initial transfer while adding a network round trip to that interaction.
