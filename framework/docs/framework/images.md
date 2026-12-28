# Images

Place unique image masters in `src/images/` or a configured PagesCMS media input. Supported masters are JPEG, PNG, and WebP. `Bun.Image` encodes them before any file copy runs.

```html
<Image src="hero" alt="Product interface" max="1600" quality="82" />
```

The `Image` component is compiler-assisted. Build output includes:

- canonical `/assets/images/hero.webp`;
- responsive width variants;
- intrinsic width and height;
- native `srcset`, `sizes`, `loading`, and `decoding` attributes;
- `fetchpriority="high"` for eager images.

The starter wraps the image in an aspect-ratio box. Projects own its CSS.

## Choosing a candidate

The default `sizes="100vw"` tells the browser the image fills the viewport. For a card that stops growing at 640 CSS pixels, describe that layout explicitly.

```html
<Image src="hero" alt="Product interface" sizes="(max-width: 640px) 100vw, 640px" preview="true" />
```

Use `50vw` for half the viewport. A percentage such as `50%` or a bare width such as `640` can make the browser fall back to the full viewport. Build and check warn about common invalid lengths only when the image has a `srcset`. They preserve the authored value. It does not evaluate your CSS. Check `currentSrc` in a fresh browser tab at each target width and pixel density.

## Optional preview

`preview="true"` puts a small WebP data URL in the image’s inline background. Its long edge is at most 10 pixels. Enable previews only when the loaded image fills its box, as in the starter. The background stays in place after loading and can show through padding or letterboxing with `object-fit: contain`. STTC skips WebPs with alpha so transparent pixels stay clear. Sites with a restrictive content security policy need to allow the inline style and data images to see the preview.

The build caches one preview per master alongside the encode metadata. Only opted-in uses include its bytes, even when several tags share a master. Omitting `preview` adds no preview encode, markup, script or request. Existing projects with an explicit Image attribute contract can add `@attr preview=[true|false] Inline a small preview.` to opt in.

## Encoding and caching

`max` caps the long edge and `quality` sets the WebP quality. The defaults are 1200 and 82. STTC uses the largest `max` and `quality` requested for a master across the shell, pages, components, content templates, `{#each}` loops, and Markdown. When the largest responsive variant uses the same long edge as the main image, STTC writes both files from one WebP encode. A render without them counts as 1200 and 82. When a tag sets its own `max` or `quality`, the build composes the routes once before encoding to find these values. The values themselves must be written out on an `<Image src="name">` in the shell, a page, a component, or a content template. The build fails on a `max` or `quality` forwarded through a wrapper component, or written only in Markdown, unless such a tag for the same image has at least that value.

Logical names are basenames without extension and must be unique across image source roots. `alt` is required; `alt=""` is valid for decorative images. `responsive="false"` omits srcset.

`src/images/og.png` emits `/assets/og.webp` and a PNG fallback. Set `image` in `site.json` or override it per route with `<SEO image="/assets/images/page.webp" />`. `ogImage` remains a compatibility alias.

Build validates authored public image references and fails missing or duplicate assets with source hints. The build prunes stale output under `dist/assets/images/` by what the encode sidecars account for, so a master such as `photo-2024.jpg` keeps its output on every build. Encode sidecars live in `node_modules/.cache/sttc/` (`images/` for masters, `og.json` for the OG image), never in `dist/`. Vercel keeps `node_modules` in its build cache, so sidecars survive deploys there; `dist/` ships no `.meta` directory. A sidecar holds a hash of the files it describes, so the build encodes a master again when the files in `dist/` are not the ones the sidecar was written for, for example after a failed build.

Variants are named `hero-640.webp`. When another master is itself called `hero-640`, the variant becomes `hero-640w.webp`.

SVG files under `src/images/` are copied as they are, subfolders included.

## Public media

`Video` emits native video markup:

```html
<Video src="/assets/videos/demo.mp4" title="Product demonstration" controls />
```

Files under `src/videos/` copy to `/assets/videos/`; files under `src/files/` copy to `/assets/files/`. Anything in these roots is public, so keep private drafts out of them. Build validates authored references to `/assets/images/*`, `/assets/videos/*`, and `/assets/files/*` after output is written.
