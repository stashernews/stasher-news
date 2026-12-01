import { useIsClient } from '@/components/use-client'

// Times shown for an AMA, in the reader's own timezone. The server doesn't
// know it, so the server render (and the first browser render, to match it)
// shows UTC; useAmaTimeZone switches to the browser's timezone after that.
// A timeZone of undefined means the browser's own.
export const useAmaTimeZone = () => useIsClient() ? undefined : 'UTC'

export const amaTime = (value, timeZone) =>
  new Date(value).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })
export const amaDay = (value, timeZone) =>
  new Date(value).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone })
// e.g. "EST", or "GMT+2" for zones without a common abbreviation
export const amaZone = (value, timeZone) =>
  new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' }).formatToParts(new Date(value))
    .find(part => part.type === 'timeZoneName')?.value ?? ''

// e.g. "Mon, Dec 1, 20:20 EST"
export const amaAt = (value, timeZone) => `${amaDay(value, timeZone)}, ${amaTime(value, timeZone)} ${amaZone(value, timeZone)}`

// e.g. "Mon, Dec 1, 20:20–21:20 EST", with the end's day when it differs
export function amaWindow (ama, timeZone) {
  const endDay = amaDay(ama.endsAt, timeZone)
  const end = endDay === amaDay(ama.startsAt, timeZone) ? amaTime(ama.endsAt, timeZone) : `${endDay}, ${amaTime(ama.endsAt, timeZone)}`
  return `${amaDay(ama.startsAt, timeZone)}, ${amaTime(ama.startsAt, timeZone)}–${end} ${amaZone(ama.endsAt, timeZone)}`
}

// The time between two of an AMA's times, e.g. "1 hour" or "90 minutes".
export function durationText (from, to) {
  const minutes = Math.round((new Date(to) - new Date(from)) / 60000)
  if (minutes > 0 && minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`
  return `${minutes} minutes`
}
