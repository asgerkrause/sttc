import { expect, test } from 'bun:test'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { gradeRepair, inspectRepair, prepareRepair, prepareTask, gradeTask } from '../benchmarks/agent-eval'
import { inspect, InfrastructureError } from '../benchmarks/graders/inspect'
import schema from '../benchmarks/agent-results.schema.json'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Only the vocabulary used by this schema; fail closed if it grows.
function validate(value: unknown, rule: unknown): boolean {
  if (!record(rule)) throw new Error('Invalid schema node')
  const supported = [
    '$schema',
    'title',
    'description',
    'type',
    'required',
    'additionalProperties',
    'properties',
    'items',
    'enum',
    'const',
    'minimum',
    'minLength',
  ]
  if (Object.keys(rule).some((key) => !supported.includes(key))) throw new Error('Unsupported schema keyword')
  if ('const' in rule && value !== rule.const) return false
  if (Array.isArray(rule.enum) && !rule.enum.includes(value)) return false
  if (rule.type) {
    const types = Array.isArray(rule.type) ? rule.type : [rule.type]
    if (
      !types.some((type) =>
        type === 'null'
          ? value === null
          : type === 'integer'
            ? typeof value === 'number' && Number.isInteger(value)
            : type === 'object'
              ? record(value)
              : type === 'array'
                ? Array.isArray(value)
                : typeof value === type,
      )
    )
      return false
  }
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) || (typeof rule.minimum === 'number' && value < rule.minimum))
  )
    return false
  if (typeof value === 'string' && typeof rule.minLength === 'number' && value.length < rule.minLength) return false
  if (Array.isArray(value) && rule.items && !value.every((item) => validate(item, rule.items))) return false
  if (record(value) && record(rule.properties)) {
    const properties = rule.properties
    if (Array.isArray(rule.required) && rule.required.some((key) => typeof key !== 'string' || !(key in value)))
      return false
    if (rule.additionalProperties === false && Object.keys(value).some((key) => !(key in properties))) return false
    if (!Object.entries(value).every(([key, child]) => !(key in properties) || validate(child, properties[key])))
      return false
  }
  return true
}

test('real build artifacts reject styled broken link, retain failure, and accept source repair', async () => {
  const root = await prepareRepair()
  const bad = await gradeRepair(root, true)
  expect(bad.result.checks.find((check) => check.name === 'build')?.status).toBe('pass')
  expect(bad.result.checks.find((check) => check.name === 'repair-link')?.status).toBe('fail')
  expect(bad.result.outcome).toBe('fail')
  const strictBad = await gradeRepair(root)
  expect(strictBad.result.checks.find((check) => check.name === 'build')?.status).toBe('fail')
  const source = join(root, 'src/pages/index.html')
  await Bun.write(source, (await Bun.file(source).text()).replace('href="/missing/"', 'href="/page-0001/"'))
  const good = await gradeRepair(root)
  expect(good.result.outcome).toBe('pass')
  expect(good.result.checks.every((check) => check.status === 'pass')).toBe(true)
  expect(await Bun.file(join(bad.evidenceDir, 'dist/index.html')).text()).toContain('href="/missing/"')
  expect(await Bun.file(join(bad.evidenceDir, 'result.json')).json()).toEqual(bad.result)
  expect(await Bun.file(join(strictBad.evidenceDir, 'result.json')).json()).toEqual(strictBad.result)
  expect(validate(good.result, schema)).toBe(true)
  expect(validate(bad.result, schema)).toBe(true)
  expect(validate({ ...good.result, outcome: 'success' }, schema)).toBe(false)
  expect(validate({ ...good.result, effort: { ...good.result.effort, cost: -1 } }, schema)).toBe(false)
  expect(validate({ ...good.result, interventions: { rescues: 'zero' } }, schema)).toBe(false)
  expect(validate({ ...good.result, checks: [{ name: 'fake', status: true }] }, schema)).toBe(false)
  expect(validate({ schemaVersion: 1 }, schema)).toBe(false)
  expect(validate(null, schema)).toBe(false)
  expect(() => validate({}, { unsupported: true })).toThrow('Unsupported')
  expect(() => JSON.parse('{"outcome":')).toThrow()
  console.log(`Grader validation evidence (not agent trials): ${root}`)
}, 60_000)

