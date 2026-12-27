import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ mutate: vi.fn() }))

vi.mock('@/src/utils/trpc', () => ({
  trpc: {
    useUtils: () => ({ settings: { getAll: { invalidate: vi.fn() } } }),
    settings: { updateDevice: { useMutation: () => ({ mutate: m.mutate, isPending: false, error: null }) } },
  },
}))

import { TimezoneOffer } from '../TimezoneOffer'

const unconfirmed = { timezone: 'America/Los_Angeles', timezoneUnconfirmed: true }
const browserZone = (timeZone: string) => vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions)

beforeEach(() => {
  vi.clearAllMocks()
  browserZone('Europe/London')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TimezoneOffer', () => {
  it('saves the browser zone when accepted, and nothing before that', () => {
    render(<TimezoneOffer device={unconfirmed} />)
    expect(m.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Use Europe/London'))
    expect(m.mutate).toHaveBeenCalledExactlyOnceWith({ timezone: 'Europe/London' })
  })

  it('saves the current zone when dismissed, so it is not asked again', () => {
    render(<TimezoneOffer device={unconfirmed} />)
    fireEvent.click(screen.getByRole('button', { name: 'Keep America/Los_Angeles' }))
    expect(m.mutate).toHaveBeenCalledExactlyOnceWith({ timezone: 'America/Los_Angeles' })
  })

  it.each([
    ['an existing install', { timezone: 'America/Los_Angeles', timezoneUnconfirmed: false }],
    ['settings not yet loaded', undefined],
  ])('offers nothing for %s', (_, device) => {
    const { container } = render(<TimezoneOffer device={device} />)
    expect(container.firstChild).toBeNull()
  })

  it('offers nothing when the browser only reports UTC', () => {
    browserZone('UTC')
    const { container } = render(<TimezoneOffer device={unconfirmed} />)
    expect(container.firstChild).toBeNull()
  })
})
