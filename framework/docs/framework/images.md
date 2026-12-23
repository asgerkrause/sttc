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

No wrapper, placeholder overlay, parallax, gradient, or image CSS ships. Projects control presentation.

`max` caps the long edge and `quality` sets the WebP quality; the defaults are 1200 and 82. The build plans encoding before it composes pages, so it reads both from `<Image>` tags in the shell, pages, content templates, and the components they use. One master is encoded once, with the largest `max` and `quality` found for its name. A render without them counts as 1200 and 82, also in Markdown. When any `<Image>` takes its `src` from a placeholder and could show any image, the build therefore encodes no image below 1200 and 82. A `max` or `quality` forwarded through a wrapper component, or written on an `<Image>` in Markdown, cannot be planned: the build fails unless a scanned tag already covers it.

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