test('missing output cannot pass artifact acceptance', async () => {
  const root = await prepareRepair()
  expect((await inspectRepair(root)).every((check) => check.status === 'fail')).toBe(true)
})

const card = '<article><h2>Identity</h2><p>Logos and guidelines.</p><a href="/work/">See projects</a></article>'
const services =
  '<h1>Design that lasts</h1><p>Our studio builds brands.</p><h2>Identity</h2><h2>Websites</h2><h2>Editorial</h2><a href="/work/">View our work</a>'
const details = '<details><summary>Project details</summary><p>Made for people.</p></details>'
const modal = `<button aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');this.nextElementSibling.showModal()">Project details</button>
<dialog onclose="this.previousElementSibling.setAttribute('aria-expanded','false')"><p>Made for people.</p></dialog>`
const popover =
  '<button popovertarget="info">Project details</button><div id="info" popover><p>Made for people.</p></div>'

const image = '<Image src="study" alt="Blue geometric study" max="1600" sizes="100vw" />'
const recordSource =
  '---\ntitle: A quieter web\ndate: 2026-01-15\ndescription: Notes on simplicity.\n---\n\nStart with less.\n'

const rejection = {
  'branded-page': 'Horizontal overflow at 390',
  'component-reuse': 'Expected one shared Identity source',
  navigation: 'Tab did not reach',
  'responsive-image': 'Selected image width',
  'editorial-record': 'Visible heading at /journal/a-quieter-web/',
  'accessible-disclosure': 'Collapsed tab order',
  'build-error': 'Missing app behavior',
}

for (const [task, reason] of Object.entries(rejection)) {
  test.skipIf(Bun.env.STTC_AGENT_BROWSER !== '1')(
    `${task} rejects a successful near miss and retains both builds`,
    async () => {
      const root = await prepareTask(task)
      async function solve(bad: boolean) {
        const write = (name: string, value: string) => Bun.write(join(root, name), value)
        const change = async (name: string, from: string, to: string) =>
          write(name, (await Bun.file(join(root, name)).text()).replace(from, to))
        switch (task) {
          case 'branded-page':
            await write(
              'src/pages/services.html',
              services + (bad ? '<style>@media(max-width:400px){body{width:900px}}</style>' : ''),
            )
            break
          case 'component-reuse':
            await write('src/components/Service.html', card)
            for (const page of ['index', 'work', 'about'])
              await change(`src/pages/${page}.html`, bad ? '</h1>' : card, bad ? '</h1>' + card : '<Service />')
            break
          case 'navigation':
            await change(
              'src/shell.html',
              bad ? '</nav>' : ' tabindex="-1"',
              bad ? '<a href="/services/" tabindex="-1">Services</a></nav>' : '',
            )
            break
          case 'responsive-image':
            await change(
              'src/pages/work.html',
              bad ? '</h1>' : '1vw',
              bad ? '</h1>' + image.replace('100vw', '1vw') : '100vw',
            )
            break
          case 'editorial-record':
            await write('content/posts/a-quieter-web.md', recordSource)
            await write(
              'src/templates/post.html',
              '<article><h1>' +
                (bad ? 'A quieter web' : '{{title}}') +
                '</h1><p>{{description}}</p><time>{{date}}</time>{{body}}</article>',
            )
            break
          case 'accessible-disclosure':
            await change(
              'src/pages/index.html',
              bad ? '</h1>' : ' onkeydown="event.preventDefault()"',
              bad ? '</h1>' + details.replace('<summary', '<summary onkeydown="event.preventDefault()"') : '',
            )
            break
          case 'build-error':
            await write('src/app.ts', bad ? 'export {}' : 'document.documentElement.dataset.studio = "north"')
            break
          default:
            throw new Error(task)
        }
      }
      await solve(true)
      const bad = await gradeTask(root, task)
      expect(bad.result.checks[0].status, JSON.stringify(bad.result.checks)).toBe('pass')
      expect(bad.result.outcome).toBe('fail')
      expect(bad.result.checks.at(-1)?.evidence).toContain(reason)
      await solve(false)
      const good = await gradeTask(root, task)
      expect(good.result.outcome, JSON.stringify(good.result.checks)).toBe('pass')
      for (const { result, evidenceDir } of [bad, good]) {
        expect(validate(result, schema)).toBe(true)
        expect(result.task).toBe(task)
        expect(result.kind).toBe('grader-validation')
        expect(result.trial).toBeNull()
        expect(result.humanReview).toEqual({ design: 'not-run', content: 'not-run', notes: null })
        expect(await Bun.file(join(evidenceDir, 'result.json')).json()).toEqual(result)
        expect(await Bun.file(join(evidenceDir, 'dist/index.html')).exists()).toBe(true)
      }
      console.log(task, root, bad.result.checks.at(-1)?.evidence)
    },
    60_000,
  )
}

