import { useSyncExternalStore } from 'react'
import { PLUGIN_ID, SKILL_CATEGORIES, type SkillCategoryId } from '../shared/constants'
import type { LocaleService } from './client-context'

const messages = {
  offlineLintBlocked: ['请先在个人 Skill 中修正质检错误，再导出离线包', 'Fix the reported errors before exporting the package'],
  version: ["版本","Version"],
  truncated: ["当前仅展示部分正文","Only part of this file is displayed"],
  nameIssue: ["文件头名称须与目录名一致，并使用有效英文名","Use a valid name matching the folder in the file header"],
  namespaceIssue: ["公司技能专用 ns- 前缀，个人与项目技能请使用其他名称","Reserve the ns- prefix for company skills"],
  descriptionIssue: ["简介不能为空，最多 450 字符","Provide a description of up to 450 characters"],
  bodyIssue: ["请将超过 6000 字符的正文拆到 references/","Move details to references/ to keep the body within 6000 characters"],
  categoryIssue: ["请选择有效的技能分类","Choose a valid skill category"],
  tierIssue: ["请填写有效的技能层级","Choose a valid skill tier"],
  frontmatterIssue: ["请核对 SKILL.md 的 YAML 文件头","Check the YAML header in SKILL.md"],
  binaryIssue: ["请移除二进制文件","Remove binary files"],
  scriptExtensionIssue: ["请使用允许的脚本文件后缀","Use a supported script extension"],
  longReferenceIssue: ["参考文件较长，建议拆分或分段阅读","Consider splitting the long reference into sections"],
  externalReferenceIssue: ["请将引用限制在技能目录内","Keep referenced paths within the skill folder"],
  personalPathIssue: ["请用工作区占位符替换个人家目录","Replace personal home paths with workspace placeholders"],
  secretIssue: ["疑似包含密钥或密码，请脱敏","Remove possible credentials or passwords"],
  unsafeTreeIssue: ["请核对文件属主、类型和大小","Check file ownership, types and sizes"],
  otherIssue: ["请核对该项质检结果","Check the reported issue"],
  hub: ["技能中心","Skill Hub"],
  hubDescription: ["管理公司、项目与个人 Skill，支持单条启停、提报审核与一键引用","Manage company, project, and personal skills with toggles and reviews"],
  create: ["创建 Skill","Create Skill"],
  authorPrompt: ["请结合当前对话，按公司规范帮我整理并创建一个个人 Skill：","Use the current conversation to help me organize and create a personal Skill following company standards:"],
  corporate: ["公司共享","Company"],
  project: ["项目共享","Project"],
  personal: ["我的私有","My skills"],
  reviews: ["审核台","Reviews"],
  refresh: ["刷新","Refresh"],
  import: ["导入 .tgz","Import .tgz"],
  importShort: ["导入","Import"],
  export: ["导出 .tgz","Export .tgz"],
  exportShort: ["导出","Export"],
  retry: ["重试","Retry"],
  back: ["返回","Back"],
  close: ["关闭","Close"],
  search: ["搜索技能名称或描述…","Search skill name or description…"],
  clear: ["清空搜索","Clear search"],
  categories: ["全部分类","All categories"],
  allCategories: ["全部","All"],
  detail: ["详情","Details"],
  enabledCount: ["已启用","enabled"],
  closeDrawer: ["关闭详情","Close details"],
  category: ["分类","Category"],
  core: ["默认对 AI 可见","Visible to AI by default"],
  catalog: ["由 AI 自行决定加载","Loaded on demand by AI"],
  workspace: ["当前工作区私有","Workspace personal"],
  global: ["全局个人私有","Global personal"],
  footer: ["侧栏变更实时生效 · 刷新页面或切换会话后原生 / 菜单自动同步","Sidebar changes are live · Reload or switch conversations to sync the native / menu"],
  empty: ["暂无 Skill","No skills yet"],
  noMatches: ["没有匹配的 Skill，可以修改搜索词或分类","No matching skills. Try another search or category"],
  emptyReviews: ["暂无待审提报","No submissions awaiting review"],
  cite: ["引用","Insert"],
  citeToChat: ["引用到对话","Insert into chat"],
  rendered: ["渲染","Rendered"],
  source: ["原文","Source"],
  copy: ["复制","Copy"],
  copied: ["已复制","Copied"],
  copyError: ["复制失败，请打开原文后手动复制","Could not copy. Open the source to copy manually"],
  submit: ["提报","Submit"],
  enable: ["启用","Enable"],
  disable: ["停用","Disable"],
  locked: ["固定入口，无法停用","Required entry, always enabled"],
  pendingProject: ["待项目审核","Pending project review"],
  pendingCorporate: ["待公司审核","Pending company review"],
  approved: ["已收录","Published"],
  rejected: ["已退回","Returned"],
  rejection: ["管理员退回意见","Reviewer feedback"],
  lint: ["自动质检","Quality checks"],
  descLength: ["描述","Description"],
  bodyLength: ["正文","Body"],
  sensitiveOk: ["脱敏检查未发现问题","Sensitive data check passed"],
  sensitiveFlag: ["请核对敏感信息","Check for sensitive data"],
  scriptsFlag: ["含脚本 · 需复核","Contains scripts · review required"],
  noScripts: ["无脚本","No scripts"],
  scripts: ["脚本正文","Script contents"],
  references: ["参考资料","References"],
  missingScripts: ["脚本正文尚未完整载入，请重试","Some script contents are unavailable. Retry to load them"],
  lintPass: ["质检通过","Checks passed"],
  lintFailed: ["质检未通过","Checks failed"],
  lintBlocked: ["请先在个人 Skill 中修正质检错误，再重新提报","Fix the reported errors in your personal skill before submitting"],
  markdown: ["Skill 正文","Skill body"],
  governance: ["发布管理","Publication settings"],
  setCore: ["设为公司常驻入口","Make visible to AI by default"],
  restore: ["恢复上一版 (.prev)","Restore previous version (.prev)"],
  restoreConfirm: ["恢复后，上一版将成为当前发布版","Restoring will publish the previous version"],
  cancel: ["取消","Cancel"],
  tierCatalog: ["收录在公司总目录（默认）","Company catalog (default)"],
  target: ["提报目标","Submit to"],
  targetName: ["目标英文名","Target name"],
  invalidName: ["请使用小写英文或数字，用连字符分隔","Use lowercase letters or digits separated by hyphens"],
  corporateName: ["公司 Skill 的英文名须以 ns- 开头","Company skill names must start with ns-"],
  personalName: ["项目 Skill 的英文名请去掉 ns- 前缀","Remove the ns- prefix for project skills"],
  note: ["变更说明","Change notes"],
  offline: ["当前没有共享提报目录的写权限，请导出离线包交给管理员","You cannot write to a shared submission folder. Export the package and send it to an administrator"],
  offlineExport: ["导出 .novosense-skill.tgz","Export .novosense-skill.tgz"],
  file: ["本地 .tgz 文件","Local .tgz file"],
  targetImport: ["导入位置","Import destination"],
  importCorporate: ["提报至公司审核台","Submit for company review"],
  importProject: ["提报至项目审核台","Submit for project review"],
  badFile: ["请选择不超过 2 MiB 的 .tgz 文件","Choose a .tgz file up to 2 MiB"],
  reviewer: ["审核人","Reviewer"],
  submitter: ["提报人","Submitted by"],
  upgrade: ["覆盖升级","Update"],
  newEntry: ["新入库","New skill"],
  submittedVersion: ["本次提报版","Submitted version"],
  liveVersion: ["当前线上版","Published version"],
  checked: ["我已人工核对全部脚本内容","I have manually reviewed all script contents"],
  approve: ["批准发布","Approve and publish"],
  reason: ["退回意见","Reason for return"],
  reject: ["退回修改","Return for changes"],
  tier: ["公司收录方式","Company visibility"],
  loading: ["加载中","Loading"],
  working: ["正在处理","Working"],
  loadError: ["读取失败，请重试","Could not load the data. Please retry"],
  saveError: ["操作未完成，请重试","Could not complete the action. Please retry"],
  insertError: ["输入框暂不可用，请在当前会话重试","Composer unavailable. Try again in the current conversation"],
  exported: ["已导出 Skill 包","Skill package exported"],
  imported: ["已导入 Skill 包","Skill package imported"],
  submitted: ["已送交审核","Submitted for review"],
  published: ["已批准发布","Skill published"],
  returned: ["已退回修改","Submission returned"],
  restored: ["已恢复上一版","Previous version restored"],
  tierChanged: ["已更新公司收录方式","Company visibility updated"],
  enabled: ["已启用","Skill enabled"],
  disabled: ["已停用","Skill disabled"],
  denied: ["当前没有操作权限，请刷新后重试","Permission denied. Refresh and try again"],
  notFound: ["此项已变更或移除，请刷新列表","This item changed or was removed. Refresh the list"],
  conflict: ["内容已变更，请刷新后重试","The content has changed. Refresh and try again"],
  invalid: ["内容未通过校验，请核对后重试","Validation failed. Check the content and retry"],
  reviewMissing: ["线上版暂时无法读取，请重试","The published version is unavailable. Please retry"],
  lintError: ["需要修正","Needs a fix"],
  lintWarn: ["建议核对","Needs review"],
} as const
export type Key = keyof typeof messages
export type Translate = (key: Key) => string
export type Language = 'zh' | 'en'
const lintKeys: Record<string, Key> = {
  name: 'nameIssue', namespace: 'namespaceIssue', description: 'descriptionIssue', body: 'bodyIssue',
  category: 'categoryIssue', tier: 'tierIssue', frontmatter: 'frontmatterIssue', binary: 'binaryIssue',
  executable: 'binaryIssue', 'script-extension': 'scriptExtensionIssue', 'long-reference': 'longReferenceIssue',
  'external-reference': 'externalReferenceIssue', 'personal-path': 'personalPathIssue', secret: 'secretIssue',
  'unsafe-tree': 'unsafeTreeIssue',
}
export function lintMessage(code: string): Key { return lintKeys[code] ?? 'otherIssue' }
export function dictionary(lang: Language): Translate {
  return key => messages[key][lang === 'zh' ? 0 : 1]
}
export function categoryName(lang: Language, id: SkillCategoryId) {
  return SKILL_CATEGORIES.find(item => item.id === id)?.[lang] ?? id
}
let locale: LocaleService | undefined
export function mountLocale(service: LocaleService) {
  locale = service
  const register = (lang: Language) => service.register(PLUGIN_ID, lang, Object.fromEntries(
    (Object.keys(messages) as Key[]).map(key => [key, dictionary(lang)(key)]),
  ))
  const offZh = register('zh')
  const offEn = register('en')
  return () => { offEn(); offZh(); if (locale === service) locale = undefined }
}
export function language(): Language {
  const lang = locale?.getSnapshot().active ?? globalThis.navigator?.language ?? 'zh'
  return lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}
const subscribe = (listener: () => void) => locale?.subscribe(listener) ?? (() => {})
export const t: Translate = key => dictionary(language())(key)
export function useLocale() {
  const lang = useSyncExternalStore(subscribe, language, language)
  return { lang, t: dictionary(lang) }
}
