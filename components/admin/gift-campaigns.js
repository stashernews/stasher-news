import { useCallback, useEffect, useRef, useState } from 'react'
import { formatXmr } from '@/lib/admin/units'
import styles from '@/styles/admin.module.css'
import { Table } from './read-only'
import {
  GIFT_CAMPAIGN, GIFT_CAMPAIGNS, GIFT_CAMPAIGN_ACTION, GIFT_PREVIEW, GIFT_RECIPIENTS, GIFT_RULES, SAVE_GIFT_CAMPAIGN
} from './gift-client'

const PERIODS = [['MONTHLY', 'Month'], ['YEARLY', 'Year'], ['ONCE', 'Lifetime']]
const CHOICES = [['EXTEND', 'Extend a turf'], ['NEW_TURF', 'Start a new turf']]
const xmr = piconeros => `${formatXmr(BigInt(piconeros))} XMR`
// Dates are entered and shown in UTC.
const toInput = value => value ? new Date(value).toISOString().slice(0, 16) : ''
const fromInput = value => value ? `${value}:00Z` : null
const utc = value => value ? `${new Date(value).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—'
const errorMessage = error => error?.errors?.[0]?.message ?? error?.message ?? 'Request failed.'

export default function GiftCampaigns ({ client, disabled }) {
  // null: the list; '': a new campaign; otherwise the open campaign's slug
  const [open, setOpen] = useState(null)
  if (open === null) return <CampaignList client={client} onOpen={setOpen} disabled={disabled} />
  return <CampaignPage key={open} client={client} slug={open || null} onBack={() => setOpen(null)} onOpen={setOpen} disabled={disabled} />
}

function StatusTag ({ status }) {
  return <span className={styles.tag}>{status}</span>
}

function CampaignList ({ client, onOpen, disabled }) {
  const [rows, setRows] = useState(null)
  const [message, setMessage] = useState('')
  useEffect(() => {
    client.query({ query: GIFT_CAMPAIGNS })
      .then(({ data }) => setRows(data.adminGiftCampaigns))
      .catch(() => setMessage('Could not load gift campaigns.'))
  }, [client])
  return (
    <section className={styles.card}>
      <div className={styles.heading}>
        <h2>Campaigns</h2>
        <button className={styles.primary} disabled={disabled} onClick={() => onOpen('')}>New campaign</button>
      </div>
      <p className={styles.help}>A campaign gives chosen users a voucher for a free turf month or year. Dates are UTC. Waived is the turf fees not collected for claimed gifts.</p>
      {message && <p role='alert'>{message}</p>}
      {rows && (
        <Table
          rows={rows}
          columns={[
            { key: 'name', label: 'Campaign', render: c => <><button className={styles.textButton} disabled={disabled} onClick={() => onOpen(c.slug)}>{c.name}</button><small>{c.slug}</small></> },
            { key: 'status', label: 'Status', render: c => <StatusTag status={c.status} /> },
            { key: 'window', label: 'Window', render: c => `${utc(c.claimableAt)} → ${utc(c.expiresAt)}` },
            { key: 'rule', label: 'Rule' },
            { key: 'issued', label: 'Issued' },
            { key: 'claimed', label: 'Claimed', render: c => c.issued ? `${c.claimed} (${Math.round(c.claimed * 100 / c.issued)}%)` : '—' },
            { key: 'waived', label: 'Waived', render: c => xmr(c.waived) }
          ]}
        />
      )}
    </section>
  )
}

const BLANK = {
  slug: '',
  name: '',
  message: '',
  claimableAt: '',
  remindAt: '',
  expiresAt: '',
  maxPeriod: 'YEARLY',
  choices: ['EXTEND', 'NEW_TURF'],
  rule: 'selected-users',
  ruleParams: {}
}

function formFrom (c) {
  if (!c) return BLANK
  return {
    slug: c.slug,
    name: c.name,
    message: c.message,
    claimableAt: toInput(c.claimableAt),
    remindAt: toInput(c.remindAt),
    expiresAt: toInput(c.expiresAt),
    maxPeriod: c.maxPeriod,
    choices: c.choices,
    rule: c.rule,
    ruleParams: JSON.parse(c.ruleParams)
  }
}

function inputFrom (form) {
  return {
    ...form,
    claimableAt: fromInput(form.claimableAt) ?? '',
    remindAt: fromInput(form.remindAt),
    expiresAt: fromInput(form.expiresAt) ?? '',
    ruleParams: JSON.stringify(form.ruleParams)
  }
}

function CampaignPage ({ client, slug, onBack, onOpen, disabled }) {
  const [campaign, setCampaign] = useState(null)
  const [rules, setRules] = useState([])
  const [form, setForm] = useState(BLANK)
  const [loaded, setLoaded] = useState(false)
  const [message, setMessage] = useState('')
  const [preview, setPreview] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [revision, setRevision] = useState(0)

  const load = useCallback(async () => {
    try {
      if (slug) {
        const { data } = await client.query({ query: GIFT_CAMPAIGN, variables: { slug } })
        if (!data.adminGiftCampaign) { setMessage('This campaign no longer exists.'); return }
        setCampaign(data.adminGiftCampaign)
        setRules(data.adminGiftRules)
        setForm(formFrom(data.adminGiftCampaign))
      } else {
        const { data } = await client.query({ query: GIFT_RULES })
        setRules(data.adminGiftRules)
      }
      setLoaded(true)
    } catch { setMessage('Could not load the campaign.') }
  }, [client, slug])
  useEffect(() => { load() }, [load])

  const editable = campaign ? campaign.editable : ['slug', 'name', 'message', 'claimableAt', 'remindAt', 'expiresAt', 'rule', 'ruleParams', 'maxPeriod', 'choices']
  const can = field => !disabled && editable.includes(field)
  const actions = campaign?.actions ?? []
  const rule = rules.find(r => r.id === form.rule)
  const dirty = JSON.stringify(form) !== JSON.stringify(formFrom(campaign))
  const set = (key, value) => { setForm(f => ({ ...f, [key]: value })); setPreview(null) }
  const setParam = (key, value) => set('ruleParams', { ...form.ruleParams, [key]: value })
  const toggleChoice = choice => set('choices', form.choices.includes(choice) ? form.choices.filter(c => c !== choice) : [...form.choices, choice])

  const runPreview = async () => {
    setMessage('')
    try {
      const { data } = await client.query({ query: GIFT_PREVIEW, variables: { input: inputFrom(form) } })
      setPreview(data.adminGiftPreview)
    } catch (error) { setMessage(errorMessage(error)) }
  }

  const committed = async (text, nextSlug) => {
    setDialog(null)
    setMessage(text)
    if (nextSlug && nextSlug !== slug) { onOpen(nextSlug); return }
    setPreview(null)
    setRevision(v => v + 1)
    await load()
  }

  const save = () => setDialog({
    title: campaign ? `Save changes to ${campaign.name}` : `Create draft ${form.name || form.slug}`,
    lines: campaign?.status === 'DRAFT' || !campaign
      ? ['Saves the campaign as a draft. Nothing reaches anyone until you issue it.']
      : ['Recipients see new wording the next time they load their gifts.', 'Fields the campaign\'s status doesn\'t allow changing are left as they are and listed after saving.'],
    confirm: campaign ? 'Save changes' : 'Create draft',
    run: async reason => {
      const { data } = await client.mutate({ mutation: SAVE_GIFT_CAMPAIGN, variables: { input: inputFrom(form), create: !campaign, reason } })
      const r = data.adminSaveGiftCampaign
      await committed(r.refused.length ? `Saved. Not changed: ${r.refused.join('; ')}` : 'Saved.', r.slug)
    }
  })

  const act = (action, copy, extra = {}) => setDialog({
    ...copy,
    run: async reason => {
      const { data } = await client.mutate({ mutation: GIFT_CAMPAIGN_ACTION, variables: { slug: campaign.slug, action, reason, ...extra } })
      const r = data.adminGiftCampaignAction
      if (action === 'DELETE') { onBack(); return }
      await committed([copy.done?.(r) ?? 'Done.', ...r.warnings].join(' '))
    }
  })

  if (!loaded) return <section className={styles.card}><button onClick={onBack}>Back to campaigns</button><p>{message || 'Loading…'}</p></section>
  const live = campaign && (campaign.status === 'SCHEDULED' || campaign.status === 'OPEN')

  return (
    <>
      <div className={styles.actions}>
        <button onClick={onBack} disabled={!!dialog}>Back to campaigns</button>
        {campaign && <StatusTag status={campaign.status} />}
      </div>
      {message && <div className={styles.notice} role='status'>{message}</div>}

      {campaign && campaign.status !== 'DRAFT' && campaign.status !== 'CANCELLED' && (
        <section className={styles.card}>
          <h2>{campaign.name}</h2>
          <div className={styles.stats}>
            <div><small>Vouchers issued</small><strong>{campaign.issued}</strong></div>
            <div><small>Claimed</small><strong>{campaign.claimed}{campaign.issued ? ` · ${Math.round(campaign.claimed * 100 / campaign.issued)}%` : ''}</strong></div>
            <div><small>Extended / new turfs</small><strong>{campaign.extended} / {campaign.newTurfs}</strong></div>
            <div><small>Waived</small><strong>{xmr(campaign.waived)}</strong></div>
          </div>
          <p className={styles.help}>Starts {utc(campaign.claimableAt)} · deadline {utc(campaign.expiresAt)}{campaign.closedEarly ? ' (closed early)' : ''}{campaign.remindAt ? ` · reminder ${utc(campaign.remindAt)}${campaign.remindedAt ? ' (sent)' : ''}` : ''}</p>
        </section>
      )}

      <section className={styles.card}>
        <h2>Details</h2>
        <Field label='Campaign id' help='Lowercase letters, numbers and dashes. Fixed once the draft is created.' locked={!can('slug')}>
          <input id='gift-slug' value={form.slug} disabled={!can('slug')} onInput={e => set('slug', e.currentTarget.value)} />
        </Field>
        <Field label='Name' help='Shown to recipients on the banner, the gift page and the turf form.' locked={!can('name')}>
          <input id='gift-name' value={form.name} maxLength={60} disabled={!can('name')} onInput={e => set('name', e.currentTarget.value)} />
        </Field>
        <Field label='Message' help='The notification and the top of the gift page. Up to 280 characters.' locked={!can('message')}>
          <textarea id='gift-message' value={form.message} maxLength={280} disabled={!can('message')} onInput={e => set('message', e.currentTarget.value)} />
        </Field>
      </section>

      <section className={styles.card}>
        <h2>Dates (UTC)</h2>
        <Field label='Start' help='Vouchers become claimable and the announcement goes out.' locked={!can('claimableAt')}>
          <input id='gift-start' type='datetime-local' value={form.claimableAt} disabled={!can('claimableAt')} onInput={e => set('claimableAt', e.currentTarget.value)} />
        </Field>
        <Field label='Reminder' help='Optional. Sent once, only to people who haven’t claimed.' locked={!can('remindAt')}>
          <input id='gift-remind' type='datetime-local' value={form.remindAt} disabled={!can('remindAt')} onInput={e => set('remindAt', e.currentTarget.value)} />
        </Field>
        <Field label='Deadline' help='Unclaimed vouchers expire after this. Can’t be moved earlier than now.' locked={!can('expiresAt')}>
          <input id='gift-deadline' type='datetime-local' value={form.expiresAt} disabled={!can('expiresAt')} onInput={e => set('expiresAt', e.currentTarget.value)} />
        </Field>
      </section>

      <section className={styles.card}>
        <h2>Gift{campaign && campaign.status !== 'DRAFT' && <span className={styles.tag}>locked after issue</span>}</h2>
        <Field label='Who gets it' help='Each rule asks for its own inputs.' locked={!can('rule')}>
          <select id='gift-rule' value={form.rule} disabled={!can('rule')} onChange={e => set('rule', e.target.value)}>
            {rules.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
        </Field>
        {rule?.params.map(param => (
          <Field key={param.key} label={param.label} locked={!can('ruleParams')}>
            {param.type === 'datetime'
              ? <input id={`gift-param-${param.key}`} type='datetime-local' value={toInput(form.ruleParams[param.key])} disabled={!can('ruleParams')} onInput={e => setParam(param.key, fromInput(e.currentTarget.value))} />
              : <textarea id={`gift-param-${param.key}`} value={form.ruleParams[param.key] ?? ''} disabled={!can('ruleParams')} placeholder={'alice month\nbob year'} onInput={e => setParam(param.key, e.currentTarget.value)} />}
          </Field>
        ))}
        <Field label='Longest period' help='No recipient gets more than this.' locked={!can('maxPeriod')}>
          <div className={styles.choices}>{PERIODS.map(([value, label]) => <button key={value} type='button' aria-pressed={form.maxPeriod === value} disabled={!can('maxPeriod')} onClick={() => set('maxPeriod', value)}>{label}</button>)}</div>
        </Field>
        <Field label='Recipients can' locked={!can('choices')}>
          <div className={styles.choices}>{CHOICES.map(([value, label]) => <button key={value} type='button' aria-pressed={form.choices.includes(value)} disabled={!can('choices')} onClick={() => toggleChoice(value)}>{label}</button>)}</div>
        </Field>
      </section>

      {(!campaign || campaign.status === 'DRAFT') && (
        <section className={styles.card}>
          <h2>Preview</h2>
          <p className={styles.help}>Runs the rule without saving anything.</p>
          <button disabled={disabled} onClick={runPreview}>Run preview</button>
          {preview && (
            <>
              {preview.errors.map(e => <p key={e} className={styles.warning} role='alert'>{e}</p>)}
              {!preview.errors.length && (
                <div className={styles.stats}>
                  <div><small>Recipients</small><strong>{preview.recipients}</strong></div>
                  <div><small>Month / year / lifetime</small><strong>{preview.monthly} / {preview.yearly} / {preview.lifetime}</strong></div>
                  <div><small>Waived if all claim</small><strong>{xmr(preview.waived)}</strong></div>
                </div>
              )}
              {preview.warnings.map(w => <p key={w} className={styles.warning}>{w}</p>)}
            </>
          )}
        </section>
      )}

      <div className={styles.actions}>
        {editable.length > 0 && <button className={styles.primary} disabled={disabled || !dirty} onClick={save}>{campaign ? 'Review & save' : 'Review & create draft'}</button>}
        {actions.includes('issue') && (
          <button
            className={styles.primary} disabled={disabled || dirty} title={dirty ? 'Save your edits first' : undefined}
            onClick={() => act('ISSUE', {
              title: `Issue ${campaign.name}`,
              lines: [
                'Creates a voucher for each recipient the rule finds now. Run a preview first to check the list.',
                `Nobody is told until ${utc(campaign.claimableAt)}, when the notification, push and banner go out.`,
                'After this, the rule, cap, periods and choices are locked.'
              ],
              confirm: 'Issue vouchers',
              done: r => `Issued ${r.count} vouchers.`
            })}
          >Review & issue
          </button>
        )}
      </div>

      {campaign && campaign.status !== 'DRAFT' && (
        <Recipients
          client={client} campaign={campaign} revision={revision} disabled={disabled}
          onRevoke={name => act('REVOKE', { title: `Revoke ${name}'s voucher`, lines: ['The voucher disappears from their gift page. This can’t be undone.'], confirm: 'Revoke voucher', danger: true, done: r => r.applied ? `Revoked ${name}'s voucher.` : `${name}'s voucher was already revoked.` }, { userName: name })}
          onAdd={recipients => act('ADD_RECIPIENTS', {
            title: 'Add recipients',
            lines: ['Issues vouchers to people on the list who don’t have one. People removed from the list keep theirs (revoke them instead).', ...(campaign.status === 'OPEN' ? ['New recipients get the announcement push right away.'] : [])],
            confirm: 'Add recipients',
            done: r => !r.applied ? 'Nothing to change.' : r.count ? `Added ${r.count} recipients.` : 'Recipients list updated.'
          }, { ruleParams: JSON.stringify({ ...JSON.parse(campaign.ruleParams), recipients }) })}
        />
      )}

      {campaign && (actions.includes('close') || actions.includes('cancel') || actions.includes('delete')) && (
        <section className={styles.card}>
          <h2>End this campaign</h2>
          {actions.includes('close') && (
            <div className={styles.field}>
              <div><label>Close now</label><p className={styles.help}>The deadline moves to now. Unclaimed vouchers expire and the banner disappears. Claimed gifts stay. Can’t be undone; extend the deadline instead to give people more time.</p></div>
              <div><button disabled={disabled} onClick={() => act('CLOSE', { title: `Close ${campaign.name} early`, lines: [`${campaign.issued - campaign.claimed - campaign.revoked} unclaimed vouchers expire now. Nobody is notified.`, `${campaign.claimed} claimed gifts are kept.`], confirm: 'Close campaign', danger: true, retype: campaign.slug, done: () => 'Closed.' })}>Close now</button></div>
            </div>
          )}
          {actions.includes('cancel') && (
            <div className={styles.field}>
              <div><label>Cancel</label><p className={styles.help}>Only before the start, while nobody has been told. Removes every voucher. A cancelled campaign can’t be reopened.</p></div>
              <div><button disabled={disabled} onClick={() => act('CANCEL', { title: `Cancel ${campaign.name}`, lines: [`All ${campaign.issued} vouchers are removed and the announcement and reminder won’t be sent.`, 'The campaign stays in the list as cancelled; you can delete it afterwards.'], confirm: 'Cancel campaign', danger: true, done: r => `Cancelled; removed ${r.count} vouchers.` })}>Cancel campaign</button></div>
            </div>
          )}
          {actions.includes('delete') && (
            <div className={styles.field}>
              <div><label>Delete</label><p className={styles.help}>Only drafts and cancelled campaigns, since no voucher from them ever reached anyone. The audit log keeps its entries.</p></div>
              <div><button disabled={disabled} onClick={() => act('DELETE', { title: `Delete ${campaign.name}`, lines: ['The campaign and its settings are removed from the list.'], confirm: 'Delete campaign', danger: true, retype: campaign.slug })}>Delete</button></div>
            </div>
          )}
        </section>
      )}
      {!live && campaign?.status === 'CLOSED' && <p className={styles.help}>Closed campaigns are read-only and kept as a record.</p>}

      {dialog && <ConfirmDialog {...dialog} onClose={() => setDialog(null)} />}
    </>
  )
}

