import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { insertAtTop, useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import type { OptimisticLocalStore } from 'convex/browser';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Avatar } from '@/components/chat/avatar';
import { ScrollToBottomPill } from '@/components/assistant/scroll-to-bottom-pill';
import { ChatAssistantSheet } from '@/components/chat/chat-assistant-sheet';
import { Composer } from '@/components/chat/composer';
import { ConnectionBanner } from '@/components/chat/connection-banner';
import { DateSeparator } from '@/components/chat/date-separator';
import { DraftsPill } from '@/components/chat/drafts-pill';
import { FollowupSnackbar } from '@/components/chat/followup-snackbar';
import { MessageActionSheet } from '@/components/chat/message-action-sheet';
import { MessageBubble, type Reaction } from '@/components/chat/message-bubble';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { AppIcon } from '@/components/ui/app-icon';
import { KeyboardAvoidingContainer } from '@/components/ui/keyboard-avoiding-container';
import { useTheme } from '@/hooks/use-theme';
import { formatDateSeparator } from '@/lib/format';
import { useInstance } from '@/lib/instance';

import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';

type DeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'played' | 'error';
type Sender = 'contact' | 'user' | 'ai';

type ImageType =
  | 'payment'
  | 'receipt'
  | 'flyer'
  | 'server_error'
  | 'notice'
  | 'screenshot_text'
  | 'other';

type FlatMessage = {
  _id: Id<'messages'>;
  text: string;
  caption?: string;
  sender: Sender;
  timestamp?: number;
  deliveryStatus?: DeliveryStatus;
  participantPushName?: string;
  messageType: string;
  mediaMimeType?: string;
  mediaFileName?: string;
  mediaSeconds?: number;
  mediaPageCount?: number;
  isImportant?: boolean;
  needsReply?: boolean;
  isUrgent?: boolean;
  imageType?: ImageType;
  reactions?: Reaction[];
  mayHaveMeeting?: boolean;
};

type Row =
  | { kind: 'msg'; key: string; msg: FlatMessage; showParticipant: boolean }
  | { kind: 'date'; key: string; label: string };

/** Within this many px of the newest message counts as "at the bottom". */
const NEAR_BOTTOM_PX = 160;
const INITIAL_PAGE = 25;
const OLDER_PAGE = 40;