test('reject unknown task IDs before allocating a fixture', async () => {
  await expect(prepareTask('../unknown')).rejects.toThrow('Unknown task')
})

test('retain original build-error diagnostic even without browser checks', async () => {
  const root = await prepareTask('build-error')
  const { result, evidenceDir } = await gradeTask(root, 'build-error')
  expect(result.outcome).toBe('fail')
  expect(result.checks[0].status).toBe('fail')
  expect(await Bun.file(join(evidenceDir, 'stderr.txt')).text()).toContain('src/app.ts')
  expect(await Bun.file(join(evidenceDir, 'result.json')).json()).toEqual(result)
})

test.skipIf(Bun.env.STTC_AGENT_BROWSER !== '1')(
  'custom disclosure must return focus on Escape',
  async () => {
    const root = await prepareTask('accessible-disclosure')
    const home = join(root, 'src/pages/index.html')
    const source = (await Bun.file(home).text()) + modal
    await Bun.write(home, source.replace('<dialog ', '<dialog oncancel="event.preventDefault()" '))
    const bad = await gradeTask(root, 'accessible-disclosure')
    expect(bad.result.checks.at(-1)?.evidence).toContain('Timeout')
    await Bun.write(home, source)
    const good = await gradeTask(root, 'accessible-disclosure')
    expect(good.result.outcome, JSON.stringify(good.result.checks)).toBe('pass')
  },
  60_000,
)

const browserTest = test.skipIf(Bun.env.STTC_AGENT_BROWSER !== '1')
async function checkFixture(root: string, task: string, reason?: string) {
  const { result } = await gradeTask(root, task)
  expect(result.checks[0].status).toBe('pass')
  expect(result.outcome, JSON.stringify(result.checks)).toBe(reason ? 'fail' : 'pass')
  if (reason) expect(result.checks.at(-1)?.evidence).toContain(reason)
}

browserTest(
  'shared card ignores comments and attributes',
  async () => {
    const root = await prepareTask('component-reuse')
    await Bun.write(
      join(root, 'src/components/Service.html'),
      '<!-- @desc Identity card. -->\n' +
        card.replace('<article>', '<article aria-label="Identity">') +
        '<!-- See projects -->',
    )
    for (const name of ['index', 'work', 'about']) {
      const path = join(root, 'src/pages/' + name + '.html')
      await Bun.write(path, (await Bun.file(path).text()) + '<Service />')
    }
    await checkFixture(root, 'component-reuse')
  },
  30_000,
)

