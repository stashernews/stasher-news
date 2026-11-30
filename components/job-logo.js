// Decide the `logo` payload a job form submits. An unchanged logo (including a
// legacy id the owner never touched) is omitted so the server never revalidates
// it; a change sends the new id; a clear sends null.
export function jobLogoPayload (initialUploadId, logoId) {
  const initial = initialUploadId == null ? null : Number(initialUploadId)
  const current = logoId == null ? null : Number(logoId)
  if (initial === current) return {}
  return { logo: current }
}
