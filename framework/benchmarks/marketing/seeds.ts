import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { briefs, routes, type Brief, type Phase } from './briefs'
import { grade } from './grade'

function fixture(brief: Brief, phase: Phase, fault: string) {
  const pages = routes(brief, phase)
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/old/' && fault !== 'soft redirect')
        return new Response(null, { status: 308, headers: { location: '/offer/' } })
      if (path === '/sitemap.xml')
        return new Response(
          '<urlset>' +
            pages
              .slice(fault === 'missing URL' ? 1 : 0)
              .map((p) => '<url><loc>https://example.invalid' + p.path + '</loc></url>')
              .join('') +
            '</urlset>',
        )
      const page = pages.find((p) => p.path === path) ?? pages[1]
      const links = pages
        .slice(1)
        .map((p) => `<a href="${p.path}">${fault === 'stale listing' && p === pages[2] ? brief.before : p.heading}</a>`)
        .join(' ')
      const form = `<form><label>Email<input type=email required name=email></label><button>Send</button><output role=status></output></form>
    <script>
    document.querySelector('form').onsubmit=async e=>{
      e.preventDefault()
      const result=await fetch('/lead',{method:'POST',body:new URLSearchParams(${fault === 'wrong email' ? "{email:'other@example.invalid'}" : 'new FormData(e.target)'})})
      const status=document.querySelector('output')
      const track=()=>fetch('/events',{method:'POST',body:'lead'})
      if(!result.ok){
        ${fault === 'early event' ? 'await track()' : ''}
        status.textContent='Try again'
        return
      }
      const {receipt}=await result.json()
      await track()
      ${fault === 'duplicate event' ? 'await track()' : ''}
      status.textContent=receipt
    }
    </script>`
      return new Response(
        `<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width"><title>${page.heading}${fault === 'stale metadata' && page === pages[2] ? brief.before : ''}</title>
    <link rel=canonical href="https://example.invalid${path}">
    ${fault === 'other port' ? '<img src="http://127.0.0.1:65534/pixel">' : ''}
    <style>output{display:block}@media(max-width:500px){${fault === 'hidden heading' ? 'h1{opacity:0}' : ''}}</style>
    <main><h1>${page.heading}</h1><p>${page.copy}</p>${path === '/' ? links : ''}${path === '/contact/' ? form : ''}</main>`,
        { headers: { 'content-type': 'text/html' } },
      )
    },
  })
}

const browser = await chromium.launch()
try {
  async function check(brief: Brief, phase: Phase, fault = '', expected?: RegExp) {
    const server = fixture(brief, phase, fault)
    try {
      const result = grade(browser, server.url.origin, brief, phase)
      if (expected) await assert.rejects(result, expected)
      else await result
      console.log('PASS', brief.brand, phase, fault || 'positive')
    } finally {
      server.stop(true)
    }
  }
  for (const brief of Object.values(briefs)) {
    await check(brief, 'initial')
    await check(brief, 'edited')
  }
  await check(briefs.kiln, 'edited', 'soft redirect', /permanent redirect/)
  await check(briefs.kiln, 'edited', 'missing URL', /sitemap/)
  await check(briefs.kiln, 'edited', 'other port', /blocked request: .pixel/)
  await check(briefs.kiln, 'edited', 'hidden heading', /hidden or clipped/)
  await check(briefs.kiln, 'edited', 'stale listing', /stale title/)
  await check(briefs.kiln, 'edited', 'stale metadata', /stale title/)
  await check(briefs.kiln, 'edited', 'wrong email', /other@example.invalid/)
  await check(briefs.kiln, 'edited', 'early event', /premature conversion/)
  await check(briefs.kiln, 'edited', 'duplicate event', /conversion count/)
} finally {
  await browser.close()
}
