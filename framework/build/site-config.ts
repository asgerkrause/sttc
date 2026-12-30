import { readFile } from 'fs/promises'
import { resolve } from 'path'
import { BuildError, lineOf } from './errors'
import { isJsonObject, isText, type Json, type JsonObject } from './json'
import { parseSiteLocalization } from './localization'
import type {
  RobotsGroup,
  SiteAddress,
  SiteBrand,
  SiteConfig,
  SiteContact,
  SiteOffer,
  SiteOrganization,
  SitePerson,
  SiteProduct,
} from './seo'

const SITE_KEYS = [
  'name',
  'url',
  'description',
  'locale',
  'localization',
  'twitter',
  'image',
  'ogImage',
  'scroll',
  'runtime',
  'redirects',
  'organization',
  'brand',
  'product',
  'author',
  'authors',
  'sameAs',
  'contact',
  'address',
  'topics',
  'discovery',
  'robots',
] as const
const CONTACT_KEYS = ['email', 'telephone', 'url'] as const
const ADDRESS_KEYS = ['streetAddress', 'addressLocality', 'addressRegion', 'postalCode', 'addressCountry'] as const
const BRAND_KEYS = ['name', 'slogan', 'logo'] as const
const OFFER_KEYS = ['price', 'priceCurrency', 'availability', 'url'] as const
const PRODUCT_TEXT_KEYS = ['type', 'category', 'image', 'sku', 'audience'] as const
const PRODUCT_KEYS = ['name', 'description', 'path', ...PRODUCT_TEXT_KEYS, 'offers'] as const
const ORGANIZATION_KEYS = ['name', 'legalName', 'logo', 'sameAs', 'contact', 'address'] as const
const PERSON_KEYS = ['name', 'url', 'sameAs', 'jobTitle', 'image'] as const
const DISCOVERY_KEYS = ['featured', 'notes'] as const
const ROBOTS_KEYS = ['groups'] as const
const ROBOTS_GROUP_KEYS = ['userAgents', 'allow', 'disallow'] as const

function displayFile(file: string) {
  const rel = file.startsWith('/') ? file.replace(`${process.cwd()}/`, '') : file
  return rel === file && file.startsWith('/') ? file : rel
}

const JSON_TOKEN_RE = /"((?:[^"\\]+|\\.)*)"(\s*:)?|[{}[\],]/g

/** Start and end of a direct member in the first object or array of `raw`: a key, or an array item by its position. */
function findMember(raw: string, member: string) {
  const isArray = /^\s*\[/.test(raw)
  let depth = 0
  let item = 0
  for (const token of raw.matchAll(JSON_TOKEN_RE)) {
    const end = token.index + token[0].length
    if (depth === 1 && token[2] && token[1] === member) return { index: token.index, end }
    if (token[0] === '}' || token[0] === ']') depth--
    if (token[0] === '{' || token[0] === '[') depth++
    if (depth === 0) return undefined
    if (!isArray || depth !== 1 || (token[0] !== '[' && token[0] !== ',')) continue
    if (String(item++) === member) return { index: end, end }
  }
  return undefined
}

/** `raw` from a member's value on. Earlier text is blank, so line numbers stay and its keys cannot match. */
function within(raw: string, member: string | number) {
  const end = findMember(raw, String(member))?.end ?? 0
  return raw.slice(0, end).replace(/[^\n]/g, ' ') + raw.slice(end)
}

/** Line of a key in the object `raw` starts with, or of that object when it lacks the key. */
function keyLine(raw: string, key: string) {
  return lineOf(raw, findMember(raw, key)?.index ?? raw.search(/\S/))
}

function fail(raw: string, key: string, message: string, hint: string): never {
  throw new BuildError(message, { file: 'src/site.json', line: keyLine(raw, key), hint })
}

function setDefined<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined) {
  if (value !== undefined) target[key] = value
}

/** Every value is a string, or undefined when one is not. */
function texts(values: Json[]): string[] | undefined {
  const out: string[] = []
  for (const value of values) {
    if (!isText(value)) return undefined
    out.push(value)
  }
  return out
}

function rejectUnknownKeys(raw: string, owner: JsonObject, known: readonly string[], prefix: string) {
  for (const key of Object.keys(owner)) {
    if (!known.includes(key)) {
      fail(
        raw,
        key,
        `site.json "${prefix}${key}" is not a known setting`,
        `Remove it or fix the spelling. Known keys: ${known.join(', ')}.`,
      )
    }
  }
}

function optionalString(raw: string, owner: JsonObject, key: string, label = key) {
  const value = owner[key]
  if (value === undefined) return undefined
  if (!isText(value))
    fail(raw, key, `site.json "${label}" must be a string`, `Set "${label}" to a string or remove it.`)
  return value
}