export function Field ({ label, help, locked, children }) {
  return (
    <div className={styles.field}>
      <div><label>{label}</label>{help && <p className={styles.help}>{help}</p>}{locked && <small>locked</small>}</div>
      <div className={styles.control}>{children}</div>
    </div>
  )
}

function Recipients ({ client, campaign, revision, disabled, onRevoke, onAdd }) {
  const [page, setPage] = useState({ rows: [], nextAfter: null })
  const [message, setMessage] = useState('')
  const [adding, setAdding] = useState(null)
  const request = useRef(0)
  useEffect(() => {
    const token = ++request.current
    client.query({ query: GIFT_RECIPIENTS, variables: { slug: campaign.slug } })
      .then(({ data }) => { if (token === request.current) setPage(data.adminGiftRecipients) })
      .catch(() => { if (token === request.current) setMessage('Could not load recipients.') })
  }, [client, campaign.slug, revision])
  const more = async () => {
    try {
      const { data } = await client.query({ query: GIFT_RECIPIENTS, variables: { slug: campaign.slug, after: page.nextAfter } })
      setPage(current => ({ rows: [...current.rows, ...data.adminGiftRecipients.rows], nextAfter: data.adminGiftRecipients.nextAfter }))
    } catch { setMessage('Could not load more recipients.') }
  }
  const canRevoke = campaign.actions.includes('revoke')
  const current = JSON.parse(campaign.ruleParams).recipients ?? ''
  return (
    <section className={styles.card}>
      <h2>Recipients <span className={styles.tag}>{campaign.issued}</span></h2>
      {message && <p role='alert'>{message}</p>}
      <Table
        rows={page.rows}
        columns={[
          { key: 'name', label: 'User' },
          { key: 'billingType', label: 'Gift', render: g => ({ MONTHLY: 'month', YEARLY: 'year', ONCE: 'lifetime' })[g.billingType] },
          { key: 'state', label: 'Status', render: g => g.state === 'claimed' ? `${g.choice === 'EXTEND' ? 'extended' : 'new turf'} ~${g.subName}` : g.state },
          { key: 'actions', label: '', render: g => canRevoke && g.state === 'unclaimed' ? <button disabled={disabled} onClick={() => onRevoke(g.name)}>Revoke</button> : null }
        ]}
      />
      {page.nextAfter && <button disabled={disabled} onClick={more}>Load more</button>}
      {campaign.actions.includes('addRecipients') && (
        <div className={styles.field}>
          <div><label htmlFor='gift-add'>Add recipients</label><p className={styles.help}>The current list, one “name month|year|lifetime” per line. Add lines and review.</p></div>
          <div className={styles.control}>
            <textarea id='gift-add' value={adding ?? current} disabled={disabled} onInput={e => setAdding(e.currentTarget.value)} />
            <button disabled={disabled || adding === null || adding === current} onClick={() => onAdd(adding)}>Review & add</button>
          </div>
        </div>
      )}
    </section>
  )
}

