import { useSyncExternalStore } from 'react'
import type { ClientLocaleServiceLike } from './client-context.ts'

export const LOCALE_NS = 'novosense-design-library'

export const zh = {
  tabTitle: '设计库',
  tabDescription: '浏览 Virtuoso 设计库、Cell 与 View，并快速引用到对话',
  panelTitle: '工程设计库',
  citeCircuit: '引用电路',
  triggerSection: '设计库',
  unboundTitle: '未绑定 cds.lib',
  unboundSingleHint: '在当前工作区检测到 1 个 cds.lib 文件',
  unboundMultiHint: '在当前工作区检测到 {count} 个 cds.lib 文件，请选择要绑定的工程',
  unboundEmpty: '当前为普通工作区，未检测到 cds.lib',
  bindThisCdsLib: '绑定此 cds.lib',
  bindSelectedCdsLib: '绑定选中 cds.lib',
  bindingInProgress: '正在绑定…',
  rescan: '重新扫描',
  rescanning: '扫描中…',
  scanTruncated: '扫描目录过多，部分深层目录未展开',
  refresh: '刷新目录',
  refreshing: '正在刷新…',
  envSettings: '环境变量设置',
  switchOrUnbind: '切换 / 解绑',
  unbind: '解除绑定',
  unbinding: '正在解绑…',
  switchCdsLib: '切换 cds.lib',
  switchHint: '选择当前工作区中的另一个 cds.lib 或解除绑定',
  close: '关闭',
  cancel: '取消',
  save: '保存',
  saving: '保存中…',
  retry: '重试',
  searchPlaceholder: '搜索库、Cell 或 View',
  quickSearchPlaceholder: '搜索库、Cell 或 View，例如 bg_core',
  searchScope: '范围',
  scopeWholeProject: '整个工程',
  scopeSingleLibrary: '仅 {library}',
  showHiddenLibraries: '显示隐藏库',
  groupPinned: '置顶',
  groupDesign: '设计库',
  groupReference: '参考库',
  kindLibrary: '库',
  kindCell: 'Cell',
  kindView: 'View',
  badgeHidden: '隐藏',
  badgeUnavailable: '不可用',
  unavailableDefault: '库目录不可访问',
  pinLibrary: '置顶库',
  unpinLibrary: '取消置顶',
  copyPath: '复制目录路径',
  copyPathWithTarget: '复制目录路径 · {path}',
  copyPromptLabel: '复制目录路径',
  copiedPath: '已复制路径 · {label}',
  copyFailed: '未能写入剪贴板，请手动复制',
  insertRef: '引用到对话',
  insertedRef: '已引用 · {label}',
  insertRefFailed: '无法写入当前输入框，请先聚焦对话草稿',
  loadMore: '加载更多',
  loadingMore: '加载中…',
  loadingCatalog: '正在加载设计库…',
  indexingCatalog: '正在建立索引…',
  emptyCells: '此库暂无 Cell',
  emptyViews: '此 Cell 暂无 View',
  emptySearch: '没有匹配对象，可缩短关键词或切换范围',
  emptyQuickSearch: '输入名称快速引用，或打开设计库逐层浏览',
  quickSearchSummary: '显示前 {shown} 项，共 {total} 项',
  searchTruncatedNote: '索引已达上限，部分结果未收录',
  openInDesignLibrary: '在设计库中查看',
  warningsTitle: '解析发现 {count} 条提示',
  warningsMissingEnv: '缺少 {count} 个环境变量：{vars}',
  goConfigureEnv: '去设置填写路径',
  toggleDetails: '详情',
  dismissBanner: '收起提示',
  envDrawerTitle: '工作区环境变量',
  envDrawerDesc: '覆盖 cds.lib 中的路径变量，仅作用于当前工作区',
  envMissingTag: '未解析',
  envAddVar: '添加变量',
  envKeyPlaceholder: '变量名，例如 PDK_HOME',
  envValuePlaceholder: '绝对目录路径',
  envRemoveVar: '移除变量',
  envEmpty: '暂无自定义环境变量',
  envSaved: '环境变量已更新',
  statusSummary: '{libs} 个库 · {cells} 个 Cell',
  statusLibsOnly: '{libs} 个库',
  errorLoadStatus: '读取设计库状态失败，请重试',
  errorLoadCells: '加载 Cell 列表失败',
  errorLoadViews: '加载 View 列表失败',
  errorSearch: '搜索设计库失败，请重试',
  errorAction: '操作失败，请重试',
  chipRevealHint: '点击在设计库中定位 {label}',
  revealNotFound: '未在当前设计库中找到 {label}',
  expandOrCollapse: '展开或折叠 {name}',
} as const

export type LocaleKey = keyof typeof zh

