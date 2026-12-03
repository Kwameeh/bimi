import { v } from 'convex/values';
import { paginationOptsValidator } from 'convex/server';
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
} from './_generated/server';
import { internal } from './_generated/api';
import type { Id, Doc } from './_generated/dataModel';
import { refreshChatState, refreshChatStateIfLatest } from './chatState';
import { isLidJid, phoneFromJid, rememberLid, resolveChat } from './contactResolution';
import {
  listAutomaticMessagesForContact,
  listAutomaticMessagesForInstance,
} from './messageProcessingPolicy';

const statusValidator = v.union(
  v.literal('ready'),
  v.literal('processing'),
  v.literal('failed'),
  v.literal('skipped'),
);

type IncomingMessageMode = 'save_and_process' | 'save_only' | 'ignore';

function savedWithoutAiText(messageType: string, fileName?: string): string {
  if (messageType === 'imageMessage') return '[Image received — saved without AI analysis]';
  if (messageType === 'audioMessage') return '[Voice note received — saved without AI analysis]';
  if (messageType === 'documentMessage') {
    return `[Document: ${fileName ?? 'unknown'} — saved without AI analysis]`;
  }
  return `[${messageType} received — saved without AI analysis]`;
}

function normalizePhone(value: string): string | undefined {
  const phone = value.split('@')[0]?.replace(/\D/g, '');
  return phone && phone.length >= 7 ? phone : undefined;
}

function getDisplayName(args: {
  pushName?: string;
  normalizedPhone?: string;
  remoteJid: string;
}): string {
  return args.pushName ?? args.normalizedPhone ?? args.remoteJid;
}

