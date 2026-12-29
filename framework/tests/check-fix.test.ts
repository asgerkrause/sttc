import { expect, test } from 'bun:test'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { planComponentQuotes } from '../build/check-fix'
import { BuildError } from '../build/errors'
import { components } from '../build/tags'
import { type Site, withSite } from './site'

const file = 'src/pages/docs/index.html'
const call = "<Section id='hero' />"

async function failure(site: Site, source: string) {
  await site.write({ [file]: source })
  try {
    await site.build()
  } catch (error) {
    if (error instanceof BuildError) return error
    throw error
  }
  throw new Error('Expected build failure')
}

test('refuses unsafe repairs even when the component parser rejects the call', async () => {
  await withSite({}, async (site) => {
    for (const source of [
      '<Section id=\'hero\' id="other" />',
      "<Section id='hero' ID />",
      "<Section id='hero' label=oops />",
      '<Section id=\'hero\'label="hello" />',
      "<Section id='hero />",
      "<Section id='hero'>",
      "<Section id='hero'></Section extra>",
      "<Section id='{{site.name}}' />",
      "<Section id='a\"b' />",
      call + call,
      call + '\n' + call,
      call + '</Section',
      `<Section id='{{site.name}}' /><Section id='Fixture' />`,
      `<!-- ${call} -->${call}`,
      `<textarea />${call}`,
      `<script>${call}`,
      `<style>${call}`,
      `<Section id='a"b"c' label='other' />`,
      `<div title="${call}"></div>`,
      `<div title="${call}`,
      `<![CDATA[${call}]]>`,
      `{#if site.name}${call}{/if}`,
      ...['template', 'textarea', 'title', 'noscript', 'iframe', 'xmp', 'noembed', 'noframes'].map(
        (tag) => `<${tag}>${call}</${tag}>`,
      ),
    ]) {
      const error = await failure(site, source)
      expect(error.message, source).toContain('malformed attributes')
      expect(planComponentQuotes(error, source), source).toBeUndefined()
    }
  })
})

test('requires original parser evidence on an authored page', async () => {
  await withSite({}, async (site) => {
    const error = await failure(site, call)
    expect(error.toJSON()).toEqual({
      name: 'BuildError',
      message: `<Section /> has malformed attributes: ${call}`,
      file,
      line: 1,
      frames: [],
      hint: 'Write attributes as name="value" with double quotes, or as a bare flag.',
    })
    expect(planComponentQuotes(new BuildError(error.message, error), call)).toBeUndefined()
    const generated = await Promise.resolve()
      .then(() => components(call, file).next())
      .catch((cause: unknown) => cause)
    expect(generated).toBeInstanceOf(BuildError)
    expect(planComponentQuotes(generated, call)).toBeUndefined()
    for (const source of [
      `<!-- ${call} -->`,
      `<script>${call}</script>`,
      `<style>${call}</style>`,
      '\n' + call,
      "<section id='hero' />",
      call.replace('hero', 'other'),
    ]) {
      expect(planComponentQuotes(error, source)).toBeUndefined()
    }
    const seo = "<SEO title='Home' />"
    expect(planComponentQuotes(await failure(site, seo), seo)).toBeUndefined()
    await site.write({ 'src/components/Wrapper.html': call })
    const nested = await failure(site, '<Wrapper />')
    expect(nested.file).toBe('src/components/Wrapper.html')
    expect(planComponentQuotes(nested, call)).toBeUndefined()
  })
})