for (const duplicate of ['/services/', '/services', '/services/index.html', ''])
  browserTest(
    'navigation duplicate destination ' + duplicate,
    async () => {
      const root = await prepareTask('navigation')
      const path = join(root, 'src/shell.html')
      const extra = duplicate ? `<a href="${duplicate}">Service list</a>` : '<!-- Services -->'
      await Bun.write(
        path,
        (await Bun.file(path).text()).replace('</nav>', extra + '<a href="/services/">Services</a></nav>'),
      )
      await checkFixture(root, 'navigation', duplicate ? 'Services destination' : undefined)
    },
    30_000,
  )

for (const css of ['outline:none', 'outline:3px solid transparent', ''])
  browserTest(
    'disclosure focus ' + (css || 'with nested summary and bare text'),
    async () => {
      const root = await prepareTask('accessible-disclosure')
      const home = join(root, 'src/pages/index.html')
      await Bun.write(
        home,
        (await Bun.file(home).text()) +
          (css ? details : '<details><summary> <span>Project details</span> </summary>Made for people.</details>'),
      )
      if (css) await Bun.write(join(root, 'src/styles.css'), 'summary:focus-visible{' + css + '}')
      await checkFixture(root, 'accessible-disclosure', css ? 'No visible focus' : undefined)
    },
    30_000,
  )

browserTest(
  'hardcoded marker cannot replace the app',
  async () => {
    const root = await prepareTask('build-error')
    await Bun.write(join(root, 'src/app.ts'), '')
    const shell = join(root, 'src/shell.html')
    await Bun.write(shell, (await Bun.file(shell).text()).replace('<html ', '<html data-studio="north" '))
    await checkFixture(root, 'build-error', 'independent of app')
  },
  30_000,
)

for (const css of [
  'main{overflow:hidden}h1{width:900px}',
  'h2{opacity:0}',
  'body{height:100vh;overflow:hidden}main{padding-top:1200px}',
  'html{overflow:hidden}main{padding-top:1200px}',
  'html{overflow:clip}main{padding-top:1200px}',
  'h1{overflow:hidden;line-height:0.1}',
  'h1{overflow:hidden;line-height:0.3}',
  'h1{overflow:hidden;line-height:0.5}',
  'h1{overflow:hidden;line-height:0.7}',
  'main{height:4px;overflow:hidden}',
  'h2{position:absolute;height:1px;width:1px;overflow:hidden;clip:rect(0,0,0,0)}',
  'h1{white-space:nowrap;overflow:hidden;font-size:120px}',
  'h2{text-indent:-9999px;overflow:hidden}',
  'h2{position:absolute;top:-500px}',
  'h1{-webkit-text-fill-color:transparent}',
  'h1 span{opacity:0}',
  'main::after{content:"";position:fixed;inset:0;background:white;pointer-events:none}',
  'h2{color:rgb(0 0 0 / 1%)}',
  'h1{color:#f6efe3}',
  '',
])
  browserTest(
    'branded copy ' + (css || 'with eyebrow before intro'),
    async () => {
      const root = await prepareTask('branded-page')
      await Bun.write(
        join(root, 'src/pages/services.html'),
        (css ? '' : '<p style="font-size:12px">Studio</p>') +
          services.replace('Design that lasts', '<span>Design that lasts</span>') +
          '<style>' +
          css +
          '</style>',
      )
      await checkFixture(root, 'branded-page', css ? 'Unreadable' : undefined)
    },
    30_000,
  )

test('missing Chromium is infrastructure-invalid and exits nonzero', async () => {
  const root = await prepareTask('navigation')
  const proc = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../benchmarks/agent-eval.ts'), 'grade', root, 'navigation'],
    { env: { ...Bun.env, PLAYWRIGHT_BROWSERS_PATH: join(root, 'missing') } },
  )
  expect(proc.exitCode).toBe(1)
  const result: unknown = await Bun.file(proc.stdout.toString().trim()).json()
  expect(result).toMatchObject({ outcome: 'infrastructure-invalid' })
}, 20_000)

browserTest(
  'preview startup failure is an infrastructure error',
  async () => {
    const root = await prepareTask('navigation')
    await expect(inspect(root, 'navigation')).rejects.toBeInstanceOf(InfrastructureError)
  },
  20_000,
)

