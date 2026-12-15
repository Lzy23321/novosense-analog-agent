import React, { useCallback, useEffect, useState } from 'react'
import { Activity, Award, BookOpen, Cpu, Play } from 'lucide-react'
import { api } from './api'
import type { BankMeta, CaseBank, LaunchPrefill, MetricsSpec, ModelOption, ReleaseMeta, RunSummaryItem } from './types'
import { LaunchPage } from './pages/LaunchPage'
import { RunsPage } from './pages/RunsPage'
import { ShowcasePage } from './pages/ShowcasePage'
import { StudioPage } from './pages/StudioPage'

type PageTab = 'showcase' | 'runs' | 'launch' | 'studio'

export function App() {
  const [tab, setTab] = useState<PageTab>('runs')
  const [gitSha, setGitSha] = useState('')
  const [runs, setRuns] = useState<RunSummaryItem[]>([])
  const [releases, setReleases] = useState<ReleaseMeta[]>([])
  const [models, setModels] = useState<ModelOption[]>([])
  const [banks, setBanks] = useState<BankMeta[]>([])
  const [metricsSpec, setMetricsSpec] = useState<MetricsSpec | null>(null)
  const [caseBankCache, setCaseBankCache] = useState<Record<string, CaseBank>>({})
  const [launchPrefill, setLaunchPrefill] = useState<LaunchPrefill | null>(null)
  const [focusRunId, setFocusRunId] = useState<string | null>(null)
  const [toast, setToast] = useState<{ msg: string; isError: boolean } | null>(null)

  const notify = useCallback((msg: string, isError = false) => {
    setToast({ msg, isError })
    setTimeout(() => setToast(prev => (prev?.msg === msg ? null : prev)), 3600)
  }, [])

  const reloadMetricsSpec = useCallback(async () => {
    try {
      const nextSpec = await api.metricsSpec()
      setMetricsSpec(nextSpec)
    } catch (err) {
      console.warn('[App] reload metricsSpec failed:', err)
    }
  }, [])

    const reloadRuns = useCallback(async () => {
    const res = await api.runs()
    setRuns(res.runs)
  }, [])

  const reloadReleases = useCallback(async () => {
    const res = await api.releases()
    setReleases(res.releases)
  }, [])

  const loadBankCached = useCallback(async (bankId: string, force = false): Promise<CaseBank> => {
    if (!force && caseBankCache[bankId]) return caseBankCache[bankId]
    const data = await api.cases(bankId)
    setCaseBankCache(prev => ({ ...prev, [bankId]: data }))
    return data
  }, [caseBankCache])

  useEffect(() => {
    Promise.all([
      api.health(),
      api.runs(),
      api.releases(),
      api.models(),
      api.banks(),
      api.metricsSpec(),
      api.cases('default'),
    ])
      .then(([health, r, rel, m, b, spec, defaultCases]) => {
        setGitSha(health.gitSha)
        setRuns(r.runs)
        setReleases(rel.releases)
        setModels(m.models)
        setBanks(b.banks)
        setMetricsSpec(spec)
        setCaseBankCache({ default: defaultCases })
        if (rel.releases.length > 0) setTab('showcase')
      })
      .catch(err => notify(err.message, true))
  }, [notify])

  const activeRun = runs.find(r => r.status === 'running') ?? null

  useEffect(() => {
    if (!activeRun || tab === 'runs') return
    const id = setInterval(() => {
      reloadRuns().catch(err => console.warn('eval-studio poll warning:', err))
    }, 2500)
    return () => clearInterval(id)
  }, [activeRun?.runId, tab, reloadRuns])

  const jumpToLaunch = (prefill: LaunchPrefill) => {
    setLaunchPrefill(prefill)
    setTab('launch')
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-mark"><Cpu size={15} /></span>
            <span className="brand-title">Novosense Analog Benchmark</span>
            {gitSha && <span className="brand-sub">{gitSha}</span>}
          </div>

          <nav className="nav-tabs" aria-label="主导航">
            <button type="button" className={`nav-tab ${tab === 'showcase' ? 'active' : ''}`} onClick={() => setTab('showcase')}>
              <Award size={14} /> 发布榜单 {releases.length > 0 && <span className="badge badge-accent" style={{ padding: '0 6px' }}>{releases.length}</span>}
            </button>
            <button type="button" className={`nav-tab ${tab === 'runs' ? 'active' : ''}`} onClick={() => setTab('runs')}>
              <Activity size={14} /> 测评结果
              {activeRun && (
                <span className="badge badge-accent num" style={{ padding: '0 6px', fontSize: 11 }}>
                  运行中 {activeRun.live?.completed ?? activeRun.total ?? 0}/{activeRun.live?.total ?? activeRun.plannedTotal ?? '?'}
                </span>
              )}
            </button>
            <button type="button" className={`nav-tab ${tab === 'launch' ? 'active' : ''}`} onClick={() => setTab('launch')}>
              <Play size={14} /> 发起新测评
            </button>
            <button type="button" className={`nav-tab ${tab === 'studio' ? 'active' : ''}`} onClick={() => setTab('studio')}>
              <BookOpen size={14} /> 题库与指标
            </button>
          </nav>

          <div style={{ width: 92, display: 'flex', justifyContent: 'flex-end' }}>
            {tab !== 'launch' && (
              <button type="button" className="btn btn-dark btn-sm" onClick={() => setTab('launch')}>
                <Play size={13} /> 新测评
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="main-container">
        {tab === 'showcase' && (
          <ShowcasePage
            releases={releases}
            onReloadReleases={reloadReleases}
            onGoToRuns={(runId) => {
              if (runId) setFocusRunId(runId)
              setTab('runs')
            }}
            notify={notify}
          />
        )}
        {tab === 'runs' && (
          <RunsPage
            runs={runs}
            models={models}
            initialRunId={focusRunId}
            onReloadRuns={reloadRuns}
            onPublished={async () => {
              await reloadReleases()
              setTab('showcase')
            }}
            onCloneToLaunch={jumpToLaunch}
            notify={notify}
          />
        )}
        <div style={{ display: tab === 'launch' ? 'block' : 'none' }}>
          <LaunchPage
            banks={banks}
            models={models}
            metricsSpec={metricsSpec}
            caseBankCache={caseBankCache}
            onLoadBank={loadBankCached}
            prefill={launchPrefill}
            onClearPrefill={() => setLaunchPrefill(null)}
            onLaunched={async (runId) => {
              setFocusRunId(runId)
              setTab('runs')
              await reloadRuns()
            }}
            notify={notify}
          />
        </div>
        {tab === 'studio' && (
          <StudioPage
            banks={banks}
            metricsSpec={metricsSpec}
            runs={runs}
            caseBankCache={caseBankCache}
            onLoadBank={loadBankCached}
            onReloadRuns={reloadRuns}
            onReloadMetricsSpec={reloadMetricsSpec}
            onTryCase={jumpToLaunch}
            notify={notify}
          />
        )}
      </main>

      {toast && (
        <div className={`toast ${toast.isError ? 'error' : ''}`} role="status">
          {toast.msg}
        </div>
      )}
    </div>
  )
}
