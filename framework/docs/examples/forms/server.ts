import { join } from 'node:path'
import { findDistFile, requestPath } from '../../../build/dist-file'

// Local rehearsal only. Accept one synthetic address and never send mail or reserve seats.
export function serveRecipe(site: string) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: 4096,
    async fetch(request) {
      const path = requestPath(request)
      if (request.method === 'GET') {
        const asset = await findDistFile(join(site, 'dist'), path)
        return asset ? new Response(asset.file) : new Response(null, { status: 404 })
      }
      if (request.method !== 'POST' || (path !== '/signup' && path !== '/booking-request')) {
        return new Response(null, { status: 404 })
      }
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
        return new Response(null, { status: 415 })
      }
      const fields = new URLSearchParams(await request.text())
      const booking = path === '/booking-request'
      if (
        fields.get('email') !== 'reader@example.test' ||
        fields.size !== (booking ? 2 : 1) ||
        (booking && !['morning', 'evening'].includes(fields.get('session') ?? ''))
      ) {
        return new Response(null, { status: 422 })
      }
      return Response.json({ confirmed: booking ? 'booking' : 'signup' }, { status: 201 })
    },
  })
}

if (import.meta.main) console.log(serveRecipe(process.cwd()).url.href)