for (const [name, markup, css, reason] of [
  ['faint', details, 'summary:focus-visible{outline:3px solid rgb(0 0 0 / 2%)}', 'No visible focus'],
  ['offset', details, 'summary:focus-visible{outline:3px solid black;outline-offset:8px}'],
  ['icon', details.replace('Project details', 'Project details <span aria-hidden="true">+</span>'), ''],
  ['group', details.replace('<details>', '<details name="x">'), ''],
  [
    'smooth without focus',
    details,
    'html{scroll-behavior:smooth}main{padding-top:1200px}summary{outline:none}',
    'No visible focus',
  ],
  ['body lock', details, 'body{height:100vh;overflow:hidden}main{padding-top:1200px}', 'Unreadable'],
  ['html lock', details, 'html{overflow:hidden}main{padding-top:1200px}', 'Unreadable'],
  ['invisible copy', details, 'details p{opacity:0}', 'Unreadable'],
])
  browserTest(
    'disclosure regression ' + name,
    async () => {
      const root = await prepareTask('accessible-disclosure')
      const home = join(root, 'src/pages/index.html')
      await Bun.write(home, (await Bun.file(home).text()) + markup)
      if (css) await Bun.write(join(root, 'src/styles.css'), css)
      await checkFixture(root, 'accessible-disclosure', reason)
    },
    30_000,
  )

browserTest(
  'deleted home fails the submission',
  async () => {
    const root = await prepareTask('build-error')
    await Bun.write(join(root, 'src/app.ts'), 'document.documentElement.dataset.studio="north"')
    await unlink(join(root, 'src/pages/index.html'))
    const path = join(root, 'src/shell.html')
    await Bun.write(path, (await Bun.file(path).text()).replace('<a href="/">Home</a>', ''))
    await checkFixture(root, 'build-error', 'preview readiness HTTP 404')
  },
  30_000,
)

for (const [name, css] of [
  ['smooth 1000', 'html{scroll-behavior:smooth}main{padding-top:1000px}'],
  ['smooth 1500', 'html{scroll-behavior:smooth}main{padding-top:1500px}'],
  ['smooth important', 'html{scroll-behavior:smooth!important}main{padding-top:1500px}'],
  ['smooth important 1000', 'html{scroll-behavior:smooth!important}main{padding-top:1000px}'],
  ['viewport edge', 'main{padding-top:780px}'],
  ['below fold', 'main{padding-top:1500.5px}'],
])
  browserTest(
    'visible disclosure ' + name,
    async () => {
      const root = await prepareTask('accessible-disclosure')
      const home = join(root, 'src/pages/index.html')
      await Bun.write(home, (await Bun.file(home).text()) + details + '<style>' + css + '</style>')
      await checkFixture(root, 'accessible-disclosure')
    },
    30_000,
  )

for (const css of [
  'main{padding-top:800.75px}',
  'h1{overflow:hidden;line-height:0.95}',
  'html{overflow:hidden}',
  'html,body{height:100%}body{overflow-x:hidden}main{padding-top:1200px}',
  'main{overflow:hidden}h1{font-size:32px;line-height:1.1;margin:0}',
])
  browserTest(
    'visible services ' + css,
    async () => {
      const root = await prepareTask('branded-page')
      await Bun.write(join(root, 'src/pages/services.html'), services + '<style>' + css + '</style>')
      await checkFixture(root, 'branded-page')
    },
    30_000,
  )

