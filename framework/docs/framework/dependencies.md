# Inspect a checked build

Run these commands at the root of a trusted project. Each query runs project loaders, rebuilds and checks production output with `SNZ_DEV` unset, updates caches and replaces `dist/` on a successful build. Even an unknown route can rebuild the site. Keep a separate checkout for dev if you need its output.

```sh
bunx --no-install sttc inspect
bunx --no-install sttc inspect /work/
bunx --no-install sttc impact src/components/Badge.html --json
```

Start with the route list. Use a public path with or without the trailing slash to see the owner. For a static page or content record, the report also shows where that file is used. Generated identifiers such as `generated:tag:art` have no file to edit. Ask about the contributing record or template instead.

Pass the literal project-relative filename with forward slashes, for example `sttc impact 'content/posts/15%off.md'`. STTC does not URL-decode filenames. Public route queries reject `%`, `?` and `#`. The command rejects symlinks, directories, absolute paths and dot segments. An existing untracked file gets `new-or-unknown` and requires a full build. A missing file fails. A fresh graph cannot distinguish a deletion from a typo. Restore the file or check its spelling. After editing, run `sttc check` even if neither list contains a route.

## Internal API

From this checkout, use the same capture directly.

```ts
import { buildWithDependencies } from './framework/build/index'

const { dependencies } = await buildWithDependencies({ rootDir: process.cwd() })
const badge = dependencies.lookup('src/components/Badge.html')
```

The promise resolves after the usual checks and publication. A failed build rejects. Discard earlier evidence on every edit or failure. Each call starts fresh and keeps only the final image planning pass. Ordinary builds, dev snapshots and published files carry no graph. Only the inspection commands report dependency evidence.

## Read the result

- `routes` lists public paths, kinds and owners, including unlisted routes and the 404. Generated owners use the renderer's synthetic identifiers. File lookups take project-relative paths with forward slashes.
- `direct` lists routes that used the source in composition. It includes nested components, data files, collection references and generated index inputs. A loader reference consumes the target's data without inheriting its template.
- `potential` lists additional routes that could reach the source through written calls. A false branch containing `<Badge />` counts here. Activating it moves that route to `direct`. Removing the call removes the edge. The HTML tokenizer ignores comments and script and style bodies. Markdown contributes its rendered body before template selection, so fenced and inline code stay inert.
- `shell` reports shell use separately as `direct` or `potential`. A shared header alone adds no route to either array. `global` identifies site configuration and bundled project styles, including local imports. `style` distinguishes those styles from a route's own CSS.
- `descendants` lists possible breadcrumb consumers of ancestor titles. `linkedFrom` lists observed incoming route links. `effects` flags wider checks for shared bundles, discovery and links even when the direct set is small.

## Limits

Every lookup describes a historical build. Only `status` checks the current path. A known file may have changed. An absent known file is `deleted`, another absent file is `missing`, and an untracked file is `new-or-unknown`. Symlinks in any path segment, unsafe paths, global or shell effects and absent direct evidence require a full build.

Dynamic image names and unresolved masters appear in `uncertainImages` by route or shell. Image lookup covers compiler calls and resolves `img` sources against the route and site host, ignoring scheme differences between HTTP and HTTPS, ordinary cache parameters and fragments. A responsive image stays precise when every candidate matches a file and width emitted for that master. When a local path contains `/assets/images/` below the site root or loses it during URL normalization, the checker may still require the master. Capture marks that route uncertain and leaves the emitted URL unchanged.

A single external HTTP or HTTPS URL normally stays unrelated, even with a comma. Raw spaces inside a URL, a `mailto:` share link or a `srcset` descriptor such as `2x` can still cause uncertainty when the value contains an encoded image path. Commas in source lists can separate candidates.

Capture keeps literal and escaped parent segments under `/assets/` until it knows the site host. A local poster such as `/assets/files/../images/hero.webp` can depend on an image. This can also flag a local path that ends up outside the image directory. A space or apostrophe can end the checker's URL match early, exposing a local image path. Capture checks those matches after resolving dot segments, including paths inside data URLs.

Capture checks same-host query parameters for `/assets/images/` after one round of percent decoding. A color or fragment before a later query in the same attribute does not hide it. For example, `/_vercel/image?url=%2Fassets%2Fimages%2Fhero.webp` stays uncertain even when deleting the master passes validation. Capture never fetches a URL or infers what a proxy serves.

Relative shell sources, other source lists, inline styles, posters and SEO metadata can make the lookup uncertain. Capture checks the final JSON-LD graph and authored JSON-LD, including escaped paths. Dormant placeholders flag uncertainty in media inputs, resource links, inline styles and component attributes mapped to `image`, `logo`, `thumbnailUrl`, `contentUrl` or `primaryImageOfPage`. Ordinary navigation and simple width, height and aspect ratio placeholders are exempt. Other schema fields, custom attributes, arbitrary strings and dependencies inside CSS or JavaScript can escape detection.

Potential calls can overestimate reachability. Capture does not propagate values through every component call. A `Video` with no poster or a wrapper forwarding a literal image name can still flag uncertainty. Any uncertain image reference requires a full build for **all** image masters, even those with known direct consumers. A loaded collection module marks every lookup with `opaque-loaders` because it can read arbitrary files.

Never skip validation or select dev rebuilds from this evidence. An empty list cannot prove that an edit has no effect.