export const ingestMessage = internalMutation({
  args: {
    instance: v.string(),
    remoteJid: v.string(),
    remoteJidAlt: v.optional(v.string()),
    messageId: v.string(),
    fromMe: v.boolean(),
    messageType: v.string(),
    text: v.string(),
    caption: v.optional(v.string()),
    status: statusValidator,
    pushName: v.optional(v.string()),
    timestamp: v.optional(v.number()),
    mediaMimeType: v.optional(v.string()),
    mediaFileName: v.optional(v.string()),
    mediaSeconds: v.optional(v.number()),
    mediaPageCount: v.optional(v.number()),
    mediaFileLength: v.optional(v.number()),
    participant: v.optional(v.string()),
    participantPushName: v.optional(v.string()),
    mentionedJids: v.optional(v.array(v.string())),
    quotedMessageId: v.optional(v.string()),
    quotedParticipant: v.optional(v.string()),
    owner: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existingMessage = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_messageId', (q) =>
        q.eq('instance', args.instance).eq('messageId', args.messageId),
      )
      .first();

    if (existingMessage) {
      return {
        contactId: existingMessage.contactId,
        messageId: existingMessage._id,
        deduped: true as const,
        ignored: false as const,
        incomingMessageMode:
          existingMessage.processingModeAtIngest === 'manual_only'
            ? ('save_only' as const)
            : ('save_and_process' as const),
      };
    }

    const { canonicalRemoteJid, lidJid, existingContact } = await resolveChat(ctx, args);
    const isGroup = canonicalRemoteJid.endsWith('@g.us');
    const normalizedPhone = isGroup ? undefined : phoneFromJid(canonicalRemoteJid);
    const displayName = isGroup
      ? canonicalRemoteJid
      : getDisplayName({
          pushName: args.fromMe ? undefined : args.pushName,
          normalizedPhone,
          remoteJid: canonicalRemoteJid,
        });

    if (existingContact) {
      await rememberLid(ctx, existingContact, lidJid);
    }

    // The echo of a message sent from this app: claim the pending row the app
    // already shows instead of adding a second copy.
    if (args.fromMe && existingContact) {
      const pending = await findPendingOutgoing(ctx, existingContact._id, args.text);
      if (pending) {
        await ctx.db.patch(pending._id, {
          messageId: args.messageId,
          deliveryStatus:
            pending.deliveryStatus === 'pending' || pending.deliveryStatus === 'error'
              ? 'sent'
              : pending.deliveryStatus,
          sendError: undefined,
        });
        await refreshChatState(ctx, existingContact._id);
        return {
          contactId: existingContact._id,
          messageId: pending._id,
          deduped: true as const,
          ignored: false as const,
          incomingMessageMode: 'save_and_process' as const,
        };
      }
    }

    const incomingMessageMode: IncomingMessageMode = args.fromMe
      ? 'save_and_process'
      : (existingContact?.incomingMessageMode ?? 'save_and_process');
    if (!args.fromMe && incomingMessageMode === 'ignore' && existingContact) {
      return {
        contactId: existingContact._id,
        messageId: null,
        deduped: false as const,
        ignored: true as const,
        incomingMessageMode,
      };
    }

    const processingModeAtIngest =
      incomingMessageMode === 'save_only' ? ('manual_only' as const) : ('automatic' as const);
    const automaticProcessing = processingModeAtIngest === 'automatic';

    let contactId: Id<'contacts'>;
    let shouldRefreshGroupInfo = false;
    if (existingContact) {
      contactId = existingContact._id;
      const patch: Record<string, unknown> = {};
      // On a message I sent, pushName is my own name, not the contact's.
      if (!isGroup && !args.fromMe && args.pushName && args.pushName !== existingContact.pushName) {
        patch.pushName = args.pushName;
      }
      if (
        existingContact.remoteJid !== canonicalRemoteJid &&
        !(isLidJid(canonicalRemoteJid) && !isLidJid(existingContact.remoteJid))
      ) {
        patch.remoteJid = canonicalRemoteJid;
      }
      if (
        !existingContact.displayName ||
        existingContact.displayName === existingContact.remoteJid
      ) {
        patch.displayName = displayName;
      }
      if (!isGroup && normalizedPhone && normalizedPhone !== existingContact.normalizedPhone) {
        patch.normalizedPhone = normalizedPhone;
        patch.phoneNumber = normalizedPhone;
      }
      if (!existingContact.source) {
        patch.source = 'whatsapp';
      }
      if (
        !isGroup &&
        !existingContact.deviceContactId &&
        existingContact.syncStatus !== 'pending_phone_create'
      ) {
        patch.syncStatus = 'pending_phone_create';
        patch.syncUpdatedAt = Date.now();
      }
      if (isGroup && existingContact.isGroup !== true) {
        patch.isGroup = true;
      }
      if (isGroup && existingContact.lastMessageAt === undefined && !existingContact.groupSubject) {
        shouldRefreshGroupInfo = true;
      }
      if (args.timestamp !== undefined) {
        const ts = args.timestamp;
        if (existingContact.lastMessageAt === undefined || ts > existingContact.lastMessageAt) {
          patch.lastMessageAt = ts;
        }
        if (
          automaticProcessing &&
          (existingContact.lastAutomaticMessageAt === undefined ||
            ts > existingContact.lastAutomaticMessageAt)
        ) {
          patch.lastAutomaticMessageAt = ts;
        }
      }
      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(contactId, patch);
      }
    } else {
      contactId = await ctx.db.insert('contacts', {
        instance: args.instance,
        remoteJid: canonicalRemoteJid,
        phoneNumber: isGroup ? undefined : normalizedPhone,
        normalizedPhone: isGroup ? undefined : normalizedPhone,
        displayName,
        pushName: isGroup || args.fromMe ? undefined : args.pushName,
        lidJid: isLidJid(canonicalRemoteJid) ? undefined : lidJid,
        source: 'whatsapp',
        syncStatus: isGroup ? undefined : 'pending_phone_create',
        syncUpdatedAt: Date.now(),
        lastMessageAt: args.timestamp,
        lastAutomaticMessageAt: automaticProcessing ? args.timestamp : undefined,
        isGroup: isGroup || undefined,
      });
      shouldRefreshGroupInfo = isGroup;
      if (lidJid && !isLidJid(canonicalRemoteJid)) {
        const created = await ctx.db.get(contactId);
        if (created) await rememberLid(ctx, created, lidJid);
      }
      // Pull the profile picture for a brand-new chat right away, rather than
      // leaving it on initials until the next avatar sweep.
      await ctx.scheduler.runAfter(0, internal.contacts.refreshAvatarInternal, {
        contactId,
      });
    }

    if (shouldRefreshGroupInfo) {
      await ctx.scheduler.runAfter(0, internal.contacts.refreshGroupInfoInternal, { contactId });
    }

    const isSaveOnlyMedia =
      !args.fromMe &&
      processingModeAtIngest === 'manual_only' &&
      args.messageType !== 'conversation' &&
      args.messageType !== 'extendedTextMessage';
    const insertedId = await ctx.db.insert('messages', {
      contactId,
      instance: args.instance,
      remoteJid: canonicalRemoteJid,
      messageId: args.messageId,
      fromMe: args.fromMe,
      messageType: args.messageType,
      text: isSaveOnlyMedia ? savedWithoutAiText(args.messageType, args.mediaFileName) : args.text,
      caption: args.caption,
      pushName: args.pushName,
      timestamp: args.timestamp,
      status: isSaveOnlyMedia ? 'skipped' : args.status,
      processingModeAtIngest,
      mediaMimeType: args.mediaMimeType,
      mediaFileName: args.mediaFileName,
      mediaSeconds: args.mediaSeconds,
      mediaPageCount: args.mediaPageCount,
      mediaFileLength: args.mediaFileLength,
      deliveryStatus: args.fromMe ? 'sent' : 'delivered',
      participant: args.participant,
      participantPushName: args.participantPushName,
      mentionedJids: args.mentionedJids,
      quotedMessageId: args.quotedMessageId,
      quotedParticipant: args.quotedParticipant,
    });

    if (args.fromMe) {
      const pref = await ctx.db
        .query('userPreferences')
        .withIndex('by_instance', (q) => q.eq('instance', args.instance))
        .unique();
      if (!pref?.ownerJid) {
        // Best-effort owner detection from the webhook payload.
        const ownerJid = args.owner && args.owner.length > 0 ? args.owner : undefined;
        if (ownerJid) {
          const ownerPhone = normalizePhone(ownerJid);
          if (pref) {
            await ctx.db.patch(pref._id, {
              ownerJid,
              ownerPhone,
              ownerName: pref.ownerName ?? args.pushName,
            });
          } else {
            await ctx.db.insert('userPreferences', {
              instance: args.instance,
              defaultTone: 'casual',
              ownerJid,
              ownerPhone,
              ownerName: args.pushName,
            });
          }
        }
      }
    }

    // Refresh after the burst settles so both the user's latest wording and
    // the contact's response can shape this conversation's style profile.
    if (automaticProcessing) {
      await ctx.scheduler.runAfter(5 * 60 * 1000, internal.replyStyle.refreshForContactInternal, {
        instance: args.instance,
        contactId,
      });
    }

    await refreshChatState(ctx, contactId);

    return {
      contactId,
      messageId: insertedId,
      deduped: false as const,
      ignored: false as const,
      incomingMessageMode,
    };
  },
});

