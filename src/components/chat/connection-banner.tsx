import { useAction, useConvexConnectionState, useQuery } from 'convex/react';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/hooks/use-theme';

import { api } from '../../../convex/_generated/api';

function formatAgo(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}

/** Lost the live link to the backend for more than a moment (not just a blip). */
function useServerOffline(): boolean {
  const state = useConvexConnectionState();
  const offline = state.hasEverConnected && !state.isWebSocketConnected;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!offline) return;
    const timer = setTimeout(() => setShown(true), 3000);
    return () => {
      clearTimeout(timer);
      setShown(false);
    };
  }, [offline]);
  return offline && shown;
}

/**
 * Shows up only when delivery is broken: the app has lost its live connection
 * to the backend, or WhatsApp delivery itself is broken, so an outage is noticed in
 * minutes instead of days. Two cases: the WhatsApp session itself has gone
 * quiet (nothing we can recover; reconnect it), or the webhook points elsewhere
 * (messages still arrive via the catch-up sync, just a few minutes late).
 */
export function ConnectionBanner({ instance }: { instance: string }) {
  const theme = useTheme();
  const health = useQuery(api.messageSync.getDeliveryHealth, { instance });
  const repairWebhook = useAction(api.messageSync.repairWebhook);
  const reconnect = useAction(api.messageSync.reconnectWhatsApp);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const serverOffline = useServerOffline();

  if (serverOffline) {
    return (
      <View
        style={[
          styles.banner,
          { backgroundColor: theme.backgroundElement, borderColor: theme.border },
        ]}
        accessibilityRole="alert"
      >
        <View style={styles.textCol}>
          <Text style={[styles.message, { color: theme.text }]}>
            Reconnecting… messages will catch up automatically.
          </Text>
        </View>
        <ActivityIndicator size="small" color={theme.primary} />
      </View>
    );
  }

  if (!health) return null;
  const stale = health.connectionLooksStale;
  if (!stale && health.webhookOk) return null;

  const silentFor =
    health.lastEvolutionMessageAt !== null
      ? health.checkedAt - health.lastEvolutionMessageAt
      : null;
  const message = stale
    ? health.connectionState && health.connectionState !== 'open'
      ? `WhatsApp is disconnected (${health.connectionState}). New messages won't arrive until it reconnects.`
      : `No WhatsApp messages received${silentFor !== null ? ` in ${formatAgo(silentFor)}` : ''}. The connection may be stuck.`
    : 'Live delivery is off. New messages may take a couple of minutes to appear.';
  const buttonLabel = stale ? 'Reconnect' : 'Fix';

  const onPress = async () => {
    setBusy(true);
    setNote(null);
    try {
      if (stale) {
        const res = await reconnect({});
        setNote(
          res.ok
            ? 'Reconnecting… this can take a minute. If it keeps failing, re-scan the QR code in Evolution.'
            : `Reconnect failed (${res.status}). Re-scan the QR code in Evolution.`,
        );
      } else {
        await repairWebhook({});
      }
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      style={[
        styles.banner,
        { backgroundColor: theme.backgroundElement, borderColor: theme.danger },
      ]}
      accessibilityRole="alert"
    >
      <View style={styles.textCol}>
        <Text style={[styles.message, { color: theme.text }]}>{message}</Text>
        {note ? <Text style={[styles.note, { color: theme.textSecondary }]}>{note}</Text> : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={buttonLabel}
        disabled={busy}
        onPress={onPress}
        style={({ pressed }) => [
          styles.button,
          { backgroundColor: theme.primary, opacity: pressed || busy ? 0.7 : 1 },
        ]}
      >
        {busy ? (
          <ActivityIndicator size="small" color={theme.primaryText} />
        ) : (
          <Text style={[styles.buttonText, { color: theme.primaryText }]}>{buttonLabel}</Text>
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  textCol: { flex: 1, gap: 4 },
  message: { fontSize: 13, fontWeight: '600' },
  note: { fontSize: 12 },
  button: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    minWidth: 84,
    alignItems: 'center',
  },
  buttonText: { fontSize: 13, fontWeight: '700' },
});
