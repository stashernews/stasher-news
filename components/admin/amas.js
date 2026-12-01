import { useCallback, useEffect, useState } from 'react'
import styles from '@/styles/admin.module.css'
import { Table } from './read-only'
import { ConfirmDialog, Field } from './gift-campaigns'
import { AMAS, AMA_ACTION, AMA_ONE, SAVE_AMA } from './ama-client'

const AMA_STATUS_LABELS = {
  DRAFT: 'Draft',
  WAITING: 'Waiting for the guest\'s post',
  OPEN: 'Questions open',
  LIVE: 'Live',
  ENDED: 'Ended',
  CANCELLED: 'Cancelled'
}
// Dates are entered and shown in UTC.
const toInput = value => value ? new Date(value).toISOString().slice(0, 16) : ''
const fromInput = value => value ? `${value}:00Z` : null
const utc = value => value ? `${new Date(value).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—'

export default function Amas ({ client, disabled }) {
  // null: the list; 0: a new AMA; otherwise the open AMA's id
  const [open, setOpen] = useState(null)
  // shown on the page opened next, e.g. after creating a draft
  const [notice, setNotice] = useState('')
  const openPage = (id, text = '') => { setNotice(text); setOpen(id) }
  if (open === null) return <AmaList client={client} notice={notice} onOpen={openPage} disabled={disabled} />
  return <AmaPage key={open} client={client} id={open || null} notice={notice} onBack={() => openPage(null)} onOpen={openPage} disabled={disabled} />
}

function AmaList ({ client, notice, onOpen, disabled }) {
  const [rows, setRows] = useState(null)
  const [message, setMessage] = useState('')
  useEffect(() => {
    client.query({ query: AMAS })
      .then(({ data }) => setRows(data.adminAmas))
      .catch(() => setMessage('Could not load AMAs.'))
  }, [client])
  return (
    <section className={styles.card}>
      <div className={styles.heading}>
        <h2>AMAs</h2>
        <button className={styles.primary} disabled={disabled} onClick={() => onOpen(0)}>New AMA</button>
      </div>
      <p className={styles.help}>Official AMAs in ~ama. Hosts post the thread and answer free until the free-until time. Dates are UTC.</p>
      {notice && <div className={styles.notice} role='status'>{notice}</div>}
      {message && <p role='alert'>{message}</p>}
      {rows && (
        <Table
          rows={rows}
          columns={[
            { key: 'title', label: 'AMA', render: a => <button className={styles.textButton} disabled={disabled} onClick={() => onOpen(a.id)}>{a.title}</button> },
            { key: 'hosts', label: 'Hosts', render: a => a.hosts.map(h => `@${h}`).join(', ') },
            { key: 'status', label: 'Status', render: a => <span className={styles.tag}>{AMA_STATUS_LABELS[a.status]}</span> },
            { key: 'window', label: 'Live', render: a => `${utc(a.startsAt)} → ${utc(a.endsAt)}` },
            { key: 'answered', label: 'Answered', render: a => a.itemId ? `${a.answered} / ${a.questions}` : '—' }
          ]}
        />
      )}
    </section>
  )
}

const BLANK = { title: '', startsAt: '', endsAt: '', freeUntil: '', proofUrl: '', pinOnPost: true, notifyLive: true, hosts: '' }

function formFrom (a) {
  if (!a) return BLANK
  return {
    title: a.title,
    startsAt: toInput(a.startsAt),
    endsAt: toInput(a.endsAt),
    freeUntil: toInput(a.freeUntil),
    proofUrl: a.proofUrl ?? '',
    pinOnPost: a.pinOnPost,
    notifyLive: a.notifyLive,
    hosts: a.hosts.join(', ')
  }
}

function inputFrom (form, ama) {
  return {
    ...(ama ? { id: ama.id, expectedVersion: ama.version } : {}),
    title: form.title,
    startsAt: fromInput(form.startsAt) ?? '',
    endsAt: fromInput(form.endsAt) ?? '',
    freeUntil: fromInput(form.freeUntil),
    proofUrl: form.proofUrl || null,
    pinOnPost: form.pinOnPost,
    notifyLive: form.notifyLive,
    hosts: form.hosts.split(/[\s,]+/).map(h => h.replace(/^@/, '')).filter(Boolean)
  }
}

// Added to the message after a change when the ops alert didn't go out.
const alertNote = r => r.applied && !r.alertDelivered ? ' The ops alert failed to send: check the audit log and the alert channel.' : ''

const ALL_FIELDS = ['title', 'proofUrl', 'startsAt', 'endsAt', 'freeUntil', 'pinOnPost', 'notifyLive']

function AmaPage ({ client, id, notice, onBack, onOpen, disabled }) {
  const [ama, setAma] = useState(null)
  const [form, setForm] = useState(BLANK)
  const [loaded, setLoaded] = useState(!id)
  const [message, setMessage] = useState(notice)
  const [dialog, setDialog] = useState(null)

  const load = useCallback(async () => {
    if (!id) return
    try {
      const { data } = await client.query({ query: AMA_ONE, variables: { id } })
      if (!data.adminAma) { setMessage('This AMA no longer exists.'); return }
      setAma(data.adminAma)
      setForm(formFrom(data.adminAma))
      setLoaded(true)
    } catch { setMessage('Could not load the AMA.') }
  }, [client, id])
  useEffect(() => { load() }, [load])

  const editable = ama ? ama.editable : ALL_FIELDS
  const actions = ama?.actions ?? []
  const can = field => !disabled && editable.includes(field)
  const canHosts = !disabled && (!ama || actions.includes('addHost') || actions.includes('removeHost'))
  const dirty = JSON.stringify(form) !== JSON.stringify(formFrom(ama))
  const set = (key, value) => setForm(f => ({ ...f, [key]: value }))

  const committed = async (text, nextId) => {
    setDialog(null)
    setMessage(text)
    if (nextId && nextId !== id) { onOpen(nextId, text); return }
    await load()
  }

  const save = () => setDialog({
    title: ama ? `Save changes to ${ama.title}` : `Create draft ${form.title}`,
    lines: !ama || ama.status === 'DRAFT'
      ? ['Saves the AMA as a draft. Nobody is told until you issue it.']
      : ['Readers see the changes the next time they load the AMA.', 'Changes the AMA\'s status doesn\'t allow are left as they are and listed after saving.', 'Hosts you add get the invite right away.'],
    confirm: ama ? 'Save changes' : 'Create draft',
    run: async reason => {
      const { data } = await client.mutate({ mutation: SAVE_AMA, variables: { input: inputFrom(form, ama), create: !ama, reason } })
      const r = data.adminSaveAma
      const refused = r.refused.join('; ')
      await committed(r.applied
        ? (refused ? `Saved. Not changed: ${refused}` : 'Saved.') + alertNote(r)
        : (refused ? `Nothing saved: ${refused}` : 'Nothing to change.'), r.id)
    }
  })

  const act = (action, copy) => setDialog({
    ...copy,
    run: async reason => {
      const { data } = await client.mutate({ mutation: AMA_ACTION, variables: { id: ama.id, action, reason, expectedVersion: ama.version } })
      if (action === 'DELETE') { onOpen(null, 'Deleted.' + alertNote(data.adminAmaAction)); return }
      await committed((copy.done ?? 'Done.') + alertNote(data.adminAmaAction))
    }
  })

  if (!loaded) return <section className={styles.card}><button onClick={onBack}>Back to AMAs</button><p>{message || 'Loading…'}</p></section>

  return (
    <>
      <div className={styles.actions}>
        <button onClick={onBack} disabled={!!dialog}>Back to AMAs</button>
        {ama && <span className={styles.tag}>{AMA_STATUS_LABELS[ama.status]}</span>}
      </div>
      {message && <div className={styles.notice} role='status'>{message}</div>}

      {ama && ama.status !== 'DRAFT' && ama.status !== 'CANCELLED' && (
        <section className={styles.card}>
          <h2>{ama.title}</h2>
          <div className={styles.stats}>
            <div><small>Thread</small><strong>{ama.itemId ? <a href={`/items/${ama.itemId}`} target='_blank' rel='noreferrer'>#{ama.itemId}</a> : 'not posted yet'}</strong></div>
            <div><small>Questions answered</small><strong>{ama.answered} / {ama.questions}</strong></div>
            <div><small>Reminders set</small><strong>{ama.reminders}</strong></div>
          </div>
          <p className={styles.help}>Live {utc(ama.startsAt)} → {utc(ama.endsAt)} · hosts reply free until {utc(ama.freeUntil)}</p>
        </section>
      )}

      <section className={styles.card}>
        <h2>Details</h2>
        <Field label='Title' help='Shown on the ~ama page until the thread is posted. Up to 120 characters.' locked={!can('title')}>
          <input id='ama-title' value={form.title} maxLength={120} disabled={!can('title')} onInput={e => set('title', e.currentTarget.value)} />
        </Field>
        <Field label='Hosts' help='Usernames, separated by commas. Each host answers free, and their answers are highlighted; any of them can post the thread.' locked={!canHosts}>
          <input id='ama-hosts' value={form.hosts} disabled={!canHosts} placeholder='alice, bob' onInput={e => set('hosts', e.currentTarget.value)} />
        </Field>
        <Field label='Proof link' help='Optional. The guest’s own announcement of the AMA, http(s) only.' locked={!can('proofUrl')}>
          <input id='ama-proof' value={form.proofUrl} disabled={!can('proofUrl')} onInput={e => set('proofUrl', e.currentTarget.value)} />
        </Field>
      </section>

      <section className={styles.card}>
        <h2>Times (UTC)</h2>
        <Field label='Live from' help='Questions are open from the moment the guest posts; this is when the guest starts answering. The host can post from 15 minutes before this until an hour after live until. If the guest posts later than this, the AMA starts at their post and keeps its full length.' locked={!can('startsAt')}>
          <input id='ama-start' type='datetime-local' value={form.startsAt} disabled={!can('startsAt')} onInput={e => set('startsAt', e.currentTarget.value)} />
        </Field>
        <Field label='Live until' help='The AMA shows as ended after this. Moves later by the same amount if the guest posts late. Can’t be moved earlier than now.' locked={!can('endsAt')}>
          <input id='ama-end' type='datetime-local' value={form.endsAt} disabled={!can('endsAt')} onInput={e => set('endsAt', e.currentTarget.value)} />
        </Field>
        <Field label='Guest replies free until' help='Leave empty for 30 minutes after live until. Moves with live until.' locked={!can('freeUntil')}>
          <input id='ama-free' type='datetime-local' value={form.freeUntil} disabled={!can('freeUntil')} onInput={e => set('freeUntil', e.currentTarget.value)} />
        </Field>
      </section>

      <section className={styles.card}>
        <h2>Options</h2>
        <Field label='Pin on post' help='Pins the thread in ~ama when the guest posts it, if a pin slot is free.' locked={!can('pinOnPost')}>
          <input id='ama-pin' type='checkbox' checked={form.pinOnPost} disabled={!can('pinOnPost')} onChange={e => set('pinOnPost', e.currentTarget.checked)} />
        </Field>
        <Field label='Notify subscribers' help='Tells ~ama subscribers when the AMA goes live, as well as people who set a reminder.' locked={!can('notifyLive')}>
          <input id='ama-notify' type='checkbox' checked={form.notifyLive} disabled={!can('notifyLive')} onChange={e => set('notifyLive', e.currentTarget.checked)} />
        </Field>
        <p className={styles.help}>Creator rewards: AMA posts are never eligible.</p>
      </section>

      <div className={styles.actions}>
        {(editable.length > 0 || canHosts) && <button className={styles.primary} disabled={disabled || !dirty} onClick={save}>{ama ? 'Review & save' : 'Review & create draft'}</button>}
        {actions.includes('issue') && (
          <button
            className={styles.primary} disabled={disabled || dirty} title={dirty ? 'Save your edits first' : undefined}
            onClick={() => act('ISSUE', {
              title: `Issue ${ama.title}`,
              lines: [
                `Notifies ${ama.hosts.map(h => `@${h}`).join(', ')} that they're hosting, with a link to write the AMA post.`,
                'The AMA shows on the ~ama page as upcoming, and people can set reminders.',
                'Reminder and live pushes go out once the thread is posted.'
              ],
              confirm: 'Issue AMA',
              done: 'Issued. Hosts are notified.'
            })}
          >Review & issue
          </button>
        )}
      </div>

      {ama && (actions.includes('cancel') || actions.includes('delete')) && (
        <section className={styles.card}>
          <h2>End this AMA</h2>
          {actions.includes('cancel') && (
            <div className={styles.field}>
              <div><label>Cancel</label><p className={styles.help}>Only before it goes live. A thread already posted stays up as a normal ~ama post, and hosts reply at the normal price from then on. Can’t be undone.</p></div>
              <div><button disabled={disabled} onClick={() => act('CANCEL', { title: `Cancel ${ama.title}`, lines: ['The AMA leaves the ~ama page and no more reminder or live pushes go out.', 'Nobody is notified of the cancellation.'], confirm: 'Cancel AMA', danger: true, retype: String(ama.id), done: 'Cancelled.' })}>Cancel AMA</button></div>
            </div>
          )}
          {actions.includes('delete') && (
            <div className={styles.field}>
              <div><label>Delete</label><p className={styles.help}>Only drafts, and cancelled AMAs that never got a post. The audit log keeps its entries.</p></div>
              <div><button disabled={disabled} onClick={() => act('DELETE', { title: `Delete ${ama.title}`, lines: ['The AMA and its reminders are removed. A posted thread stays up.'], confirm: 'Delete AMA', danger: true, retype: String(ama.id) })}>Delete</button></div>
            </div>
          )}
        </section>
      )}

      {dialog && <ConfirmDialog {...dialog} onClose={() => setDialog(null)} />}
    </>
  )
}
