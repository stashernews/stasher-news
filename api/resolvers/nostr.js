import { GqlAuthenticationError, GqlInputError } from '@/lib/error'
import { isAuthProviderEnabled } from '@/lib/authProviderEnv'
import { subjectRateLimit } from '@/lib/limit-subject'
import { verifyNostrAuthEvent, resolveAllowedOrigins } from '@/lib/nostrAuth'
import { consumeChallenge } from './phrase'
import { authMethods } from './user'
import { createItem, updateItem } from './item'
import assertApiKeyNotPermitted from './apiKey'
import { bioSchema, userSchema, validateSchema } from '@/lib/validate'
import { MAX_BIO_TEXT_LENGTH } from '@/lib/constants'
import { NOSTR_MAX_RELAY_NUM } from '@/lib/nostr'
import {
  fetchNostrNoteByReference,
  fetchNostrNotesFromRelays,
  fetchNostrProfileFromRelays,
  fetchSafeAvatarBuffer,
  sanitizeRelayUrls
} from '@/lib/nostrServer'
import { deleteObjects, putObject } from '@/api/s3'

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g

function assertNostrEnabled () {
  if (!isAuthProviderEnabled('nostr')) {
    throw new GqlInputError('nostr is not enabled')
  }
}

function assertRateLimit (name, userId, limit, windowMs = 60_000) {
  const rl = subjectRateLimit({
    name,
    subject: { kind: 'account', key: `user:${userId}` },
    limit,
    onionLimit: limit,
    windowMs
  })
  if (!rl.allowed) {
    throw new GqlInputError('too many nostr requests, slow down')
  }
}

async function loadUserNostrState (models, userId) {
  return await models.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      bioId: true,
      nostrAuthPubkey: true,
      nostrPubkey: true,
      nostrRelays: { select: { nostrRelayAddr: true } }
    }
  })
}