test('delimiter edits preserve original bytes and match a hand-corrected starter build', async () => {
  const section = await readFile('templates/default/src/components/Section.html', 'utf8')
  const source =
    "\uFEFF<head>\r\n<SEO title=\"Docs\" />\r\n</head>\r\n<Section id='hero'\r\n  label='Æ &amp; B'>Hi</Section>\r\n"
  const expected = source.replace("id='hero'", 'id="hero"').replace("label='Æ &amp; B'", 'label="Æ &amp; B"')
  await withSite({ 'src/components/Section.html': section }, async (site) => {
    const error = await failure(site, source)
    const plan = planComponentQuotes(error, source)
    expect(plan).toEqual({
      file,
      edits: [
        [4, 13],
        [4, 18],
        [5, 9],
        [5, 19],
      ].map(([line, column], index) => ({
        offset: [...source.matchAll(/'/g)][index].index,
        line,
        column,
        replacement: '"',
      })),
    })
    expect(planComponentQuotes(error, source)).toEqual(plan)
    expect(await readFile(join(site.dir, file), 'utf8')).toBe(source)
    if (!plan) throw new Error('Missing quote plan')
    let fixed = source
    for (const { offset, replacement } of plan.edits)
      fixed = fixed.slice(0, offset) + replacement + fixed.slice(offset + 1)
    expect(fixed).toBe(expected)
    expect(planComponentQuotes(error, fixed)).toBeUndefined()
    await site.write({ [file]: fixed })
    await site.build()
    const html = await site.dist('docs/index.html')
    expect(html).toContain('aria-label="Æ &amp; B"')
    await site.write({ [file]: expected })
    await site.build()
    expect(await site.dist('docs/index.html')).toBe(html)
  })
})

test('only changes single delimiters on the diagnosed self-closing call', async () => {
  const source = `<p title='ok'>🌍</p><Section flag label="It's fine" id='hero' />`
  await withSite({}, async (site) => {
    const plan = planComponentQuotes(await failure(site, source), source)
    const start = source.indexOf("'hero'")
    expect(plan?.edits).toEqual(
      [start, start + 5].map((offset) => ({ offset, line: 1, column: offset + 1, replacement: '"' })),
    )
  })
})

test('refuses repeated openings even when preprocessing shifts the diagnostic onto a discarded copy', async () => {
  await withSite({ 'src/components/Discard.html': '<p>Text</p>' }, async (site) => {
    for (const prefix of ['', '<script>void 0</script>']) {
      const source = `${prefix}\n<Discard>${call}</Discard>\n${call}`
      const error = await failure(site, source)
      expect(error.line).toBe(2)
      expect(planComponentQuotes(error, source)).toBeUndefined()
    }
  })
})

test('refuses slots whose expanded context is controlled by another component', async () => {
  await withSite(
    {
      'src/components/InAttr.html': '<p title="{{slot}}">Text</p>',
      'src/components/InText.html': '<textarea>{{slot}}</textarea>',
    },
    async (site) => {
      for (const tag of ['InAttr', 'InText']) {
        const source = `<${tag}>${call}</${tag}>`
        const error = await failure(site, source)
        expect(error.frames).toHaveLength(1)
        expect(planComponentQuotes(error, source)).toBeUndefined()
      }
    },
  )
})

test('requires the renderer and document to agree on the closing tag', async () => {
  await withSite({}, async (site) => {
    for (const tag of ['template', 'textarea', 'noscript', 'iframe', 'title']) {
      for (const inner of ['<Section>', '</Section>']) {
        const source = `<Section id='hero'><${tag}>${inner}</${tag}></Section>`
        const error = await failure(site, source)
        expect(error.message).toContain('malformed attributes')
        expect(planComponentQuotes(error, source), source).toBeUndefined()
      }
    }
  })
})

test('refuses foreign, inert and ambiguous HTML contexts', async () => {
  await withSite({}, async (site) => {
    for (const source of [
      `<template><title></template>${call}</title></template>`,
      `<template><noscript></template>${call}</noscript></template>`,
      `<textarea></textarea\u00a0>${call}</textarea>`,
      `<svg><Section id='hero'><template><script type="text/plain"><!--<script></script><Section></script>--></template></Section></svg>`,
      `<math>${call}</math>`,
      `<Section id='hero'><div>Hi</Section></div>`,
    ]) {
      const error = await failure(site, source)
      expect(error.message, source).toContain('malformed attributes')
      expect(planComponentQuotes(error, source), source).toBeUndefined()
    }
  })
})

test('refuses sibling expansions even when there are no diagnostic frames', async () => {
  await withSite({}, async (site) => {
    for (const [prefix, suffix] of [
      ['<p title="', '">Text</p>'],
      ['<textarea>', '</textarea>'],
      ['<template>', '</template>'],
      ['<!--', '-->'],
    ]) {
      await site.write({ 'src/components/Start.html': prefix, 'src/components/End.html': suffix })
      const source = `<Start />${call}<End />`
      const error = await failure(site, source)
      expect(error.frames).toEqual([])
      expect(planComponentQuotes(error, source)).toBeUndefined()
    }
  })
})

test('accepts the starter home with only the Section id quotes changed', async () => {
  const home = await readFile('templates/default/src/pages/index.html', 'utf8')
  const source = home.replace('id="hero"', "id='hero'")
  await withSite({}, async (site) => {
    const plan = planComponentQuotes(await failure(site, source), source)
    const start = source.indexOf("'hero'")
    expect(plan?.edits.map((edit) => edit.offset)).toEqual([start, start + 5])
  })
})
