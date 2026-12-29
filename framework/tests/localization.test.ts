import { expect, test } from 'bun:test'
import { join } from 'path'
import { findDistFile, requestPath } from '../build/dist-file'
import { BuildError } from '../build/errors'
import type { Json } from '../build/json'
import { parseLocalization } from '../build/localization'
import { withSite } from './site'

const url = 'https://sample.test'
const home = { path: '/', locale: 'en-US', group: 'home' }
const danish = { path: '/da/', locale: 'da-DK', group: 'home' }

function parse(localization?: Json, locale?: string) {
  const raw = JSON.stringify({ url, locale, localization }, null, 2)
  return parseLocalization(raw, { url, locale }, localization)
}

function rejects(run: () => void, message: RegExp, line: number) {
  try {
    run()
  } catch (error) {
    if (!(error instanceof BuildError)) throw error
    expect(error.message).toMatch(message)
    expect(error.file).toBe('src/site.json')
    expect(error.hint).toBeTruthy()
    expect(error.line).toBe(line)
    return
  }
  throw new Error('Expected localization to fail')
}

test('rejects ambiguous public paths before composition', () => {
  for (const path of [
    'da/',
    '/da',
    '//host/',
    url + '/',
    '/a//b/',
    '/./',
    '/a/../',
    '/a\\b/',
    '/a?/',
    '/a#/',
    '/caf%C3%A9/',
    '/a\n/',
    '/coffee\tshop/',
    '/café\u0085menu/',
    '/coffee%20shop/',
    '/café%E2%80%89menu/',
    '/index/',
  ]) {
    rejects(() => parse([{ path, locale: 'da' }]), /path/, 5)
  }
  rejects(() => parse([home, { ...danish, path: '/' }]), /duplicate/i, 10)
})

test('reports the offending row or field and remedy', () => {
  rejects(
    () =>
      parse([
        { ...home, group: 'locale' },
        { path: '/test/', group: 'a,]}' },
      ]),
    /locale/,
    9,
  )
  rejects(() => parse(null), /array/, 3)
  rejects(() => parse([null]), /object/, 4)
  rejects(() => parse([{}]), /path/, 4)
  rejects(() => parse([{ path: '/' }]), /locale/, 4)
  rejects(() => parse([{ ...home, extra: true }]), /extra/, 8)
  for (const group of [null, 1, '', '  ', ' home']) rejects(() => parse([{ ...home, group }]), /group/, 7)
  rejects(() => parse([home]), /two/, 7)
  rejects(
    () =>
      parse([
        { ...home, locale: 'iw-IL' },
        { ...danish, locale: 'he-il' },
      ]),
    /he-IL/,
    11,
  )
  for (const locale of ['invalid', 'en_US', 'e', 'en-GB-x-test', 'zh-Hant-Hans', 'en-1234', ' en']) {
    rejects(() => parse([], locale), /locale/, 3)
    rejects(() => parse([{ ...home, locale }]), /locale/, 6)
  }
})