export const updateDeliveryStatus = internalMutation({
  args: {
    instance: v.string(),
    messageId: v.string(),
    deliveryStatus: v.union(
      v.literal('pending'),
      v.literal('sent'),
      v.literal('delivered'),
      v.literal('read'),
      v.literal('played'),
      v.literal('error'),
    ),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_messageId', (q) =>
        q.eq('instance', args.instance).eq('messageId', args.messageId),
      )
      .first();
    if (!existing) return null;
    // Receipts can arrive out of order; never move a tick backwards.
    const rank = { pending: 0, error: 0, sent: 1, delivered: 2, read: 3, played: 4 } as const;
    if (existing.deliveryStatus && rank[existing.deliveryStatus] > rank[args.deliveryStatus]) {
      return existing._id;
    }
    await ctx.db.patch(existing._id, { deliveryStatus: args.deliveryStatus });
    // The chat list renders read/delivered ticks for the latest message only.
    await refreshChatStateIfLatest(ctx, { ...existing, deliveryStatus: args.deliveryStatus });
    return existing._id;
  },
});

export const applyReaction = internalMutation({
  args: {
    instance: v.string(),
    targetMessageId: v.string(),
    emoji: v.string(),
    fromMe: v.boolean(),
    participant: v.optional(v.string()),
    remoteJid: v.optional(v.string()),
    pushName: v.optional(v.string()),
    timestamp: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_messageId', (q) =>
        q.eq('instance', args.instance).eq('messageId', args.targetMessageId),
      )
      .unique();

    if (!existing) {
      return { success: false, reason: 'message_not_found' as const };
    }

    const isGroup = existing.remoteJid.endsWith('@g.us');
    const currentReactions = existing.reactions ?? [];

    const matchesReactor = (r: { fromMe: boolean; participant?: string }) => {
      if (args.fromMe) {
        return r.fromMe === true;
      }
      if (r.fromMe) {
        return false;
      }
      if (isGroup && args.participant) {
        return r.participant === args.participant;
      }
      return true;
    };

    const trimmedEmoji = args.emoji.trim();
    let nextReactions;

    if (trimmedEmoji.length === 0) {
      nextReactions = currentReactions.filter((r) => !matchesReactor(r));
    } else {
      nextReactions = [
        ...currentReactions.filter((r) => !matchesReactor(r)),
        {
          emoji: trimmedEmoji,
          fromMe: args.fromMe,
          participant: args.participant,
          pushName: args.pushName,
          timestamp: args.timestamp ?? Math.floor(Date.now() / 1000),
        },
      ];
    }

    await ctx.db.patch(existing._id, { reactions: nextReactions });
    return {
      success: true,
      messageId: existing._id,
      count: nextReactions.length,
    };
  },
});

