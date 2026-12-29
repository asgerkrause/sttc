import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { extractTemplateData } from '../build/template-data'
import { renderTemplate } from '../build/template-directives'

const command = join(import.meta.dir, '../build/editor-types.ts')
const file = 'src/components/People.html'
const source = `<!--
  @attr title!
  @attr tone=[light|dark]
-->
<script type="application/json" data-snz src="people.json"></script>
<script>const example = "{{person.bio.nmae}}"</script>
<!-- {{person.bio.nmae}} -->
{#each groups as group}
  {#each group.people sort bio.name asc as person, i}
    {#if person.bio}
      <p>{{i}} {{ person.bio.name | lower }}</p>
    {/if}
  {/each}
{/each}`

test('editor command locates nested typos, merges optional rows and emits usable contracts', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sttc-editor-'))
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, ...args], { cwd })
  try {
    await Bun.write(
      join(cwd, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    await Bun.write(
      join(cwd, 'src/data/people.json'),
      JSON.stringify({
        groups: [{ people: [{}, { bio: { name: 'A & <B>', surname: 'Example' } }] }],
      }),
    )
    await Bun.write(
      join(cwd, 'src/pages/work/index.html'),
      '<script type="application/json" data-snz>{"count":2}</script>{{count}}',
    )
    await Bun.write(join(cwd, file), source.replace('bio.name |', 'bio.nmae |'))
    const bad = run(command)
    expect(bad.exitCode).toBe(1)
    expect(bad.stderr.toString()).toContain(`${file}:11`)
    expect(bad.stderr.toString()).toContain('person.bio.nmae')
    expect(bad.stderr.toString()).toContain('person.bio.name')

    await Bun.write(join(cwd, file), source.replace('bio.name asc', 'bio.nmae asc'))
    expect(run(command).stderr.toString()).toContain(`${file}:9`)
    await Bun.write(join(cwd, file), source.replace('if person.bio', 'if person.boi'))
    expect(run(command).stderr.toString()).toContain(`${file}:10`)
    await Bun.write(join(cwd, file), source)
    for (const [name, script] of [
      ['DataFirst', '<script type="application/json" data-snz>{"items":[]}</script>'],
      ['ScriptFirst', '<script>const text = "example"</script>'],
    ]) {
      await Bun.write(join(cwd, `src/components/${name}.html`), `${script}\n<!-- @attr title! -->\n<h1>{{title}}</h1>`)
    }
    const broken = 'src/components/Broken.html'
    await Bun.write(join(cwd, broken), '<script>const text = "<!--"</script>\n\n<!--\n  @attr !\n-->')
    expect(run(command).stderr.toString()).toContain(`${broken}:4`)
    await rm(join(cwd, broken))
    const good = run(command)
    expect(good.stderr.toString()).toBe('')
    expect(good.exitCode).toBe(0)
    const types = await Bun.file(join(cwd, '.snz/template-types.d.ts')).text()
    expect(types).not.toContain('A & <B>')
    const tsc = join(import.meta.dir, '../../node_modules/typescript/bin/tsc')
    const check = () => run(tsc, '--strict', '--noEmit', 'usage.ts')
    const usage = `import type { ComponentAttrs, TemplateData } from './.snz/template-types'
const attrs: ComponentAttrs['People'] = { title: 'People' }
declare const data: TemplateData['${file}']
const name: string | undefined = data.groups[0].people[0].bio?.name
const count: TemplateData['src/pages/work/index.html']['count'] = 1`
    await Bun.write(join(cwd, 'usage.ts'), usage)
    expect(check().exitCode).toBe(0)
    await Bun.write(
      join(cwd, 'usage.ts'),
      usage +
        "\nattrs.tone = 'blue'\nconst missing: ComponentAttrs['People'] = {}\ndata.groups[0].people[0].bio.name\nconst noDataTitle: ComponentAttrs['DataFirst'] = {}\nconst noScriptTitle: ComponentAttrs['ScriptFirst'] = {}",
    )
    const rejected = check()
    expect(rejected.exitCode).not.toBe(0)
    expect(rejected.stdout.toString()).toContain('TS2322')
    expect(rejected.stdout.toString().match(/TS2741/g)).toHaveLength(3)
    expect(rejected.stdout.toString()).toContain('TS2532')
    const { html, data } = await extractTemplateData(source, { projectRoot: cwd, file })
    expect(renderTemplate(html, data, { allowEach: true, placeholders: true })).toContain('a &amp; &lt;b&gt;')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('absent optional fields can resemble other row and site keys', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sttc-optional-'))
  try {
    await Bun.write(
      join(cwd, 'src/site.json'),
      JSON.stringify({
        name: 'Example',
        description: 'Example site',
        url: 'https://example.org',
        authors: [{ name: 'One' }],
      }),
    )
    for (const path of ['item.date', 'item.note', 'item.url', 'site.author.name']) {
      await Bun.write(
        join(cwd, file),
        `<script type="application/json" data-snz>{"items":[{"name":"One","tel":"123"}]}</script>
{#each items as item}{#if ${path}}{{${path}}}{/if}{/each}`,
      )
      const result = Bun.spawnSync([process.execPath, command], { cwd })
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('uncertain paths suggest the nearest key without blocking type generation', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sttc-suggestions-'))
  try {
    await Bun.write(
      join(cwd, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    const data = { items: [{ line1: 'One', data: 1, tags: [], name: 'One', description: 'Text', descriptor: 'Other' }] }
    await Bun.write(
      join(cwd, file),
      `<script type="application/json" data-snz>${JSON.stringify(data)}</script>
{#each items as item}
{{item.line2}}
{{item.date}}
{{item.tag}}
{{item.names}}
{{item.desciptoin}}
{/each}`,
    )
    const result = Bun.spawnSync([process.execPath, command], { cwd })
    const warnings = result.stderr.toString()
    for (const [line, path, suggestion] of [
      [3, 'line2', 'line1'],
      [4, 'date', 'data'],
      [5, 'tag', 'tags'],
      [6, 'names', 'name'],
      [7, 'desciptoin', 'description'],
    ]) {
      expect(warnings).toContain(`Warning: Unknown template path "item.${path}" (${file}:${line})`)
      expect(warnings).toContain(`Did you mean "item.${suggestion}"?`)
    }
    expect(result.exitCode).toBe(0)
    expect(await Bun.file(join(cwd, '.snz/template-types.d.ts')).text()).toContain('"description": string')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('editor writes deterministic HTML custom data and returns structured warnings silently', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sttc-html-'))
  try {
    await Bun.write(
      join(cwd, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    await Bun.write(
      join(cwd, file),
      '<!--\n@desc People list\n@attr title! Heading\n@attr tone=[light|dark] Palette\n-->\n{{site.names}}',
    )
    const run = () =>
      Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `import { generateEditorTypes } from '${command}'; await Bun.write('warnings.json', JSON.stringify(await generateEditorTypes()))`,
        ],
        { cwd },
      )
    const result = run()
    expect(result.stderr.toString()).toBe('')
    expect(result.stdout.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(await Bun.file(join(cwd, 'warnings.json')).json()).toMatchObject({
      warnings: [{ file, line: 6, hint: 'Did you mean "site.name"?' }],
    })
    const custom = Bun.file(join(cwd, '.snz/html-custom-data.json'))
    const first = await custom.text()
    expect(await custom.json()).toEqual({
      version: 1.1,
      tags: [
        {
          name: 'People',
          description: 'People list',
          attributes: [
            { name: 'title', description: 'Required. Heading' },
            { name: 'tone', description: 'Palette', values: [{ name: 'light' }, { name: 'dark' }] },
          ],
        },
      ],
    })
    expect(run().exitCode).toBe(0)
    expect(await custom.text()).toBe(first)
    await Bun.write(join(cwd, file), '<!-- @attr ! -->')
    expect(run().exitCode).not.toBe(0)
    expect(await custom.text()).toBe(first)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('editor preserves warnings before a later error for both callers', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sttc-warnings-'))
  try {
    await Bun.write(
      join(cwd, 'src/site.json'),
      '{"name":"Example","description":"Example site","url":"https://example.org"}',
    )
    await Bun.write(join(cwd, file), '{{site.names}}')
    await Bun.write(join(cwd, 'src/pages/index.html'), '{{site.urls}}\n{{site.nmae}}')
    const direct = Bun.spawnSync([process.execPath, command], { cwd })
    expect(direct.exitCode).toBe(1)
    expect(direct.stdout.toString()).toBe('')
    expect(direct.stderr.toString()).toMatch(
      /Warning: .*site.names[\s\S]*Warning: .*site.urls[\s\S]*BuildError: .*site.nmae/,
    )
    const result = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `
      import { generateEditorTypes } from '${command}'
      const warnings = []
      try { await generateEditorTypes(warning => warnings.push(warning)) }
      catch { await Bun.write('warnings.json', JSON.stringify(warnings)) }
    `,
      ],
      { cwd },
    )
    expect(result.stdout.toString()).toBe('')
    expect(result.stderr.toString()).toBe('')
    expect(await Bun.file(join(cwd, 'warnings.json')).json()).toMatchObject([
      { file, line: 1 },
      { file: 'src/pages/index.html', line: 1 },
    ])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('packed starter generates editor data before typecheck', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sttc-packed-editor-'))
  try {
    const run = (dir: string, ...args: string[]) => {
      const result = Bun.spawnSync([process.execPath, ...args], { cwd: dir })
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0)
      return result.stdout.toString()
    }
    run(join(import.meta.dir, '../..'), 'pm', 'pack', '--destination', cwd, '--quiet')
    const [archive] = new Bun.Glob('*.tgz').scanSync(cwd)
    await Bun.write(join(cwd, 'package.json'), '{"private":true}')
    run(cwd, 'add', join(cwd, archive))
    run(cwd, 'node_modules/@byak/sttc/framework/cli/sttc.ts', 'create', 'site')
    const site = join(cwd, 'site')
    run(site, 'add', join(cwd, archive))
    await Bun.write(
      join(site, 'src/usage.ts'),
      "import type { ComponentAttrs } from '../.snz/template-types'\nexport const section: ComponentAttrs['Section'] = { c: 'lg' }",
    )
    const files = ['.snz/template-types.d.ts', '.snz/html-custom-data.json']
    for (const path of files) expect(await Bun.file(join(site, path)).exists()).toBe(false)
    await Bun.write(join(site, '.vscode/settings.json'), '{"editor.tabSize": 4}')
    const snapshot = async () => {
      const paths = [...new Bun.Glob('**/*').scanSync({ cwd: site, dot: true })]
        .filter((path) => !path.startsWith('node_modules/') && !files.includes(path))
        .sort()
      return Promise.all(paths.map(async (path) => [path, Bun.hash(await Bun.file(join(site, path)).arrayBuffer())]))
    }
    const before = await snapshot()
    const text = run(site, 'x', '--no-install', 'sttc', 'types')
    for (const file of files) expect(text).toContain(file)
    const read = () => Promise.all(files.map((file) => Bun.file(join(site, file)).text()))
    const first = await read()
    const json: unknown = JSON.parse(run(site, 'x', '--no-install', 'sttc', 'types', '--json'))
    expect(json).toEqual({ version: 1, command: 'types', outcome: 'success', errors: [], warnings: [], outputs: files })
    expect(await read()).toEqual(first)
    expect(await snapshot()).toEqual(before)
    run(site, 'run', 'typecheck')
    expect(await Bun.file(join(site, '.snz/html-custom-data.json')).json()).toMatchObject({
      tags: expect.arrayContaining([
        expect.objectContaining({
          name: 'Section',
          attributes: expect.arrayContaining([
            expect.objectContaining({ name: 'c', values: [{ name: 'sm' }, { name: 'lg' }] }),
          ]),
        }),
      ]),
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 30000)
