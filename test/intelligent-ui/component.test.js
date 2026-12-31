import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const read = file => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
const id = 'dsh-polish:intelligent-ui'

test('Intelligent UI ships only as a disabled component of dsh-polish', () => {
  const pkg = JSON.parse(read('package.json'))
  const component = JSON.parse(read('intelligent-ui/package.json'))
  assert.equal(pkg.name, 'dsh-polish')
  assert.equal(pkg.exports['./intelligent-ui'].default, './intelligent-ui/index.js')
  assert.ok(pkg.files.includes('intelligent-ui/'))
  assert.match(read('cordis.patch.yml'), /^\s*- id: 'dsh-polish:intelligent-ui'\r?\n\s+name: 'dsh-polish\/intelligent-ui'\r?\n\s+disabled: true[ \t]*\r?$/m)
  assert.equal(component.private, true)
  assert.equal(component.dsh, undefined, 'no secondary bundle or Client entry')
  assert.deepEqual(Object.keys(component.exports), ['.'])
  for (const file of ['cordis.patch.yml', 'client.js', 'package-lock.json']) {
    assert.equal(existsSync(new URL(`../../intelligent-ui/${file}`, import.meta.url)), false, `obsolete standalone artifact: ${file}`)
  }
})

test('the shared Client registers charts only while the component row is served', () => {
  const modules = []
  const styleNodes = new Map()
  const doc = {
    getElementById: key => styleNodes.get(key) ?? null,
    createElement: () => ({ setAttribute() {}, remove() { styleNodes.delete(this.id) } }),
    head: { appendChild: element => styleNodes.set(element.id, element) },
  }
  runInNewContext(read('lib/client.js'), {
    window: { __ModuleLoader__: { load: entry => modules.push(entry) } },
    document: doc,
    fetch: () => assert.fail('mounting or toggling the component must not submit'),
  })
  assert.deepEqual(modules.map(entry => entry.id), ['dsh-polish'])
  const client = modules[0].factory(() => ({ memo: fn => fn, Component: class {} }))
  const occupants = new Map()
  let mount
  client.apply({
    inject() {},
    effect(run, label) {
      if (label === 'dsh-polish: intelligent UI completed turns') run()
    },
    configForms: {
      describe: () => null,
      whileServed(names, register) {
        assert.deepEqual(Array.from(names), [id])
        mount = register
        return () => {}
      },
    },
    slots: {
      inject(name, register) {
        assert.equal(name, 'conversation.chat.turnTail')
        return register()
      },
      register(attrs, Tail) {
        occupants.set(attrs.id, Tail)
        return () => occupants.delete(attrs.id)
      },
    },
  })
  const styleId = 'dsh-polish-intelligent-ui-style'
  assert.equal(typeof mount, 'function')
  assert.equal(occupants.size, 0)
  assert.equal(styleNodes.has(styleId), false)
  const stop = mount() // Only the local test double serves the row.
  assert.equal(typeof occupants.get(id), 'function')
  assert.match(styleNodes.get(styleId).textContent, /\.dsh-iu-card/)
  stop()
  assert.equal(occupants.size, 0)
  assert.equal(styleNodes.has(styleId), false)
})
