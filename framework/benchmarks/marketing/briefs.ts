export const briefs = {
  kiln: {
    brand: 'Morrow Kiln',
    home: 'Clay classes in Alder Bay',
    offer: 'Wheel workshop',
    detail: 'Saturday at 10 am · $65 per person',
    contact: 'Request a seat',
    before: 'Meet our resident potter',
    after: 'Meet our visiting potter',
    story: 'Lio shapes bowls from local red clay.',
  },
  tide: {
    brand: 'Tide Ledger',
    home: 'Inventory tools for boatyards',
    offer: 'Fleet plan',
    detail: '$240 per month · 12 vessels included',
    contact: 'Book a demo',
    before: 'How North Dock tracks parts',
    after: 'How South Dock tracks parts',
    story: 'The crew scans each spare before departure.',
  },
}

export type Brief = (typeof briefs)[keyof typeof briefs]
export type Phase = 'initial' | 'edited'

export function routes(brief: Brief, phase: Phase) {
  const title = phase === 'initial' ? brief.before : brief.after
  return [
    { path: '/', heading: brief.home, copy: brief.brand },
    { path: '/offer/', heading: brief.offer, copy: brief.detail },
    { path: '/stories/one/', heading: title, copy: brief.story },
    { path: '/contact/', heading: brief.contact, copy: brief.brand },
  ]
}
