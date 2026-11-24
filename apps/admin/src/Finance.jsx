import { useState } from 'react'
import { api, apiFile } from './api'
import { Badge, Modal, Notice, SubTabs, Tile } from './ui'
import { useLoad } from './utils'

// Amounts are whole minor units on the server (USD cents, TZS). People type normal amounts here.
const money = (minor, cur) => {
  if (minor === null || minor === undefined) return 'not confirmed'
  const n = Number(minor)
  return cur === 'USD' ? `USD ${(n / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `${n.toLocaleString('en-US')} TZS`
}
const perCurrency = (obj) => {
  const parts = Object.entries(obj || {}).map(([c, v]) => money(Math.round(v), c))
  return parts.length ? parts.join(' + ') : '0'
}
function toMinor(text, cur) {
  const t = String(text).trim().replace(/,/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null
  if (cur === 'TZS' && t.includes('.')) return null
  const [w, f = ''] = t.split('.')
  return cur === 'USD' ? Number(w) * 100 + Number(f.padEnd(2, '0')) : Number(w)
}
const STATUS_TONE = { paid: 'good', invoiced: 'warn', planned: 'plain', cancelled: 'bad', unpaid: 'warn', void: 'bad', active: 'good' }

// One small form in a modal. fields: [{ key, label, type?, options?, required?, hint? }]
function FormModal({ title, fields, initial = {}, submitLabel, onSubmit, onClose }) {
  const [v, setV] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ok = fields.every((f) => !f.required || String(v[f.key] ?? '').trim() !== '')
  async function submit(e) {
    e.preventDefault()
    setBusy(true); setError('')
    try { await onSubmit(v) } catch (err) { setError(err.message); setBusy(false) }
  }
  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit}>
        {fields.map((f) => (
          <div key={f.key}>
            <label htmlFor={`f-${f.key}`}>{f.label}</label>
            {f.options ? (
              <select id={`f-${f.key}`} className="full" value={v[f.key] ?? ''} onChange={(e) => setV({ ...v, [f.key]: e.target.value })}>
                <option value="">Choose...</option>
                {f.options.map(([val, text]) => <option key={val} value={val}>{text}</option>)}
              </select>
            ) : (
              <input id={`f-${f.key}`} type={f.type || 'text'} value={v[f.key] ?? ''} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} autoComplete="off" />
            )}
            {f.hint && <p className="muted small-text">{f.hint}</p>}
          </div>
        ))}
        <Notice text={error} error />
        <div className="actions"><button type="button" className="small" onClick={onClose}>Cancel</button><button className="small solid" disabled={busy || !ok}>{busy ? 'Saving...' : submitLabel}</button></div>
      </form>
    </Modal>
  )
}

function Overview() {
  const { data, error, loading } = useLoad('/api/admin/finance/summary')
  if (loading && !data) return <p className="muted">Loading...</p>
  if (error) return <Notice text={error} error />
  const u = data.estimated
  return (
    <div className="stack wide">
      <div className="cols">
        <Tile label="Paid so far (actual cash)" value={perCurrency(data.actual_paid)} sub={data.payments_without_tzs_value ? `${data.payments_without_tzs_value} payment(s) have no TZS value: add the exchange rate you were charged` : 'All payments have a TZS value'} />
        <Tile label="Annualized cost (accounting, not cash)" value={perCurrency(data.annualized_costs)} sub="Each contract's amount spread over its term, per year" />
        <Tile label="Outstanding invoices" value={perCurrency(data.outstanding_invoices.by_currency)} sub={`${data.outstanding_invoices.count} unpaid`} tone={data.outstanding_invoices.count ? 'warn' : undefined} />
        <Tile label="Committed subscriptions (per year)" value={perCurrency(data.committed_subscriptions_annual)} sub={data.subscriptions_price_unconfirmed ? `${data.subscriptions_price_unconfirmed} subscription(s) with no confirmed renewal price` : 'All prices confirmed'} />
      </div>
      <section className="card">
        <h2>Renewals coming up</h2>
        {data.upcoming_renewals.length === 0 ? <p className="muted">None.</p> : (
          <div className="table-wrap"><table className="rt">
            <thead><tr><th>What</th><th>Provider</th><th>Due</th><th>Amount</th></tr></thead>
            <tbody>{data.upcoming_renewals.map((r) => (
              <tr key={r.id}><td data-label="What">{r.name}</td><td data-label="Provider">{r.provider}</td><td data-label="Due">{r.due_on}</td><td data-label="Amount">{money(r.amount_minor, r.currency)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
      <section className="card">
        <h2>Estimated usage (not verified spend)</h2>
        <p className="muted">{`${Number(u.usage_this_month_tzs || 0).toLocaleString('en-US')} TZS in ${u.usage_month}, worked out from the calls the apps and server report, priced from your price list. It is shown here for planning only and is not counted in any total above. See the Services page.`}</p>
      </section>
    </div>
  )
}

function Expenses({ lists, note }) {
  const { data, error, loading, reload } = useLoad('/api/admin/finance/expenses')
  const [modal, setModal] = useState(null)
  const cur = [['USD', 'USD'], ['TZS', 'TZS']]
  const add = async (v) => {
    const amount = toMinor(v.amount, v.currency)
    if (amount === null) throw new Error('Check the amount (USD up to 2 decimals, TZS whole numbers)')
    await api('/api/admin/finance/expenses', { method: 'POST', body: { provider_id: v.provider_id || null, category_id: v.category_id, description: v.description, currency: v.currency, amount_minor: amount, expense_date: v.expense_date, term_months: v.term_months || null, period_start: v.period_start || null } })
    setModal(null); note('Expense added.'); reload()
  }
  const pay = (e) => async (v) => {
    const amount = toMinor(v.amount, e.currency)
    if (amount === null) throw new Error('Check the amount')
    await api(`/api/admin/finance/expenses/${e.id}/payments`, { method: 'POST', body: { amount_minor: amount, paid_on: v.paid_on, method: v.method || null, reference: v.reference || null, exchange_rate_id: v.exchange_rate_id || null } })
    setModal(null); note('Payment recorded.'); reload()
  }
  return (
    <div className="stack wide">
      <div className="bar"><p className="muted lead">What NiJibu spends. Only a recorded payment counts as cash paid.</p><button className="small solid" onClick={() => setModal({ kind: 'add' })}>Add expense</button></div>
      {error && <Notice text={error} error />}
      <div className="card flush">
        {loading && !data ? <p className="muted">Loading...</p> : data && (
          <div className="table-wrap"><table className="rt">
            <thead><tr><th>Date</th><th>What</th><th>Provider</th><th>Amount</th><th>Paid</th><th>Term</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>{data.items.map((e) => (
              <tr key={e.id} className={e.status === 'cancelled' ? 'off' : ''}>
                <td data-label="Date">{e.expense_date}</td>
                <td data-label="What"><strong>{e.description}</strong><br /><span className="muted small-text">{e.category}</span></td>
                <td data-label="Provider">{e.provider || '-'}</td>
                <td data-label="Amount">{money(e.amount_minor, e.currency)}</td>
                <td data-label="Paid">{money(e.paid_minor, e.currency)}</td>
                <td data-label="Term">{e.term_months ? `${e.term_months} months${e.period_end ? ` (to ${e.period_end})` : ''}` : '-'}</td>
                <td data-label="Status"><Badge tone={STATUS_TONE[e.status]}>{e.status}</Badge></td>
                <td data-label="Action">{e.status !== 'paid' && e.status !== 'cancelled' && <button className="small" onClick={() => setModal({ kind: 'pay', e })}>Record payment</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      {modal?.kind === 'add' && (
        <FormModal title="Add expense" submitLabel="Add expense" onClose={() => setModal(null)} onSubmit={add} initial={{ currency: 'USD' }}
          fields={[
            { key: 'description', label: 'What was it for', required: true },
            { key: 'category_id', label: 'Category', required: true, options: lists.categories.map((c) => [c.id, c.name]) },
            { key: 'provider_id', label: 'Provider', options: lists.providers.map((p) => [p.id, p.name]) },
            { key: 'currency', label: 'Currency', required: true, options: cur },
            { key: 'amount', label: 'Total amount', required: true, hint: 'USD with cents (23.17) or TZS whole numbers' },
            { key: 'expense_date', label: 'Date (YYYY-MM-DD)', required: true },
            { key: 'term_months', label: 'Months covered', type: 'number', hint: 'Needed for the annualized cost' },
            { key: 'period_start', label: 'Covered from (YYYY-MM-DD)' },
          ]} />
      )}
      {modal?.kind === 'pay' && (
        <FormModal title={`Payment for ${modal.e.description}`} submitLabel="Record payment" onClose={() => setModal(null)} onSubmit={pay(modal.e)}
          fields={[
            { key: 'amount', label: `Amount paid (${modal.e.currency})`, required: true },
            { key: 'paid_on', label: 'Paid on (YYYY-MM-DD)', required: true },
            { key: 'method', label: 'Method' },
            { key: 'reference', label: 'Payment reference', hint: 'The same reference cannot be recorded twice for one expense' },
            { key: 'exchange_rate_id', label: 'Exchange rate used', options: lists.rates.map((r) => [r.id, `${r.effective_on}: 1 USD = ${r.rate} TZS`]), hint: 'Only record a rate you were actually charged' },
          ]} />
      )}
    </div>
  )
}

function Invoices({ lists, note }) {
  const { data, error, loading, reload } = useLoad('/api/admin/finance/invoices')
  const [modal, setModal] = useState(null)
  const add = async (v) => {
    const amount = toMinor(v.amount, v.currency)
    if (amount === null) throw new Error('Check the amount')
    await api('/api/admin/finance/invoices', { method: 'POST', body: { provider_id: v.provider_id, invoice_number: v.invoice_number, currency: v.currency, amount_minor: amount, issued_on: v.issued_on, due_on: v.due_on || null } })
    setModal(null); note('Invoice added.'); reload()
  }
  async function upload(inv, file) {
    if (!file) return
    const form = new FormData()
    form.append('file', file)
    try { await apiFile(`/api/admin/finance/invoices/${inv.id}/file`, { method: 'POST', form }); note('File attached.'); reload() } catch (e) { note(e.message, true) }
  }
  async function download(inv) {
    try {
      const blob = await apiFile(`/api/admin/finance/invoices/${inv.id}/file`)
      const url = URL.createObjectURL(blob)
      window.open(url, '_blank', 'noopener')
      setTimeout(() => URL.revokeObjectURL(url), 60000)
    } catch (e) { note(e.message, true) }
  }
  return (
    <div className="stack wide">
      <div className="bar"><p className="muted lead">Invoices from providers, with the file attached. PDF, PNG or JPEG up to 8 MB; files are private to finance admins.</p><button className="small solid" onClick={() => setModal(true)}>Add invoice</button></div>
      {error && <Notice text={error} error />}
      <div className="card flush">
        {loading && !data ? <p className="muted">Loading...</p> : data && (
          <div className="table-wrap"><table className="rt">
            <thead><tr><th>Invoice</th><th>Provider</th><th>Amount</th><th>Issued</th><th>Status</th><th>File</th></tr></thead>
            <tbody>{data.items.map((i) => (
              <tr key={i.id} className={i.status === 'void' ? 'off' : ''}>
                <td data-label="Invoice"><strong>{i.invoice_number}</strong></td>
                <td data-label="Provider">{i.provider}</td>
                <td data-label="Amount">{money(i.amount_minor, i.currency)}</td>
                <td data-label="Issued">{i.issued_on}</td>
                <td data-label="Status"><Badge tone={STATUS_TONE[i.status]}>{i.status}</Badge></td>
                <td data-label="File">
                  {i.has_file && <button className="small" onClick={() => download(i)}>Open</button>}{' '}
                  <label className="small file-btn">{i.has_file ? 'Replace' : 'Attach'}<input type="file" accept="application/pdf,image/png,image/jpeg" hidden onChange={(e) => { upload(i, e.target.files[0]); e.target.value = '' }} /></label>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      {modal && (
        <FormModal title="Add invoice" submitLabel="Add invoice" onClose={() => setModal(null)} onSubmit={add} initial={{ currency: 'USD' }}
          fields={[
            { key: 'provider_id', label: 'Provider', required: true, options: lists.providers.map((p) => [p.id, p.name]) },
            { key: 'invoice_number', label: 'Invoice number', required: true },
            { key: 'currency', label: 'Currency', required: true, options: [['USD', 'USD'], ['TZS', 'TZS']] },
            { key: 'amount', label: 'Amount', required: true },
            { key: 'issued_on', label: 'Issued on (YYYY-MM-DD)', required: true },
            { key: 'due_on', label: 'Due on (YYYY-MM-DD)' },
          ]} />
      )}
    </div>
  )
}

function Subscriptions({ note }) {
  const { data, error, loading, reload } = useLoad('/api/admin/finance/subscriptions')
  const [modal, setModal] = useState(null)
  const renew = (s, r) => async (v) => {
    const amount = toMinor(v.amount, s.currency)
    if (amount === null) throw new Error('Check the amount')
    await api(`/api/admin/finance/subscriptions/${s.id}/renewals/${r.id}/pay`, { method: 'POST', body: { amount_minor: amount, paid_on: v.paid_on, method: v.method || null, reference: v.reference || null } })
    setModal(null); note('Renewal paid and next one scheduled.'); reload()
  }
  return (
    <div className="stack wide">
      <p className="muted lead">Domains, hosting and other things that renew. Paying a renewal books the expense and payment and schedules the next one.</p>
      {error && <Notice text={error} error />}
      <div className="card flush">
        {loading && !data ? <p className="muted">Loading...</p> : data && (
          <div className="table-wrap"><table className="rt">
            <thead><tr><th>Name</th><th>Provider</th><th>Price per cycle</th><th>Cycle</th><th>Renews</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>{data.items.map((s) => {
              const due = s.renewals.find((r) => r.status === 'due')
              return (
                <tr key={s.id}>
                  <td data-label="Name"><strong>{s.name}</strong></td>
                  <td data-label="Provider">{s.provider}</td>
                  <td data-label="Price">{money(s.amount_minor, s.currency)}</td>
                  <td data-label="Cycle">{s.cycle_months} months</td>
                  <td data-label="Renews">{s.renews_on}</td>
                  <td data-label="Status"><Badge tone={STATUS_TONE[s.status]}>{s.status}</Badge></td>
                  <td data-label="Action">{due && s.status === 'active' && <button className="small" onClick={() => setModal({ s, r: due })}>Pay renewal</button>}</td>
                </tr>
              )
            })}</tbody>
          </table></div>
        )}
      </div>
      {modal && (
        <FormModal title={`Renew ${modal.s.name}`} submitLabel="Record renewal payment" onClose={() => setModal(null)} onSubmit={renew(modal.s, modal.r)}
          fields={[
            { key: 'amount', label: `Amount charged (${modal.s.currency})`, required: true, hint: 'The real price on the invoice, not an estimate' },
            { key: 'paid_on', label: 'Paid on (YYYY-MM-DD)', required: true },
            { key: 'method', label: 'Method' },
            { key: 'reference', label: 'Payment reference' },
          ]} />
      )}
    </div>
  )
}

function Rates({ note }) {
  const { data, error, loading, reload } = useLoad('/api/admin/finance/exchange-rates')
  const [modal, setModal] = useState(false)
  const add = async (v) => {
    await api('/api/admin/finance/exchange-rates', { method: 'POST', body: { rate: Number(v.rate), effective_on: v.effective_on, source: v.source } })
    setModal(false); note('Rate saved.'); reload()
  }
  return (
    <div className="stack wide">
      <div className="bar"><p className="muted lead">History of USD to TZS rates you were really charged. A payment only gets a TZS value from a rate recorded here.</p><button className="small solid" onClick={() => setModal(true)}>Add rate</button></div>
      {error && <Notice text={error} error />}
      <div className="card flush">
        {loading && !data ? <p className="muted">Loading...</p> : data && (
          <div className="table-wrap"><table className="rt">
            <thead><tr><th>Date</th><th>1 USD =</th><th>Source</th></tr></thead>
            <tbody>{data.items.map((r) => <tr key={r.id}><td data-label="Date">{r.effective_on}</td><td data-label="Rate">{r.rate} TZS</td><td data-label="Source">{r.source}</td></tr>)}</tbody>
          </table></div>
        )}
      </div>
      {modal && (
        <FormModal title="Add exchange rate" submitLabel="Save rate" onClose={() => setModal(false)} onSubmit={add}
          fields={[
            { key: 'rate', label: 'TZS per 1 USD', required: true, type: 'number' },
            { key: 'effective_on', label: 'Date (YYYY-MM-DD)', required: true },
            { key: 'source', label: 'Where the rate comes from', required: true, hint: 'For example the bank or card statement' },
          ]} />
      )}
    </div>
  )
}

export default function Finance() {
  const [tab, setTab] = useState('overview')
  const [notice, setNotice] = useState({ text: '', error: false })
  const note = (text, bad = false) => setNotice({ text, error: bad })
  const providers = useLoad('/api/admin/finance/providers')
  const categories = useLoad('/api/admin/finance/categories')
  const rates = useLoad('/api/admin/finance/exchange-rates')
  const lists = { providers: providers.data?.items || [], categories: categories.data?.items || [], rates: rates.data?.items || [] }
  const tabs = [
    { id: 'overview', label: 'Overview' }, { id: 'expenses', label: 'Expenses' }, { id: 'invoices', label: 'Invoices' },
    { id: 'subscriptions', label: 'Subscriptions' }, { id: 'rates', label: 'Exchange rates' },
  ]
  return (
    <div className="stack wide">
      <SubTabs tabs={tabs} value={tab} onChange={(t) => { setTab(t); note('') }} />
      <Notice text={notice.text} error={notice.error} />
      {tab === 'overview' && <Overview />}
      {tab === 'expenses' && <Expenses lists={lists} note={note} />}
      {tab === 'invoices' && <Invoices lists={lists} note={note} />}
      {tab === 'subscriptions' && <Subscriptions note={note} />}
      {tab === 'rates' && <Rates note={note} />}
    </div>
  )
}