export const cleanupReactionMessages = internalMutation({
  args: {
    instance: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const query = args.instance
      ? ctx.db
          .query('messages')
          .withIndex('by_instance_and_timestamp', (q) => q.eq('instance', args.instance!))
      : ctx.db.query('messages');

    const dummyMessages = (await query.take(500)).filter(
      (m) =>
        m.messageType === 'reactionMessage' ||
        m.text.includes('[reactionMessage received') ||
        m.text.includes('reactionMessage received — not handled'),
    );

    for (const m of dummyMessages) {
      await ctx.db.delete(m._id);
      await refreshChatState(ctx, m.contactId);
    }

    return { deleted: dummyMessages.length };
  },
});

export const attachMediaStorageId = internalMutation({
  args: {
    messageId: v.id('messages'),
    storageId: v.id('_storage'),
    fetchStatus: v.union(v.literal('ready'), v.literal('failed')),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.messageId, {
      mediaStorageId: args.storageId,
      mediaFetchStatus: args.fetchStatus,
    });
    return null;
  },
});

export const markMediaFetchStatus = internalMutation({
  args: {
    messageId: v.id('messages'),
    fetchStatus: v.union(v.literal('pending'), v.literal('failed')),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.messageId, { mediaFetchStatus: args.fetchStatus });
    return null;
  },
});

export const setProcessingResult = internalMutation({
  args: {
    messageId: v.id('messages'),
    status: statusValidator,
    text: v.optional(v.string()),
    processingError: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const patch: Record<string, unknown> = { status: args.status };
    if (args.text !== undefined) patch.text = args.text;
    if (args.processingError !== undefined) patch.processingError = args.processingError;
    await ctx.db.patch(args.messageId, patch);
    // Transcription and OCR rewrite the message text after ingest.
    const updated = await ctx.db.get(args.messageId);
    if (updated) await refreshChatStateIfLatest(ctx, updated);
    return null;
  },
});

export const setImageClassificationInternal = internalMutation({
  args: {
    messageId: v.id('messages'),
    imageType: v.optional(
      v.union(
        v.literal('payment'),
        v.literal('receipt'),
        v.literal('flyer'),
        v.literal('server_error'),
        v.literal('notice'),
        v.literal('screenshot_text'),
        v.literal('other'),
      ),
    ),
    extractedFields: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const patch: Record<string, unknown> = {};
    if (args.imageType !== undefined) patch.imageType = args.imageType;
    if (args.extractedFields !== undefined) patch.extractedFields = args.extractedFields;
    if (Object.keys(patch).length === 0) return null;
    await ctx.db.patch(args.messageId, patch);
    return null;
  },
});

export const setExtractedFieldsInternal = internalMutation({
  args: {
    messageId: v.id('messages'),
    extractedFields: v.any(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.messageId, { extractedFields: args.extractedFields });
    return null;
  },
});

export const getMessageForProcessing = internalQuery({
  args: { messageId: v.id('messages') },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.messageId);
  },
});

export const getMessageForAutomaticProcessing = internalQuery({
  args: { messageId: v.id('messages') },
  handler: async (ctx, args) => {
    const message = await ctx.db.get(args.messageId);
    return message?.processingModeAtIngest === 'manual_only' ? null : message;
  },
});

/** Outgoing rows the app shows before WhatsApp has confirmed them. */
const LOCAL_ID_PREFIX = 'local:';
/** How long an unconfirmed row can still be claimed by its WhatsApp echo. */
const ECHO_MATCH_WINDOW_SEC = 10 * 60;

async function findPendingOutgoing(
  ctx: MutationCtx,
  contactId: Id<'contacts'>,
  text: string,
): Promise<Doc<'messages'> | null> {
  const sinceSec = Math.floor(Date.now() / 1000) - ECHO_MATCH_WINDOW_SEC;
  const recent = await ctx.db
    .query('messages')
    .withIndex('by_contact_and_timestamp', (q) =>
      q.eq('contactId', contactId).gte('timestamp', sinceSec),
    )
    .order('desc')
    .take(30);
  // Oldest match first, so two identical texts sent back to back pair up in order.
  return (
    recent
      .slice()
      .reverse()
      .find(
        (m) => m.fromMe && m.messageId.startsWith(LOCAL_ID_PREFIX) && m.text.trim() === text.trim(),
      ) ?? null
  );
}

