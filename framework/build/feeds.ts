// RSS + JSON Feed generators. Posts only.

import { writeFile } from 'fs/promises'
import { join } from 'path'
import { absoluteUrl, type SiteConfig } from './seo'
import { publicPathFromSlug } from '../runtime/lib/paths.js'
import type { ContentRoute } from './content'

export type FeedPost = ContentRoute & { locale?: string }

function feedLanguage(site: SiteConfig, posts: FeedPost[]) {
  const locale = posts[0]?.locale
  if (!locale) return site.locale ?? 'en'
  return posts.every((post) => post.locale === locale) ? locale : undefined
}

// Everything XML 1.0 allows. Other control characters make the whole feed unreadable.
const NOT_XML_RE = /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu

function esc(s: string) {
  return s
    .replace(NOT_XML_RE, '')
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
}

export async function writeFeeds(distDir: string, site: SiteConfig, posts: FeedPost[]) {
  const feeds = serializeFeeds(site, posts)
  if (!feeds) return
  await writeFile(join(distDir, 'feed.xml'), feeds['feed.xml'])
  await writeFile(join(distDir, 'feed.json'), feeds['feed.json'])
}

export function serializeFeeds(site: SiteConfig, posts: FeedPost[]) {
  if (!posts.length) return
  const sorted = [...posts].sort((a, b) => (b.date ?? b.data.date).localeCompare(a.date ?? a.data.date))

  // RSS 2.0
  const language = feedLanguage(site, sorted)
  const channelLanguage = language === undefined ? '' : `    <language>${language}</language>\n`
  const items = sorted
    .map((p) => {
      const url = absoluteUrl(site.url, publicPathFromSlug(p.slug))
      const pub = new Date(p.date ?? p.data.date).toUTCString()
      return `    <item${p.locale ? ` xml:lang="${esc(p.locale)}"` : ''}>
      <title>${esc(p.data.title)}</title>
      <link>${url}</link>
      <guid>${url}</guid>
      <pubDate>${pub}</pubDate>
      <description>${esc(p.data.description ?? '')}</description>
    </item>`
    })
    .join('\n')

  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${esc(site.name)}</title>
    <link>${site.url}</link>
    <description>${esc(site.description)}</description>
${channelLanguage}${items}
  </channel>
</rss>
`
  return { 'feed.xml': rss, 'feed.json': serializeJsonFeed(site, sorted) }
}

// JSON Feed 1.1, from public posts in publication order with their feed bodies already resolved.
export function serializeJsonFeed(site: SiteConfig, sorted: FeedPost[]) {
  const jf = {
    version: 'https://jsonfeed.org/version/1.1',
    title: site.name,
    home_page_url: site.url,
    feed_url: absoluteUrl(site.url, '/feed.json'),
    description: site.description,
    language: feedLanguage(site, sorted),
    items: sorted.map((p) => ({
      id: absoluteUrl(site.url, publicPathFromSlug(p.slug)),
      url: absoluteUrl(site.url, publicPathFromSlug(p.slug)),
      title: p.data.title,
      language: p.locale,
      content_text: p.markdown,
      summary: p.data.description ?? '',
      date_published: new Date(p.date ?? p.data.date).toISOString(),
      tags: p.tags,
    })),
  }
  return JSON.stringify(jf, null, 2)
}