export default {
  Query: {
    myNostrProfile: async (parent, args, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      assertApiKeyNotPermitted({ me })
      assertNostrEnabled()
      assertRateLimit('nostr-profile', me.id, 15, 60_000)

      const user = await loadUserNostrState(models, me.id)
      const pubkey = user?.nostrAuthPubkey || user?.nostrPubkey
      if (!pubkey) return null

      const userRelays = (user.nostrRelays || []).map(r => r.nostrRelayAddr)
      const profile = await fetchNostrProfileFromRelays(pubkey, userRelays)

      let suggestedNameAvailable = false
      if (profile.suggestedName) {
        const existing = await models.user.findUnique({
          where: { name: profile.suggestedName },
          select: { id: true }
        })
        suggestedNameAvailable = !existing || Number(existing.id) === Number(me.id)
      }

      let picturePreviewDataUrl = null
      if (profile.pictureUrl) {
        try {
          const { buffer, contentType } = await fetchSafeAvatarBuffer(profile.pictureUrl, {
            size: 128,
            timeout: 3000
          })
          picturePreviewDataUrl = `data:${contentType};base64,${buffer.toString('base64')}`
        } catch {
          picturePreviewDataUrl = null
        }
      }

      return {
        ...profile,
        suggestedNameAvailable,
        picturePreviewDataUrl
      }
    },
    myNostrNotes: async (parent, { limit = 15 }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      assertApiKeyNotPermitted({ me })
      assertNostrEnabled()
      assertRateLimit('nostr-notes', me.id, 20, 60_000)

      const user = await loadUserNostrState(models, me.id)
      const pubkey = user?.nostrAuthPubkey || user?.nostrPubkey
      if (!pubkey) {
        throw new GqlInputError('link a nostr key first')
      }

      const userRelays = (user.nostrRelays || []).map(r => r.nostrRelayAddr)
      return await fetchNostrNotesFromRelays(pubkey, userRelays, { limit })
    },
    nostrNote: async (parent, { reference }, { me, models }) => {
      if (!me) throw new GqlAuthenticationError()
      assertApiKeyNotPermitted({ me })
      assertNostrEnabled()
      assertRateLimit('nostr-note', me.id, 20, 60_000)

      const user = await loadUserNostrState(models, me.id)
      const pubkey = user?.nostrAuthPubkey || user?.nostrPubkey
      if (!pubkey) {
        throw new GqlInputError('link a nostr key first')
      }

      const userRelays = (user.nostrRelays || []).map(r => r.nostrRelayAddr)
      try {
        return await fetchNostrNoteByReference(reference, pubkey, userRelays)
      } catch (err) {
        throw new GqlInputError(err.message || 'invalid nostr note reference')
      }
    }
  },
  Mutation: {
    linkNostr: async (parent, { event }, { me, models, headers }) => {
      if (!me) throw new GqlAuthenticationError()
      assertApiKeyNotPermitted({ me })
      assertNostrEnabled()
      assertRateLimit('nostr-link', me.id, 10, 60_000)

      const allowedOrigins = await resolveAllowedOrigins(headers)
      let creds
      try {
        creds = verifyNostrAuthEvent(event, { allowedOrigins })
      } catch (err) {
        throw new GqlInputError(err.message || 'invalid nostr auth event')
      }

      if (!(await consumeChallenge(models, creds.k1))) {
        throw new GqlInputError('challenge expired or already used')
      }

      try {
        const user = await models.user.update({
          where: { id: me.id },
          data: { nostrAuthPubkey: creds.pubkey }
        })
        return await authMethods(user, undefined, { models, me })
      } catch (error) {
        if (error.code === 'P2002') {
          throw new GqlInputError('this nostr key is already linked to another account')
        }
        throw error
      }
    },
    importNostrProfile: async (parent, { input = {} }, ctx) => {
      const { me, models, userLoader } = ctx
      if (!me) throw new GqlAuthenticationError()
      assertApiKeyNotPermitted({ me })
      assertNostrEnabled()
      assertRateLimit('nostr-import', me.id, 10, 60_000)

      const currentUser = await loadUserNostrState(models, me.id)
      const pubkey = currentUser?.nostrAuthPubkey || currentUser?.nostrPubkey
      if (!pubkey) {
        throw new GqlInputError('link a nostr key first')
      }

      const warnings = []
      const userData = {}
      let nip05Claimed = false
      let avatarImported = false
      let bioImported = false
      let effectiveName = currentUser.name

      if (typeof input.name === 'string' && input.name.trim().length > 0) {
        const trimmedName = input.name.trim()
        if (trimmedName.toLowerCase() !== currentUser.name?.toLowerCase()) {
          await validateSchema(userSchema, { name: trimmedName }, { models })
          userData.name = trimmedName
          effectiveName = trimmedName
        }
      }

      if (typeof input.showProfileLink === 'boolean') {
        userData.hideNostr = !input.showProfileLink
      }

      if (input.claimNip05 === true && currentUser.nostrAuthPubkey) {
        userData.nostrPubkey = currentUser.nostrAuthPubkey.toLowerCase()
        nip05Claimed = true
      }

      const safeRelays = Array.isArray(input.relays)
        ? sanitizeRelayUrls(input.relays, { max: NOSTR_MAX_RELAY_NUM })
        : []

      let updatedUser
      if (Object.keys(userData).length > 0 || safeRelays.length > 0) {
        const updatePayload = { ...userData }
        if (safeRelays.length > 0) {
          const connectOrCreate = []
          for (const addr of safeRelays) {
            await models.nostrRelay.upsert({
              where: { addr },
              update: { addr },
              create: { addr }
            })
            connectOrCreate.push({
              where: { userId_nostrRelayAddr: { userId: me.id, nostrRelayAddr: addr } },
              create: { nostrRelayAddr: addr }
            })
          }
          updatePayload.nostrRelays = { deleteMany: {}, connectOrCreate }
        }

        try {
          updatedUser = await models.user.update({
            where: { id: me.id },
            data: updatePayload
          })
          if (userData.name) {
            userLoader?.clear?.(me.id)
          }
        } catch (error) {
          if (error.code === 'P2002') {
            throw new GqlInputError('name taken')
          }
          throw error
        }
      } else {
        updatedUser = await models.user.findUnique({ where: { id: me.id } })
      }

      if (input.importAvatar === true) {
        let uploadId = null
        let objectUploaded = false
        try {
          const userRelays = safeRelays.length > 0
            ? safeRelays
            : (currentUser.nostrRelays || []).map(r => r.nostrRelayAddr)
          const profile = await fetchNostrProfileFromRelays(pubkey, userRelays)
          if (!profile.pictureUrl) {
            warnings.push('No profile picture URL found on Nostr relays.')
          } else {
            const { buffer, width, height, contentType } = await fetchSafeAvatarBuffer(profile.pictureUrl, {
              size: 200,
              timeout: 8000
            })
            const upload = await models.upload.create({
              data: {
                type: contentType,
                size: buffer.length,
                width,
                height,
                userId: me.id,
                paid: true
              }
            })
            uploadId = upload.id
            await putObject({ key: String(upload.id), body: buffer, contentType })
            objectUploaded = true
            updatedUser = await models.user.update({
              where: { id: me.id },
              data: { photoId: upload.id }
            })
            avatarImported = true
          }
        } catch {
          warnings.push('Could not import profile picture from Nostr.')
          if (objectUploaded && uploadId != null) {
            try { await deleteObjects([uploadId]) } catch {}
          }
          if (uploadId != null && !avatarImported) {
            try { await models.upload.delete({ where: { id: uploadId } }) } catch {}
          }
        }
      }

      if (typeof input.bio === 'string') {
        const cleanedBio = input.bio.replace(CONTROL_CHARS_RE, '').trim().slice(0, MAX_BIO_TEXT_LENGTH)
        if (cleanedBio.length > 0) {
          try {
            const { text: bioText } = await validateSchema(bioSchema, { text: cleanedBio })
            userLoader?.clear?.(me.id)
            if (currentUser.bioId) {
              await updateItem(parent, { id: currentUser.bioId, bio: true, text: bioText, title: `@${effectiveName}'s bio` }, ctx)
            } else {
              await createItem(parent, { bio: true, text: bioText, title: `@${effectiveName}'s bio` }, ctx)
            }
            bioImported = true
            updatedUser = await models.user.findUnique({ where: { id: me.id } })
          } catch {
            warnings.push('Could not import bio from Nostr.')
          }
        }
      }

      return {
        user: updatedUser,
        avatarImported,
        bioImported,
        nip05Claimed,
        warnings
      }
    }
  }
}
