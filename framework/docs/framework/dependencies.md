# Inspect a checked build

Use the internal build API from this checkout.

```ts
import { buildWithDependencies } from './framework/build/index'

const { dependencies } = await buildWithDependencies({ rootDir: process.cwd() })
const badge = dependencies.lookup('src/components/Badge.html')
```

The promise resolves after the usual checks and publication. A failed build rejects. Discard earlier evidence on every edit or failure. Each call starts fresh and keeps only the final image planning pass. Ordinary builds, CLI output, dev snapshots and published files carry no graph.

## Read the result

- `routes` lists public paths, kinds and owners, including unlisted routes and the 404. Generated owners use the renderer's synthetic identifiers. File lookups take project-relative paths with forward slashes.
- `direct` lists routes that used the source in composition. It includes nested components, data files, collection references and generated index inputs. A loader reference consumes the target's data without inheriting its template.
- `potential` lists additional routes that could reach the source through written calls. A false branch containing `<Badge />` counts here. Activating it moves that route to `direct`. Removing the call removes the edge. The HTML tokenizer ignores comments and script and style bodies. Markdown contributes its rendered body before template selection, so fenced and inline code stay inert.
- `shell` reports shell use separately as `direct` or `potential`. A shared header alone adds no route to either array. `global` identifies site configuration and bundled project styles, including local imports. `style` distinguishes those styles from a route's own CSS.
- `descendants` lists possible breadcrumb consumers of ancestor titles. `linkedFrom` lists observed incoming route links. `effects` flags wider checks for shared bundles, discovery and links even when the direct set is small.

## Limits

Every lookup describes a historical build. Only `status` checks the current path. A known file may have changed. An absent known file is `deleted`, another absent file is `missing`, and an untracked file is `new-or-unknown`. Symlinks in any path segment, unsafe paths, global or shell effects and absent direct evidence require a full build.

Potential calls can overestimate reachability. Dynamic image names and unresolved masters appear in `uncertainImages` by route or shell. Image lookup covers compiler calls and resolves `img` sources against the route and site host, ignoring scheme differences between HTTP and HTTPS, queries and fragments. A responsive image stays precise when every candidate matches a file and width emitted for that master. Relative shell sources, other source lists, inline styles, posters and SEO metadata can make the lookup uncertain. Capture checks the final JSON-LD graph and authored JSON-LD, including escaped paths. Dormant media placeholders also flag uncertainty, including image inputs, resource links and CSS URLs. Ordinary navigation placeholders do not. Any uncertain image reference requires a full build for all image masters. Arbitrary URL strings, CSS assets and loader code can have other dependencies. A loaded collection module marks every lookup with `opaque-loaders` because it can read arbitrary files.

Never skip validation or select dev rebuilds from this evidence. An empty list cannot prove that an edit has no effect.
