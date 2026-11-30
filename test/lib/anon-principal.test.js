/* eslint-env jest */
import { isAnonPlaceholder, isAnonPlaceholderId, assertNotAnonPlaceholder } from '@/lib/anon-principal'
import { GqlAuthenticationError } from '@/lib/error'
import { USER_ID } from '@/lib/constants'

test('only an id naming the placeholder account matches, as a number or a string', () => {
  expect(isAnonPlaceholderId(USER_ID.anon)).toBe(true)
  expect(isAnonPlaceholderId(String(USER_ID.anon))).toBe(true)
  expect(isAnonPlaceholderId(42)).toBe(false)
  expect(isAnonPlaceholderId('42')).toBe(false)
  expect(isAnonPlaceholderId(null)).toBe(false)
  expect(isAnonPlaceholderId(undefined)).toBe(false)
})

test('only a principal naming the placeholder account matches', () => {
  expect(isAnonPlaceholder({ id: USER_ID.anon })).toBe(true)
  expect(isAnonPlaceholder({ id: String(USER_ID.anon) })).toBe(true)
  expect(isAnonPlaceholder({ id: 42 })).toBe(false)
  expect(isAnonPlaceholder(null)).toBe(false)
  // the principal check is the id check
  expect(isAnonPlaceholder({ id: 42 })).toBe(isAnonPlaceholderId(42))
  expect(isAnonPlaceholder({ id: USER_ID.anon })).toBe(isAnonPlaceholderId(USER_ID.anon))
})

test('the assertion refuses the placeholder and lets every other caller through', () => {
  expect(() => assertNotAnonPlaceholder({ id: USER_ID.anon })).toThrow(GqlAuthenticationError)
  expect(() => assertNotAnonPlaceholder({ id: 42 })).not.toThrow()
  expect(() => assertNotAnonPlaceholder(null)).not.toThrow()
})
