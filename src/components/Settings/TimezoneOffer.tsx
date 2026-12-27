'use client'

import { Globe } from 'lucide-react'
import { Button, NoticeBanner } from '@/src/components/ds'
import { placeTimezone } from '@/src/lib/timezone'
import { trpc } from '@/src/utils/trpc'

interface Device {
  timezone?: string
  timezoneUnconfirmed?: boolean
}

/**
 * On a new install whose Pod has no time zone of its own, offers the zone this
 * browser reports. Either answer is saved as the user's choice, which ends the
 * offer for every browser. Nothing changes until one is picked.
 */
export function TimezoneOffer({ device }: { device: Device | undefined }) {
  if (!device?.timezoneUnconfirmed || !device.timezone) return null
  const detected = placeTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone)
  if (!detected) return null
  return <Offer current={device.timezone} detected={detected} />
}

function Offer({ current, detected }: { current: string, detected: string }) {
  const utils = trpc.useUtils()
  const save = trpc.settings.updateDevice.useMutation({
    onSuccess: () => utils.settings.getAll.invalidate(),
  })
  return (
    <NoticeBanner
      notice={{
        id: 'timezone-offer',
        kind: 'action',
        tone: 'warn',
        icon: Globe,
        title: 'Check the time zone',
        detail: save.error
          ? `Could not save: ${save.error.message}`
          : `Schedules run in ${current}. This browser reports ${detected}.`,
        actions: (
          <Button size="sm" variant="primary" disabled={save.isPending} onClick={() => save.mutate({ timezone: detected })}>
            {`Use ${detected}`}
          </Button>
        ),
        onDismiss: () => save.mutate({ timezone: current }),
        dismissLabel: `Keep ${current}`,
        dismissDisabled: save.isPending,
      }}
    />
  )
}