/** Contact bookkeeping and follow-up work once an outgoing message exists. */
async function afterOutgoingRecorded(
  ctx: MutationCtx,
  args: {
    rowId: Id<'messages'>;
    contactId: Id<'contacts'>;
    instance: string;
    sentByAi: boolean;
    timestamp: number;
  },
) {
  const contact = await ctx.db.get(args.contactId);
  if (contact) {
    const patch: Record<string, unknown> = {
      lastUserMessageAt: Date.now(),
      lastAutomaticMessageAt: args.timestamp,
    };
    if (contact.lastMessageAt === undefined || args.timestamp > contact.lastMessageAt) {
      patch.lastMessageAt = args.timestamp;
    }
    await ctx.db.patch(args.contactId, patch);
  }

  if (!args.sentByAi) {
    await ctx.scheduler.runAfter(0, internal.followups.detectFollowupInternal, {
      messageId: args.rowId,
    });
    await ctx.scheduler.runAfter(0, internal.replyStyle.refreshForContactInternal, {
      instance: args.instance,
      contactId: args.contactId,
    });
  }

  await ctx.scheduler.runAfter(0, internal.memoryExtraction.extractMemoriesInternal, {
    messageId: args.rowId,
    direction: 'outgoing',
  });

  await refreshChatState(ctx, args.contactId);
}

/**
 * If the WhatsApp echo of a message we sent was filed under another chat
 * (an `@lid` duplicate), move it to the chat it was sent from.
 */
async function claimForContact(
  ctx: MutationCtx,
  row: Doc<'messages'>,
  contactId: Id<'contacts'>,
): Promise<void> {
  if (row.contactId === contactId) return;
  const [from, into] = await Promise.all([ctx.db.get(row.contactId), ctx.db.get(contactId)]);
  if (!into) return;
  await ctx.db.patch(row._id, { contactId, remoteJid: into.remoteJid });
  if (from && isLidJid(from.remoteJid)) {
    await rememberLid(ctx, into, from.remoteJid);
  } else if (from) {
    await refreshChatState(ctx, from._id);
  }
}

export const recordOutgoing = internalMutation({
  args: {
    instance: v.string(),
    remoteJid: v.string(),
    contactId: v.id('contacts'),
    messageId: v.string(),
    text: v.string(),
    sentByAi: v.boolean(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_messageId', (q) =>
        q.eq('instance', args.instance).eq('messageId', args.messageId),
      )
      .first();

    if (existing) {
      await claimForContact(ctx, existing, args.contactId);
      await ctx.db.patch(existing._id, {
        sentByAi: args.sentByAi,
        deliveryStatus: existing.deliveryStatus ?? 'sent',
      });
      await refreshChatState(ctx, args.contactId);
      return existing._id;
    }

    const now = Math.floor(Date.now() / 1000);
    const insertedId = await ctx.db.insert('messages', {
      contactId: args.contactId,
      instance: args.instance,
      remoteJid: args.remoteJid,
      messageId: args.messageId,
      fromMe: true,
      messageType: 'conversation',
      text: args.text,
      timestamp: now,
      status: 'ready',
      processingModeAtIngest: 'automatic',
      sentByAi: args.sentByAi,
      deliveryStatus: 'sent',
    });

    await afterOutgoingRecorded(ctx, {
      rowId: insertedId,
      contactId: args.contactId,
      instance: args.instance,
      sentByAi: args.sentByAi,
      timestamp: now,
    });

    return insertedId;
  },
});

// --- Outbox: messages typed in the app ------------------------------------------
// The row is written first, so the message is on screen (on every device) the
// moment Send is tapped. Delivery to WhatsApp runs in the background and the
// row's deliveryStatus tells the UI how it went: pending → sent, or error.

const MAX_SEND_ATTEMPTS = 2;

export const sendText = mutation({
  args: {
    contactId: v.id('contacts'),
    text: v.string(),
    /** Client-generated id: makes retries of the same tap idempotent. */
    clientId: v.string(),
  },
  handler: async (ctx, args): Promise<Id<'messages'>> => {
    const text = args.text.trim();
    if (text.length === 0) throw new Error('Cannot send an empty message');
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(args.clientId)) throw new Error('Invalid clientId');
    const contact = await ctx.db.get(args.contactId);
    if (!contact) throw new Error('Contact not found');

    const localId = `${LOCAL_ID_PREFIX}${args.clientId}`;
    const already = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_messageId', (q) =>
        q.eq('instance', contact.instance).eq('messageId', localId),
      )
      .first();
    if (already) return already._id;

    const now = Math.floor(Date.now() / 1000);
    const rowId = await ctx.db.insert('messages', {
      contactId: contact._id,
      instance: contact.instance,
      remoteJid: contact.remoteJid,
      messageId: localId,
      fromMe: true,
      messageType: 'conversation',
      text,
      timestamp: now,
      status: 'ready',
      processingModeAtIngest: 'automatic',
      sentByAi: false,
      deliveryStatus: 'pending',
    });
    if (contact.lastMessageAt === undefined || now > contact.lastMessageAt) {
      await ctx.db.patch(contact._id, { lastMessageAt: now });
    }
    await refreshChatState(ctx, contact._id);
    await ctx.scheduler.runAfter(0, internal.messages.deliverOutgoingInternal, {
      rowId,
      attempt: 1,
    });
    return rowId;
  },
});

