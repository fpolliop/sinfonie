import React, { useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { Plus, RefreshCw, Trash2, FolderGit2, Settings as SettingsIcon, Layers, Server, UserCircle2, Users, Plug, Ticket, GitPullRequest, MessageSquarePlus, Info, ChevronRight, Gauge, Siren, CircleDot, Hash, Activity, Cloud, Database, Gem, FileJson, Smartphone, X, Bot, PenTool } from 'lucide-react'
import { GcpSection } from './GcpSection'
import { DatabasesSection } from './DatabasesSection'
import { DesignSystemSection } from './DesignSystemSection'
import { api } from '@/lib/api'
import { useApp, type SettingsTarget, type AppPage, type SpacePage } from '@/stores/app'
import { UpdateCard } from './UpdateCard'
import { useUpdates } from '@/stores/updates'
import { useGitHubConnection } from '@/lib/github'
import { Badge, Button, Field, IconButton, SectionHeader, Segmented, Toggle, hasOpenDialog, inputCls, useFocusTrap } from './ui'
import { colorName } from './colorNames'
import { CrossLink } from './CrossLink'
import { FeedbackPanel } from './FeedbackDialog'
import { shortPath } from '@/lib/format'
import { PERMISSION_MODES, SPACE_COLORS, SPACE_FILE, jiraConnectionFor, linearConnectionFor, type AppMode, type Space } from '@shared/types'
import { useGuided } from '@/lib/guided'
import { friendlyError } from '@/lib/errors'
import { openMaestro } from '@/stores/maestro'
import { GuidedRepoSetup, GuidedSpaceSection } from './GuidedSetup'
import { JiraSection } from './JiraSection'
import { LinearSection } from './LinearSection'
import { SlackConnectionCard } from './SlackConnectionCard'
import { McpSection } from './McpSection'
import { CrewSection } from './CrewSection'
import { ModelSelect } from './ModelSelect'
import { ProvidersSection } from './ProvidersSection'
import { EngineSelect, NativeModelSelect } from './EngineSelect'
import { AccountsPage, acpProbeCache } from './AccountsPage'
import { ResourcesPage } from './ResourcesPage'
import { PlanPage } from './PlanPage'
import { RemotePage } from './RemotePage'
import { ImportSpaceDialog, SharedSpaceSection } from './SharedSpace'
import { UsagePage } from './UsagePage'
import { OnCallSettings } from './OnCallSettings'
import { ACP_ENGINES, VENDORS } from '@shared/types'
import { tokens } from '@/lib/theme'

/**
 * One settings window for everything. The rail on the left separates what
 * applies to the whole application from what belongs to one space; every page
 * says which of the two it is, and space pages say what they override.
 */
/** The app-level pages, grouped as the rail shows them. The single Integrations page carries its own tabs. */
const APP_PAGES: { id: AppPage; label: string; icon: React.ReactNode; desc: string; group: string }[] = [
  { id: 'preferences', label: 'Preferences', icon: <SettingsIcon size={14} />, desc: 'How Sinfonie presents itself to you.', group: 'You' },
  { id: 'general', label: 'Agents & models', icon: <Bot size={14} />, desc: 'App-wide defaults every space starts from: engine, models, budget, editor suggestions, permission mode, folders, ports.', group: 'Agents' },
  { id: 'accounts', label: 'Accounts', icon: <UserCircle2 size={14} />, desc: 'Logins for the Anthropic, OpenAI and xAI agents. Gemini uses an API key from Model providers.', group: 'Agents' },
  { id: 'providers', label: 'Model providers', icon: <Server size={14} />, desc: 'API keys and local servers for the native engine. Shared by all spaces.', group: 'Agents' },
  { id: 'crew', label: 'Crew', icon: <Users size={14} />, desc: 'Which agents orchestrators delegate to, and on which model. Agents are built under Agents in the sidebar.', group: 'Agents' },
  { id: 'resources', label: 'Resources', icon: <Gauge size={14} />, desc: 'Memory per session, subagent and session limits, and what happens under pressure.', group: 'Agents' },
  { id: 'usage', label: 'Usage', icon: <Activity size={14} />, desc: 'Subscription windows per account, spend per day, and where it went.', group: 'Agents' },
  { id: 'integrations', label: 'Integrations', icon: <Plug size={14} />, desc: 'Jira, Linear, Slack, Google Cloud and MCP servers for every space. Spaces can connect their own on their pages.', group: 'Integrations' },
  { id: 'oncall', label: 'On call', icon: <Siren size={14} />, desc: 'Slack channels to watch, the triage agent, and how it drafts replies.', group: 'Integrations' },
  { id: 'phone', label: 'Devices', icon: <Smartphone size={14} />, desc: 'Pair your phone or tablet to continue conversations and get notified when an agent needs you.', group: 'Integrations' },
  { id: 'spaces', label: 'Spaces', icon: <Layers size={14} />, desc: 'Create and remove spaces. Each space has its own pages in the list on the left.', group: 'Spaces' },
  { id: 'repos', label: 'Repositories', icon: <FolderGit2 size={14} />, desc: 'Every repository the app knows, and which space each belongs to.', group: 'Spaces' },
  { id: 'plan', label: 'Plan', icon: <Gem size={14} />, desc: 'Your Sinfonie account and plan. Agent subscriptions stay with their vendors.', group: 'Account' },
  { id: 'feedback', label: 'Feedback & diagnostics', icon: <MessageSquarePlus size={14} />, desc: 'Send feedback, review captured errors, control crash reports.', group: 'Account' },
  { id: 'about', label: 'About & updates', icon: <Info size={14} />, desc: 'Version, links, and update checks.', group: 'Account' }
]
/** The tabs inside the Integrations page. The old page ids (jira, linear, …) still open the page on that tab. */
type IntegrationTab = 'jira' | 'linear' | 'slack' | 'gcp' | 'mcp'
const INTEGRATION_TABS: { id: IntegrationTab; label: string; icon: React.ReactNode; desc: string }[] = [
  { id: 'jira', label: 'Jira', icon: <Ticket size={14} />, desc: 'The fallback Jira connection for spaces without their own.' },
  { id: 'linear', label: 'Linear', icon: <CircleDot size={14} />, desc: 'The fallback Linear connection for spaces without their own.' },
  { id: 'slack', label: 'Slack', icon: <Hash size={14} />, desc: 'Your Slack sign-in, used by the on-call agent and available to sessions.' },
  { id: 'gcp', label: 'Google Cloud', icon: <Cloud size={14} />, desc: 'Your gcloud login and default project: read-only logs, Cloud Run and Error Reporting for sessions and the on-call agent.' },
  { id: 'mcp', label: 'MCP servers', icon: <Plug size={14} />, desc: 'MCP servers available in every space.' }
]
const INTEGRATION_IDS: string[] = INTEGRATION_TABS.map((t) => t.id)
/** Guided mode's rail: the person's own things. Everything about the team's apps is set up by the tech lead in expert mode. */
const GUIDED_PAGES: { id: AppPage; label: string; icon: React.ReactNode; desc: string; group: string }[] = [
  { id: 'preferences', label: 'Preferences', icon: <SettingsIcon size={14} />, desc: 'How Sinfonie presents itself to you.', group: 'You' },
  { id: 'accounts', label: 'Sign-in', icon: <UserCircle2 size={14} />, desc: 'The AI account Maestro runs on.', group: 'You' },
  { id: 'plan', label: 'Account & team', icon: <Gem size={14} />, desc: 'Your Sinfonie account, your emails and the teams you are in.', group: 'You' },
  { id: 'feedback', label: 'Feedback', icon: <MessageSquarePlus size={14} />, desc: 'Tell us what works and what does not.', group: 'You' },
  { id: 'about', label: 'About & updates', icon: <Info size={14} />, desc: 'Version, links, and update checks.', group: 'You' }
]
/** Which rail entry a page id belongs to: integration tabs fold into Integrations, the legacy logins page into Accounts. */
const railFor = (id: AppPage): AppPage => (INTEGRATION_IDS.includes(id) ? 'integrations' : id === 'logins' ? 'accounts' : id)
/** The "see the application page" link on a space page: integration tabs live inside Settings → Integrations. */
const overrideLabel = (id: AppPage): string => {
  const tab = INTEGRATION_TABS.find((t) => t.id === id)
  if (tab) return `See Settings → Integrations → ${tab.label}`
  return `See Settings → ${APP_PAGES.find((p) => p.id === railFor(id))?.label ?? id}`
}
const SPACE_PAGES: { id: SpacePage; label: string; icon: React.ReactNode; desc: string; overrides?: AppPage; group?: string }[] = [
  { id: 'general', label: 'General', icon: <SettingsIcon size={14} />, desc: 'Name, colour, and this space’s engine, model, permission mode, folder and account.', overrides: 'general' },
  { id: 'repos', label: 'Repositories', icon: <FolderGit2 size={14} />, desc: 'Repositories this space owns. New workspaces here offer these.', overrides: 'repos' },
  { id: 'crew', label: 'Crew', icon: <Users size={14} />, desc: 'Which agents the orchestrator delegates to in this space, and on which model.', overrides: 'crew' },
  { id: 'oncall', label: 'On call', icon: <Siren size={14} />, desc: 'Slack channels this space\u2019s on-call agent watches, and how it triages.', overrides: 'oncall' },
  { id: 'jira', label: 'Jira', icon: <Ticket size={14} />, desc: 'This space’s Jira site and login.', overrides: 'jira', group: 'Integrations' },
  { id: 'linear', label: 'Linear', icon: <CircleDot size={14} />, desc: 'This space’s Linear login.', overrides: 'linear', group: 'Integrations' },
  { id: 'slack', label: 'Slack', icon: <Hash size={14} />, desc: 'This space\u2019s Slack sign-in, when it lives in a different Slack workspace than the application default.', overrides: 'slack', group: 'Integrations' },
  { id: 'github', label: 'GitHub', icon: <GitPullRequest size={14} />, desc: 'Which GitHub owners the review cockpit lists for this space.', group: 'Integrations' },
  { id: 'gcp', label: 'Google Cloud', icon: <Cloud size={14} />, desc: 'This space’s Google Cloud project, when it differs from the application default.', overrides: 'gcp', group: 'Integrations' },
  { id: 'databases', label: 'Databases', icon: <Database size={14} />, desc: 'Postgres, MySQL, SQLite, MongoDB and BigQuery, direct, through SSH, or through Cloud SQL.', group: 'Integrations' },
  { id: 'mcp', label: 'MCP servers', icon: <Plug size={14} />, desc: 'Servers for this space, on top of the application-wide ones.', overrides: 'mcp', group: 'Integrations' },
  { id: 'design', label: 'Design system', icon: <PenTool size={14} />, desc: 'Sync this space\u2019s components with Claude Design, so designs use the real components.', group: 'Integrations' }
]

export function SettingsWindow({ target, onClose }: { target: SettingsTarget; onClose: () => void }): React.JSX.Element {
  const { spaces, openSettings } = useApp()
  const guided = useGuided()
  const boxRef = useRef<HTMLDivElement>(null)
  // Focus moves into the window on open, Tab stays inside it, and focus returns to where it was on close.
  useFocusTrap(boxRef)
  const space = target.scope === 'space' ? spaces.find((s) => s.id === target.spaceId) : undefined
  // Guided mode shows five pages; anything else the app tries to open lands on Preferences.
  useEffect(() => {
    if (!guided) return
    if (target.scope !== 'app' || !GUIDED_PAGES.some((p) => p.id === railFor(target.page))) openSettings({ scope: 'app', page: 'preferences' })
  }, [guided, target, openSettings])
  // Hide any workspace browser page while settings are up, so this overlay stays clickable.
  useEffect(() => {
    void api.invoke('browser:suspend', true)
    return () => void api.invoke('browser:suspend', false)
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || hasOpenDialog()) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  // A deleted space closes its pages.
  useEffect(() => {
    if (target.scope === 'space' && !space) openSettings({ scope: 'app', page: 'spaces' })
  }, [target, space, openSettings])

  const pages = guided ? GUIDED_PAGES : APP_PAGES
  const page = (target.scope === 'app' ? pages.find((p) => p.id === railFor(target.page)) ?? APP_PAGES.find((p) => p.id === railFor(target.page)) : SPACE_PAGES.find((p) => p.id === target.page)) ?? APP_PAGES[0]
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 no-drag" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={boxRef} role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} className="flex h-[84vh] w-[980px] max-w-[95vw] overflow-hidden rounded-xl border border-border bg-panel shadow-2xl outline-none">
        {/* rail */}
        <nav aria-label="Settings pages" className="flex w-[232px] shrink-0 flex-col overflow-auto border-r border-border bg-bg/60 p-2">
          {pages.map((p, i) => (
            <React.Fragment key={p.id}>
              {pages[i - 1]?.group !== p.group && <div className={clsx('px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted', i === 0 ? 'pt-2' : 'mt-3')}>{p.group}</div>}
              <NavItem active={target.scope === 'app' && railFor(target.page) === p.id} icon={p.icon} label={p.label} onClick={() => openSettings({ scope: 'app', page: p.id })} />
              {/* Each space's own pages sit right under the Spaces group. */}
              {!guided && p.group === 'Spaces' && pages[i + 1]?.group !== 'Spaces' && (
                <>
                  <div className="mt-2 flex items-center px-2 pb-1 text-[11px] text-muted">
                    Your spaces
                    <IconButton label="New space" className="ml-auto" onClick={() => openSettings({ scope: 'app', page: 'spaces' })}>
                      <Plus size={13} />
                    </IconButton>
                  </div>
                  {spaces.length === 0 && <div className="px-2 py-1 text-[11px] text-muted">No spaces yet.</div>}
                  {spaces.map((s) => {
                    const open = target.scope === 'space' && target.spaceId === s.id
                    return (
                      <div key={s.id}>
                        <NavItem active={open && target.page === 'general'} icon={<span className="h-2.5 w-2.5 rounded-full" style={{ background: s.color }} />} label={s.name} chevron={open} onClick={() => openSettings({ scope: 'space', spaceId: s.id, page: 'general' })} />
                        {open && (
                          <div className="mb-1 ml-3 border-l border-border pl-1">
                            {SPACE_PAGES.map((sp, j) => (
                              <React.Fragment key={sp.id}>
                                {sp.group && SPACE_PAGES[j - 1]?.group !== sp.group && <div className="mt-1.5 px-2 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted">{sp.group}</div>}
                                <NavItem small active={target.page === sp.id} icon={sp.icon} label={sp.label} onClick={() => openSettings({ scope: 'space', spaceId: s.id, page: sp.id })} />
                              </React.Fragment>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </>
              )}
            </React.Fragment>
          ))}
        </nav>
        {/* content */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-start gap-3 border-b border-border px-6 py-4">
            <div className="min-w-0 flex-1">
              {/* Guided has one level of settings, and "application" would read as the person's own app: no scope line. */}
              <div className={clsx('mb-1 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide', guided && 'hidden')}>
                {target.scope === 'app' ? (
                  <span className="rounded bg-accent/15 px-1.5 py-px text-accent">Application</span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded px-1.5 py-px" style={{ background: (space?.color ?? tokens.muted) + '26', color: space?.color }}>
                    <span className="h-2 w-2 rounded-full" style={{ background: space?.color }} /> Space · {space?.name}
                  </span>
                )}
                <span className="text-muted">/ {page.label}</span>
              </div>
              <h2 className="text-[15px] font-semibold">{page.label}</h2>
              <p className="text-[12px] text-muted">{page.desc}</p>
              {target.scope === 'space' && 'overrides' in page && page.overrides && (
                <p className="mt-1 text-[11px] text-muted">
                  Values set here override the application defaults for this space only.{' '}
                  <button className="text-accent hover:underline" onClick={() => openSettings({ scope: 'app', page: page.overrides as AppPage })}>
                    {overrideLabel(page.overrides)}
                  </button>
                </p>
              )}
            </div>
            <IconButton label="Close" onClick={onClose}>
              <X size={14} />
            </IconButton>
          </header>
          <div className="flex-1 overflow-auto px-6 py-4">{target.scope === 'app' ? <AppPageView key={target.page} page={target.page} /> : space ? <SpacePageView key={space.id} space={space} page={target.page} /> : null}</div>
        </div>
      </div>
    </div>
  )
}

/** The mode switch: one place for it, on Preferences, in both modes. */
function ModeField(): React.JSX.Element {
  const mode = useApp((s) => s.settings.mode ?? 'expert')
  const guided = mode === 'guided'
  const go = useGo()
  const pick = (m: AppMode): void => void go(() => api.invoke('settings:update', { mode: m }))
  return (
    <Field label="How you work" hint="Guided mode is for people who build with AI without writing code: tasks, a chat and a preview, no code or commands. Expert mode is the whole toolbox. Switch any time; nothing is lost either way.">
      <div className="flex flex-col gap-1.5">
        {(
          [
            { id: 'expert', title: 'I write code', text: guided ? 'The full developer toolbox: code, terminals and reviews.' : 'Repositories, branches, terminals, diffs, pull requests.' },
            { id: 'guided', title: 'I build with AI, I don’t write code', text: 'Describe what you want, watch the preview, send it for review.' }
          ] as { id: AppMode; title: string; text: string }[]
        ).map((o) => (
          <label key={o.id} className={clsx('flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2', mode === o.id ? 'border-accent bg-accent/5' : 'border-border hover:border-accent/50')}>
            <input type="radio" className="mt-1" checked={mode === o.id} onChange={() => pick(o.id)} />
            <span>
              <span className="block text-[13px] font-medium">{o.title}</span>
              <span className="block text-[11px] text-muted">{o.text}</span>
            </span>
          </label>
        ))}
      </div>
    </Field>
  )
}

function PreferencesPage(): React.JSX.Element {
  return (
    <div className="max-w-[560px]">
      <ModeField />
      <ThemeField />
      <NotificationsField />
        <ReplySuggestionsField />
    </div>
  )
}

/** Light, dark, or follow macOS. Until the person picks, guided mode is light and expert mode is dark. */
function ThemeField(): React.JSX.Element {
  const pref = useApp((s) => s.settings.theme)
  const guided = useApp((s) => s.settings.mode === 'guided')
  const go = useGo()
  const value = pref ?? (guided ? 'light' : 'dark')
  return (
    <Field label="Appearance" hint={pref ? 'System follows your Mac’s light or dark setting.' : `Light suits guided mode and dark suits expert mode; that is the default until you pick one. System follows your Mac.`}>
      <Segmented
        value={value}
        onChange={(v) => void go(() => api.invoke('settings:update', { theme: v }))}
        options={[
          { id: 'system', label: 'System' },
          { id: 'light', label: 'Light' },
          { id: 'dark', label: 'Dark' }
        ]}
      />
    </Field>
  )
}

/** Suggested replies: one small model call per finished turn, on the Claude login. On unless switched off. */
function ReplySuggestionsField(): React.JSX.Element {
  const enabled = useApp((s) => s.settings.replySuggestions !== false)
  const go = useGo()
  return (
    <Field label="Suggested replies" hint="After the agent finishes, Sinfonie asks a small, fast model for two or three short replies and shows them as one-tap buttons here and on your phone. Each one is a small extra call on your Claude login, counted in Usage.">
      <Toggle checked={enabled} onChange={(v) => void go(() => api.invoke('settings:update', { replySuggestions: v }))} label="Offer quick replies when the agent finishes" />
    </Field>
  )
}

/** Desktop notifications are opt-in: the macOS permission prompt appears here, deliberately, not mid-session. */
function NotificationsField(): React.JSX.Element {
  const enabled = useApp((s) => Boolean(s.settings.desktopNotifications))
  const go = useGo()
  const [state, setState] = React.useState<NotificationPermission | 'unsupported'>(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission))
  const toggle = async (on: boolean): Promise<void> => {
    if (!on) return go(() => api.invoke('settings:update', { desktopNotifications: false }))
    if (typeof Notification === 'undefined') return
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
    setState(perm)
    if (perm === 'granted') await go(() => api.invoke('settings:update', { desktopNotifications: true }))
  }
  return (
    <Field label="Notifications" hint={state === 'denied' ? 'macOS is blocking notifications for Sinfonie. Allow them under System Settings → Notifications → Sinfonie, then switch this on.' : state === 'unsupported' ? undefined : 'A notification when a turn finishes while Sinfonie is in the background. macOS asks for permission the first time you switch this on.'}>
      <Toggle checked={enabled && state === 'granted'} disabled={state === 'unsupported'} onChange={(v) => void toggle(v)} label="Tell me when a turn finishes in the background" />
      {state === 'unsupported' && <p className="mt-1 text-[12px] text-muted">This version of macOS does not let Sinfonie show notifications, so this switch is off. Your phone can still notify you: see Devices.</p>}
      {state === 'denied' && (
        <div className="mt-1.5 flex items-center gap-2">
          <Button size="sm" onClick={() => void api.invoke('shell:openExternal', 'x-apple.systempreferences:com.apple.Notifications-Settings.extension')}>
            Open System Settings
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setState(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission)}>
            I’ve allowed them, check again
          </Button>
        </div>
      )}
    </Field>
  )
}

/** The long explanation behind a short hint, one click away. Sits outside any <label> so opening it never flips a switch. */
function LearnMore({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <details className="ml-10 mt-0.5 text-[11px] text-muted">
      <summary className="w-fit cursor-pointer select-none text-accent hover:underline">Learn more</summary>
      <p className="mt-1">{children}</p>
    </details>
  )
}

function NavItem({ active, icon, label, onClick, small, chevron }: { active: boolean; icon: React.ReactNode; label: string; onClick: () => void; small?: boolean; chevron?: boolean }): React.JSX.Element {
  return (
    <button onClick={onClick} className={clsx('flex w-full items-center gap-2 rounded-md px-2 text-left', small ? 'py-1 text-[12px]' : 'py-1.5 text-[13px]', active ? 'bg-panel-2 text-text' : 'text-muted hover:bg-panel-2/60 hover:text-text')}>
      <span className="flex w-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="truncate">{label}</span>
      {chevron !== undefined && <ChevronRight size={11} className={clsx('ml-auto transition-transform', chevron && 'rotate-90')} />}
    </button>
  )
}

const confirmDeleteSpace = (name: string): boolean => window.confirm(`Delete space "${name}"? Its workspaces and repositories move to "No space"; its crew overrides, on-call channels and integrations are lost.`)

function useGo(): (fn: () => Promise<unknown>) => Promise<void> {
  const setError = useApp((s) => s.setError)
  return async (fn) => {
    try {
      await fn()
    } catch (err) {
      setError(friendlyError(err))
    }
  }
}

// ---------------- application pages ----------------

function AppPageView({ page }: { page: AppPage }): React.JSX.Element {
  const { settings, openSettings } = useApp()
  const go = useGo()
  const update = (patch: Partial<typeof settings>): Promise<unknown> => api.invoke('settings:update', patch)
  switch (page) {
    case 'preferences':
      return <PreferencesPage />
    case 'general':
      return (
        <div className="max-w-[640px]">
          <Field label="Engine" hint="Which runtime drives chats. Spaces can override it.">
            <EngineSelect value={settings.engine ?? 'claude-code'} onChange={(engine) => go(() => update({ engine: engine as typeof settings.engine }))} />
          </Field>
          {(settings.engine ?? 'claude-code') === 'claude-code' && (
            <Field label="Claude Code model" hint="Orchestrator model for the Claude Code engine.">
              <ModelSelect value={settings.model} onChange={(model) => go(() => update({ model }))} />
            </Field>
          )}
          {settings.engine === 'native' && (
            <Field label="Native model" hint="Orchestrator model for the native engine, from Model providers.">
              <NativeModelSelect value={settings.nativeModel ?? ''} onChange={(nativeModel) => go(() => update({ nativeModel }))} />
            </Field>
          )}
          {ACP_ENGINES.some((e) => e.id === settings.engine) && (
            <p className="mb-3 text-[11px] text-muted">The default model for this engine is chosen under Accounts.</p>
          )}
          {(settings.engine ?? 'claude-code') === 'claude-code' && (
            <>
          <div className="mb-3">
            <Toggle checked={Boolean(settings.budgetMode)} onChange={(v) => go(() => update({ budgetMode: v }))} label="Budget mode by default" hint="Fewer, cheaper agents for limited subscriptions. Spaces can override it." />
            <LearnMore>Sonnet as orchestrator, low reasoning effort, at most two subagents, reviews on Sonnet, and 60 tool calls per message before the agent stops and reports.</LearnMore>
          </div>
          <div className="mb-3">
            <Toggle checked={Boolean(settings.leanMode)} onChange={(v) => go(() => update({ leanMode: v }))} label="Lean mode by default" hint="The fewest tokens that still get the job done. Overrides Budget mode." />
            <LearnMore>One Sonnet agent with no crew or subagents, no browser, notes or web tools, shell output cut to the last lines, 25 tool calls per message before it stops and reports, reviews capped at 30 turns and one fix round. Spaces can override it.</LearnMore>
          </div>
            </>
          )}
          {/* Not a Field: a <label> around the switch and the select would make any click on it flip the switch. */}
          <div className="mb-3">
            <div className="mb-1 text-[12px] font-medium text-muted">Inline suggestions in the editor</div>
            <div className="flex items-center gap-3">
              <Toggle checked={Boolean(settings.completions?.enabled)} onChange={(v) => go(() => update({ completions: { ...(settings.completions ?? {}), enabled: v } }))} label={settings.completions?.enabled ? 'On' : 'Off'} disabled={!settings.providers?.length && !settings.completions?.enabled} />
              <div className="min-w-0 flex-1">
                <NativeModelSelect value={settings.completions?.model ?? ''} onChange={(model) => go(() => update({ completions: { enabled: settings.completions?.enabled ?? false, model } }))} />
              </div>
            </div>
            <div className="mt-1 text-[11px] text-muted">
              Ghost text while you type in a file (Changes › All files), written by a small fast model (a local model works). Tab accepts, Esc dismisses.
              {!settings.providers?.length && (
                <>
                  {' '}
                  <button type="button" className="text-accent hover:underline" onClick={() => openSettings({ scope: 'app', page: 'providers' })}>
                    Add a model provider
                  </button>{' '}
                  to turn it on.
                </>
              )}
            </div>
          </div>
          <Field label="Permission mode" hint="Each chat can still switch its own mode from the composer or with Shift+Tab.">
            <select className={inputCls} value={settings.permissionMode} onChange={(e) => go(() => update({ permissionMode: e.target.value as typeof settings.permissionMode }))}>
              {PERMISSION_MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} — {m.hint}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Workspaces folder" hint="Each workspace becomes <folder>/<name>/<repo> so all worktrees of a feature sit together.">
            <input className={inputCls} defaultValue={settings.workspacesRoot} onBlur={(e) => e.target.value !== settings.workspacesRoot && go(() => update({ workspacesRoot: e.target.value }))} />
          </Field>
          <div className="mb-3">
            <Toggle checked={Boolean(settings.browserEvaluate)} onChange={(v) => go(() => update({ browserEvaluate: v }))} label="Let agents run JavaScript in the workspace browser (browser_evaluate)" hint="Off by default: arbitrary scripts in a logged-in console are the sharpest tool in the box. Sensitive sites still ask first." />
          </div>
          <Field label="Base port" hint="Each workspace gets a block of 10 ports starting here, exposed as SINFONIE_PORT.">
            <input type="number" className={clsx(inputCls, 'max-w-[200px]')} defaultValue={settings.basePort} onBlur={(e) => go(() => update({ basePort: Number(e.target.value) || 55000 }))} />
          </Field>
          <p className="text-[11px] text-muted">Engine, model and permission mode apply to sessions started after the change. Use New session in a chat to restart one.</p>
        </div>
      )
    case 'spaces':
      return <SpacesPage />
    case 'repos':
      return <ReposPage />
    case 'providers':
      return <ProvidersSection />
    case 'accounts':
    case 'logins':
      return <AccountsPage />
    case 'resources':
      return <ResourcesPage />
    case 'usage':
      return <UsagePage />
    case 'plan':
      return <PlanPage />
    case 'phone':
      return <RemotePage />
    case 'oncall':
      return <OnCallSettings />
    case 'crew':
      return (
        <CrewSection
          intro="Orchestrator = the chat model; these handle delegated subtasks on any vendor's model. Every space gets the ticked agents unless it switches some off on its own Crew page. Agents themselves are created and edited under Agents in the sidebar."
          orchestrator={{
            value: (settings.engine ?? 'claude-code') === 'native' ? settings.nativeModel ?? '' : (settings.engine ?? 'claude-code') === 'claude-code' ? settings.model : ((settings[`${settings.engine}Model` as 'codexModel'] as string | undefined) ?? ''),
            label: 'app default',
            onChange: (model) => go(() => update((settings.engine ?? 'claude-code') === 'native' ? { nativeModel: model } : (settings.engine ?? 'claude-code') === 'claude-code' ? { model } : { [`${settings.engine}Model`]: model }))
          }}
        />
      )
    case 'integrations':
    case 'jira':
    case 'linear':
    case 'slack':
    case 'gcp':
    case 'mcp': {
      const tab: IntegrationTab = INTEGRATION_IDS.includes(page) ? (page as IntegrationTab) : 'jira'
      return (
        <div>
          <Segmented
            className="mb-2"
            value={tab}
            onChange={(id) => openSettings({ scope: 'app', page: id })}
            options={INTEGRATION_TABS.map((t) => ({ id: t.id, label: <span className="flex items-center gap-1.5">{t.icon}{t.label}</span> }))}
          />
          <p className="mb-4 text-[11px] text-muted">{INTEGRATION_TABS.find((t) => t.id === tab)?.desc}</p>
          <IntegrationBody tab={tab} />
        </div>
      )
    }
    default:
      return <AppPageTail page={page} />
  }
}

/** One integration's section, the same components the old separate pages showed. */
function IntegrationBody({ tab }: { tab: IntegrationTab }): React.JSX.Element {
  const { settings, openSettings } = useApp()
  const go = useGo()
  const update = (patch: Partial<typeof settings>): Promise<unknown> => api.invoke('settings:update', patch)
  switch (tab) {
    case 'mcp':
      return <McpSection intro="Available in all workspaces. Add space-specific servers on a space’s MCP page." servers={settings.mcpServers ?? []} onChange={(mcpServers) => go(() => update({ mcpServers }))} strict={{ value: Boolean(settings.strictMcp), onToggle: (v) => go(() => update({ strictMcp: v })) }} />
    case 'jira':
      return <JiraSection connId="" intro="Used by spaces that have not connected their own Jira. Connect a space’s own site on its Jira page." />
    case 'linear':
      return <LinearSection connId="" intro="Used by spaces that have not connected their own Linear. Connect a space’s own on its Linear page." />
    case 'gcp':
      return <GcpSection connId="" />
    case 'slack':
      return (
        <div className="max-w-[760px]">
          <SlackConnectionCard />
          <p className="text-[11px] text-muted">
            The on-call agent uses this sign-in to watch channels and send the replies you approve. A space in another Slack workspace connects its own on its Slack page.{' '}
            <CrossLink onClick={() => openSettings({ scope: 'app', page: 'oncall' })}>Set up channels in On call</CrossLink>
          </p>
        </div>
      )
    default:
      return <div />
  }
}

function AppPageTail({ page }: { page: AppPage }): React.JSX.Element {
  switch (page) {
    case 'feedback':
      return (
        <div className="max-w-[680px]">
          <FeedbackPanel initialTab="feedback" />
        </div>
      )
    case 'about':
      return <AboutPage />
    default:
      return <div />
  }
}

function SpacesPage(): React.JSX.Element {
  const { spaces, workspaces, repos, openSettings } = useApp()
  const cloudOrgs = useApp((s) => s.settings.cloud?.account?.orgs)
  const orgsOf = useMemo(() => {
    const known = new Map((cloudOrgs ?? []).map((o) => [o.id, o.name]))
    for (const s of spaces) if (s.orgId && !known.has(s.orgId)) known.set(s.orgId, 'Organisation')
    return [...known].map(([id, name]) => ({ id, name }))
  }, [cloudOrgs, spaces])
  const go = useGo()
  const [name, setName] = useState('')
  const [importing, setImporting] = useState(false)
  const add = (): void => {
    if (!name.trim()) return
    void go(async () => {
      const s = await api.invoke('spaces:create', name)
      setName('')
      openSettings({ scope: 'space', spaceId: s.id, page: 'general' })
    })
  }
  return (
    <div className="max-w-[640px]">
      <div className="mb-3 flex gap-2">
        <input className={inputCls} placeholder="New space, e.g. Work" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
        <Button variant="primary" disabled={!name.trim()} onClick={add}>
          <Plus size={13} /> Add space
        </Button>
        <Button onClick={() => setImporting(true)} title={`Import a ${SPACE_FILE} a teammate committed`}>
          <FileJson size={13} /> Join shared…
        </Button>
      </div>
      {importing && <ImportSpaceDialog onClose={() => setImporting(false)} />}
      <div className="flex flex-col gap-1.5">
        {[...orgsOf, { id: '', name: 'Personal' }].map((owner) => {
          const list = spaces.filter((s) => (s.orgId ?? '') === owner.id)
          if (!list.length && owner.id) return null
          return (
            <React.Fragment key={owner.id || 'personal'}>
              {(orgsOf.length > 0 || spaces.some((s) => s.orgId)) && (
                <div className="mt-2">
                  <SectionHeader>{owner.name}</SectionHeader>
                </div>
              )}
              {list.map((s) => {
          const nWs = workspaces.filter((w) => w.spaceId === s.id && w.status !== 'archived').length
          const nRepos = repos.filter((r) => r.spaceId === s.id).length
          return (
            <div key={s.id} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
              <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: s.color }} />
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{s.name}</span>
              {s.orgSpace && <Badge tone="accent">shared</Badge>}
              <span className="shrink-0 text-[11px] text-muted">
                {nWs} workspace{nWs === 1 ? '' : 's'} · {nRepos} repo{nRepos === 1 ? '' : 's'}
              </span>
              <Button size="sm" onClick={() => openSettings({ scope: 'space', spaceId: s.id, page: 'general' })}>
                Open
              </Button>
              <IconButton label={`Delete space ${s.name} (workspaces and repositories are kept)`} className="hover:text-danger" onClick={() => confirmDeleteSpace(s.name) && go(() => api.invoke('spaces:delete', s.id))}>
                <Trash2 size={13} />
              </IconButton>
            </div>
          )
              })}
            </React.Fragment>
          )
        })}
        {spaces.length === 0 && <div className="rounded-md border border-dashed border-border p-3 text-center text-[12px] text-muted">No spaces yet. Spaces group workspaces and repositories, e.g. Personal, Work, Client.</div>}
      </div>
    </div>
  )
}

function ReposPage(): React.JSX.Element {
  const { repos, workspaces, spaces } = useApp()
  const go = useGo()
  return (
    <div className="max-w-[700px]">
      <div className="mb-2 flex items-center">
        <span className="text-[12px] text-muted">{repos.length} repositor{repos.length === 1 ? 'y' : 'ies'}</span>
        <Button size="sm" variant="primary" className="ml-auto" onClick={() => go(() => api.invoke('repos:pickAndAdd'))}>
          <Plus size={13} /> Add repository
        </Button>
      </div>
      {repos.length === 0 && <div className="rounded-md border border-dashed border-border p-4 text-center text-muted">Add the root folder of each git repository you want to combine in workspaces.</div>}
      <div className="flex flex-col gap-1.5">
        {repos.map((r) => {
          const inUse = workspaces.filter((w) => w.status !== 'archived' && w.repos.some((x) => x.repoId === r.id)).length
          return (
            <div key={r.id} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
              <FolderGit2 size={14} className="shrink-0 text-muted" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium">
                  {r.name}
                  <Badge>{r.defaultBranch}</Badge>
                  {r.config?.scripts ? <Badge tone="ok">sinfonie.json</Badge> : <Badge tone="warn">no sinfonie.json</Badge>}
                </div>
                <div className="truncate text-[11px] text-muted">{shortPath(r.path)}</div>
              </div>
              <div className="w-[150px] shrink-0">
                <select className={inputCls} aria-label={`Space for ${r.name}`} value={r.spaceId ?? ''} onChange={(e) => go(() => api.invoke('repos:setSpace', r.id, e.target.value || null))}>
                  <option value="">No space</option>
                  {spaces.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <IconButton label={`Reload sinfonie.json for ${r.name}`} onClick={() => go(() => api.invoke('repos:reloadConfig', r.id))}>
                <RefreshCw size={13} />
              </IconButton>
              <IconButton label={inUse ? `${r.name} is used by ${inUse} workspace${inUse === 1 ? '' : 's'}; archive them to remove it` : `Remove ${r.name}`} disabled={inUse > 0} className="hover:text-danger disabled:opacity-30 disabled:hover:bg-transparent" onClick={() => window.confirm(`Remove repository "${r.name}" (${r.path}) from Sinfonie? The folder stays on disk.`) && go(() => api.invoke('repos:remove', r.id))}>
                <Trash2 size={13} />
              </IconButton>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function AboutPage(): React.JSX.Element {
  const [version, setVersion] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  useEffect(() => {
    api.invoke('app:version').then(setVersion).catch(() => undefined)
  }, [])
  // The same update the rail's card offers: Download, progress, or Restart to update, right here.
  const update = useUpdates((s) => s.info)
  useEffect(() => useUpdates.getState().subscribe(), [])
  const check = async (): Promise<void> => {
    setStatus('Checking…')
    try {
      const u = await api.invoke('updates:check')
      if (u) useUpdates.setState((s) => ({ info: s.info && s.info.version === u.version && s.info.state !== 'available' ? s.info : u }))
      setStatus(u ? null : `You're on the latest version.`)
    } catch (err) {
      setStatus(friendlyError(err, 'Could not check for updates. Try again later.'))
    }
  }
  const setOnboarding = useApp((s) => s.setOnboarding)
  const closeSettings = useApp((s) => s.closeSettings)
  const settings = useApp((s) => s.settings)
  const setError = useApp((s) => s.setError)
  const guided = useGuided()
  return (
    <div className="max-w-[640px]">
      <div className="mb-4 flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-[12px]">
        <span className="text-muted">New here?</span>
        {!guided && (
          <Button size="sm" variant="ghost" onClick={() => { closeSettings(); void openMaestro() }}>
            Open Maestro
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => { closeSettings(); setOnboarding('setup') }}>
          Run setup wizard
        </Button>
        <Button size="sm" variant="ghost" onClick={() => { closeSettings(); setOnboarding('tour') }}>
          Take the tour
        </Button>
      </div>
      <div className="flex items-center gap-3 rounded-lg border border-border px-3 py-3 text-[13px]">
        <span className="font-semibold">Sinfonie {version}</span>
        <button className="text-accent hover:underline" onClick={() => void api.invoke('shell:openExternal', 'https://sinfonie.dev')}>
          sinfonie.dev
        </button>
        <button className="text-accent hover:underline" onClick={() => void api.invoke('shell:openExternal', 'https://github.com/fpolliop/sinfonie-releases/releases')}>
          Release notes
        </button>
        <span className="ml-auto flex items-center gap-2">
          {status && <span className="text-[12px] text-muted">{status}</span>}
          <Button size="sm" onClick={check}>
            Check for updates
          </Button>
        </span>
      </div>
      {update && (
        <div className="mt-3">
          <UpdateCard info={update} />
        </div>
      )}
      <div className="mt-3">
        <Toggle checked={settings.autoDownloadUpdates !== false} onChange={(v) => void api.invoke('settings:update', { autoDownloadUpdates: v }).catch((err) => setError(friendlyError(err)))} label="Download updates automatically" hint="New releases download in the background as soon as they are found. You choose when to restart: now, when idle, or on the next quit." />
      </div>
      <p className="mt-3 text-[11px] text-muted">Updates are checked at launch and every six hours.{guided ? '' : ' Unsigned builds update by downloading the new version.'}</p>
    </div>
  )
}

// ---------------- space pages ----------------

function SpacePageView({ space, page }: { space: Space; page: SpacePage }): React.JSX.Element {
  const { settings, openSettings } = useApp()
  const go = useGo()
  const upd = (patch: Parameters<typeof api.invoke<'spaces:update'>>[2]): Promise<unknown> => api.invoke('spaces:update', space.id, patch)
  const engine = space.engine ?? settings.engine ?? 'claude-code'
  switch (page) {
    case 'general':
      return (
        <div className="max-w-[640px]">
          <div className="grid grid-cols-[1fr_auto] gap-3">
            <Field label="Name">
              <input className={inputCls} defaultValue={space.name} onBlur={(e) => e.target.value.trim() && e.target.value !== space.name && go(() => upd({ name: e.target.value.trim() }))} />
            </Field>
            <div className="mb-3">
              <div className="mb-1 text-[12px] font-medium text-muted">Colour</div>
              <div role="radiogroup" aria-label="Space colour" className="flex h-[34px] items-center gap-1.5">
                {SPACE_COLORS.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={c === space.color} aria-label={colorName(c)} title={colorName(c)} className="h-5 w-5 rounded-full border-2" style={{ background: c, borderColor: c === space.color ? 'var(--color-text)' : 'transparent' }} onClick={() => go(() => upd({ color: c }))} />
                ))}
              </div>
            </div>
          </div>
          <Group title="Overrides for this space" hint="Leave a field on “App default” to inherit the application setting.">
            <Field label="Engine" hint="Each vendor’s agent uses its own agent account from Accounts; Sinfonie native runs any provider from Model providers.">
              <EngineSelect value={space.engine ?? ''} allowDefault onChange={(e) => go(() => upd({ engine: (e || undefined) as never }))} />
            </Field>
            {engine === 'claude-code' && (
              <Field label="New workspaces open in" hint="Chat drives Claude through the SDK with Sinfonie's cards and crew; CLI runs Claude Code's own terminal UI on the same session. Each workspace can switch at any time.">
                <select className={inputCls} value={space.agentMode ?? 'chat'} onChange={(e) => go(() => upd({ agentMode: e.target.value as 'chat' | 'cli' }))}>
                  <option value="chat">Chat</option>
                  <option value="cli">Claude Code CLI</option>
                </select>
              </Field>
            )}
            <div className="grid grid-cols-2 gap-3">
              <Field label="Model" hint={engine === 'native' ? 'Orchestrator model as provider/model.' : ACP_ENGINES.some((e) => e.id === engine) ? 'From the agent’s own model list (see Accounts).' : 'Orchestrator model for chats in this space.'}>
                {engine === 'native' ? (
                  <NativeModelSelect value={space.model ?? ''} allowDefault defaultLabel={`App default (${settings.nativeModel || 'not set'})`} onChange={(model) => go(() => upd({ model }))} />
                ) : ACP_ENGINES.some((e) => e.id === engine) ? (
                  <select className={inputCls} value={space.model ?? ''} onChange={(e) => go(() => upd({ model: e.target.value }))}>
                    <option value="">Engine default</option>
                    {space.model && !(acpProbeCache[engine]?.models ?? []).includes(space.model) && <option value={space.model}>{space.model}</option>}
                    {(acpProbeCache[engine]?.models ?? []).map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                ) : (
                  <ModelSelect value={space.model ?? ''} allowDefault defaultLabel={`App default (${settings.model})`} onChange={(model) => go(() => upd({ model }))} />
                )}
              </Field>
              <Field label="Budget mode" hint={`App default: ${settings.budgetMode ? 'on' : 'off'}. Sonnet orchestrator, low effort, two subagents, 60 tool calls per message.`}>
                <select className={inputCls} value={space.budgetMode === undefined ? '' : space.budgetMode ? 'on' : 'off'} onChange={(e) => go(() => upd({ budgetMode: e.target.value === '' ? undefined : e.target.value === 'on' }))}>
                  <option value="">App default</option>
                  <option value="on">On</option>
                  <option value="off">Off</option>
                </select>
              </Field>
              <Field label="Lean mode" hint={`App default: ${settings.leanMode ? 'on' : 'off'}. One Sonnet agent, no crew, trimmed tools and context, 25 tool calls per message, lean reviews. Overrides Budget mode.`}>
                <select className={inputCls} value={space.leanMode === undefined ? '' : space.leanMode ? 'on' : 'off'} onChange={(e) => go(() => upd({ leanMode: e.target.value === '' ? undefined : e.target.value === 'on' }))}>
                  <option value="">App default</option>
                  <option value="on">On</option>
                  <option value="off">Off</option>
                </select>
              </Field>
              <Field label="Permission mode" hint={`App default: ${PERMISSION_MODES.find((m) => m.id === settings.permissionMode)?.label ?? settings.permissionMode}`}>
                <select className={inputCls} value={space.permissionMode ?? ''} onChange={(e) => go(() => upd({ permissionMode: (e.target.value || undefined) as never }))}>
                  <option value="">App default</option>
                  {PERMISSION_MODES.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} — {m.hint}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Workspaces folder" hint={`App default: ${settings.workspacesRoot}`}>
              <input className={inputCls} placeholder={settings.workspacesRoot} defaultValue={space.workspacesRoot ?? ''} onBlur={(e) => (e.target.value.trim() || '') !== (space.workspacesRoot ?? '') && go(() => upd({ workspacesRoot: e.target.value.trim() }))} />
            </Field>
            <Field label="Browser: sites that always ask" hint="One per line, host with optional path (e.g. admin.example.com or example.com/admin). Agent actions there prompt whatever the permission mode. AWS, Cloudflare, GCP, Azure, Vercel, Stripe and other consoles are always included.">
              <textarea className={clsx(inputCls, 'min-h-[64px] font-mono text-[12px]')} defaultValue={(space.browserSensitiveOrigins ?? []).join('\n')} onBlur={(e) => go(() => upd({ browserSensitiveOrigins: e.target.value.split('\n').map((l) => l.trim()).filter(Boolean) }))} />
            </Field>
            <Field label="Account" hint="Which login the engine uses for workspaces in this space. Manage them under Settings → Accounts.">
              <select className={inputCls} value={space.claudeAccountId ?? ''} onChange={(e) => go(() => upd({ claudeAccountId: e.target.value || undefined }))}>
                <option value="">Vendor default</option>
                {settings.claudeAccounts
                  .filter((a) => (a.vendor ?? 'anthropic') === (VENDORS.find((v) => v.engine === engine)?.id ?? 'anthropic'))
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </select>
            </Field>
          </Group>
          <div className="mt-6 flex items-center gap-3 rounded-lg border border-danger/30 px-3 py-2 text-[12px]">
            <span className="flex-1 text-muted">Deleting a space keeps its workspaces and repositories; they move to “No space”.</span>
            <Button size="sm" variant="danger" onClick={() => confirmDeleteSpace(space.name) && go(() => api.invoke('spaces:delete', space.id))}>
              <Trash2 size={12} /> Delete space
            </Button>
          </div>
          <GuidedSpaceSection space={space} />
        </div>
      )
    case 'repos':
      return <SpaceRepos space={space} />
    case 'crew':
      return (
        <CrewSection
          intro="Which library agents the orchestrator can delegate to here, and the model each runs on in this space. Cheaper models for exploration and tests, frontier models for planning and review. Applies to sessions started after the change."
          spaceId={space.id}
          orchestrator={{ value: space.model ?? '', label: 'app default', onChange: (model) => go(() => upd({ model })) }}
          useCrew={{ value: space.useCrew !== false, onToggle: (v) => go(() => upd({ useCrew: v })) }}
        />
      )
    case 'mcp':
      return (
        <McpSection
          intro="Available in every workspace of this space, on top of the application-wide servers. New sessions pick up changes."
          servers={space.mcpServers ?? []}
          onChange={(mcpServers) => go(() => upd({ mcpServers }))}
          strict={{ value: space.strictMcp ?? Boolean(settings.strictMcp), inherited: space.strictMcp === undefined, onToggle: (v) => go(() => upd({ strictMcp: v })) }}
          jira={{ connected: Boolean(jiraConnectionFor(space)) || settings.jira.connected, exposed: space.exposeJiraMcp !== false, onToggle: (v) => go(() => upd({ exposeJiraMcp: v })) }}
          linear={{ connected: Boolean(linearConnectionFor(space)) || Boolean(settings.linear?.connected), exposed: space.exposeLinearMcp !== false, onToggle: (v) => go(() => upd({ exposeLinearMcp: v })) }}
        />
      )
    case 'jira':
      return <JiraSection connId={space.id} intro="Connect the Jira site this space’s tickets live in. Leave it disconnected to use the application’s default connection." />
    case 'linear':
      return <LinearSection connId={space.id} intro="Connect the Linear workspace this space’s issues live in. Leave it disconnected to use the application’s default connection." />
    case 'databases':
      return <DatabasesSection spaceId={space.id} />
    case 'design':
      return <DesignSystemSection space={space} />
    case 'gcp':
      return <GcpSection connId={space.id} intro="The project this space’s services run in. Sessions here and the space’s on-call agent get read-only Cloud Logging, Cloud Run, Error Reporting and gcloud list / describe tools." />
    case 'oncall':
      return <OnCallSettings spaceId={space.id} />
    case 'slack':
      return (
        <div className="max-w-[760px]">
          <SlackConnectionCard connId={space.id} intro="Sign in to the Slack workspace this space’s channels live in. Leave it disconnected to use the application’s Slack." />
          <p className="flex flex-wrap gap-x-4 text-[11px] text-muted">
            <CrossLink onClick={() => openSettings({ scope: 'space', spaceId: space.id, page: 'oncall' })}>Channels this space watches</CrossLink>
            <CrossLink onClick={() => openSettings({ scope: 'app', page: 'slack' })}>The application’s Slack sign-in</CrossLink>
          </p>
        </div>
      )
    case 'github':
      return <GithubOwnersSection spaceId={space.id} configured={space.githubOwners ?? []} onChange={(owners) => go(() => upd({ githubOwners: owners }))} />
  }
}

function Group({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="mt-2 rounded-lg border border-border p-3">
      <SectionHeader>{title}</SectionHeader>
      {hint && <p className="-mt-1 mb-3 text-[11px] text-muted">{hint}</p>}
      {children}
    </section>
  )
}

function SpaceRepos({ space }: { space: Space }): React.JSX.Element {
  const { repos, workspaces, spaces } = useApp()
  const go = useGo()
  const [assign, setAssign] = useState('')
  const mine = repos.filter((r) => r.spaceId === space.id)
  const others = repos.filter((r) => r.spaceId !== space.id)
  const inUse = (repoId: string): number => workspaces.filter((w) => w.status !== 'archived' && w.spaceId === space.id && w.repos.some((x) => x.repoId === repoId)).length
  return (
    <div className="max-w-[700px]">
      <div className="mb-2 flex items-center">
        <span className="text-[12px] text-muted">{mine.length} in this space</span>
        <Button size="sm" variant="primary" className="ml-auto" onClick={() => go(() => api.invoke('repos:pickAndAdd', space.id))}>
          <Plus size={13} /> Add repository
        </Button>
      </div>
      {mine.length === 0 && <div className="mb-2 rounded-md border border-dashed border-border p-3 text-center text-[12px] text-muted">No repositories in this space yet.</div>}
      <div className="mb-2 flex flex-col gap-1.5">
        {mine.map((r) => (
          <div key={r.id} className="rounded-lg border border-border px-3 py-2">
            <div className="flex items-center gap-3">
              <FolderGit2 size={14} className="shrink-0 text-muted" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium">
                  {r.name}
                  <Badge>{r.defaultBranch}</Badge>
                  {r.config?.scripts ? <Badge tone="ok">sinfonie.json</Badge> : null}
                </div>
                <div className="truncate text-[11px] text-muted">{shortPath(r.path)}</div>
              </div>
              <span className="text-[11px] text-muted">{inUse(r.id) ? `${inUse(r.id)} workspace${inUse(r.id) === 1 ? '' : 's'}` : ''}</span>
              <IconButton label={`Remove ${r.name} from this space (it stays in the app)`} className="hover:text-danger" onClick={() => window.confirm(`Remove "${r.name}" from ${space.name}? It stays in Sinfonie under “No space”, and existing workspaces keep it.`) && go(() => api.invoke('repos:setSpace', r.id, null))}>
                <Trash2 size={13} />
              </IconButton>
            </div>
            <GuidedRepoSetup repo={r} />
          </div>
        ))}
      </div>
      {others.length > 0 && (
        <div className="flex gap-2">
          <select className={inputCls} value={assign} onChange={(e) => setAssign(e.target.value)}>
            <option value="">Move an existing repository here…</option>
            {others.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.spaceId ? ` (in ${spaces.find((s) => s.id === r.spaceId)?.name ?? 'another space'})` : ''}
              </option>
            ))}
          </select>
          <Button disabled={!assign} onClick={() => go(() => api.invoke('repos:setSpace', assign, space.id)).then(() => setAssign(''))}>
            Move
          </Button>
        </div>
      )}
      <SharedSpaceSection space={space} />
    </div>
  )
}

/**
 * Whether GitHub is reachable from this Mac, for pages that list GitHub data: the tool missing and not signed in are
 * told apart, and both offer Connect GitHub (the shared connection service installs the tool when it is missing).
 */
function GitHubConnectionLine(): React.JSX.Element | null {
  const gh = useGitHubConnection()
  const c = gh.connection
  const st = gh.state
  if (!c) return null
  if (c.gh === 'ok' && c.signedIn) return <p className="text-[12px] text-muted">Signed in to GitHub{c.login ? ` as ${c.login}` : ''}.</p>
  const busy = st.phase === 'checking' || st.phase === 'installing' || st.phase === 'starting' || st.phase === 'code' || st.phase === 'finishing'
  return (
    <div className="rounded-lg border border-border px-3 py-2 text-[12px]" role="status">
      <div className="flex items-center gap-2">
        <span className="flex-1">
          {c.gh === 'missing' ? 'The GitHub command-line tool (gh) is not on this Mac, so Sinfonie cannot list pull requests or your organisations.' : 'Not signed in to GitHub, so Sinfonie cannot list pull requests or your organisations.'}
        </span>
        {busy ? (
          <Button size="sm" variant="ghost" onClick={() => void gh.cancel()}>
            Cancel
          </Button>
        ) : (
          <Button size="sm" variant="primary" onClick={() => void gh.connect().catch(() => undefined)}>
            Connect GitHub
          </Button>
        )}
      </div>
      {st.phase === 'installing' && <p className="mt-1 text-muted">Getting the GitHub tool…</p>}
      {st.phase === 'code' && st.code && (
        <p className="mt-1 text-muted">
          Type <span className="font-mono font-semibold text-text">{st.code}</span> on{' '}
          <button className="text-accent hover:underline" onClick={() => void api.invoke('shell:openExternal', st.url ?? 'https://github.com/login/device')}>
            {st.url ?? 'github.com/login/device'}
          </button>
          .
        </p>
      )}
      {st.phase === 'failed' && <p className="mt-1 text-danger">{st.message ?? 'Connecting GitHub did not finish. Try again.'}</p>}
      {c.gh === 'missing' && !busy && (
        <p className="mt-1 text-muted">
          Or install it yourself from{' '}
          <button className="text-accent hover:underline" onClick={() => void api.invoke('shell:openExternal', 'https://cli.github.com')}>
            cli.github.com
          </button>
          , then{' '}
          <button className="text-accent hover:underline" onClick={() => void gh.refresh()}>
            check again
          </button>
          .
        </p>
      )}
    </div>
  )
}

/** Which GitHub users/orgs the review cockpit lists for this space. Detected from the repos, overridable. */
function GithubOwnersSection({ spaceId, configured, onChange }: { spaceId: string; configured: string[]; onChange: (owners: string[]) => void }): React.JSX.Element {
  const [orgs, setOrgs] = useState<string[]>([])
  const [detected, setDetected] = useState<string[]>([])
  const gh = useGitHubConnection()
  const signedIn = gh.connection?.signedIn
  useEffect(() => {
    api.invoke('reviews:orgs').then(setOrgs).catch(() => setOrgs([]))
    api.invoke('reviews:detectOwners', spaceId).then(setDetected).catch(() => setDetected([]))
    // Signing in (below) lists the organisations the account belongs to, so ask again once it is done.
  }, [spaceId, signedIn])
  const all = Array.from(new Set([...detected, ...orgs, ...configured]))
  const effective = configured.length ? configured : detected
  const toggle = (o: string): void => {
    const base = configured.length ? configured : detected
    onChange(base.includes(o) ? base.filter((x) => x !== o) : [...base, o])
  }
  return (
    <div className="max-w-[640px]">
      <p className="mb-2 text-[12px] text-muted">
        Pull requests from these owners appear in the cockpit while this space is active.{' '}
        {configured.length ? (
          <button className="text-accent hover:underline" onClick={() => onChange([])}>
            Reset to detected
          </button>
        ) : (
          'Detected from the space’s repositories; tick to override.'
        )}
      </p>
      <div className="flex flex-col gap-2">
        <GitHubConnectionLine />
        {all.length === 0 && <span className="text-[12px] text-muted">Nothing detected yet. Add a repository with a GitHub remote{signedIn ? '' : ', or connect GitHub above to list your organisations'}.</span>}
        {all.map((o) => (
          <Toggle key={o} checked={effective.includes(o)} onChange={() => toggle(o)} label={o} hint={detected.includes(o) ? 'Detected from a repository in this space' : undefined} />
        ))}
      </div>
    </div>
  )
}

