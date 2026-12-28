# Image pipeline

**Status:** active

## Decision

Bun processes JPEG, PNG, and WebP masters from `src/images/` and configured CMS media inputs into canonical WebP files and responsive variants. Logical names are unique basenames.

The retained `Image` component is compiler-assisted. It receives intrinsic dimensions, native loading/decoding, optional responsive `srcset` and `sizes`, and eager fetch priority. By default the compiler emits a plain image without visual CSS. The starter component owns its aspect-ratio wrapper.

With `preview="true"`, the compiler adds an inline WebP background to opaque images. The preview has a maximum long edge of 10 pixels and omits the color profile to limit repeated HTML bytes. Full images and responsive variants keep their normal encoding. Use previews only when the loaded image fills its box, since padding and letterboxing expose the background.

`src/images/og.png` emits WebP and PNG social output. Build validates public image references and rejects missing or duplicate logical sources.

## Why

The renderer handles encoding and intrinsic dimensions. Projects choose whether to show previews and control crop, layout and presentation.
