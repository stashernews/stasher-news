export const isNostrEnabled = (source) =>
  Boolean(source?.nostrEnabled || source?.enabled?.includes('nostr'))

export const isNostrSocialPostingEnabled = (env = globalThis.process?.env ?? {}) =>
  env.NOSTR_SOCIAL_POSTING === '1'