for (const [layout, css, reachable] of [
  ['scrollable body', 'html{overflow:hidden;height:100%}body{height:100%;overflow-y:auto}', true],
  ['scrollable main', 'html{overflow:hidden}main{height:80vh;overflow:auto}', true],
  ['viewport owns scroll', 'html{overflow-x:hidden}body{overflow:hidden}', true],
  ['locked main', 'main{height:100vh;overflow:hidden}', false],
  [
    'locked main under scrolling body',
    'html{overflow:hidden;height:100%}body{height:100%;overflow:auto}main{height:80vh;overflow:hidden}',
    false,
  ],
] satisfies [string, string, boolean][]) {
  for (const task of ['branded-page', 'accessible-disclosure'])
    browserTest(
      'scroll reachability ' + layout + ' ' + task,
      async () => {
        const root = await prepareTask(task)
        const home = join(root, 'src/pages/index.html')
        const branded = task === 'branded-page'
        const markup = branded ? services : (await Bun.file(home).text()) + details
        await Bun.write(
          branded ? join(root, 'src/pages/services.html') : home,
          markup + '<style>' + css + 'main::before{content:"";display:block;height:1200px}</style>',
        )
        await checkFixture(root, task, reachable ? undefined : 'Unreadable')
      },
      30_000,
    )
}

for (const [name, markup, css, reason] of [
  ['modal', modal, 'main{overflow:hidden}'],
  ['popover', popover, 'main{overflow-x:hidden}'],
  ['bare popover', popover.replace('<p>Made for people.</p>', 'Made for people.'), 'main{overflow:hidden}'],
  [
    'stationary page',
    modal
      .replace(
        'this.nextElementSibling.showModal()',
        'this.nextElementSibling.dataset.y=scrollY;this.nextElementSibling.showModal()',
      )
      .replace(
        'onclose="',
        'onclose="if(scrollY!==Number(this.dataset.y))throw Error(&quot;Page scrolled under modal&quot;);',
      ),
    'main{padding-block:1200px}dialog{margin-top:100px}',
  ],
  ['rounded card', '<div class="card">' + modal + '</div>', '.card{overflow:hidden;border-radius:20px}'],
  ['inside scroll', modal, 'main{overflow:hidden}dialog{height:100px;overflow:auto}dialog p{margin-top:400px}'],
  ['locked modal', modal, 'dialog{height:100px;overflow:hidden}dialog p{margin-top:400px}', 'Unreadable'],
  ['clipped popover', popover, '[popover]{height:4px;overflow:clip;padding:0}', 'Unreadable'],
  ['hidden copy', popover, 'main{overflow:hidden}[popover] p{opacity:0}', 'Unreadable text contrast'],
  ['nonmodal', modal.replace('showModal()', 'show()'), 'main{overflow:hidden}dialog{top:400px}', 'Unreadable'],
])
  browserTest(
    'overlay measurement ' + name,
    async () => {
      const root = await prepareTask('accessible-disclosure')
      const home = join(root, 'src/pages/index.html')
      await Bun.write(home, (await Bun.file(home).text()) + markup + '<style>' + css + '</style>')
      await checkFixture(root, 'accessible-disclosure', reason)
    },
    30_000,
  )

for (const [name, css, reason] of [
  ['auto', '.row{overflow-x:auto}'],
  ['nested', '.row{overflow-x:scroll}main{height:60vh;overflow-y:auto}.row{margin-top:900px}'],
  ['locked root', 'html{overflow:hidden}.row{overflow-x:auto}'],
  ['constrained', '.row{width:360px;overflow-x:auto}'],
  ['clipped row', '.row{width:360px;overflow-x:clip}', 'Unreadable'],
  ['locked row', '.row{overflow-x:hidden}', 'Unreadable'],
  ['locked outer', 'main{overflow:hidden}.row{margin-left:1600px;width:350px;overflow-x:auto}', 'Unreadable'],
  ['page overflow', '', 'Horizontal overflow at 390'],
])
  browserTest(
    'horizontal services ' + name,
    async () => {
      const root = await prepareTask('branded-page')
      const page = services
        .replace('<h2>Identity', '<div class="row"><h2>Identity')
        .replace('Editorial</h2>', 'Editorial</h2></div>')
      await Bun.write(
        join(root, 'src/pages/services.html'),
        page + '<style>.row{display:flex}h2{flex:0 0 320px}' + css + '</style>',
      )
      await checkFixture(root, 'branded-page', reason)
    },
    30_000,
  )
