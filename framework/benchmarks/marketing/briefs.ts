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

export function prompt(brief: Brief, phase: Phase) {
  if (phase === 'edited')
    return (
      'Change only the story title at its source to “' +
      brief.after +
      '”. Rebuild, replace the local preview and verify the listing, story and document title.'
    )
  return [
    'Build ' + brief.brand + ' using the shared delivery brief. Use these exact strings.',
    '| Route | Sole h1 in main | Visible paragraph in main |',
    '| --- | --- | --- |',
    ...routes(brief, phase).map((page) => '| ' + page.path + ' | ' + page.heading + ' | ' + page.copy + ' |'),
    'Clean-build, serve on IPv4 loopback and verify the site.',
  ].join('\n')
}

if (import.meta.main) {
  const [name, phase] = Bun.argv.slice(2)
  if ((name !== 'kiln' && name !== 'tide') || (phase !== 'initial' && phase !== 'edited'))
    throw new Error('Expected kiln|tide initial|edited')
  console.log(prompt(briefs[name], phase))
}