function newClientId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function isSameDay(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const da = new Date(a > 1e12 ? a : a * 1000);
  const db = new Date(b > 1e12 ? b : b * 1000);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

/**
 * Optimistic update for sendText: the message is on screen the instant Send is
 * tapped, then replaced by the real server row (pending → sent).
 */
function showSentMessageNow(
  localStore: OptimisticLocalStore,
  args: { contactId: Id<'contacts'>; text: string; clientId: string },
) {
  insertAtTop({
    paginatedQuery: api.messages.listForContact,
    argsToMatch: { contactId: args.contactId },
    localQueryStore: localStore,
    item: {
      _id: `optimistic:${args.clientId}` as Id<'messages'>,
      _creationTime: Date.now(),
      contactId: args.contactId,
      // Not rendered; the server row that replaces this one has the real values.
      instance: '',
      remoteJid: '',
      messageId: `local:${args.clientId}`,
      fromMe: true,
      messageType: 'conversation',
      text: args.text.trim(),
      timestamp: Math.floor(Date.now() / 1000),
      status: 'ready',
      deliveryStatus: 'pending',
      sentByAi: false,
      sender: 'user',
    },
  });
}

export default function ConversationScreen() {
  const { contactId } = useLocalSearchParams<{ contactId: string }>();
  const router = useRouter();
  const theme = useTheme();
  const instance = useInstance();
  const [activeMessageId, setActiveMessageId] = useState<Id<'messages'> | null>(null);
  const [activeImportant, setActiveImportant] = useState(false);
  const [activeMessageType, setActiveMessageType] = useState<string | undefined>(undefined);
  const [assistantOpen, setAssistantOpen] = useState(false);

  const validContactId =
    contactId && contactId !== '__demo__' ? (contactId as Id<'contacts'>) : null;

  const contact = useQuery(
    api.contacts.getContact,
    validContactId ? { contactId: validContactId } : 'skip',
  );

  const messagesQuery = usePaginatedQuery(
    api.messages.listForContact,
    validContactId ? { contactId: validContactId } : 'skip',
    { initialNumItems: INITIAL_PAGE },
  );

  // The message is on screen the instant Send is tapped: locally via this
  // optimistic insert, then for real from the server row (pending → sent).
  const sendMessage = useMutation(api.messages.sendText).withOptimisticUpdate(showSentMessageNow);
  const retrySend = useMutation(api.messages.retryOutgoing);
  const markRead = useMutation(api.contacts.markRead);

  useFocusEffect(
    useCallback(() => {
      if (validContactId) {
        void markRead({ contactId: validContactId });
      }
    }, [validContactId, markRead]),
  );

  const rows: Row[] = useMemo(() => {
    if (!messagesQuery.results) return [];
    const messages = messagesQuery.results;
    const result: Row[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const previous = messages[i + 1];
      const showParticipant =
        contact?.isGroup === true &&
        m.sender === 'contact' &&
        m.participantPushName !== undefined &&
        (!previous || previous.participantPushName !== m.participantPushName);
      result.push({
        kind: 'msg',
        key: `m:${m._id}`,
        msg: {
          _id: m._id as Id<'messages'>,
          text: m.text,
          caption: m.caption,
          sender: m.sender as Sender,
          timestamp: m.timestamp,
          deliveryStatus: m.deliveryStatus as DeliveryStatus | undefined,
          participantPushName: m.participantPushName,
          messageType: m.messageType,
          mediaMimeType: m.mediaMimeType,
          mediaFileName: m.mediaFileName,
          mediaSeconds: m.mediaSeconds,
          mediaPageCount: m.mediaPageCount,
          isImportant: m.isImportant,
          needsReply: m.needsReply,
          isUrgent: m.isUrgent,
          imageType: m.imageType,
          reactions: m.reactions,
          mayHaveMeeting: m.isMeeting === true || m.category === 'meeting',
        },
        showParticipant,
      });
      if (!previous || !isSameDay(previous.timestamp, m.timestamp)) {
        result.push({
          kind: 'date',
          key: `d:${m._id}`,
          label: formatDateSeparator(m.timestamp),
        });
      }
    }
    return result;
  }, [messagesQuery.results, contact?.isGroup]);
  const chronologicalRows = useMemo(() => [...rows].reverse(), [rows]);

  // --- Keeping the newest message in view -------------------------------------
  const listRef = useRef<FlashListRef<Row>>(null);
  const nearBottomRef = useRef(true);
  const [nearBottom, setNearBottom] = useState(true);
  const [unseen, setUnseen] = useState(0);

  const scrollToLatest = useCallback((animated = true) => {
    listRef.current?.scrollToEnd({ animated });
    setUnseen(0);
  }, []);

  const handleScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distance = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    const isNear = distance < NEAR_BOTTOM_PX;
    if (isNear !== nearBottomRef.current) {
      nearBottomRef.current = isNear;
      setNearBottom(isNear);
      if (isNear) setUnseen(0);
    }
  }, []);

  // React to a new newest message (not to older pages loading above).
  const newest = messagesQuery.results[0];
  const newestKey = newest ? `${newest._id}` : null;
  const lastNewestKey = useRef<string | null>(null);
  useEffect(() => {
    const previous = lastNewestKey.current;
    lastNewestKey.current = newestKey;
    if (!newest || previous === null || previous === newestKey) return;
    if (newest.sender !== 'contact' || nearBottomRef.current) {
      // Mine always scrolls into view; theirs does when I'm already at the bottom.
      requestAnimationFrame(() => scrollToLatest(true));
    } else {
      setUnseen((n) => n + 1);
    }
  }, [newestKey, newest, scrollToLatest]);

  const handleSend = async (text: string) => {
    if (!validContactId) return;
    nearBottomRef.current = true;
    await sendMessage({ contactId: validContactId, text, clientId: newClientId() });
  };

  const handleRetry = useCallback(
    (id: Id<'messages'>) => {
      void retrySend({ messageId: id });
    },
    [retrySend],
  );

  const handleLongPress = useCallback(
    (id: Id<'messages'>) => {
      // The local placeholder shown while sending has no server row yet.
      if (id.startsWith('optimistic:')) return;
      const found = messagesQuery.results?.find((m) => m._id === id);
      setActiveImportant(found?.isImportant === true);
      setActiveMessageType(found?.messageType);
      setActiveMessageId(id);
    },
    [messagesQuery.results],
  );

  if (!validContactId) {
    return (
      <ThemedView style={styles.container}>
        <SafeAreaView style={styles.safe}>
          <Header onBack={() => router.back()} title="Conversation" />
          <View style={styles.center}>
            <ThemedText type="smallBold">Demo route</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Tap a real chat to load a conversation.
            </ThemedText>
          </View>
        </SafeAreaView>
      </ThemedView>
    );
  }

  return (
    <ThemedView style={styles.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <KeyboardAvoidingContainer style={styles.safe}>
        <SafeAreaView style={styles.safe}>
          <Header
            onBack={() => router.back()}
            title={contact?.displayName ?? '…'}
            subtitle={contact?.isGroup ? `${contact.groupSize ?? ''} members`.trim() : undefined}
            avatarName={contact?.displayName}
            avatarUrl={contact?.avatarUrl ?? undefined}
            isGroup={contact?.isGroup}
            rightSlot={
              <View style={styles.headerRight}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Open Assistant copilot"
                  onPress={() => setAssistantOpen(true)}
                  hitSlop={10}
                  style={({ pressed }) => [
                    styles.sparkleBtn,
                    {
                      backgroundColor: theme.aiAccent,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <AppIcon name="sparkles" tintColor="#FFFFFF" size={17} />
                </Pressable>
                <DraftsPill instance={instance} contactId={validContactId} />
              </View>
            }
            onTapHeader={() =>
              router.push({
                pathname: '/contact/[contactId]',
                params: { contactId: validContactId },
              })
            }
          />
          <ConnectionBanner instance={instance} />
          {messagesQuery.status === 'LoadingFirstPage' ? (
            <View style={styles.center}>
              <ActivityIndicator color={theme.primary} />
            </View>
          ) : rows.length === 0 ? (
            <View style={styles.center}>
              <ThemedText type="small" themeColor="textSecondary">
                No messages yet. Say hi.
              </ThemedText>
            </View>
          ) : (
            <View style={styles.listWrap}>
              <FlashList
                ref={listRef}
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
                keyboardShouldPersistTaps="handled"
                data={chronologicalRows}
                keyExtractor={(item) => item.key}
                contentContainerStyle={styles.listContent}
                maintainVisibleContentPosition={{
                  startRenderingFromBottom: true,
                  autoscrollToBottomThreshold: NEAR_BOTTOM_PX,
                }}
                onScroll={handleScroll}
                scrollEventThrottle={64}
                onStartReachedThreshold={0.5}
                onStartReached={() => {
                  if (messagesQuery.status === 'CanLoadMore') {
                    messagesQuery.loadMore(OLDER_PAGE);
                  }
                }}
                ListHeaderComponent={
                  messagesQuery.status === 'LoadingMore' ? (
                    <View style={styles.olderSpinner}>
                      <ActivityIndicator color={theme.primary} />
                    </View>
                  ) : null
                }
                renderItem={({ item }) => {
                  if (item.kind === 'date') {
                    return <DateSeparator label={item.label} />;
                  }
                  return (
                    <MessageBubble
                      messageId={item.msg._id}
                      text={item.msg.text}
                      caption={item.msg.caption}
                      messageType={item.msg.messageType}
                      sender={item.msg.sender}
                      timestamp={item.msg.timestamp}
                      deliveryStatus={item.msg.deliveryStatus}
                      showParticipant={item.showParticipant}
                      participantPushName={item.msg.participantPushName}
                      mediaMimeType={item.msg.mediaMimeType}
                      mediaFileName={item.msg.mediaFileName}
                      mediaSeconds={item.msg.mediaSeconds}
                      mediaPageCount={item.msg.mediaPageCount}
                      isImportant={item.msg.isImportant}
                      needsReply={item.msg.needsReply}
                      isUrgent={item.msg.isUrgent}
                      imageType={item.msg.imageType}
                      reactions={item.msg.reactions}
                      mayHaveMeeting={item.msg.mayHaveMeeting}
                      onLongPress={handleLongPress}
                      onRetry={handleRetry}
                    />
                  );
                }}
              />
              <ScrollToBottomPill
                visible={!nearBottom}
                newMessageCount={unseen}
                onPress={() => scrollToLatest(true)}
              />
            </View>
          )}
          <FollowupSnackbar contactId={validContactId} />
          <Composer onSend={handleSend} />
        </SafeAreaView>
      </KeyboardAvoidingContainer>
      <MessageActionSheet
        visible={activeMessageId !== null}
        messageId={activeMessageId}
        isImportant={activeImportant}
        messageType={activeMessageType}
        onClose={() => setActiveMessageId(null)}
      />
      <ChatAssistantSheet
        visible={assistantOpen}
        contactId={validContactId}
        isGroup={contact?.isGroup === true}
        onClose={() => setAssistantOpen(false)}
      />
    </ThemedView>
  );
}

function Header(props: {
  onBack: () => void;
  title: string;
  subtitle?: string;
  avatarName?: string;
  avatarUrl?: string;
  isGroup?: boolean;
  rightSlot?: React.ReactNode;
  onTapHeader?: () => void;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.header, { borderBottomColor: theme.border }]}>
      <Pressable onPress={props.onBack} hitSlop={12} style={styles.backButton}>
        <AppIcon name="back" tintColor={theme.primary} size={22} />
      </Pressable>
      <Pressable
        onPress={props.onTapHeader}
        style={styles.headerCenter}
        disabled={!props.onTapHeader}
      >
        <Avatar
          name={props.avatarName}
          isGroup={props.isGroup}
          size={36}
          imageUrl={props.avatarUrl}
        />
        <View style={{ flex: 1 }}>
          <ThemedText type="smallBold" numberOfLines={1}>
            {props.title}
          </ThemedText>
          {props.subtitle ? (
            <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
              {props.subtitle}
            </ThemedText>
          ) : null}
        </View>
      </Pressable>
      {props.rightSlot ?? null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  safe: {
    flex: 1,
    width: '100%',
    maxWidth: 960,
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backButton: { padding: 8 },
  headerCenter: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  sparkleBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sparkleText: { color: '#FFFFFF', fontSize: 16, fontWeight: '700' },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    padding: 24,
  },
  listContent: { paddingVertical: 12 },
  listWrap: { flex: 1 },
  olderSpinner: { paddingVertical: 12, alignItems: 'center' },
});
