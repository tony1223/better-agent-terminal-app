import React, { useRef, useState } from 'react'
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { useConnectionStore } from '@/stores/connection-store'
import { appColors, fontSize, spacing } from '@/theme/colors'

export function RemoteHistoryDetail({ sessionId, cursor }: {
  sessionId: string
  cursor: { key: string; index: number }
}) {
  const { t } = useTranslation()
  const [page, setPage] = useState<{ text: string; next: number; done: boolean }>()
  const [offsets, setOffsets] = useState<number[]>([])
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const close = () => {
    generation.current++
    setPage(undefined)
    setOffsets([])
    setLoading(false)
    setFailed(false)
  }
  const open = async (path: number[]) => {
    const version = ++generation.current
    setLoading(true)
    setFailed(false)
    try {
      const channel = useConnectionStore.getState().channels?.claude
      if (!channel) throw new Error('Disconnected')
      const result = await channel.remoteDetail(sessionId, cursor.key, cursor.index, path[path.length - 1])
      if (version !== generation.current) return
      if (useConnectionStore.getState().channels?.claude !== channel) throw new Error('Profile changed')
      setOffsets(path)
      setPage(result)
    } catch {
      if (version === generation.current) setFailed(true)
    } finally {
      if (version === generation.current) setLoading(false)
    }
  }
  return <>
    <TouchableOpacity onPress={() => open([0])}>
      <Text style={styles.link}>{t('toolCall.remoteDetail')}</Text>
    </TouchableOpacity>
    {(page || loading || failed) && <Modal transparent onRequestClose={close} animationType="fade">
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.text}>{t('toolCall.remoteDetail')} · {offsets.length || 1}</Text>
            <TouchableOpacity onPress={close}><Text style={styles.link}>{t('common.close')}</Text></TouchableOpacity>
          </View>
          <ScrollView key={offsets.length}>
            <Text style={styles.text} selectable>
              {loading ? t('claude.loading.session') : failed ? t('toolCall.remoteHistoryUnavailable') : page?.text}
            </Text>
          </ScrollView>
          <View style={styles.row}>
            {offsets.length > 1 && <TouchableOpacity disabled={loading} onPress={() => open(offsets.slice(0, -1))}>
              <Text style={styles.link}>{t('toolCall.previousPart')}</Text>
            </TouchableOpacity>}
            {page && !page.done && <TouchableOpacity disabled={loading} onPress={() => open([...offsets, page.next])}>
              <Text style={styles.link}>{t('toolCall.nextPart')}</Text>
            </TouchableOpacity>}
          </View>
        </View>
      </View>
    </Modal>}
  </>
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: '#0009', justifyContent: 'center', padding: spacing.lg },
  card: { backgroundColor: appColors.surface, padding: spacing.md, maxHeight: '85%', borderRadius: 12 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  link: { color: appColors.codeInline, padding: spacing.md },
  text: { color: appColors.text, fontSize: fontSize.md, lineHeight: 20 },
})
