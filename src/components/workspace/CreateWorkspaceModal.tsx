import React, { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useTranslation } from 'react-i18next'
import type { DirectoryListing } from '@/api/channels/fs'
import { useConnectionStore } from '@/stores/connection-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { withWorkspaceProfile } from '@/stores/workspace-profile-access'
import { appColors, spacing } from '@/theme/colors'

export function CreateWorkspaceModal({ onClose, onCreated, initialProfileId }: {
  onClose: () => void
  onCreated: (workspaceId: string, profileId: string) => void
  initialProfileId?: string | null
}) {
  const { t } = useTranslation()
  const { channels } = useRef(useConnectionStore.getState()).current
  const { activeLocalProfileId, profiles } = useRef(useWorkspaceStore.getState()).current
  const [profileId, setProfileId] = useState(initialProfileId ?? activeLocalProfileId ?? profiles[0]?.id ?? '')
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const working = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const current = () => mounted.current && useConnectionStore.getState().channels === channels &&
    useWorkspaceStore.getState().activeLocalProfileId === activeLocalProfileId
  const title = (key: string) => t(`workspaceCreate.${key}`)
  const defaultName = path.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''

  const run = async (action: () => Promise<void>) => {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError('')
    try {
      if (!current() || !channels || !profileId) throw new Error(title('profileChanged'))
      await action()
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      working.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const browse = (target: string) => run(async () => {
    const result = await withWorkspaceProfile(profileId, activeLocalProfileId, async ({ channels: targetChannels }) =>
      targetChannels.fs.listDirs(target.trim() || '~'))
    if (!current()) throw new Error(title('profileChanged'))
    if (result.error || !result.current || !Array.isArray(result.entries)) throw new Error(result.error || title('invalidFolder'))
    setPath(result.current)
    setListing(result)
  })
  const create = () => run(async () => {
    const workspace = await useWorkspaceStore.getState().requestAddWorkspace(name.trim() || defaultName, path, profileId)
    if (current()) onCreated(workspace.id, profileId)
  })

  return <Modal visible animationType="slide" onRequestClose={() => { if (!working.current) onClose() }}>
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView style={styles.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.content}>
          <View style={styles.row}>
            <Text style={styles.heading}>{title('title')}</Text>
            <TouchableOpacity accessibilityRole="button" onPress={onClose} disabled={busy} style={styles.button}>
              <Text style={styles.link}>{t('common.cancel')}</Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.label}>Profile: {profiles.find(p => p.id === profileId)?.name ?? profileId}</Text>
          <View>
            <ScrollView horizontal keyboardShouldPersistTaps="handled">
              {profiles.map(profile => <TouchableOpacity key={profile.id} accessibilityRole="button"
                testID={`workspace-create-profile-${profile.id}`} accessibilityState={{ selected: profile.id === profileId }}
                disabled={busy} style={[styles.button, profile.id === profileId && styles.selected]}
                onPress={() => {
                  if (working.current || profile.id === profileId) return
                  setProfileId(profile.id); setPath(''); setName(''); setListing(null); setError('')
                }}>
                <Text style={styles.link}>{profile.name}</Text>
              </TouchableOpacity>)}
            </ScrollView>
          </View>
          <Text style={styles.label}>{title('folder')}</Text>
          <TextInput accessibilityLabel={title('folder')} style={styles.input} value={path}
            onChangeText={value => { setPath(value); setListing(null) }} editable={!busy}
            autoCapitalize="none" autoCorrect={false} placeholder={title('pathHint')} placeholderTextColor={appColors.textSecondary}
            onSubmitEditing={() => browse(path)} />
          <View style={styles.row}>
            <TouchableOpacity accessibilityRole="button" style={styles.button} disabled={busy} onPress={() => browse(path)}>
              <Text style={styles.link}>{title('browse')}</Text>
            </TouchableOpacity>
            {listing?.parent && <TouchableOpacity accessibilityRole="button" style={styles.button} disabled={busy} onPress={() => browse(listing.parent!)}>
              <Text style={styles.link}>{title('parent')}</Text>
            </TouchableOpacity>}
          </View>
          <Text style={styles.label}>{title('name')}</Text>
          <TextInput accessibilityLabel={title('name')} style={styles.input} value={name} onChangeText={setName}
            editable={!busy} placeholder={defaultName || title('name')} placeholderTextColor={appColors.textSecondary} />
          {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
          {busy && <ActivityIndicator color={appColors.accent} />}
          <TouchableOpacity accessibilityRole="button" disabled={busy || !path.trim() || !(name.trim() || defaultName)}
            style={[styles.create, (busy || !path.trim()) && styles.disabled]} onPress={create}>
            <Text style={styles.createText}>{title('create')}</Text>
          </TouchableOpacity>
          <FlatList style={styles.folders} data={listing?.entries ?? []} keyExtractor={item => item.path}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={listing ? <Text style={styles.label}>{title('noSubfolders')}</Text> : null}
            renderItem={({ item }) => <TouchableOpacity accessibilityRole="button" style={styles.folder} disabled={busy} onPress={() => browse(item.path)}>
              <Text style={styles.link}>▸ {item.name}</Text>
            </TouchableOpacity>} />
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  </Modal>
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: appColors.background },
  content: { flex: 1, padding: spacing.md, gap: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heading: { fontSize: 22, fontWeight: '700', color: appColors.text, flexShrink: 1 },
  label: { color: appColors.textSecondary, fontSize: 14 },
  input: { borderWidth: 1, borderColor: appColors.border, borderRadius: 8, padding: spacing.md, color: appColors.text },
  button: { padding: spacing.sm, minHeight: 44, justifyContent: 'center' },
  link: { color: appColors.accent, fontSize: 16 },
  create: { backgroundColor: appColors.accent, padding: spacing.md, borderRadius: 8, alignItems: 'center' },
  createText: { color: '#ffffff', fontWeight: '700' },
  disabled: { opacity: 0.5 },
  selected: { backgroundColor: appColors.surfaceHover, borderRadius: 8 },
  error: { color: '#ff6666' },
  folders: { flex: 1 },
  folder: { padding: spacing.md, borderBottomWidth: 1, borderBottomColor: appColors.border },
})