function requiredString(raw: string, owner: JsonObject, key: string) {
  const value = owner[key]
  if (!isText(value) || !value.trim())
    fail(raw, key, `site.json "${key}" is required`, `Set "${key}" to a non-empty string.`)
  return value
}

function optionalObject(raw: string, owner: JsonObject, key: string, label: string) {
  const value = owner[key]
  if (value === undefined) return undefined
  if (!isJsonObject(value))
    fail(raw, key, `site.json "${label}" must be an object`, `Set "${label}" to an object or remove it.`)
  return value
}

function cleanToken(value: string) {
  return value.trim().length > 0 && !/[\r\n]/.test(value)
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** HTTP(S) URLs; empty entries are allowed and kept. */
function decodeSameAs(raw: string, value: Json | undefined, label: string) {
  if (value === undefined) return undefined
  const items = Array.isArray(value) ? texts(value) : undefined
  if (!items || items.some((item) => item.trim() !== '' && !isHttpUrl(item))) {
    fail(
      raw,
      'sameAs',
      `site.json "${label}.sameAs" must be HTTP(S) URLs`,
      `Use an array of http(s) URLs, or omit sameAs.`,
    )
  }
  return items
}

function decodeContact(raw: string, owner: JsonObject, label: string) {
  const value = optionalObject(raw, owner, 'contact', label)
  if (!value) return undefined
  const source = within(raw, 'contact')
  const contact: SiteContact = {}
  for (const key of CONTACT_KEYS) setDefined(contact, key, optionalString(source, value, key, `${label}.${key}`))
  rejectUnknownKeys(source, value, CONTACT_KEYS, `${label}.`)
  return contact
}

function decodeAddress(raw: string, owner: JsonObject, label: string) {
  const value = optionalObject(raw, owner, 'address', label)
  if (!value) return undefined
  const source = within(raw, 'address')
  const address: SiteAddress = {}
  for (const key of ADDRESS_KEYS) setDefined(address, key, optionalString(source, value, key, `${label}.${key}`))
  rejectUnknownKeys(source, value, ADDRESS_KEYS, `${label}.`)
  return address
}

function decodeRobots(raw: string, value: Json | undefined) {
  if (value === undefined) return undefined
  if (!isJsonObject(value) || (value.groups !== undefined && !Array.isArray(value.groups))) {
    fail(raw, 'robots', 'site.json robots must contain a groups array', 'Use { "robots": { "groups": [...] } }.')
  }
  const source = within(raw, 'robots')
  const groups: RobotsGroup[] = []
  for (const [index, group] of (Array.isArray(value.groups) ? value.groups : []).entries()) {
    const userAgents = isJsonObject(group) && Array.isArray(group.userAgents) ? texts(group.userAgents) : undefined
    if (!isJsonObject(group) || !userAgents || !userAgents.length || userAgents.some((item) => !cleanToken(item))) {
      fail(
        raw,
        'robots',
        'Each robots group needs at least one user agent',
        'Use { "userAgents": ["*"], "allow": ["/"] }.',
      )
    }
    const decoded: RobotsGroup = { userAgents }
    for (const key of ['allow', 'disallow'] as const) {
      const entry = group[key]
      if (entry === undefined) continue
      const paths = Array.isArray(entry) ? texts(entry) : undefined
      if (!paths || paths.some((item) => !cleanToken(item) || !item.startsWith('/'))) {
        fail(raw, 'robots', `robots ${key} must contain root-relative paths`, `Use paths such as "/" or "/private/".`)
      }
      decoded[key] = paths
    }
    rejectUnknownKeys(within(within(source, 'groups'), index), group, ROBOTS_GROUP_KEYS, 'robots.groups.')
    groups.push(decoded)
  }
  rejectUnknownKeys(source, value, ROBOTS_KEYS, 'robots.')
  return value.groups === undefined ? {} : { groups }
}

/** `source` starts at the person, for the lines of its own keys. */
function decodePerson(source: string, value: Json, key: string) {
  if (!isJsonObject(value))
    fail(source, key, `site.json "${key}" must be an object`, `Set "${key}" to an object with a non-empty name.`)
  const name = value.name
  if (!isText(name) || !name.trim()) {
    fail(source, 'name', `site.json "${key}.name" is required`, `Set "${key}.name" to a non-empty string.`)
  }
  const person: SitePerson = { name }
  for (const field of ['url', 'jobTitle', 'image'] as const)
    setDefined(person, field, optionalString(source, value, field))
  setDefined(person, 'sameAs', decodeSameAs(source, value.sameAs, key))
  rejectUnknownKeys(source, value, PERSON_KEYS, `${key}.`)
  return person
}

function decodeAuthors(raw: string, value: Json | undefined) {
  if (value === undefined) return undefined
  if (!Array.isArray(value))
    fail(raw, 'authors', 'site.json "authors" must be an array', 'Use an array of people, each with a name.')
  const source = within(raw, 'authors')
  return value.map((person, index) => decodePerson(within(source, index), person, 'authors'))
}

function decodeDiscovery(raw: string, value: Json | undefined) {
  if (value === undefined) return undefined
  if (!isJsonObject(value))
    fail(raw, 'discovery', 'site.json discovery must be an object', 'Use { "featured": ["about"], "notes": "..." }.')
  const source = within(raw, 'discovery')
  const discovery: NonNullable<SiteConfig['discovery']> = {}
  if (value.featured !== undefined) {
    const featured = Array.isArray(value.featured) ? texts(value.featured) : undefined
    if (!featured || featured.some((item) => !item.trim() || item.startsWith('/') || item.includes('.html'))) {
      fail(
        source,
        'featured',
        'site.json discovery.featured must be slug strings',
        'Use slugs such as "index" or "insights/hello" with no leading slash or .html.',
      )
    }
    discovery.featured = featured
  }
  const notes = value.notes
  if (notes !== undefined) {
    if (!isText(notes))
      fail(
        source,
        'notes',
        'site.json discovery.notes must be a string',
        'Set discovery.notes to a string or remove it.',
      )
    if (notes.includes('##')) {
      fail(
        source,
        'notes',
        'site.json discovery.notes cannot contain markdown headings',
        'llms.txt v2 forbids headings in the notes block. Remove ## from discovery.notes.',
      )
    }
    discovery.notes = notes
  }
  rejectUnknownKeys(source, value, DISCOVERY_KEYS, 'discovery.')
  return discovery
}

function requiredProductString(raw: string, owner: JsonObject, key: string) {
  const value = owner[key]
  if (!isText(value) || !value.trim())
    fail(raw, key, `site.json product.${key} is required`, `Set product.${key} to a non-empty string.`)
  return value
}

function decodeOffer(raw: string, value: Json | undefined) {
  if (value === undefined) return undefined
  if (!isJsonObject(value))
    fail(raw, 'offers', 'site.json product.offers must be an object', 'Declare only truthful visible offer facts.')
  const source = within(raw, 'offers')
  const offer: SiteOffer = {}
  for (const key of ['price', 'priceCurrency'] as const) setDefined(offer, key, optionalString(source, value, key))
  if ((offer.price === undefined) !== (offer.priceCurrency === undefined)) {
    fail(
      raw,
      'offers',
      'Product offer price and currency must be declared together',
      'Set both price and priceCurrency, or omit both.',
    )
  }
  for (const key of ['availability', 'url'] as const)
    setDefined(offer, key, optionalString(source, value, key, `product.offers.${key}`))
  rejectUnknownKeys(source, value, OFFER_KEYS, 'product.offers.')
  return offer
}

function decodeProduct(raw: string, value: Json | undefined) {
  if (value === undefined) return undefined
  if (!isJsonObject(value))
    fail(raw, 'product', 'site.json product must be an object', 'Declare name, description, and canonical path.')
  const source = within(raw, 'product')
  const name = requiredProductString(source, value, 'name')
  const description = requiredProductString(source, value, 'description')
  const path = requiredProductString(source, value, 'path')
  if (!path.startsWith('/') || !path.endsWith('/')) {
    fail(source, 'path', 'site.json product.path must be a canonical route path', 'Use a path such as "/platform/".')
  }
  const product: SiteProduct = { name, description, path }
  setDefined(product, 'offers', decodeOffer(source, value.offers))
  for (const key of PRODUCT_TEXT_KEYS) setDefined(product, key, optionalString(source, value, key, `product.${key}`))
  rejectUnknownKeys(source, value, PRODUCT_KEYS, 'product.')
  return product
}

function decodeBrand(raw: string, owner: JsonObject) {
  const value = optionalObject(raw, owner, 'brand', 'brand')
  if (!value) return undefined
  const source = within(raw, 'brand')
  const brand: SiteBrand = {}
  for (const key of BRAND_KEYS) setDefined(brand, key, optionalString(source, value, key, `brand.${key}`))
  rejectUnknownKeys(source, value, BRAND_KEYS, 'brand.')
  return brand
}

function decodeOrganization(raw: string, owner: JsonObject) {
  const value = optionalObject(raw, owner, 'organization', 'organization')
  if (!value) return undefined
  const source = within(raw, 'organization')
  const organization: SiteOrganization = {}
  for (const key of ['name', 'legalName', 'logo'] as const)
    setDefined(organization, key, optionalString(source, value, key, `organization.${key}`))
  setDefined(organization, 'sameAs', decodeSameAs(source, value.sameAs, 'organization'))
  setDefined(organization, 'contact', decodeContact(source, value, 'organization.contact'))
  setDefined(organization, 'address', decodeAddress(source, value, 'organization.address'))
  rejectUnknownKeys(source, value, ORGANIZATION_KEYS, 'organization.')
  return organization
}

function decodeTopics(raw: string, value: Json | undefined) {
  if (value === undefined) return undefined
  const topics = Array.isArray(value) ? texts(value) : undefined
  if (!topics)
    fail(
      raw,
      'topics',
      'site.json "topics" must be an array of strings',
      'Use an array such as ["design", "branding"].',
    )
  return topics
}

function decodeUrl(raw: string, value: string) {
  try {
    const url = new URL(value)
    if (/^https?:$/.test(url.protocol) && url.pathname === '/' && !url.search && !url.hash) return url.origin
  } catch {
    // Reported below with the same message as a non-origin URL.
  }
  return fail(
    raw,
    'url',
    'site.json "url" must be an HTTP(S) origin',
    'Use an origin such as https://example.com with no path, query, or hash.',
  )
}

// Keep the resolver and its source diagnostics out of template data and serialized site facts.
export const localization = Symbol('localization')
export type BuildSiteConfig = SiteConfig & {
  runtime?: 'none'
  redirects?: 'vercel.json'
  [localization]?: ReturnType<typeof parseSiteLocalization>
}

export function parseSiteConfig(raw: string, file = 'src/site.json'): BuildSiteConfig {
  let parsed: Json
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new BuildError('src/site.json is not valid JSON', {
      file,
      line: 1,
      hint: error instanceof Error ? error.message : 'Fix JSON syntax.',
    })
  }
  if (!isJsonObject(parsed))
    fail(raw, 'name', 'src/site.json must contain an object', 'Start with name, url, and description.')

  const name = requiredString(raw, parsed, 'name')
  const url = requiredString(raw, parsed, 'url')
  const description = requiredString(raw, parsed, 'description')
  const site: BuildSiteConfig = { name, url, description }
  for (const key of ['locale', 'twitter', 'image', 'ogImage'] as const)
    setDefined(site, key, optionalString(raw, parsed, key))
  const scroll = parsed.scroll
  if (scroll === 'lenis' || scroll === 'native') site.scroll = scroll
  else if (scroll !== undefined) {
    fail(
      raw,
      'scroll',
      'site.json "scroll" must be "lenis" or "native"',
      'Use "lenis" for smooth scrolling or "native" to exclude Lenis from the build.',
    )
  }
  if (parsed.redirects !== undefined) {
    if (parsed.redirects !== 'vercel.json')
      fail(raw, 'redirects', 'Invalid redirect configuration', 'Use "redirects": "vercel.json" or omit the key.')
    site.redirects = parsed.redirects
  }
  if (parsed.runtime !== undefined) {
    if (parsed.runtime !== 'none')
      fail(raw, 'runtime', 'site.json "runtime" must be "none" when set', 'Omit "runtime" to keep window.snz.')
    if (scroll !== 'native')
      fail(raw, 'runtime', '"runtime": "none" requires native scrolling', 'Set "scroll": "native" or remove "runtime".')
    site.runtime = parsed.runtime
  }
  site.url = decodeUrl(raw, url)
  if (parsed.localization !== undefined) site[localization] = parseSiteLocalization(raw, site, parsed.localization)

  // Checks that existed before the decoder keep their order, so existing errors win.
  setDefined(site, 'product', decodeProduct(raw, parsed.product))
  setDefined(site, 'robots', decodeRobots(raw, parsed.robots))
  if (parsed.author !== undefined) site.author = decodePerson(within(raw, 'author'), parsed.author, 'author')
  setDefined(site, 'authors', decodeAuthors(raw, parsed.authors))
  setDefined(site, 'discovery', decodeDiscovery(raw, parsed.discovery))

  setDefined(site, 'organization', decodeOrganization(raw, parsed))
  setDefined(site, 'brand', decodeBrand(raw, parsed))
  setDefined(site, 'sameAs', decodeSameAs(raw, parsed.sameAs, 'site'))
  setDefined(site, 'contact', decodeContact(raw, parsed, 'contact'))
  setDefined(site, 'address', decodeAddress(raw, parsed, 'address'))
  setDefined(site, 'topics', decodeTopics(raw, parsed.topics))
  rejectUnknownKeys(raw, parsed, SITE_KEYS, '')
  return site
}

export async function loadSiteConfig(file: string) {
  const fullPath = resolve(file)
  const shown = displayFile(fullPath)
  const raw = await readFile(fullPath, 'utf8').catch((error) => {
    throw new BuildError('Could not read src/site.json', {
      file: shown,
      hint: error instanceof Error ? error.message : 'Create src/site.json.',
    })
  })
  return parseSiteConfig(raw, shown)
}
