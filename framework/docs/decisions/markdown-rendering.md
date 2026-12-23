# Markdown rendering

**Status:** active

## Decision

Markdown is a build-time content format for posts and custom collections. It supports headings, paragraphs, lists, links, images, code, tables, emphasis, blockquotes, safe controlled HTML, and PascalCase component passthrough.

Unsafe HTML, script/style tags, unsafe URL protocols, malformed front matter, and unsupported media references fail with source context.

## Syntax

The dialect is a subset of CommonMark:

- A code fence takes any info string; the first word becomes the `lang-` class. It may be indented up to 3 spaces; deeper ones are text. An unclosed fence runs to the end.
- `_` inside a word and `*` beside a space are text. Punctuation does not limit `*`, so `**Note:**text` is bold. That differs from CommonMark. A backslash escapes ASCII punctuation outside code, including `\|` in a table cell.
- Lists nest by indentation, keep their first number, and may hold paragraphs and code. A blank line between items makes the list loose: its items get `<p>`. A list right after a text line is a list, whatever its first number, which also differs from CommonMark. Another bullet marker starts another list. The first line of an item is always text, code, or a component.
- URLs may contain balanced parentheses. A link starts at the nearest open `[`, and its URL and title are read before any code or image inside them. A URL in `<...>` may hold spaces. A title stands in double quotes, single quotes, or parentheses. `[label](url)` with an unsafe URL fails; with a title, `<...>`, or a `]` in the label it prints as text.
- Bare `sup`, `sub`, `small`, `mark`, `kbd`, `abbr`, `cite`, `span`, and `br` tags render inline. A tag with attributes, or without its closing tag, prints as text.
- Component tags pass through when they start a line. Text after them is ordinary markdown. An open tag with no closing tag prints as text, as in `- <Your name>`. The exception is an open tag that is a whole unindented block outside a list: it passes through, so a missing closing tag fails the build. A closing tag with no open tag prints as text.
- A complete component right after a list item, or `<hr>` on its own line, ends the list.

## Safety

Outside a component, HTML that is not on the list above is escaped. A component block ships as written, so the build checks every tag in it, nested or not:

- `script`, `style`, `iframe`, `object`, `embed`, `form`, `input`, `button`, `textarea`, `select`, `base`, `link`, and `meta` fail. The first ten also fail in other markdown text, but not in code.
- `srcdoc` fails, and so do `on*` attributes with a value on HTML tags. A component attribute such as `onsale` is only a name.
- A value that starts with `javascript:` or `vbscript:` fails in every HTML attribute that holds a URL. On a component it fails in every attribute except `title`, `alt`, `label`, `caption`, `heading`, `description`, `summary`, and `text`, because the template may print it into an `href`.
- `href`, `src`, `srcset`, `action`, `formaction`, `poster`, `data`, and `xlink:href` accept relative URLs, `http(s)`, `mailto`, and `tel`. `src` also accepts `data:image/`. On a component, `data` may hold any value.
- Unclosed tags, quotes, and comments fail, because a browser could read them differently from the build. A component inside an HTML attribute value fails too. A component attribute may hold markup such as `-->`, because the component escapes it. Only `<slot name=...>` fails there.

Markdown does not add a runtime parser or page-builder abstraction. Authored marketing pages remain HTML in `src/pages/`; content records render through source-owned templates.

## Consequences

- Content is static, indexable, and available to feeds and discovery output.
- Components may appear in markdown when their output remains structurally valid.
- Markdown inside a paired component renders only when blank lines separate it from the tags.
- The renderer keeps one sanitization and error path for all content records.
