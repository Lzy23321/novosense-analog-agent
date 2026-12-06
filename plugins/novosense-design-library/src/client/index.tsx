import './styles.css'
import {
  getService,
  type BetterSidebarServiceLike,
  type ClientContextLike,
  type ClientInputTriggersServiceLike,
  type ClientLocaleServiceLike,
  type ClientSlotsServiceLike,
  type ClientUiConversationServiceLike,
} from './client-context.ts'
import { IconLibrary } from './icons.tsx'
import { LibraryPanel } from './LibraryPanel.tsx'
import { attachLocale, registerLocaleDictionaries, t } from './locales.ts'
import { CLV_USER_TEXT_ID, clvReferenceRule, createClvReferenceChip, createClvTriggerSource } from './mention.tsx'
import { LIBRARY_TAB_ID } from './navigation-bus.ts'
import { createQuickPickerSlot } from './QuickPicker.tsx'

const STYLE_PLUGIN_KEY = 'novosense-design-library/styles.css'
const PLUGIN_ID = 'novosense-design-library'
let cachedStyleCss: string | undefined

function mountPluginStyles(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}

  const findStyle = () =>
    Array.from(document.head.querySelectorAll<HTMLStyleElement>('style[data-plugin-css]')).find(
      el => el.dataset.pluginCss === STYLE_PLUGIN_KEY,
    )

  let style = findStyle()
  if (style) {
    cachedStyleCss = style.textContent ?? cachedStyleCss
  } else if (cachedStyleCss !== undefined) {
    style = document.createElement('style')
    style.dataset.plugin = PLUGIN_ID
    style.dataset.pluginCss = STYLE_PLUGIN_KEY
    style.textContent = cachedStyleCss
    document.head.appendChild(style)
  }

  return () => {
    const active = findStyle()
    if (active) {
      cachedStyleCss = active.textContent ?? cachedStyleCss
      active.remove()
    }
  }
}

export const name = 'novosense-design-library-client'
export const inject = ['slots', 'locale'] as const

export function apply(ctx: ClientContextLike): void {
  const localeService = getService<ClientLocaleServiceLike>(ctx, 'locale')
  const slotsService = getService<ClientSlotsServiceLike>(ctx, 'slots')

  // Style lifecycle cleanup (HMR-safe)
  ctx.effect?.(() => mountPluginStyles(), 'novosense-design-library: styles')

  // Locale attachment & dictionary registration
  ctx.effect?.(() => {
    attachLocale(localeService)
    const disposeDicts = registerLocaleDictionaries(localeService)
    return () => {
      disposeDicts()
      attachLocale(undefined)
    }
  }, 'novosense-design-library: locale')

  // Composer "引用电路" quick-picker button in `conversation.input.left`
  if (slotsService) {
    const QuickPickerSlot = createQuickPickerSlot(ctx)
    ctx.effect?.(
      () =>
        slotsService.inject('conversation.input.left', () =>
          slotsService.register(
            {
              name: 'conversation.input.left',
              id: 'novosense-design-library-picker',
              order: 40,
              label: () => t('citeCircuit'),
            },
            QuickPickerSlot,
          ),
        ),
      'novosense-design-library: composer quick-picker slot',
    )
  }

  // Softly register the Design Library tab in `DSH-better-sidebar` when available
  ctx.inject?.(['betterSidebar'], scope => {
    const betterSidebar = getService<BetterSidebarServiceLike>(scope, 'betterSidebar')
    if (!betterSidebar) return
    scope.effect?.(
      () =>
        betterSidebar.registerTab({
          id: LIBRARY_TAB_ID,
          title: () => t('tabTitle'),
          description: () => t('tabDescription'),
          icon: size => <IconLibrary size={size} />,
          order: 55,
          single: true,
          component: props => <LibraryPanel ctx={ctx} scope={props.scope} visible={props.visible} />,
        }),
      'novosense-design-library: better-sidebar tab',
    )
  })

  // Softly register `@` trigger source for composer inline reference chips
  ctx.inject?.(['inputTriggers'], scope => {
    const inputTriggers = getService<ClientInputTriggersServiceLike>(scope, 'inputTriggers')
    if (!inputTriggers) return
    const source = createClvTriggerSource(ctx)
    scope.effect?.(
      () => inputTriggers.registerSource(source),
      'novosense-design-library: @clv trigger source',
    )
  })

  // Softly register user-text mention rule and clickable inline chip in sent user messages
  ctx.inject?.(['uiConversation', 'slots'], scope => {
    const uiConversation = getService<ClientUiConversationServiceLike>(scope, 'uiConversation')
    const scopedSlots = getService<ClientSlotsServiceLike>(scope, 'slots')
    if (!uiConversation || !scopedSlots) return
    const ClvChipSlot = createClvReferenceChip(ctx)
    scope.effect?.(
      () => uiConversation.userText.register(clvReferenceRule),
      'novosense-design-library: user-text clv rule',
    )
    scope.effect?.(
      () =>
        scopedSlots.inject('conversation.user.text.node', () =>
          scopedSlots.register(
            { name: 'conversation.user.text.node', key: CLV_USER_TEXT_ID, priority: 100 },
            ClvChipSlot,
          ),
        ),
      'novosense-design-library: user-text clv chip slot',
    )
  })
}
