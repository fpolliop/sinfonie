import React, { useEffect, useMemo, useState } from 'react'
import { Alert, Pressable, RefreshControl, SectionList, StyleSheet, Text, View } from 'react-native'
import { useNavigation } from '@react-navigation/native'
import type { DrawerNavigationProp } from '@react-navigation/drawer'
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'
import * as Haptics from 'expo-haptics'
import { C, MAX_W, R, S, T, pane } from '../theme'
import { Badge, Button, EmptyState, Icon, IconButton, SpaceChip, type IoniconName } from '../ui'
import { clearError, clearNotice, refreshRunning, stopJob, useStore } from '../store'
import { elapsed, untilText } from '../util'
import type { DrawerParams, RootStack } from '../App'
import type { JobKind, RemoteJob } from '../protocol'

const ICON: Record<JobKind, IoniconName> = {
  'agent-turn': 'chatbubble-ellipses-outline',
  cli: 'terminal-outline',
  'agent-task': 'git-network-outline',
  queued: 'hourglass-outline',
  'agent-run': 'hardware-chip-outline',
  scheduled: 'calendar-outline',
  review: 'git-pull-request-outline',
  triage: 'alert-circle-outline',
  'fix-pr': 'git-pull-request-outline',
  script: 'document-text-outline',
  maestro: 'color-wand-outline',
  command: 'code-slash-outline',
  terminal: 'terminal-outline'
}
/** The same button words as the Mac's Running panel. */
const STOP_LABEL: Partial<Record<JobKind, string>> = { queued: 'Remove', cli: 'Interrupt', review: 'Stop review', script: 'Stop script', terminal: 'Ctrl-C' }
/** What the Mac will do, said before it does it (stopping cannot be undone, so the phone asks first). */
const STOP_EFFECT: Record<JobKind, string> = {
  'agent-turn': 'The agent is interrupted. The conversation stays.',
  cli: 'The CLI is interrupted; the session stays open.',
  'agent-task': 'The subagent is stopped; the agent that started it keeps going.',
  queued: 'The waiting message is removed.',
  'agent-run': 'The agent run is stopped.',
  scheduled: 'Scheduled runs cannot be stopped from here.',
  review: 'Findings so far are kept.',
  triage: 'The triage stops; the incident stays open.',
  'fix-pr': 'Drafting the fix stops.',
  script: 'The script is stopped.',
  maestro: 'Maestro stops answering.',
  command: 'Ends the command and everything it started.',
  terminal: 'Sends Ctrl-C; the terminal stays open.'
}
/** A row holding this much is worth a look: the same 3 GB the Mac's governor stops a runaway command at. */
const HEAVY_MB = 3 * 1024
const memory = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`)
const clock = (iso?: string): string => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')

/**
 * Running (feedback #65): everything the Mac is doing, in every space, with a Stop on each row. Pushed by the
 * Mac whenever it changes. In guided mode the Mac sends only the person's own tasks and Maestro, and this
 * screen says "Working" the way the desktop does.
 */
export function RunningScreen(): React.JSX.Element {
  const nav = useNavigation<DrawerNavigationProp<DrawerParams>>()
  const jobs = useStore((s) => s.running)
  const guided = useStore((s) => s.runningGuided)
  const loaded = useStore((s) => s.runningLoaded)
  const connected = useStore((s) => s.connected)
  const notice = useStore((s) => s.lastNotice)
  const error = useStore((s) => s.lastError)
  const [stopping, setStopping] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [, tick] = useState(0)

  useEffect(() => {
    refreshRunning()
    const t = setInterval(() => tick((n) => n + 1), 15000)
    return () => clearInterval(t)
  }, [])
  // The Mac answers a stop with a fresh list and a sentence; either one means the button can go back to normal.
  useEffect(() => {
    setStopping(null)
    setRefreshing(false)
  }, [jobs])
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(clearNotice, 6000)
    return () => clearTimeout(t)
  }, [notice])

  const refresh = (): void => {
    setRefreshing(true)
    refreshRunning()
    setTimeout(() => setRefreshing(false), 8000)
  }
  const open = (j: RemoteJob): void => {
    if (j.workspaceId) nav.getParent<NativeStackNavigationProp<RootStack>>()?.navigate('Chat', { workspaceId: j.workspaceId })
  }
  const stop = (j: RemoteJob): void => {
    if (!j.stoppable) return
    const label = STOP_LABEL[j.kind] ?? 'Stop'
    const question = j.kind === 'queued' ? `Remove the message waiting for ${j.title}?` : j.kind === 'review' ? (guided ? 'Stop the review?' : `Stop the review of ${j.title}?`) : `Stop ${j.title}?`
    Alert.alert(question, STOP_EFFECT[j.kind], [
      { text: 'Cancel', style: 'cancel' },
      {
        text: label,
        style: 'destructive',
        onPress: () => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
          setStopping(j.id)
          stopJob(j.id)
          setTimeout(() => setStopping((id) => (id === j.id ? null : id)), 8000)
        }
      }
    ])
  }

  const sections = useMemo(() => {
    const running = jobs.filter((j) => j.state === 'running').sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
    const waiting = jobs.filter((j) => j.state === 'queued')
    const scheduled = jobs.filter((j) => j.state === 'scheduled').sort((a, b) => (a.nextAt ?? '').localeCompare(b.nextAt ?? ''))
    return [
      { key: 'running', title: guided ? 'Working' : 'Running', hint: guided ? '' : 'oldest first', data: running },
      { key: 'waiting', title: 'Waiting', hint: guided ? 'for its turn' : 'for a free session slot', data: waiting },
      { key: 'scheduled', title: 'Scheduled next', hint: 'in the next 24 hours', data: scheduled }
    ].filter((sec) => sec.data.length > 0)
  }, [jobs, guided])
  const runningCount = jobs.filter((j) => j.state === 'running').length
  const loading = !loaded && connected

  return (
    <View style={s.root}>
      <View style={s.header}>
        <IconButton name="menu-outline" onPress={() => nav.openDrawer()} />
        <Text style={[T.h1, { flex: 1 }]}>{guided ? 'Working now' : 'Running'}</Text>
        <Text style={T.small}>{!connected ? 'Offline' : runningCount ? `${runningCount} ${guided ? 'working' : 'running'}` : 'Live'}</Text>
      </View>
      <SectionList
        sections={sections}
        keyExtractor={(j) => j.id}
        style={pane}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{ paddingBottom: 32 }}
        refreshControl={<RefreshControl refreshing={refreshing && jobs.length > 0} onRefresh={refresh} tintColor={C.muted} />}
        ListHeaderComponent={
          notice || error ? (
            <View>
              {notice ? (
                <Pressable onPress={clearNotice} style={[s.notice, s.noticeOk]} accessibilityRole="button">
                  <Icon name="checkmark-circle-outline" size={14} color={C.ok} />
                  <Text style={{ color: C.ok, fontSize: 12, flex: 1 }}>{notice}</Text>
                </Pressable>
              ) : null}
              {error ? (
                <Pressable onPress={clearError} style={s.notice} accessibilityRole="button">
                  <Icon name="alert-circle-outline" size={14} color={C.warn} />
                  <Text style={{ color: C.warn, fontSize: 12, flex: 1 }}>{error}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null
        }
        renderSectionHeader={({ section }) => (
          <View style={s.section}>
            <Text style={T.caption}>
              {section.title} <Text style={{ color: C.muted }}>{section.data.length}</Text>
            </Text>
            {section.hint ? <Text style={[T.small, { fontSize: 11 }]}>{section.hint}</Text> : null}
          </View>
        )}
        renderItem={({ item }) => <JobRow job={item} guided={guided} stopping={stopping === item.id} onOpen={() => open(item)} onStop={() => stop(item)} />}
        ListEmptyComponent={
          loading ? (
            <EmptyState icon="cloud-download-outline" title={guided ? 'Asking your Mac…' : 'Loading…'} body={guided ? 'Gathering what Maestro and your tasks are doing.' : 'Gathering everything your Mac is doing, in every space.'} />
          ) : !connected ? (
            <EmptyState icon="cloud-offline-outline" title="Your Mac is offline" body="This list comes from your Mac as things change. It fills in as soon as the connection is back." />
          ) : (
            <EmptyState icon="moon-outline" title={guided ? 'Nothing is working right now' : 'Nothing is running right now'} body={guided ? 'When Maestro or one of your tasks is working, it shows up here with a Stop.' : 'Agent turns, subagents, reviews, scripts, commands and Maestro show up here while they run, each with a Stop.'} />
          )
        }
      />
    </View>
  )
}

function JobRow({ job: j, guided, stopping, onOpen, onStop }: { job: RemoteJob; guided: boolean; stopping: boolean; onOpen: () => void; onStop: () => void }): React.JSX.Element {
  const when = j.state === 'scheduled' ? [untilText(j.nextAt), clock(j.nextAt) && `at ${clock(j.nextAt)}`].filter(Boolean).join(' · ') : elapsed(j.startedAt)
  const heavy = (j.memoryMb ?? 0) >= HEAVY_MB
  return (
    <Pressable onPress={onOpen} disabled={!j.workspaceId} style={({ pressed }) => [s.row, pressed && j.workspaceId && { backgroundColor: C.panel }]} accessibilityLabel={j.workspaceId ? `${j.title}. Open the chat` : j.title}>
      <View style={s.icon}>
        <Icon name={ICON[j.kind]} size={18} color={j.state === 'running' ? C.accent : C.muted} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={[T.h2, { flex: 1, fontSize: 15 }]} numberOfLines={2}>
            {j.title}
          </Text>
          {j.long && <Badge text={guided ? 'a long time' : 'long'} tone="warn" icon="time-outline" />}
        </View>
        {j.detail ? (
          <Text style={{ color: C.muted, fontSize: 12, marginTop: 2 }} numberOfLines={2}>
            {j.detail}
          </Text>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
          {j.space && <SpaceChip name={j.space.name} color={j.space.color} small />}
          {j.workspaceLabel && !guided ? (
            <Text style={{ color: C.dim, fontSize: 12 }} numberOfLines={1}>
              {j.workspaceLabel}
            </Text>
          ) : null}
          {j.memoryMb ? <Text style={{ color: heavy ? C.warn : C.dim, fontSize: 12, fontWeight: heavy ? '600' : '400' }}>{memory(j.memoryMb)}</Text> : null}
          {when ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
              <Icon name="time-outline" size={11} color={C.dim} />
              <Text style={{ color: C.dim, fontSize: 12 }}>{when}</Text>
            </View>
          ) : null}
        </View>
      </View>
      {j.stoppable ? <Button title={STOP_LABEL[j.kind] ?? 'Stop'} kind="danger" small icon="stop" onPress={onStop} loading={stopping} haptic={false} /> : j.workspaceId ? <Icon name="chevron-forward" size={16} color={C.dim} /> : null}
    </Pressable>
  )
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  header: { alignSelf: 'center', width: '100%', maxWidth: MAX_W, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: S.sm, paddingBottom: S.sm },
  section: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', paddingHorizontal: S.lg, paddingTop: S.lg, paddingBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: S.lg, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.border },
  icon: { width: 38, height: 38, borderRadius: R.md, backgroundColor: C.panel, borderWidth: 1, borderColor: C.border2, alignItems: 'center', justifyContent: 'center' },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: S.md, marginTop: S.sm, padding: 10, borderRadius: 10, backgroundColor: 'rgba(251,191,36,.08)', borderWidth: 1, borderColor: 'rgba(251,191,36,.3)' },
  noticeOk: { backgroundColor: 'rgba(74,222,128,.08)', borderColor: 'rgba(74,222,128,.3)' }
})
