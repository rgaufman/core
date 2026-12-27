/**
 * The zone if it names a place, else null. UTC and the `Etc/` zones are what an
 * unconfigured system or a privacy-hardened browser reports, so they say
 * nothing about where the bed is.
 */
export function placeTimezone(zone: string | undefined): string | null {
  return zone && zone.includes('/') && !zone.startsWith('Etc/') ? zone : null
}
