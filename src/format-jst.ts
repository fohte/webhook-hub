const pad = (value: number): string => String(value).padStart(2, '0')

/** Returns `value` unchanged when it is not a parsable time. */
export const formatJst = (value: string): string => {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return value

  const jstDate = new Date(timestamp + 9 * 60 * 60 * 1000)
  const year = String(jstDate.getUTCFullYear()).padStart(4, '0')
  const month = pad(jstDate.getUTCMonth() + 1)
  const day = pad(jstDate.getUTCDate())
  const hours = pad(jstDate.getUTCHours())
  const minutes = pad(jstDate.getUTCMinutes())
  return `${year}-${month}-${day} ${hours}:${minutes} JST`
}
