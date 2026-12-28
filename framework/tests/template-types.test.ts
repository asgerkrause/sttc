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
      usage + "\nattrs.tone = 'blue'\nconst missing: ComponentAttrs['People'] = {}\ndata.groups[0].people[0].bio.name",
    )
    const rejected = check()
    expect(rejected.exitCode).not.toBe(0)
    expect(rejected.stdout.toString()).toContain('TS2322')
    expect(rejected.stdout.toString()).toContain('TS2741')
    expect(rejected.stdout.toString()).toContain('TS2532')
    const { html, data } = await extractTemplateData(source, { projectRoot: cwd, file })
    expect(renderTemplate(html, data, { allowEach: true, placeholders: true })).toContain('a &amp; &lt;b&gt;')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
