// Wording shared by the gift notifications, banner and claim page.

export const giftPeriodPhrase = billingType =>
  ({ MONTHLY: 'a free month', YEARLY: 'a free year', ONCE: 'a free lifetime turf' })[billingType]

export const giftPeriodWord = billingType =>
  ({ MONTHLY: 'month', YEARLY: 'year', ONCE: 'lifetime' })[billingType]
