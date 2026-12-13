import { useSyncExternalStore } from 'react'
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { ApiError } from './api.ts'
import type { LocaleService } from './client-context.ts'

export const pluginId = 'novosense-analog-canvas'
const dictionaries = {
  en: { ...en.client, ...en.host, title: en.meta.title, description: en.meta.description },
  zh: { ...zh.client, ...zh.host, title: zh.meta.title, description: zh.meta.description },
}
export type Message = keyof typeof dictionaries.en

export function registerLocale(locale: LocaleService) {
  const disposeZh = locale.register(pluginId, 'zh', dictionaries.zh)
  const disposeEn = locale.register(pluginId, 'en', dictionaries.en)
  return () => { disposeEn(); disposeZh() }
}

export function messages(locale: LocaleService): typeof dictionaries.en {
  return locale.getSnapshot().active.toLowerCase().startsWith('zh') ? dictionaries.zh : dictionaries.en
}

export function useMessages(locale: LocaleService) {
  return useSyncExternalStore(listener => locale.subscribe(listener), () => messages(locale), () => messages(locale))
}

export function errorKey(error: unknown, fallback: Message): Message {
  if (!(error instanceof ApiError)) return fallback
  switch (error.code) {
    case 'READ_ONLY': return 'readOnly'
    case 'FILE_CONFLICT': return 'alreadyOpen'
    case 'PATH_FORBIDDEN': return 'forbidden'
    case 'TOO_LARGE': return 'tooLarge'
    case 'INVALID_FILE': return 'invalidFile'
    case 'CANVAS_NOT_INSTALLED': return 'notInstalled'
    case 'PORT_EXHAUSTED': return 'portsBusy'
    case 'FORBIDDEN': return 'accessDenied'
    case 'INVALID_PROJECT': return 'badProject'
    case 'SESSION_NOT_FOUND':
    case 'WORKSPACE_REQUIRED': return 'sessionRequired'
    case 'POPUP_BLOCKED': return 'popupBlocked'
    case 'HANDOFF_BUSY': return 'busy'
    case 'CANVAS_DISABLED': return 'disabled'
    default: return fallback
  }
}
