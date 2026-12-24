import { createHash } from 'node:crypto'

// Generated endings of Kubernetes pod names: `-<5 chars>`, optionally preceded
// by a ReplicaSet hash (Deployment) or a schedule timestamp (CronJob).
const GENERATED_POD_SUFFIX =
  /(?:-(?:[bcdfghjklmnpqrstvwxz2456789]{6,10}|\d{8,}))?-[bcdfghjklmnpqrstvwxz2456789]{5}$/u

/** Identifies an alert across incidents and across replacements of its pod. */
export const buildGrafanaAlertKey = (
  labels: Record<string, string>,
): string => {
  const entries = Object.entries(labels)
    .map(
      ([name, value]) =>
        [
          name,
          name === 'pod' ? value.replace(GENERATED_POD_SUFFIX, '') : value,
        ] as const,
    )
    .sort(([a], [b]) => (a < b ? -1 : 1))

  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}
