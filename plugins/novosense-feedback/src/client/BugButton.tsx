import { IconBug } from './icons.tsx'
import { useLocale } from './locales.ts'
import type { FeedbackStore } from './store.ts'

export interface BugButtonProps {
  sessionId?: string
  store: FeedbackStore
}

export function BugButton({ sessionId, store }: BugButtonProps) {
  const { t } = useLocale()
  return (
    <button
      type="button"
      className="nfb-composer-bug"
      title={t('bugButtonTitle')}
      aria-label={t('bugButtonTitle')}
      onClick={() => store.openBugEntry(sessionId)}
    >
      <IconBug size={13} />
      <span>{t('bugButton')}</span>
    </button>
  )
}
