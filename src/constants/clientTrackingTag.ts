export const CLIENT_TRACKING_TAGS = ['New', 'Old', 'New Client - Walk In'] as const

export type ClientTrackingTag = (typeof CLIENT_TRACKING_TAGS)[number]

export function isClientTrackingTag(value: string): value is ClientTrackingTag {
  return (CLIENT_TRACKING_TAGS as readonly string[]).includes(value)
}

/** Marketing pipeline New bucket when manual tag is set. */
export function pipelineIsNewFromTag(
  tag: string | null | undefined,
  autoIsNew: boolean,
): boolean {
  if (tag === 'Old') return false
  if (tag === 'New' || tag === 'New Client - Walk In') return true
  return autoIsNew
}

export function clientTrackingTagLabel(tag: string | null | undefined): string {
  if (!tag) return '—'
  if (tag === 'Old') return 'Existing client'
  return tag
}