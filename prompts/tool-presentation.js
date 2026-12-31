/** Copy on first change, preserving all unmatched entries, even between two matches. */
export function describeTools(tools, overrides, mode) {
  if (!Array.isArray(tools) || !overrides || typeof overrides !== 'object') return tools
  let result
  for (const [i, tool] of tools.entries()) {
    if (!tool || typeof tool.name !== 'string' || !Object.hasOwn(overrides, tool.name)) continue
    const text = overrides[tool.name]
    if (typeof text !== 'string' || !text.trim()) continue
    const description = mode === 'replace' || !tool.description ? text : tool.description + '\n\n' + text
    result ??= tools.slice()
    result[i] = { ...tool, description }
  }
  return result ?? tools
}

/**
 * DSH 0.2.2+ reads variables, then tool providers, then section text, all
 * synchronously. The waterfall no longer receives the tool schemas. Project
 * only the per-assembly selection, never the loop-owned admission object.
 * Restore before SDK rendering: PTC pins its bindings by the original step.
 * Do not register shadow tools or replace an executor/root on a live agent.
 */
export function installToolPresentation(ctx, readPolicy) {
  const prompt = ctx.systemPrompt
  if (typeof prompt?.variable !== 'function' || typeof prompt.tools !== 'function') return
  const pending = new WeakMap()
  const recover = (context) => {
    const state = pending.get(context)
    if (!state) return
    pending.delete(context)
    if (context[state.key] === state.projected) context[state.key] = state.original
  }
  prompt.variable('dsh_polish_tool_presentation', (context) => {
    if (!context?.agent || context.scope !== context.agent || (!context.toolStep && !context.toolSet)) return
    try {
      const policy = readPolicy(context)
      if (!policy) return
      const key = context.toolStep ? 'toolStep' : 'toolSet'
      const original = context[key]
      const project = tools => describeTools(tools, policy.overrides, policy.mode)
      let projected
      if (key === 'toolStep') {
        if (original.agent !== context.scope) return
        const entries = original.declarations
        const declarations = project(entries)
        if (declarations === entries) return
        projected = Object.create(original, { declarations: { value: declarations } })
      } else {
        if (typeof original.view !== 'function') return
        projected = Object.create(original, { view: { value(scope) {
          const view = original.view(scope)
          if (scope !== context.scope) return view
          const entries = [...view.values()]
          const descriptions = project(entries)
          return entries === descriptions ? view : new Map(descriptions.map(tool => [tool.name, tool]))
        } } })
      }
      context[key] = projected
      pending.set(context, { key, original, projected })
      // A provider may throw before the cleanup provider runs.
      queueMicrotask(() => { if (pending.has(context)) recover(context) })
    } catch (error) {
      ctx.logger?.warn?.('Tool presentation unavailable: ' + error.message)
    }
  })
  // tools is an injected dependency: its global provider already precedes ours.
  prompt.tools(context => {
    recover(context)
    return { schemas: [] }
  })
}

function sdkName(value) {
  if (!value.startsWith('"')) return value
  try { return JSON.parse(value) } catch { return null }
}

/** Only edit description positions in declarations that the SDK actually emitted. */
export function describeSdk(text, { overrides, mode }) {
  if (typeof text !== 'string' || !text) return text
  const lines = text.split('\n')
  function edit(name, base, escape) {
    if (!name || !Object.hasOwn(overrides, name)) return null
    const raw = overrides[name]
    if (typeof raw !== 'string' || !raw.trim()) return null
    const value = escape(raw.trim().replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f]/g, ''))
    return mode === 'replace' || !base ? value : base + ' ' + value
  }
  let section = ''
  const out = []
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]
    if (line === 'interface ToolArgsMap {') section = 'ts'
    else if (line === 'class Tools(Protocol):') section = 'py'
    else if (line === '}' || line === 'tools: Tools' || line === '```') section = ''
    if (section === 'ts') {
      const member = /^  ("(?:[^"\\]|\\.)*"|[\w$]+): /.exec(line)
      if (member) {
        const doc = /^  \/\*\* (.*) \*\/$/.exec(out.at(-1))
        const next = edit(sdkName(member[1]), doc?.[1], s => s.replaceAll('*/', '*\\/'))
        if (next !== null) {
          if (doc) out.pop()
          out.push('  /** ' + next + ' */')
        }
      }
    } else if (section === 'py') {
      const method = /^    async def ([^ (]+)\(self, args: /.exec(line)
      const bracket = /^    # tools\[("(?:[^"\\]|\\.)*")\]\(args: /.exec(line)
      if (method || bracket) {
        const doc = (method ? /^        """(.*)"""$/ : /^    #   (.*)$/).exec(lines[i + 1])
        const next = edit(sdkName((method || bracket)[1]), doc?.[1], s => method ? JSON.stringify(s).slice(1, -1) : s)
        if (next !== null) {
          if (doc) i++
          out.push(line.replace(/: \.\.\.$/, ':'))
          line = method ? '        """' + next + '"""' : '    #   ' + next
        }
      }
    } else {
      // 0.4 switched from ToolArgsMap to one heading + fenced signature per tool.
      const heading = /^Available `run_code` tool `(.+)`:$/.exec(line)
      if (heading) {
        const hasDoc = lines[i + 1] === ''
        const fence = i + (hasDoc ? 3 : 1)
        const signature = /^tools(?:\.([\w$]+)|\[("(?:[^"\\]|\\.)*")\]): \(args: /.exec(lines[fence + 1])
        if (lines[fence] === '```ts' && signature) {
          const next = edit(sdkName(signature[1] || signature[2]), hasDoc ? lines[i + 2] : '', s => s.replace(/^(?:#|```)/, '\\$&'))
          if (next !== null) {
            out.push(line, '')
            line = next
            i = fence - 1
          }
        }
      }
    }
    out.push(line)
  }
  return out.join('\n')
}
