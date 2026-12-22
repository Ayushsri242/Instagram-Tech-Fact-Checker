import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  SafeAreaView,
  Linking,
  Share,
} from 'react-native';
import { colors } from '../theme/colors';
import { getReelById, markResultSeen } from '../services/storage';
import ReportCard from '../components/ReportCard';
import OfficialCheck from '../components/OfficialCheck';
import { canRetry } from '../services/errors';
import { askToolQuestion } from '../services/api';
import { trace } from '../services/trace';
import { shownVerdict, shownReport } from '../services/verdicts';

export default function ResultScreen({ route, navigation }) {
  const [reel, setReel] = useState(route?.params?.reel || null);

  // The reel this screen is SUPPOSED to show, from whichever param carried it.
  const wantedId = route?.params?.reel?.reelId || route?.params?.reelId || null;

  // Follow the route, not the first value it had.
  //
  // This screen used to fetch only `if (!reel)`. When a verdict notification
  // was tapped while ResultScreen was already open - from History, the Home
  // banner or an earlier notification - React Navigation reused the screen with
  // the new reelId, `reel` was still set from before, and the fetch never ran:
  // the user tapped "Verdict ready" for one post and read the report for
  // another. Re-sync whenever the wanted id differs from what is on screen.
  useEffect(() => {
    if (!wantedId) return;
    trace('result screen: wants ' + wantedId + ', showing ' + (reel ? reel.reelId : 'nothing'));
    if (reel && reel.reelId === wantedId) return;
    if (route?.params?.reel && route.params.reel.reelId === wantedId) {
      setReel(route.params.reel);
      return;
    }
    let isMounted = true;
    setReel(null); // show "Loading" rather than the previous post's report
    getReelById(wantedId)
      .then((data) => { if (data && isMounted) setReel(data); })
      .catch((e) => console.error('Error fetching reel:', e && e.message));
    return () => { isMounted = false; };
  }, [wantedId]);

  // Opening the report - from the notification, History or the Home banner -
  // is reading it, so the "verdict ready" banner must not reappear on Home.
  useEffect(() => {
    if (!reel || !reel.reelId) return;
    markResultSeen(reel.reelId);
  }, [reel && reel.reelId]);

  if (!reel) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.scrollContent}>
          <Text style={styles.techTitle}>Loading Fact Check...</Text>
        </View>
      </SafeAreaView>
    );
  }

  const getBadgeColor = (verdict) => {
    switch (verdict?.toUpperCase()) {
      case 'TRUE':
        return colors.verdictTrue;
      case 'PARTIALLY_TRUE':
        return colors.verdictPartial;
      case 'HYPE':
        return colors.verdictHype;
      case 'MISLEADING':
        return colors.verdictMisleading;
      case 'FAKE':
        return colors.verdictFake;
      default:
        return colors.verdictUnknown;
    }
  };

  const verdict = shownVerdict(reel);
  const confidence = verdict === reel.verdict ? reel.confidenceScore : null;
  const badgeColor = getBadgeColor(verdict);

  // The post this report is about, so the user can watch it again. The share
  // tracking query (?stkn=..., ?igsh=...) is dropped; the post path is enough.
  const postLink = String(reel.sourceUrl || '').split('?')[0];

  // The whole report as plain text - it used to share the title, verdict,
  // confidence and one summary line, which said nothing about WHY.
  const shareText = () => {
    const r = reel.report || {};
    const lines = [];
    const add = (s) => lines.push(s);
    add('Fact check: ' + (reel.techName || reel.title || 'Instagram post'));
    add('Verdict: ' + String(verdict || 'UNKNOWN').replace(/_/g, ' ') +
      (confidence ? ' (' + confidence + '% confidence)' : ''));
    if (postLink) add('Post: ' + postLink);
    const summary = r.factualReality || reel.factualReality || reel.summaryMarkdown;
    if (summary) { add(''); add(summary); }
    if ((r.claims || []).length) {
      add(''); add('What the post claims:');
      r.claims.forEach((c) => add('- ' + c));
    }
    if ((r.tools || []).length) {
      add(''); add('Tools checked:');
      r.tools.forEach((t) => {
        add('- ' + t.name + ' [' + (t.status || 'unverified') + ']' + (t.repo ? ' github.com/' + t.repo : ''));
        if (t.whatItDoes) add('  ' + t.whatItDoes);
        if (t.install) add('  Install: ' + t.install);
        if (t.caveat) add('  Note: ' + t.caveat);
      });
    }
    if ((r.otherTools || []).length) {
      add(''); add('Also mentioned: ' + r.otherTools.map((t) => t.name).join(', '));
    }
    if ((r.gotchas || []).length) {
      add(''); add('Gotchas:');
      r.gotchas.forEach((g) => add('- ' + g));
    }
    add(''); add('Checked with Assay');
    return lines.join('\n');
  };

  const handleShare = async () => {
    try {
      await Share.share({ message: shareText() });
    } catch (error) {
      console.error('Error sharing', error);
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Header Card */}
        <View style={styles.card}>
          <Text style={styles.techTitle}>{reel.techName || reel.title}</Text>
          <View style={styles.badgeRow}>
            <View style={[styles.badge, { borderColor: badgeColor, backgroundColor: badgeColor + '20' }]}>
              <Text style={[styles.badgeText, { color: badgeColor }]}>
                VERDICT: {verdict || 'UNKNOWN'}
              </Text>
            </View>
            {!!confidence && (
              <View style={[styles.badge, { borderColor: colors.accentBlue, backgroundColor: colors.accentBlue + '20', marginLeft: 10 }]}>
                <Text style={[styles.badgeText, { color: colors.accentBlue }]}>
                  🎯 {confidence}% Sure
                </Text>
              </View>
            )}
          </View>
          {/* No '@Creator' placeholder when the handle is unknown (Oct 13). */}
          <Text style={styles.authorText}>
            {/* Dec 22: a failed check showed "💰 Open Source" (the fallback when no price was read). The
                price tag now shows only when the check actually read one. */}
            {reel.author && !/^(creator|unknown)$/i.test(reel.author) ? '👤 @' + reel.author + (reel.pricingModel && !/^unknown$/i.test(reel.pricingModel) && !reel.failed ? ' • ' : '') : ''}
            {reel.pricingModel && !/^unknown$/i.test(reel.pricingModel) && !reel.failed ? '💰 ' + reel.pricingModel : ''}
          </Text>
          {!!postLink && (
            <TouchableOpacity onPress={() => Linking.openURL(postLink).catch(() => {})}>
              <Text style={styles.linkText} numberOfLines={1}>🔗 {postLink}</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Action Row */}
        <View style={styles.actionRow}>
          <TouchableOpacity
            style={[styles.actionButton, { backgroundColor: colors.surfaceLight, borderWidth: 1, borderColor: colors.cardBorder }]}
            onPress={handleShare}
          >
            <Text style={[styles.actionButtonText, { color: colors.textPrimary }]}>📤 Share</Text>
          </TouchableOpacity>

          {/* A failed check offers Retry instead of Ask AI - there is nothing to ask about (Oct 13). */}
          {reel.failed && reel.url && canRetry(reel.factualReality) ? (
            <TouchableOpacity
              style={[styles.actionButton, { backgroundColor: colors.accentCyan }]}
              onPress={() => navigation.navigate('Chat', { initialUrl: reel.url })}
            >
              <Text style={[styles.actionButtonText, { color: '#000' }]}>↻  Retry</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={[styles.actionButton, { backgroundColor: colors.accentCyan }]}
              onPress={() => navigation.navigate('Chat', { reel })}
            >
              <Text style={[styles.actionButtonText, { color: '#000' }]}>Ask AI</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* The structured report.
            This screen used to draw its own summary and a claims list, and the
            claims list read c.claim / c.isTrue / c.reasoning off `reel.claims`
            - which is stage 1's `claimed_features`, an array of plain STRINGS.
            Every row therefore rendered a red flag and no text, and the rest of
            the report - tools with repos, install commands, verified badges,
            gotchas and sources - was never on screen at all, because only
            ReportCard draws `reel.report` and this screen never imported it. */}
        {!!reel.searchNotice && (
          <TouchableOpacity
            style={[styles.card, { borderWidth: 1, borderColor: colors.verdictPartial }]}
            onPress={() => navigation.navigate('Settings')}
          >
            <Text style={[styles.summaryText, { color: colors.verdictPartial }]}>⚠️  {reel.searchNotice}</Text>
          </TouchableOpacity>
        )}
        {/* Dec 12: the card check (official pages, question by question). Computed since Nov 28, never shown. */}
        {reel.card ? <OfficialCheck card={reel.card} /> : null}
        {reel.report ? (
          <ReportCard
            report={shownReport(reel)}
            compact
            techName={reel.techName || reel.title}
            onAskTool={(tool) => navigation.navigate('Chat', { reel, initialQuery: askToolQuestion(tool) })}
          />
        ) : (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Analysis Summary</Text>
            <Text style={styles.summaryText}>
              {reel.summaryMarkdown || reel.factualReality || 'No report was saved for this reel.'}
            </Text>
            {/* History rows saved before the structured report existed keep
                their plain-string claims, so render them as plain strings. */}
            {Array.isArray(reel.claims) && reel.claims.length > 0 && (
              <View style={{ marginTop: 10 }}>
                {reel.claims.map((c, idx) => (
                  <Text key={idx} style={styles.summaryText}>
                    - {typeof c === 'string' ? c : (c && c.claim) || ''}
                  </Text>
                ))}
              </View>
            )}
          </View>
        )}

      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  scrollContent: {
    padding: 16,
    gap: 16,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: 16,
    padding: 16,
    borderColor: colors.cardBorder,
    borderWidth: 1,
  },
  techTitle: {
    fontSize: 22,
    fontWeight: 'bold',
    color: colors.textPrimary,
    marginBottom: 8,
  },
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
  },
  badge: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  badgeText: {
    fontWeight: 'bold',
    fontSize: 13,
  },
  authorText: {
    color: colors.textSecondary,
    fontSize: 12,
  },
  linkText: {
    color: colors.accentCyan,
    fontSize: 12,
    marginTop: 8,
    textDecorationLine: 'underline',
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
  },
  actionButton: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionButtonText: {
    color: '#FFF',
    fontWeight: 'bold',
    fontSize: 14,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: 'bold',
    color: colors.textPrimary,
    marginBottom: 8,
  },
  summaryText: {
    color: colors.textSecondary,
    fontSize: 13,
    lineHeight: 20,
  },
  claimItem: {
    backgroundColor: colors.surfaceLight,
    padding: 12,
    borderRadius: 10,
    marginTop: 8,
  },
  claimText: {
    color: colors.textPrimary,
    fontSize: 14,
    lineHeight: 20,
  },
  claimBold: {
    fontWeight: 'bold',
  },
  claimReason: {
    color: colors.textSecondary,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 4,
    marginLeft: 24,
  },
});
