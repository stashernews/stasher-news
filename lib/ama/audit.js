// System changes to official AMAs, with their admin audit rows.

// An admin audit row for a change the system made to an AMA.
export function systemAudit (tx, amaId, field, oldValue, newValue, reason, applyId = globalThis.crypto.randomUUID()) {
  return tx.adminConfigChange.create({
    data: { applyId, actor: 'system', store: 'ama', field, targetId: String(amaId), oldValue: String(oldValue), newValue: String(newValue), reason }
  })
}
