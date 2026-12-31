function makeView(React, makeChart, protocol, ctx) {
  const h = React.createElement
  const Chart = makeChart(React)
  const EMPTY = Object.freeze([])
  const endpoint = '/api/dshp/intelligent-ui/v1'
  const selectComposerBusy = s => !s || typeof s.draft !== 'string' || !Array.isArray(s.attachmentIds) || !!s.draft || s.attachmentIds.length !== 0 || Boolean(s.claim) || (s.phase != null && s.phase !== 'plain')
  const noInput = () => true
  const noSubscription = () => {}

  function equalCards(a, b) {
    return a === b || (a.length === b.length && a.every((x, i) => x.card.id === b[i].card.id && x.accepted === b[i].accepted))
  }
  async function request(action, sessionId, id, values, signal) {
    const response = await fetch(endpoint, {
      method: 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', 'x-dsh-intelligent-ui': '1' },
      body: JSON.stringify({ action, sessionId, id, ...(action === 'submit' ? { values } : {}) }),
    })
    if (!response.ok) throw new Error('Rich UI request failed')
    const body = await response.json()
    if (!body?.ok || !['ready', 'pending', 'sent', 'invalid', 'unavailable'].includes(body.value?.status)) throw new Error('Rich UI receipt invalid')
    return body.value.status
  }

  function useNearViewport(ref) {
    const [visible, setVisible] = React.useState(false)
    React.useEffect(() => {
      if (visible || !ref.current) return
      if (!globalThis.IntersectionObserver) { setVisible(true); return }
      const observer = new IntersectionObserver(([entry]) => { if (entry?.isIntersecting) { observer.disconnect(); setVisible(true) } }, { rootMargin: '160px' })
      observer.observe(ref.current)
      return () => observer.disconnect()
    }, [ref, visible])
    return visible
  }

  function usePreferences(id, restore) {
    const indexKey = 'dsh-polish-intelligent-ui:v1:recent'
    const key = `${indexKey}:${id}`
    const [value, setValue] = React.useState(() => {
      try { return restore(JSON.parse(sessionStorage.getItem(key) || 'null')) } catch { return restore(null) }
    })
    const store = React.useCallback(next => {
      setValue(next)
      try {
        // Serialize only this card; moving a slider must not rewrite tables
        // from the rest of the session. Bound the number of storage keys.
        const recent = JSON.parse(sessionStorage.getItem(indexKey) || '[]').filter(item => typeof item === 'string' && item !== id)
        if (recent.length >= 32) for (const old of recent.splice(0, recent.length - 31)) sessionStorage.removeItem(`${indexKey}:${old}`)
        sessionStorage.setItem(key, JSON.stringify(next))
        sessionStorage.setItem(indexKey, JSON.stringify([...recent, id]))
      } catch { /* private mode: state stays in memory */ }
    }, [id, key])
    return [value, store]
  }

  const ChartBody = React.memo(function ChartBody({ card, visible, labels }) {
    const [prefs, onState] = usePreferences(card.id, saved => saved ?? {})
    return visible ? h(Chart, { spec: card.spec, state: prefs, onState, labels }) : h('div', { className: 'dsh-iu-placeholder' }, labels.placeholder)
  })

  // Storage is not a trusted spec. Restore only cells that still belong to this
  // form and have the right type. An empty number is an unfinished edit, not 0.
  function restoreValues(spec, saved) {
    return Object.fromEntries(spec.rows.map(row => [row.id, Object.fromEntries(spec.columns.map(col => {
      const cell = saved?.[row.id]?.[col.id]
      const valid = col.type === 'text' ? typeof cell === 'string' && cell.length <= 256
        : col.type === 'number' ? cell === '' || Number.isFinite(cell)
          : col.type === 'checkbox' ? typeof cell === 'boolean' : col.options.includes(cell)
      return [col.id, valid ? cell : row.values[col.id]]
    }))]))
  }

  function FormBody({ card, sessionId, accepted, visible, useInput, useAccess, labels }) {
    const { spec, id } = card
    const busy = useInput(selectComposerBusy) !== false
    const allowed = useAccess('session/prompt') === true
    // Keep answers scoped to the tab, including reloads; no upload until click.
    const [values, setValues] = usePreferences(id, saved => restoreValues(spec, saved))
    const [status, setStatus] = React.useState('checking')
    const gate = React.useRef(false)
    const preview = React.useMemo(() => protocol.submissionText(spec, values, `DSH reply #${card.seq}`), [spec, values, card.seq])
    React.useEffect(() => {
      if (!visible || !allowed || accepted || gate.current) return
      const controller = new AbortController()
      request('status', sessionId, id, null, controller.signal).then(
        value => { if (!controller.signal.aborted) setStatus(value) },
        () => { if (!controller.signal.aborted) setStatus('unavailable') },
      )
      return () => controller.abort()
    }, [id, sessionId, visible, accepted, allowed])
    const state = accepted ? 'sent' : allowed ? status : 'unavailable'
    const editable = state === 'ready' || state === 'invalid'
    const message = state === 'sent' ? labels.sent : state === 'pending' ? labels.pending : state === 'sending' ? labels.waiting : state === 'unavailable' ? labels.unavailable : state === 'checking' ? labels.checking : busy ? labels.blocked : !preview ? labels.invalid : labels.review

    function update(row, column, value) {
      if (gate.current) return
      setValues({ ...values, [row.id]: { ...values?.[row.id], [column.id]: value } })
    }
    function send(event) {
      if (event.nativeEvent?.isTrusted !== true || gate.current || accepted || !editable || busy || !preview) return
      // Ref gate closes synchronously; the authoritative lock and persisted
      // reservation live at the Host, not in this tab. Never auto retry.
      gate.current = true
      setStatus('sending')
      request('submit', sessionId, id, values).then(
        value => {
          if (value === 'invalid') gate.current = false
          setStatus(value === 'ready' ? 'pending' : value)
        },
        () => setStatus('pending'),
      )
    }
    function cell(row, column) {
      const props = { 'aria-label': `${row.label}: ${column.label}`, disabled: !editable }
      const value = values?.[row.id]?.[column.id]
      if (column.type === 'select') return h('select', { ...props, value, onChange: e => update(row, column, e.currentTarget.value) }, column.options.map(option => h('option', { key: option, value: option }, option)))
      if (column.type === 'checkbox') return h('input', { ...props, type: 'checkbox', checked: value === true, onChange: e => update(row, column, e.currentTarget.checked) })
      if (column.type === 'text') return h('textarea', { ...props, value, rows: 1, maxLength: 256, onChange: e => update(row, column, e.currentTarget.value) })
      return h('input', { ...props, type: 'number', value, step: 'any',
        onChange: e => update(row, column, Number.isFinite(e.currentTarget.valueAsNumber) ? e.currentTarget.valueAsNumber : '') })
    }
    return h('div', { className: 'dsh-iu-form' },
      h('div', { className: 'dsh-iu-scroll' }, h('table', { 'aria-label': spec.title },
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, labels.row), spec.columns.map(col => h('th', { key: col.id, scope: 'col' }, col.label)))),
        h('tbody', null, spec.rows.map(row => h('tr', { key: row.id }, h('th', { scope: 'row' }, row.label), spec.columns.map(col => h('td', { key: col.id }, cell(row, col)))))),
      )),
      h('div', { className: 'dsh-iu-preview dsh-iu-scroll' }, h('strong', null, labels.preview), h('pre', null, preview || labels.invalid)),
      h('div', { className: 'dsh-iu-submit' }, h('small', { role: 'status', title: message }, message), h('button', { type: 'button', disabled: !editable || busy || !preview, onClick: send }, labels.last)),
    )
  }

  class ErrorBoundary extends React.Component {
    constructor(props) { super(props); this.state = { failed: false } }
    static getDerivedStateFromError() { return { failed: true } }
    render() { return this.state.failed ? h('div', { className: 'dsh-iu-placeholder' }, this.props.label) : this.props.children }
  }

  function Card({ card, accepted, sessionId, useInput, useAccess, labels }) {
    const ref = React.useRef(null)
    const visible = useNearViewport(ref)
    const { spec } = card
    return h('section', { className: 'dsh-iu-card', 'aria-label': spec.title, ref, style: { height: spec.height } },
      h('header', { className: 'dsh-iu-heading' }, h('strong', { title: spec.title }, spec.title), h('small', { title: spec.description }, spec.description || (spec.kind === 'form' ? labels.formKind : labels.chartKind))),
      h('div', { className: 'dsh-iu-body' }, h(ErrorBoundary, { label: labels.error },
        spec.kind === 'form'
          ? h(FormBody, { card, accepted, sessionId, visible, useInput, useAccess, labels })
          : h(ChartBody, { card, visible, labels }),
      )),
    )
  }

  const labelKeys = [
    'last', 'preview', 'waiting', 'sent', 'pending', 'review', 'blocked', 'unavailable',
    'invalid', 'error', 'placeholder', 'row', 'checking', 'formKind', 'chartKind',
    'chartSeries', 'chartRange', 'chartFrom', 'chartTo', 'chartReset', 'chartResetRange',
    'chartPreviousPoint', 'chartNextPoint', 'chartPointHint', 'chartNoSeries', 'chartNoPoints', 'chartX', 'chartY',
  ]
  const subscribeLocale = listener => ctx.locale?.subscribe?.(listener) ?? noSubscription
  const localeRevision = () => dshI18nRevision
  function Cards({ matches, sessionId, useInput, useAccess }) {
    const revision = React.useSyncExternalStore(subscribeLocale, localeRevision)
    const labels = React.useMemo(() => Object.fromEntries(labelKeys.map(key => [key, t('intelligentUi.' + key)])), [revision])
    return h(React.Fragment, null, matches.map(({ card, accepted }) => h(Card, { key: card.id, card, accepted, sessionId, useInput, useAccess, labels })))
  }
  function ProjectedTail({ turn, useProjection, sessionId, useInput = noInput, useAccess = () => true }) {
    const turnNo = turn?.turn
    const select = React.useCallback(view => {
      const cards = view?.cards?.[turnNo]
      return Array.isArray(cards) ? cards.map(card => ({ card, accepted: view.accepted?.[card.id] === true })) : EMPTY
    }, [turnNo])
    const matches = useProjection('dshPolishIntelligentUi', select, equalCards) ?? EMPTY
    return matches.length ? h(Cards, { matches, sessionId, useInput, useAccess }) : null
  }
  return function Tail(props) {
    if (!props.sessionId || typeof props.useProjection !== 'function' || !Number.isSafeInteger(props.turn?.turn)) return null
    // A cached projection must never paint over a live or unsuccessful turn.
    const reason = props.turn.end?.data?.reason?.kind
    if (props.turn.status === 'open' || (reason && reason !== 'completed')) return null
    return h(ProjectedTail, props)
  }
}
