import { expect, test } from 'bun:test'
import { BuildError } from '../build/errors'
import { matchRedirect, parseRedirects, readPublishedRedirects } from '../build/redirects'

const routes = [
  { slug: 'index' },
  { slug: 'da/tilbud' },
  { slug: 'posts/first' },
  { slug: 'hidden', unlisted: true },
  { slug: '404' },
]
const move = { source: '/old/', destination: '/da/tilbud/', permanent: true }
const published: ReturnType<typeof parseRedirects>[number] = {
  source: move.source,
  destination: move.destination,
  status: 308,
}
function config(...redirects: unknown[]) {
  return JSON.stringify({ trailingSlash: true, redirects })
}

test('rejects malformed or conditional moves without waiting for a link', () => {
  for (const path of [
    '',
    'old/',
    '/old',
    '/old//',
    '//host/',
    '/a/../',
    '/./',
    '/a\\b/',
    '/a\n/',
    '/old/\n',
    '/a%2fb/',
    '/a?x/',
    '/a#x/',
    'https://example.org/',
    '/:id/',
    '/a*/',
    '/(a)/',
    '/a.json/',
    '/ø/',
  ]) {
    expect(() => parseRedirects(config({ ...move, source: path }), routes)).toThrow(BuildError)
    expect(() => parseRedirects(config({ ...move, destination: path }), routes)).toThrow(BuildError)
  }
  const paths = { source: move.source, destination: '/' }
  for (const rule of [
    null,
    [],
    false,
    paths,
    { ...move, permanent: false },
    { ...move, statusCode: 308 },
    { ...move, has: [] },
    { ...move, missing: [] },
    { ...move, source: ['/old/'] },
    ...[302, 307, '301', null].map((statusCode) => ({ ...paths, statusCode })),
  ])
    expect(() => parseRedirects(config(rule), routes)).toThrow(BuildError)
  for (const raw of [
    '{',
    'null',
    '[]',
    '{}',
    '{"trailingSlash":true}',
    '{"trailingSlash":true,"redirects":{}}',
    '{"trailingSlash":false,"redirects":[]}',
    '{"trailingSlash":"true","redirects":[]}',
  ])
    expect(() => parseRedirects(raw, routes)).toThrow(BuildError)
})

test('protects served paths, index aliases and reserved namespaces', () => {
  for (const source of [
    '/',
    '/index/',
    '/404/',
    '/assets/img/',
    '/routes/',
    '/lib/x/',
    '/__snz/events/',
    '/da/tilbud/',
    '/hidden/',
    '/hidden/index/',
    '/posts/first/index/',
  ])
    expect(() => parseRedirects(config({ ...move, source }), routes)).toThrow(BuildError)
  expect(() => parseRedirects(config(move, move), routes)).toThrow(/duplicate/i)
})

test('targets must be canonical public pages and moves must terminate in one hop', () => {
  for (const destination of ['/404/', '/hidden/', '/index/', '/draft/', '/posts/first/index/', '/old/'])
    expect(() => parseRedirects(config({ ...move, destination }), routes)).toThrow(BuildError)
  const next = { ...move, source: '/other/', destination: '/old/' }
  for (const rules of [
    [next, move],
    [move, next],
    [next, { ...move, destination: '/other/' }],
  ])
    expect(() => parseRedirects(config(...rules), routes)).toThrow(/chain|loop/i)
})

test('names the failing rule and line without revealing private input', () => {
  const raw = `{
    "nested": {"redirects": ["secret"]},
    "trailingSlash": true,
    "redirects": [
      ${JSON.stringify(move)},
      {"source": "/secret/", "destination": "https://secret/", "permanent": true}
    ]
  }`
  expect.assertions(4)
  try {
    parseRedirects(raw, routes)
  } catch (error) {
    if (!(error instanceof BuildError)) throw error
    expect(error).toMatchObject({ file: 'vercel.json', line: 6 })
    expect(error.message).toContain('redirects[1]')
    expect(error.hint).toBeTruthy()
    expect(JSON.stringify(error)).not.toContain('secret')
  }
})

test('only public fields survive normalization and published validation', () => {
  const rules = parseRedirects(
    JSON.stringify({
      private: 'secret',
      trailingSlash: true,
      redirects: [
        move,
        { source: '/DA/Old_2/', destination: '/', statusCode: 301 },
        { source: '/archive-1/', destination: '/posts/first/', statusCode: 308 },
      ],
    }),
    routes,
  )
  expect(rules).toEqual([
    published,
    { source: '/DA/Old_2/', destination: '/', status: 301 },
    { source: '/archive-1/', destination: '/posts/first/', status: 308 },
  ])
  expect(readPublishedRedirects(JSON.stringify(rules), routes)).toEqual(rules)
  const query = '?x=a%2Fb&x=two+words&empty=&raw=%ff'
  for (const path of ['/old', '/old/'])
    expect(matchRedirect(rules, path, query)).toEqual({ status: 308, location: '/da/tilbud/' + query })
  expect(matchRedirect(rules, '/DA/Old_2')).toEqual({ status: 301, location: '/' })
  expect(matchRedirect(rules, '/DA/Old_2', '/host')).toBeNull()
  expect(matchRedirect([{ ...published, destination: '//host/' }], '/old')).toBeNull()
  for (const path of ['/Old/', '/missing/', '/old//', '//old/', '/old%2F', '/%6Fld/', '/old/%', '/old/../'])
    expect(matchRedirect(rules, path)).toBeNull()
})

test('rejects the whole published table on tampering', () => {
  for (const bad of [
    null,
    move,
    published,
    { ...published, source: '/other/', status: 307 },
    { ...published, source: '/other/', extra: true },
    ...['//host/', '/\\host/', '/a\r\n/', '/a%2fb/', '/old/'].map((destination) => ({
      ...published,
      source: '/other/',
      destination,
    })),
  ])
    expect(() => readPublishedRedirects(JSON.stringify([published, bad]))).toThrow(BuildError)
  for (const raw of ['{', '{}', 'null']) expect(() => readPublishedRedirects(raw)).toThrow(BuildError)
  expect(() => readPublishedRedirects(JSON.stringify([published]), [])).toThrow(BuildError)
})
