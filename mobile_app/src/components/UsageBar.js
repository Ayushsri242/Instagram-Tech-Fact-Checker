import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { colors } from '../theme/colors';
import { formatTokens } from '../services/api';

// Dec 18: Home's Groq usage. It used to be two lines of numbers ("Left this minute: Reader 6.2k ...
// Used today: ...") that said what was USED, not what was left, and after a key swap still showed
// the old key. Now one label and one bar: checks left today for the key in use. Tap for each model.
const barColor = (frac) => (frac > 0.5 ? colors.verdictTrue : frac >= 0.2 ? colors.verdictPartial : colors.verdictMisleading);

const Bar = ({ frac, height = 6 }) => (
  <View style={[styles.track, { height, borderRadius: height / 2 }]}>
    <View style={{ width: Math.max(0, Math.min(1, frac)) * 100 + '%', height, borderRadius: height / 2, backgroundColor: barColor(frac) }} />
  </View>
);

export default function UsageBar({ summary }) {
  const [open, setOpen] = useState(false);
  if (!summary) return null;
  const { checksLeft, frac, models, minute, keyTag, counting } = summary;
  const label = checksLeft < 1
    ? 'No checks left today on this key'
    : '≈ ' + checksLeft + ' check' + (checksLeft === 1 ? '' : 's') + ' left today';
  // The per-minute limit matters only when it is nearly spent (a short wait, not a used-up day).
  const minuteBusy = minute && minute.frac < 0.25;
  return (
    <TouchableOpacity style={styles.box} onPress={() => setOpen(!open)} activeOpacity={0.8}>
      <View style={styles.row}>
        <Text style={styles.label}>{label}{counting ? '  (new key, counting from now)' : ''}</Text>
        <Text style={styles.more}>{open ? '▲' : '▼'}</Text>
      </View>
      <Bar frac={frac} />
      {!open && minuteBusy && <Text style={styles.note}>Groq's per-minute limit is busy: the next step may wait up to a minute.</Text>}
      {open && (
        <View style={{ marginTop: 8 }}>
          {models.map((m) => (
            <View key={m.model} style={styles.detail}>
              <Text style={styles.name}>{m.label}</Text>
              <View style={{ flex: 1, marginHorizontal: 8 }}><Bar frac={m.frac} height={5} /></View>
              <Text style={styles.num}>{formatTokens(m.left)} / {formatTokens(m.limit)} left</Text>
            </View>
          ))}
          {!!minute && (
            <View style={styles.detail}>
              <Text style={styles.name}>This minute</Text>
              <View style={{ flex: 1, marginHorizontal: 8 }}><Bar frac={minute.frac} height={5} /></View>
              <Text style={styles.num}>{formatTokens(minute.left)} / {formatTokens(minute.limit)}</Text>
            </View>
          )}
          <Text style={styles.note}>A check uses about 8k Reader and 15k Judge tokens. The daily limit frees up gradually over 24 h.</Text>
          <Text style={styles.note}>Groq does not report the daily amount; the app counts it and corrects it whenever Groq states it. Keys from the same Groq account share one limit.</Text>
          {!!keyTag && <Text style={styles.note}>Key in use: ••••{keyTag}</Text>}
        </View>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  box: { marginHorizontal: 16, marginBottom: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, borderWidth: 1, borderColor: colors.cardBorder, backgroundColor: colors.surface },
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  label: { flex: 1, color: colors.textPrimary, fontSize: 13, fontWeight: '600' },
  more: { color: colors.textMuted, fontSize: 11 },
  track: { backgroundColor: colors.cardBorder, overflow: 'hidden' },
  detail: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  name: { color: colors.textSecondary, fontSize: 12, width: 78 },
  num: { color: colors.textSecondary, fontSize: 11.5, minWidth: 92, textAlign: 'right' },
  note: { color: colors.textMuted, fontSize: 11.5, marginTop: 6, lineHeight: 16 },
});
