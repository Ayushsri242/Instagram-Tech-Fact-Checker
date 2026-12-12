import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Linking } from 'react-native';
import { colors } from '../theme/colors';

// Dec 12: the card check (official pages only, code compares the post with them) on the Result screen.
// Until now the card was computed and logged but never shown: the badge above is still the old full check.
// Shown as "Official check" next to it, so the user sees each question: what the post says, what the
// official page says (with its words and link), and whether they match.

const NF = 'not_found';
const VERDICT = {
  TRUE: { label: 'TRUE', color: colors.verdictTrue },
  PARTIALLY_TRUE: { label: 'PARTIALLY TRUE', color: colors.verdictPartial },
  HYPE: { label: 'HYPE', color: colors.verdictHype },
  MISLEADING: { label: 'MISLEADING', color: colors.verdictMisleading },
  FAKE: { label: 'FAKE', color: colors.verdictFake },
  UNVERIFIED: { label: 'NOT CONFIRMED', color: colors.verdictUnknown },
};
// Question rows: the card field, its label, and the verdict reasons that answer it.
const QUESTIONS = [
  ['pay', 'Pay', ['pay', 'users_pay']],
  ['who_can_join', 'Who can join', ['india', 'age', 'requirements']],
  ['cost_to_join', 'Cost to join', ['cost_to_join']],
  ['open_now', 'Open now', ['open_now']],
  ['deadline', 'Deadline', ['deadline']],
  ['cost', 'Cost', ['cost', 'promise']],
  ['license', 'License', ['license']],
  ['needs', 'Needs', ['needs']],
];
const MARK = { TRUE: '✓', PARTIALLY_TRUE: '⚠', HYPE: '⚠', MISLEADING: '✗', FAKE: '✗' };
const RANK = { TRUE: 0, PARTIALLY_TRUE: 1, HYPE: 2, MISLEADING: 3, FAKE: 4 };

const valueOf = (x) => { const v = x && typeof x === 'object' ? x.value : x; return typeof v === 'string' ? v.replace(/_/g, ' ') : v; };
const quoteOf = (x) => (x && typeof x === 'object' ? x.quote : null);
const has = (v) => v != null && v !== '' && v !== NF && v !== 'not found' && v !== 'not_checked' && v !== 'not checked';
const openUrl = (url) => Linking.openURL(url).catch(() => {});

export default function OfficialCheck({ card }) {
  if (!card || !Array.isArray(card.fields) || !card.fields.length || card.verdict === 'ERROR') return null;
  const v = VERDICT[card.hybrid] || VERDICT[card.verdict] || VERDICT.UNVERIFIED;
  const items = card.fields.slice(0, 6);
  // The rule that set the verdict when it is not a question row (headline not confirmed, other claims, a catch).
  const steps = Array.isArray(card.decision) ? card.decision.filter((d) => d.from && d.to !== d.from) : [];
  const lastRule = steps.length ? steps[steps.length - 1].why : null;
  return (
    <View style={styles.card}>
      <View style={styles.headRow}>
        <Text style={styles.title}>OFFICIAL CHECK</Text>
        <View style={[styles.chip, { backgroundColor: v.color }]}><Text style={styles.chipText}>{v.label}</Text></View>
      </View>
      <Text style={styles.note}>Each promise compared with the official pages only. New - still being tested.</Text>
      {!!lastRule && <Text style={styles.why}>{lastRule}</Text>}
      {items.map((f, i) => {
        const promises = ((card.promises || [])[i] || {}).promises || {};
        const reasons = ((card.items || [])[i] || {}).reasons || [];
        const rows = QUESTIONS.filter(([k]) => has(promises[k]) || has(valueOf(f[k])));
        const link = has(f.official_link) ? String(f.official_link) : null;
        if (!link && !rows.length) return null;
        return (
          <View key={String(f.name) + i} style={styles.item}>
            <Text style={styles.itemName}>{f.name}</Text>
            {link ? (
              <TouchableOpacity onPress={() => openUrl(link)}><Text style={styles.link} numberOfLines={1}>{link.replace(/^https?:\/\/(www\.)?/, '')}</Text></TouchableOpacity>
            ) : (
              <Text style={styles.muted}>Official page not found</Text>
            )}
            {rows.map(([k, label, fields]) => {
              const rs = reasons.filter((r) => fields.includes(r.field)).sort((a, b) => (RANK[b.verdict] || 0) - (RANK[a.verdict] || 0));
              const worst = rs[0];
              const official = valueOf(f[k]);
              const q = quoteOf(f[k]);
              return (
                <View key={k} style={styles.row}>
                  <Text style={styles.mark}>{worst ? MARK[worst.verdict] || '?' : has(official) ? '•' : '?'}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.rowLabel}>{label}</Text>
                    {has(promises[k]) && <Text style={styles.rowText}>Post: {String(promises[k])}</Text>}
                    <Text style={styles.rowText}>Official: {has(official) ? String(official) : 'not confirmed'}</Text>
                    {!!q && <Text style={styles.quote}>"{String(q).slice(0, 180)}"</Text>}
                    {worst && worst.verdict !== 'TRUE' && <Text style={styles.why}>{worst.why}</Text>}
                  </View>
                </View>
              );
            })}
          </View>
        );
      })}
      {Array.isArray(card.catches) && card.catches.map((c, i) => (
        <Text key={'c' + i} style={styles.why}>Catch: {c.catch}</Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: 14, borderWidth: 1, borderColor: colors.cardBorder, padding: 13, marginVertical: 6 },
  headRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: colors.textMuted, fontSize: 11, fontWeight: '700', letterSpacing: 1.1 },
  chip: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 6 },
  chipText: { color: '#000', fontWeight: '800', fontSize: 11, letterSpacing: 0.6 },
  note: { color: colors.textMuted, fontSize: 11.5, marginTop: 4, marginBottom: 4 },
  item: { marginTop: 9, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.cardBorder },
  itemName: { color: colors.textPrimary, fontSize: 15, fontWeight: '700' },
  link: { color: colors.accentCyan, fontSize: 12.5, marginBottom: 3 },
  muted: { color: colors.textMuted, fontSize: 12.5, marginBottom: 3 },
  row: { flexDirection: 'row', marginTop: 6 },
  mark: { color: colors.textPrimary, width: 18, fontSize: 14 },
  rowLabel: { color: colors.textSecondary, fontSize: 12, fontWeight: '700' },
  rowText: { color: colors.textPrimary, fontSize: 13, lineHeight: 18 },
  quote: { color: colors.textSecondary, fontSize: 12, fontStyle: 'italic', lineHeight: 17 },
  why: { color: colors.verdictPartial, fontSize: 12.5, marginTop: 2 },
});