export function ConfirmDialog ({ title, lines = [], confirm, danger, retype, run, onClose }) {
  const [reason, setReason] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef(null)
  useEffect(() => {
    dialog.current?.querySelector('textarea,input')?.focus()
    const keydown = event => { if (event.key === 'Escape' && !busy) onClose() }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [onClose, busy])
  const blocked = busy || !reason.trim() || (retype && typed !== retype)
  const submit = async event => {
    event.preventDefault()
    if (blocked) return
    setBusy(true); setError('')
    try { await run(reason) } catch (e) { setError(errorMessage(e)); setBusy(false) }
  }
  return (
    <div className={styles.overlay}>
      <div ref={dialog} className={styles.dialog} role='dialog' aria-modal='true' aria-labelledby='gift-dialog-title'>
        <div className={styles.heading}><h2 id='gift-dialog-title'>{title}</h2><button type='button' disabled={busy} onClick={onClose} aria-label='Close'>×</button></div>
        <form onSubmit={submit}>
          <ul>{lines.map(line => <li key={line}>{line}</li>)}</ul>
          {retype && <><label htmlFor='gift-retype'>Type {retype} to confirm</label><input id='gift-retype' autoComplete='off' value={typed} disabled={busy} onInput={e => setTyped(e.currentTarget.value)} /></>}
          <label htmlFor='gift-reason'>Reason (required)</label>
          <textarea id='gift-reason' value={reason} maxLength={500} disabled={busy} onInput={e => setReason(e.currentTarget.value)} />
          {error && <p role='alert' className={styles.warning}>{error}</p>}
          <div className={styles.actions}>
            <button type='button' disabled={busy} onClick={onClose}>Back</button>
            <button type='submit' className={danger ? undefined : styles.primary} disabled={blocked}>{busy ? 'Working…' : confirm}</button>
          </div>
        </form>
      </div>
    </div>
  )
}
