export function GET() {
  const urls = ['/', '/offer/', '/stories/one/', '/contact/'].map(
    (path) => '<url><loc>https://example.invalid' + path + '</loc></url>',
  )
  return new Response('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls.join('') + '</urlset>')
}