test('validates even ungrouped rows against final public owners on every check', () => {
  const table = parse([{ path: '/da/', locale: 'da' }])
  table.validate([{ slug: 'da' }])
  for (const owners of [
    [],
    [{ slug: 'da' }, { slug: 'da' }],
    [{ slug: 'da', unlisted: true }],
    [{ slug: 'da', draft: true }],
    [{ slug: 'da', redirect: true }],
  ]) {
    rejects(() => table.validate(owners), /\/da\//, 5)
  }
  rejects(() => parse([{ path: '/404/', locale: 'da' }]).validate([{ slug: '404' }]), /404/, 5)
})

test('resolves reciprocal canonical URLs including self regardless of row order', () => {
  const third = { path: '/zh/咖啡&茶/', locale: 'zh-hant-tw', group: 'home' }
  const alternates = [
    { locale: 'da-DK', canonical: url + '/da/' },
    { locale: 'en-US', canonical: url + '/' },
    { locale: 'zh-Hant-TW', canonical: url + '/zh/%E5%92%96%E5%95%A1&%E8%8C%B6/' },
  ]
  for (const rows of [
    [third, home, danish],
    [danish, home, third],
  ]) {
    const table = parse(rows)
    expect(table.forPath(third.path)).toEqual({ locale: 'zh-Hant-TW', ogLocale: 'zh_TW', alternates })
    expect(table.forPath('/').alternates).toEqual(alternates)
    expect(table.forPath('/da/').alternates).toEqual(alternates)
    table.validate([{ slug: 'index' }, { slug: 'da' }, { slug: 'zh/咖啡&茶' }])
  }
})

test('generated and content paths are explicit and a fresh table forgets removals and reassignment', () => {
  const post = { path: '/insights/hej/', locale: 'da-DK', group: 'home' }
  const index = { path: '/insights/', locale: 'fil' }
  const first = parse([home, post, index])
  first.validate([{ slug: 'index' }, { slug: 'insights' }, { slug: 'insights/hej' }])
  expect(first.forPath('/insights/')).toEqual({ locale: 'fil', ogLocale: 'fil', alternates: [] })
  expect(first.forPath(post.path).alternates).toHaveLength(2)
  const next = parse([home, danish, { path: post.path, locale: 'sr-Latn' }], 'es-419')
  next.validate([{ slug: 'index' }, { slug: 'da' }, { slug: 'insights/hej' }])
  expect(next.forPath(post.path)).toEqual({ locale: 'sr-Latn', ogLocale: 'sr', alternates: [] })
  expect(next.forPath('/').alternates.map((item) => item.canonical)).toEqual([url + '/da/', url + '/'])
  for (const path of [index.path, '/da/unassigned/']) {
    expect(next.forPath(path)).toEqual({ locale: 'es-419', ogLocale: 'es_419', alternates: [] })
  }
})

test('only opt-in canonicalizes the default and projects Open Graph regions', () => {
  for (const locale of ['legacy_locale', 'en-US']) {
    expect(parse(undefined, locale).forPath('/')).toEqual({ locale, ogLocale: locale, alternates: [] })
  }
  expect(parse([], 'iw-il').forPath('/')).toEqual({ locale: 'he-IL', ogLocale: 'he_IL', alternates: [] })
  expect(parse([]).forPath('/').locale).toBe('en')
  expect(parse().forPath('/').locale).toBe('en')
})

test('a parent index shadows a translation in either inventory order', () => {
  const parent = { slug: 'docs', unlisted: true }
  const child = { slug: 'docs/index' }
  const table = parse([{ path: '/docs/index/', locale: 'da' }])
  table.validate([child])
  for (const owners of [
    [parent, child],
    [child, parent],
  ]) {
    rejects(() => table.validate(owners), /\/docs\/index\//, 5)
  }
})

for (const slug of ['__snz/events', '__snz/hmr.js', 'extra.html', 'docs/extra.html']) {
  test(`rejects unreachable /${slug}/ but allows its nested pages`, () => {
    const path = '/' + slug + '/'
    rejects(() => parse([{ path, locale: 'da' }]).validate([{ slug }]), /path|localize/, 5)
    parse([{ path: path + 'guide/', locale: 'da' }]).validate([{ slug: slug + '/guide' }])
  })
}

test('diagnostics follow the last JSON key at each level', () => {
  const raw = `{
    "localization": [{"path": "/", "locale": "en"}],
    "localization": [{
      "path": "/",
      "locale": "en",
      "locale": "invalid"
    }]
  }`
  rejects(() => parseLocalization(raw, { url }, [{ path: '/', locale: 'invalid' }]), /locale/, 6)
  const defaults = `{
    "locale": "en",
    "locale": "invalid",
    "localization": []
  }`
  rejects(() => parseLocalization(defaults, { url, locale: 'invalid' }, []), /locale/, 3)
})

for (const [slug, encoded] of [
  ['coffee shop', 'coffee%20shop'],
  ['café\u2009menu', 'caf%C3%A9%E2%80%89menu'],
]) {
  test(`preserves the published path and resolves the canonical URL for ${slug}`, async () => {
    await withSite(
      {
        'src/site.json': JSON.stringify({ name: 'Cafe', url, description: 'Our menu.' }),
        [`src/pages/${slug}.html`]: '<h1>Menu</h1>',
      },
      async (site) => {
        await site.build()
        const path = `/${slug}/`
        const canonical = `${url}/${encoded}/`
        const manifest: unknown = JSON.parse(await site.dist('site.manifest.json'))
        expect(manifest).toMatchObject({
          routes: expect.arrayContaining([expect.objectContaining({ path, canonical })]),
        })
        const table = parse([home, { ...danish, path }])
        table.validate([{ slug: 'index' }, { slug }])
        expect(table.forPath(path).locale).toBe('da-DK')
        const alternate = table.forPath('/').alternates[0]
        expect(alternate).toEqual({ locale: 'da-DK', canonical })
        const found = await findDistFile(join(site.dir, 'dist'), requestPath(new Request(alternate.canonical)))
        expect(found?.path).toBe(`${path}index.html`)
        expect(await found?.file.text()).toContain(`rel="canonical" href="${canonical}"`)
      },
    )
  })
}
