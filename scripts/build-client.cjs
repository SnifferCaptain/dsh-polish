// Builds the single browser entry consumed by DSH from maintainable sections.
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const root = path.resolve(__dirname, '..')
const sources = [
  'src/client/loader.js',
  'src/client/shared/constants.js',
  'src/client/shared/i18n.js',
  'src/client/shared/styles.js',
  'src/client/shared/session-registry.js',
  'src/client/thinking-renderer/engine.js',
  'src/client/thinking-depth/shared.js',
  'src/client/thinking-depth/patcher.js',
  'src/client/keep-effort/effort-keeper.js',
  'src/client/composer-history/composer-history.js',
  'src/client/workspace-lru/workspace-lru.js',
  'src/client/visualize/visualize.js',
  'src/client/notify/notify.js',
  'src/client/settings/forms.js',
  'src/client/timer/timer-icon.js',
  'src/client/mode-switch/mode-switch.js',
  'src/client/prompts/prompts.js',
  'src/client/skill/skill-mention.js',
  'src/client/session-slim/session-slim.js',
  'src/client/models/better-model-config.js',
  'src/client/intelligent-ui/assets',
  'src/client/runtime/apply.js',
]
const outputPath = path.join(root, 'lib', 'client.js')
const checkOnly = process.argv.includes('--check')
const unknownArgs = process.argv.slice(2).filter((arg) => arg !== '--check')
if (unknownArgs.length > 0) throw new Error('unknown argument: ' + unknownArgs.join(' '))

const readSource = name => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n')

function buildIntelligentUi() {
  // Inline the form's shared validator so the preview and Host submission use
  // the same rules. Only the main dsh-polish Client module is registered.
  const prefix = 'src/client/intelligent-ui/'
  const protocol = readSource('intelligent-ui/protocol.js').replace(/^export function (validateSpec|parseBlocks|submissionText)\(/gm, 'function $1(')
  const chart = readSource(prefix + 'chart.cjs')
  const css = readSource(prefix + 'card.css') + '\n' + readSource(prefix + 'chart.css')
  return Buffer.from(`
    // Intelligent UI component sources and shared protocol.
    function makeIntelligentUiTail(ctx) {
      const makeChart = (function () {
        const module = { exports: {} }
${chart}
        return module.exports
      })()
      const protocol = (function () {
${protocol}
        return { submissionText }
      })()
${readSource(prefix + 'view.js')}
      return makeView(React, makeChart, protocol, ctx)
    }
    const INTELLIGENT_UI_CSS = ${JSON.stringify(css)}
`)
}

const built = Buffer.concat(sources.map((name) => name === 'src/client/intelligent-ui/assets'
  ? buildIntelligentUi()
  : fs.readFileSync(path.join(root, name))))
new (require('node:vm').Script)(built.toString('utf8'), { filename: 'lib/client.js' })
const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

if (checkOnly) {
  const current = fs.readFileSync(outputPath)
  if (!current.equals(built)) {
    console.error('lib/client.js is out of date')
    console.error('  current: ' + digest(current))
    console.error('  source:  ' + digest(built))
    process.exitCode = 1
  } else {
    console.log('lib/client.js matches src/client (' + digest(built) + ')')
  }
} else {
  fs.writeFileSync(outputPath, built)
  console.log('built lib/client.js (' + digest(built) + ')')
}