export const en: Record<LocaleKey, string> = {
  tabTitle: 'Design library',
  tabDescription: 'Browse Virtuoso libraries, cells, and views and cite them in chat',
  panelTitle: 'Design library',
  citeCircuit: 'Cite circuit',
  triggerSection: 'Design library',
  unboundTitle: 'No cds.lib bound',
  unboundSingleHint: 'Found 1 cds.lib file in this workspace',
  unboundMultiHint: 'Found {count} cds.lib files in this workspace. Choose one to bind',
  unboundEmpty: 'Regular workspace. No cds.lib detected',
  bindThisCdsLib: 'Bind this cds.lib',
  bindSelectedCdsLib: 'Bind selected cds.lib',
  bindingInProgress: 'Binding…',
  rescan: 'Rescan',
  rescanning: 'Scanning…',
  scanTruncated: 'Scan limit reached; some deep directories were skipped',
  refresh: 'Refresh catalog',
  refreshing: 'Refreshing…',
  envSettings: 'Environment variables',
  switchOrUnbind: 'Switch / unbind',
  unbind: 'Unbind',
  unbinding: 'Unbinding…',
  switchCdsLib: 'Switch cds.lib',
  switchHint: 'Choose another cds.lib in this workspace or unbind',
  close: 'Close',
  cancel: 'Cancel',
  save: 'Save',
  saving: 'Saving…',
  retry: 'Retry',
  searchPlaceholder: 'Search library, cell, or view',
  quickSearchPlaceholder: 'Search library, cell, or view, e.g. bg_core',
  searchScope: 'Scope',
  scopeWholeProject: 'Whole project',
  scopeSingleLibrary: 'Only {library}',
  showHiddenLibraries: 'Show hidden',
  groupPinned: 'Pinned',
  groupDesign: 'Design libraries',
  groupReference: 'Reference libraries',
  kindLibrary: 'Library',
  kindCell: 'Cell',
  kindView: 'View',
  badgeHidden: 'Hidden',
  badgeUnavailable: 'Unavailable',
  unavailableDefault: 'Library directory is unavailable',
  pinLibrary: 'Pin library',
  unpinLibrary: 'Unpin library',
  copyPath: 'Copy directory path',
  copyPathWithTarget: 'Copy directory path · {path}',
  copyPromptLabel: 'Copy directory path',
  copiedPath: 'Copied path · {label}',
  copyFailed: 'Clipboard unavailable; copy manually',
  insertRef: 'Cite in chat',
  insertedRef: 'Cited · {label}',
  insertRefFailed: 'Could not insert into composer draft',
  loadMore: 'Load more',
  loadingMore: 'Loading…',
  loadingCatalog: 'Loading design library…',
  indexingCatalog: 'Indexing catalog…',
  emptyCells: 'No cells in this library',
  emptyViews: 'No views in this cell',
  emptySearch: 'No matching items. Try a shorter query or widen scope',
  emptyQuickSearch: 'Type a name to cite quickly, or browse the design library',
  quickSearchSummary: 'Showing {shown} of {total} items',
  searchTruncatedNote: 'Index limit reached; some entries were omitted',
  openInDesignLibrary: 'View in design library',
  warningsTitle: '{count} parse notice(s)',
  warningsMissingEnv: '{count} unresolved env var(s): {vars}',
  goConfigureEnv: 'Configure paths',
  toggleDetails: 'Details',
  dismissBanner: 'Dismiss',
  envDrawerTitle: 'Workspace env vars',
  envDrawerDesc: 'Override path variables used in cds.lib for this workspace only',
  envMissingTag: 'Missing',
  envAddVar: 'Add variable',
  envKeyPlaceholder: 'Variable name, e.g. PDK_HOME',
  envValuePlaceholder: 'Absolute directory path',
  envRemoveVar: 'Remove variable',
  envEmpty: 'No custom environment variables',
  envSaved: 'Environment variables saved',
  statusSummary: '{libs} libs · {cells} cells',
  statusLibsOnly: '{libs} libs',
  errorLoadStatus: 'Failed to load design library status',
  errorLoadCells: 'Failed to load cells',
  errorLoadViews: 'Failed to load views',
  errorSearch: 'Failed to search design library',
  errorAction: 'Action failed, please retry',
  chipRevealHint: 'Click to locate {label} in design library',
  revealNotFound: 'Could not locate {label} in current design library',
  expandOrCollapse: 'Expand or collapse {name}',
}

let localeService: ClientLocaleServiceLike | undefined
const fallbackListeners = new Set<() => void>()

export function attachLocale(service: ClientLocaleServiceLike | undefined): void {
  localeService = service
  for (const listener of fallbackListeners) listener()
}

export function registerLocaleDictionaries(service: ClientLocaleServiceLike | undefined): () => void {
  if (!service?.register) return () => {}
  const offZh = service.register(LOCALE_NS, 'zh', zh)
  const offEn = service.register(LOCALE_NS, 'en', en)
  return () => {
    offZh()
    offEn()
  }
}

export function normalizeLocale(raw: string | undefined): 'zh' | 'en' {
  if (!raw) return 'en'
  return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function getActiveLocale(): 'zh' | 'en' {
  try {
    const active = localeService?.getSnapshot()?.active
    if (typeof active === 'string' && active !== '') return normalizeLocale(active)
  } catch {
    // allow-silent-catch: An unavailable host locale snapshot leaves navigator.language as the next language source.
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return normalizeLocale(navigator.language)
  }
  return 'en'
}

export function t(key: LocaleKey, params?: Record<string, string | number>): string {
  const dict = getActiveLocale() === 'zh' ? zh : en
  let message: string = dict[key] ?? en[key] ?? key
  if (params) {
    for (const [param, value] of Object.entries(params)) {
      message = message.replaceAll(`{${param}}`, String(value))
    }
  }
  return message
}

function subscribeLocale(listener: () => void): () => void {
  if (localeService?.subscribe) {
    return localeService.subscribe(listener)
  }
  fallbackListeners.add(listener)
  return () => {
    fallbackListeners.delete(listener)
  }
}

export function useLocale(): { readonly locale: 'zh' | 'en'; readonly t: typeof t } {
  const locale = useSyncExternalStore(subscribeLocale, getActiveLocale, () => 'en' as const)
  return { locale, t }
}
