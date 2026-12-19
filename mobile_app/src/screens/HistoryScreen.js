import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  SectionList,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
} from 'react-native';
import { colors } from '../theme/colors';
import { getAllReels, deleteReelById, getFailedLinks } from '../services/storage';
import { retryAllFailed } from '../services/retryFailed';
import { verdictLabel, verdictColor, shownVerdict, savedTime, dayLabel, whenText } from '../services/verdicts';

// Newest first, under "Today", "Yesterday", "Oct 11"... (Oct 13: History had no
// times at all). Checks saved before times were recorded go under "Earlier".
const groupByDay = (reels) => {
  const sections = [];
  for (const r of reels) {
    const t = savedTime(r);
    const title = t ? dayLabel(t) : 'Earlier';
    let sec = sections.find((x) => x.title === title);
    if (!sec) sections.push((sec = { title, data: [] }));
    sec.data.push(r);
  }
  const at = (sec) => savedTime(sec.data[0]) || 0;
  return sections.sort((a, b) => at(b) - at(a));
};

export default function HistoryScreen({ navigation }) {
  const [reels, setReels] = useState([]);
  const [failedCount, setFailedCount] = useState(0);
  const [retryNote, setRetryNote] = useState('');

  const loadReels = async () => {
    const data = await getAllReels();
    setReels(data);
    setFailedCount((await getFailedLinks()).length);
  };

  // Dec 18: every failed check back into the queue in one tap.
  const retryAll = async () => {
    const r = await retryAllFailed();
    setRetryNote(r.message);
    if (r.queued) setFailedCount(0);
  };

  useEffect(() => {
    const unsubscribe = navigation.addListener('focus', () => {
      loadReels();
    });
    return unsubscribe;
  }, [navigation]);

  const handleDelete = async (reelId) => {
    await deleteReelById(reelId);
    loadReels();
  };

  return (
    <SafeAreaView style={styles.container}>
      {/* The screen header already says "History"; a second title repeated it. */}
      {failedCount > 0 && (
        <TouchableOpacity style={styles.retryAll} onPress={retryAll}>
          <Text style={styles.retryAllText}>↻  Retry all failed ({failedCount})</Text>
        </TouchableOpacity>
      )}
      {!!retryNote && <Text style={styles.retryNote}>{retryNote}</Text>}
      {reels.length === 0 ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyText}>No saved fact-checks yet.</Text>
          <Text style={styles.emptySubtext}>Analyze or share a reel to start!</Text>
        </View>
      ) : (
        <SectionList
          sections={groupByDay(reels)}
          keyExtractor={(item) => item.reelId}
          contentContainerStyle={styles.listContent}
          stickySectionHeadersEnabled={false}
          renderSectionHeader={({ section }) => <Text style={styles.dayHeader}>{section.title}</Text>}
          renderItem={({ item }) => (
            <TouchableOpacity
              style={styles.card}
              onPress={() => navigation.navigate('Result', { reel: item })}
            >
              <View style={[styles.verdictDot, { backgroundColor: verdictColor(shownVerdict(item)) }]} />
              <View style={styles.cardInfo}>
                {/* Dec 18: a failed check is named by its link (all were "Couldn't check this reel"), with the reason under it. */}
                <Text style={styles.cardTitle} numberOfLines={1}>{item.failed ? (item.title || item.url) : (item.techName || item.title)}</Text>
                <Text style={styles.cardMeta}>
                  {verdictLabel(shownVerdict(item))}{savedTime(item) ? '  ·  ' + whenText(savedTime(item)) : ''}
                </Text>
                {item.failed && !!(item.failReason || item.factualReality) && (
                  <Text style={styles.cardMeta} numberOfLines={2}>{item.failReason || item.factualReality}</Text>
                )}
              </View>

              <TouchableOpacity
                style={styles.deleteButton}
                onPress={() => handleDelete(item.reelId)}
              >
                <Text style={styles.deleteText}>🗑️</Text>
              </TouchableOpacity>
            </TouchableOpacity>
          )}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    padding: 16,
  },
  title: {
    fontSize: 22,
    fontWeight: 'bold',
    color: colors.textPrimary,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 24,
  },
  dayHeader: {
    color: colors.textSecondary,
    fontSize: 13,
    fontWeight: 'bold',
    letterSpacing: 0.5,
    marginTop: 14,
    marginBottom: 8,
  },
  verdictDot: { width: 10, height: 10, borderRadius: 5, marginRight: 12 },
  retryAll: { marginHorizontal: 16, marginTop: 12, backgroundColor: colors.accentCyan, borderRadius: 12, paddingVertical: 11, alignItems: 'center' },
  retryAllText: { color: '#000', fontWeight: 'bold', fontSize: 14 },
  retryNote: { color: colors.textSecondary, fontSize: 12.5, marginHorizontal: 16, marginTop: 8 },
  cardMeta: { color: colors.textSecondary, fontSize: 12.5, marginTop: 3 },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  emptyText: {
    color: colors.textPrimary,
    fontSize: 16,
    fontWeight: 'bold',
  },
  emptySubtext: {
    color: colors.textMuted,
    fontSize: 13,
    marginTop: 4,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderColor: colors.cardBorder,
    borderWidth: 1,
  },
  cardInfo: {
    flex: 1,
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: 15,
    fontWeight: 'bold',
  },
  cardSubtitle: {
    color: colors.textSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  cardVerdict: {
    color: colors.accentCyan,
    fontSize: 11,
    fontWeight: 'bold',
    marginTop: 4,
  },
  deleteButton: {
    padding: 8,
  },
  deleteText: {
    fontSize: 16,
  },
});
