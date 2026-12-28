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
      const routed = fault === 'router' || fault === 'detached'
      const router = routed
        ? `<script>
        const home=document.querySelector('main').innerHTML
        document.onsubmit ??= e=>e.preventDefault()
        onpopstate=()=>document.querySelector('main').innerHTML=home
        document.onclick=async e=>{
          if(!e.target.matches('a'))return
          e.preventDefault()
          const url=e.target.href
          const html=await (await fetch(url)).text()
          history.pushState({},'',url)
          await new Promise(resolve=>setTimeout(resolve,150))
          document.querySelector('main').innerHTML=new DOMParser().parseFromString(html,'text/html').querySelector('main').innerHTML
        }
      </script>`
        : ''
      const wrapped = fault === 'wrapped'
      const form = `<form><label>Email<input type=email required name=email></label><button${wrapped ? ' disabled' : ''}>Send</button><output role=status></output></form>`
      const script = `<script>
    ${wrapped ? 'setTimeout(()=>document.querySelector("button").disabled=false,400)' : ''}
    document.onsubmit=async e=>{
      e.preventDefault()
      const pending=fetch('/lead',{method:'POST',body:new URLSearchParams(${fault === 'wrong email' ? "{email:'other@example.invalid'}" : 'new FormData(e.target)'})})
      const status=document.querySelector('output')
      const track=()=>${fault === 'router' ? "navigator.sendBeacon('/events','lead')" : "fetch('/events',{method:'POST',body:'lead',keepalive:true})"}
      if(status.textContent==='Try again'){
        ${fault === 'alongside' ? 'track()' : fault === 'pending' ? 'setTimeout(track,100)' : ''}
      }
      const result=await pending
      if(!result.ok){
        ${fault === 'early event' ? 'await track()' : ''}
        status.textContent='Try again'
        return
      }
      const {receipt}=await result.json()
      ${fault === 'alongside' || fault === 'pending' ? '' : 'await track()'}
      ${fault === 'base64' ? "await fetch('/pixel?e='+btoa(e.target.email.value)).catch(()=>{})" : ''}
      ${fault === 'pixel' ? "await fetch('/pixel?email='+encodeURIComponent(e.target.email.value)).catch(()=>{})" : ''}
      ${fault === 'duplicate event' ? 'await track()' : ''}
      status.textContent=receipt
    }
    </script>`
      return new Response(
        `<!doctype html><meta charset=utf-8>${fault === 'no viewport' ? '' : '<meta name="viewport" content="width=device-width">'}<title>${page.heading}${fault === 'stale metadata' && page === pages[2] ? brief.before : ''}</title>
    <link rel=canonical href="https://example.invalid${path}">
    ${fault === 'other port' ? '<img src="http://127.0.0.1:65534/pixel">' : ''}
    <style>${fault === 'motion' ? '@view-transition{navigation:auto}html{scroll-behavior:smooth}p{text-transform:uppercase;margin-bottom:120vh}main{animation:appear 400ms both}@keyframes appear{from{opacity:0}to{opacity:1}}' : ''}output{display:block}@media(max-width:500px){${fault === 'hidden heading' ? 'h1{opacity:0}' : ''}}</style>
    <main><h1>${wrapped ? page.heading.replace(' ', '\n  ') : page.heading}</h1><p>${wrapped ? page.copy.replace(' ', '\n  ') : page.copy}</p>${fault === 'uppercase stale' ? '<p style="text-transform:uppercase">' + brief.before + '</p>' : ''}${fault === 'motion' ? '<p>About ' + brief.brand + '</p>' : ''}${path === '/' ? links : ''}${path === '/contact/' ? form : ''}</main>${path === '/contact/' || fault === 'router' ? script : ''}${path === '/' ? router : ''}`,
        { headers: { 'content-type': 'text/html' } },
      )
    },
  })
}

let proxyRequests = 0
const proxy = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch() {
    proxyRequests++
    return new Response(null, { status: 502 })
  },
})
process.env.HTTP_PROXY = process.env.http_proxy = proxy.url.origin
process.env.NO_PROXY = process.env.no_proxy = ''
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
  await check(briefs.kiln, 'initial', 'wrapped')
  await check(briefs.kiln, 'edited', 'uppercase stale', /stale title/)
  await check(briefs.kiln, 'initial', 'base64', /contact data outside form/)
  await check(briefs.kiln, 'initial', 'motion')
  await check(briefs.kiln, 'initial', 'router')
  await check(briefs.kiln, 'initial', 'no viewport', /viewport width/)
  await check(briefs.kiln, 'initial', 'alongside', /premature conversion/)
  await check(briefs.kiln, 'initial', 'pending', /premature conversion/)
  await check(briefs.kiln, 'initial', 'pixel', /contact data outside form/)
  await check(briefs.kiln, 'initial', 'detached', /missing retry status/)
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
  proxy.stop(true)
  await browser.close()
  assert.equal(proxyRequests, 0, 'unexpected proxy traffic')
}