export const retryOutgoing = mutation({
  args: { messageId: v.id('messages') },
  handler: async (ctx, args): Promise<null> => {
    const row = await ctx.db.get(args.messageId);
    if (!row || !row.fromMe || !row.messageId.startsWith(LOCAL_ID_PREFIX)) return null;
    if (row.deliveryStatus !== 'error') return null;
    await ctx.db.patch(row._id, { deliveryStatus: 'pending', sendError: undefined });
    await refreshChatState(ctx, row.contactId);
    await ctx.scheduler.runAfter(0, internal.messages.deliverOutgoingInternal, {
      rowId: row._id,
      attempt: 1,
    });
    return null;
  },
});

export const getOutgoingForDeliveryInternal = internalQuery({
  args: { rowId: v.id('messages') },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.rowId);
    if (!row) return null;
    const contact = await ctx.db.get(row.contactId);
    if (!contact) return null;
    return {
      instance: row.instance,
      to: contact.remoteJid,
      text: row.text,
      messageId: row.messageId,
      deliveryStatus: row.deliveryStatus,
    };
  },
});

export const deliverOutgoingInternal = internalAction({
  args: { rowId: v.id('messages'), attempt: v.number() },
  handler: async (ctx, args): Promise<null> => {
    const job = await ctx.runQuery(internal.messages.getOutgoingForDeliveryInternal, {
      rowId: args.rowId,
    });
    // Gone, or already confirmed by its echo: nothing to do.
    if (!job || !job.messageId.startsWith(LOCAL_ID_PREFIX) || job.deliveryStatus !== 'pending') {
      return null;
    }

    const { sendText: evolutionSendText } = await import('./providers/evolution');
    try {
      const result = await evolutionSendText({
        instance: job.instance,
        to: job.to,
        text: job.text,
      });
      await ctx.runMutation(internal.messages.finalizeOutgoingInternal, {
        rowId: args.rowId,
        whatsappMessageId: result.messageId,
        error: result.messageId ? undefined : 'WhatsApp did not confirm this message',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('deliverOutgoing: send failed', { attempt: args.attempt, error: message });
      if (args.attempt < MAX_SEND_ATTEMPTS) {
        await ctx.scheduler.runAfter(3000, internal.messages.deliverOutgoingInternal, {
          rowId: args.rowId,
          attempt: args.attempt + 1,
        });
      } else {
        await ctx.runMutation(internal.messages.finalizeOutgoingInternal, {
          rowId: args.rowId,
          error: message.slice(0, 300),
        });
      }
    }
    return null;
  },
});

export const finalizeOutgoingInternal = internalMutation({
  args: {
    rowId: v.id('messages'),
    whatsappMessageId: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<null> => {
    const row = await ctx.db.get(args.rowId);
    if (!row) return null;

    if (!args.whatsappMessageId) {
      // An echo may already have confirmed it; don't flip that back to failed.
      if (row.messageId.startsWith(LOCAL_ID_PREFIX)) {
        await ctx.db.patch(row._id, { deliveryStatus: 'error', sendError: args.error });
        await refreshChatState(ctx, row.contactId);
      }
      return null;
    }

    // The echo can beat this mutation and land as its own row (e.g. under a
    // duplicate @lid chat). Keep one copy: ours, with the real id.
    const echo = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_messageId', (q) =>
        q.eq('instance', row.instance).eq('messageId', args.whatsappMessageId!),
      )
      .first();
    let deliveryStatus = row.deliveryStatus;
    if (echo && echo._id !== row._id) {
      deliveryStatus = echo.deliveryStatus;
      const echoContactId = echo.contactId;
      await ctx.db.delete(echo._id);
      if (echoContactId !== row.contactId) {
        const [from, into] = await Promise.all([
          ctx.db.get(echoContactId),
          ctx.db.get(row.contactId),
        ]);
        if (from && into && isLidJid(from.remoteJid)) await rememberLid(ctx, into, from.remoteJid);
        else if (from) await refreshChatState(ctx, from._id);
      }
    }

    await ctx.db.patch(row._id, {
      messageId: args.whatsappMessageId,
      deliveryStatus:
        deliveryStatus === undefined || deliveryStatus === 'pending' || deliveryStatus === 'error'
          ? 'sent'
          : deliveryStatus,
      sendError: undefined,
    });
    await afterOutgoingRecorded(ctx, {
      rowId: row._id,
      contactId: row.contactId,
      instance: row.instance,
      sentByAi: row.sentByAi === true,
      timestamp: row.timestamp ?? Math.floor(Date.now() / 1000),
    });
    return null;
  },
});

export const listForInstanceInRange = internalQuery({
  args: {
    instance: v.string(),
    sinceMs: v.number(),
    untilMs: v.optional(v.number()),
    contactId: v.optional(v.id('contacts')),
    includeFromMe: v.optional(v.boolean()),
    automaticOnly: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 200, 800);
    const sinceSec = Math.floor(args.sinceMs / 1000);
    const untilSec = args.untilMs ? Math.floor(args.untilMs / 1000) : undefined;
    const rows = args.automaticOnly
      ? await listAutomaticMessagesForInstance(ctx, {
          instance: args.instance,
          sinceTimestamp: sinceSec,
          untilTimestamp: untilSec,
          limit,
          order: 'desc',
        })
      : await ctx.db
          .query('messages')
          .withIndex('by_instance_and_timestamp', (q) => {
            const base = q.eq('instance', args.instance);
            if (untilSec !== undefined) {
              return base.gte('timestamp', sinceSec).lte('timestamp', untilSec);
            }
            return base.gte('timestamp', sinceSec);
          })
          .order('desc')
          .take(limit);
    return rows.filter((m) => {
      if (!args.includeFromMe && m.fromMe) return false;
      if (args.contactId && m.contactId !== args.contactId) return false;
      return true;
    });
  },
});

export const getChatContext = internalQuery({
  args: {
    contactId: v.id('contacts'),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const contact = await ctx.db.get(args.contactId);
    if (!contact) return null;
    const limit = Math.min(args.limit ?? 30, 80);
    const recent = await ctx.db
      .query('messages')
      .withIndex('by_contact_and_timestamp', (q) => q.eq('contactId', args.contactId))
      .order('desc')
      .take(limit);
    const history = recent
      .slice()
      .reverse()
      .map((m) => ({
        role: m.fromMe ? ('outgoing' as const) : ('incoming' as const),
        text: m.text,
      }));
    return {
      contactName: contact.displayName ?? contact.pushName ?? contact.normalizedPhone,
      isGroup: contact.isGroup === true,
      history,
    };
  },
});

export const getReplyContext = internalQuery({
  args: {
    messageId: v.id('messages'),
    historyLimit: v.optional(v.number()),
    includeManualOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const message = await ctx.db.get(args.messageId);
    if (!message) return null;
    if (!args.includeManualOnly && message.processingModeAtIngest === 'manual_only') {
      return null;
    }
    const contact = await ctx.db.get(message.contactId);
    const limit = args.historyLimit ?? 10;
    const recent = args.includeManualOnly
      ? await ctx.db
          .query('messages')
          .withIndex('by_contact_and_timestamp', (q) => q.eq('contactId', message.contactId))
          .order('desc')
          .take(limit + 1)
      : await listAutomaticMessagesForContact(ctx, {
          contactId: message.contactId,
          limit: limit + 1,
          order: 'desc',
        });
    const history = recent
      .filter((m) => m._id !== message._id)
      .reverse()
      .map((m) => ({
        role: m.fromMe ? ('outgoing' as const) : ('incoming' as const),
        text: m.text,
      }));
    return {
      message,
      contactName: contact?.displayName ?? contact?.pushName ?? contact?.normalizedPhone,
      history,
    };
  },
});

function senderOf(msg: Doc<'messages'>): 'contact' | 'user' | 'ai' {
  if (!msg.fromMe) return 'contact';
  return msg.sentByAi ? 'ai' : 'user';
}

export const listForContact = query({
  args: {
    contactId: v.id('contacts'),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query('messages')
      .withIndex('by_contact_and_timestamp', (q) => q.eq('contactId', args.contactId))
      .order('desc')
      .paginate(args.paginationOpts);
    return {
      ...page,
      page: page.page.map((m) => ({
        ...m,
        sender: senderOf(m),
      })),
    };
  },
});

export const getMessage = query({
  args: { messageId: v.id('messages') },
  handler: async (ctx, args) => {
    const msg = await ctx.db.get(args.messageId);
    if (!msg) return null;
    return { ...msg, sender: senderOf(msg) };
  },
});

export const searchMessages = query({
  args: {
    instance: v.string(),
    queryText: v.string(),
    contactId: v.optional(v.id('contacts')),
    sinceMs: v.optional(v.number()),
    untilMs: v.optional(v.number()),
    category: v.optional(v.string()),
    fromMe: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (args.queryText.trim().length === 0) return [];
    const limit = Math.min(args.limit ?? 30, 100);
    const expandedLimit = args.sinceMs || args.untilMs || args.category ? limit * 4 : limit;
    const results = await ctx.db
      .query('messages')
      .withSearchIndex('search_text', (q) => {
        const base = q.search('text', args.queryText).eq('instance', args.instance);
        let r = base;
        if (args.contactId !== undefined) r = r.eq('contactId', args.contactId);
        if (args.fromMe !== undefined) r = r.eq('fromMe', args.fromMe);
        return r;
      })
      .take(expandedLimit);

    const sinceSec = args.sinceMs ? Math.floor(args.sinceMs / 1000) : undefined;
    const untilSec = args.untilMs ? Math.floor(args.untilMs / 1000) : undefined;

    const filtered = results.filter((m) => {
      if (args.category && m.category !== args.category) return false;
      if (sinceSec !== undefined && (m.timestamp ?? 0) < sinceSec) return false;
      if (untilSec !== undefined && (m.timestamp ?? 0) > untilSec) return false;
      return true;
    });

    return filtered.slice(0, limit).map((m) => ({ ...m, sender: senderOf(m) }));
  },
});

/** Legacy direct send, kept for app builds that predate `sendText`. */
export const send = action({
  args: {
    contactId: v.id('contacts'),
    text: v.string(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ messageId: Id<'messages'> | null; sentMessageId: string | null }> => {
    const trimmed = args.text.trim();
    if (trimmed.length === 0) {
      throw new Error('Cannot send an empty message');
    }
    const contact: Doc<'contacts'> | null = await ctx.runQuery(
      internal.contacts.getContactInternal,
      { contactId: args.contactId },
    );
    if (!contact) throw new Error('Contact not found');

    const { sendText } = await import('./providers/evolution');
    const sendResult = await sendText({
      instance: contact.instance,
      to: contact.remoteJid,
      text: trimmed,
    });

    if (!sendResult.messageId) {
      // Surface it: returning quietly made the composer clear the text as if
      // the message had gone out.
      throw new Error('WhatsApp did not confirm this message. Please try again.');
    }

    const insertedId: Id<'messages'> = await ctx.runMutation(internal.messages.recordOutgoing, {
      instance: contact.instance,
      remoteJid: contact.remoteJid,
      contactId: args.contactId,
      messageId: sendResult.messageId,
      text: trimmed,
      sentByAi: false,
    });

    return { messageId: insertedId, sentMessageId: sendResult.messageId };
  },
});

export const react = action({
  args: {
    messageId: v.id('messages'),
    emoji: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean }> => {
    const msg: Doc<'messages'> | null = await ctx.runQuery(
      internal.messages.getMessageForProcessing,
      { messageId: args.messageId },
    );
    if (!msg) throw new Error('Message not found');

    const { sendReaction } = await import('./providers/evolution');
    await sendReaction({
      instance: msg.instance,
      remoteJid: msg.remoteJid,
      messageId: msg.messageId,
      emoji: args.emoji,
      fromMe: msg.fromMe,
    });

    await ctx.runMutation(internal.messages.applyReaction, {
      instance: msg.instance,
      targetMessageId: msg.messageId,
      emoji: args.emoji,
      fromMe: true,
      timestamp: Math.floor(Date.now() / 1000),
    });

    return { ok: true };
  },
});

/**
 * One-off repair: messages stored without a timestamp sort to the oldest end
 * of their chat and never show up where expected. Stamp them from when they
 * were stored. Run:
 *   npx convex run messages:backfillMissingTimestampsInternal '{"instance":"kwameeh"}'
 */
export const backfillMissingTimestampsInternal = internalMutation({
  args: { instance: v.string() },
  handler: async (ctx, args): Promise<{ fixed: number; done: boolean }> => {
    const batch = await ctx.db
      .query('messages')
      .withIndex('by_instance_and_timestamp', (q) =>
        q.eq('instance', args.instance).eq('timestamp', undefined),
      )
      .take(200);
    const touched = new Set<Id<'contacts'>>();
    for (const m of batch) {
      await ctx.db.patch(m._id, { timestamp: Math.floor(m._creationTime / 1000) });
      touched.add(m.contactId);
    }
    for (const contactId of touched) {
      await refreshChatState(ctx, contactId);
    }
    const done = batch.length < 200;
    if (!done) {
      await ctx.scheduler.runAfter(0, internal.messages.backfillMissingTimestampsInternal, args);
    }
    return { fixed: batch.length, done };
  },
});
