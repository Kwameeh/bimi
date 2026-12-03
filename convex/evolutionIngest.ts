/**
 * Turning an Evolution `messages.upsert` payload into a stored message, plus
 * the automatic follow-up work (flags, classification, media processing).
 *
 * Shared by the webhook (convex/http.ts) and the catch-up sync
 * (convex/messageSync.ts) so a message reads the same whichever way it
 * arrives.
 */
import type { ActionCtx } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { ACTION_REQUEST_PATTERN } from './replyRules';
import { detectMentions, isNoiseMessage } from './mentions';

const PDF_PAGE_LIMIT = 20;
const PDF_BYTES_LIMIT = 5 * 1024 * 1024;

export function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Evolution can batch several messages into one webhook (`data` is an array).
 * Split it into one single-message payload per item so none are dropped.
 */
export function splitEvolutionPayload(payload: unknown): unknown[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [payload];
  return payload.data.filter(isRecord).map((item) => ({ ...payload, data: item }));
}

/**
 * WhatsApp timestamps arrive as numbers, numeric strings, or protobuf Longs
 * (`{low, high}`), sometimes in milliseconds. Returns unix seconds.
 */
export function coerceTimestamp(raw: unknown): number | undefined {
  let n: number | undefined;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && raw.trim().length > 0) n = Number(raw);
  else if (isRecord(raw) && typeof raw.low === 'number') {
    const high = typeof raw.high === 'number' ? raw.high : 0;
    n = high * 2 ** 32 + (raw.low >>> 0);
  }
  if (n === undefined || !Number.isFinite(n) || n <= 0) return undefined;
  // Anything past year ~2286 in seconds is really milliseconds.
  if (n > 1e11) n = Math.floor(n / 1000);
  return Math.floor(n);
}

const CONTAINER_KEYS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
] as const;

/** Peel wrapper messages (disappearing, view-once, captioned docs) off the real content. */
export function unwrapMessage(
  message: Record<string, any> | undefined,
): Record<string, any> | undefined {
  let current = message;
  for (let depth = 0; current && depth < 4; depth++) {
    const wrapperKey = CONTAINER_KEYS.find((k) => isRecord(current?.[k]?.message));
    if (!wrapperKey) break;
    current = current[wrapperKey].message as Record<string, any>;
  }
  return current;
}

const CONTENT_TYPES = [
  'conversation',
  'extendedTextMessage',
  'imageMessage',
  'audioMessage',
  'videoMessage',
  'documentMessage',
  'stickerMessage',
  'locationMessage',
  'liveLocationMessage',
  'contactMessage',
  'contactsArrayMessage',
  'pollCreationMessage',
  'pollCreationMessageV3',
  'reactionMessage',
  'protocolMessage',
];

function resolveMessageType(rawType: unknown, message: Record<string, any> | undefined) {
  const declared = typeof rawType === 'string' ? rawType : undefined;
  const isWrapper =
    declared !== undefined && (CONTAINER_KEYS as readonly string[]).includes(declared);
  if (declared && !isWrapper) return declared;
  if (!message) return declared;
  return CONTENT_TYPES.find((t) => message[t] !== undefined && message[t] !== null) ?? declared;
}

export function getMessagePreview(payload: unknown) {
  if (!isRecord(payload)) {
    return null;
  }

  const rawData = payload.data;
  const data = Array.isArray(rawData)
    ? isRecord(rawData[0])
      ? rawData[0]
      : undefined
    : isRecord(rawData)
      ? rawData
      : undefined;
  const key = isRecord(data?.key) ? data.key : undefined;
  const message = unwrapMessage(isRecord(data?.message) ? data.message : undefined);
  const imageMessage = isRecord(message?.imageMessage) ? message.imageMessage : undefined;
  const audioMessage = isRecord(message?.audioMessage) ? message.audioMessage : undefined;
  const documentMessage = isRecord(message?.documentMessage) ? message.documentMessage : undefined;
  const videoMessage = isRecord(message?.videoMessage) ? message.videoMessage : undefined;
  const stickerMessage = isRecord(message?.stickerMessage) ? message.stickerMessage : undefined;
  const extendedText = isRecord(message?.extendedTextMessage)
    ? message.extendedTextMessage
    : undefined;
  const mediaMessage =
    imageMessage ?? audioMessage ?? documentMessage ?? videoMessage ?? stickerMessage;

  const base64Candidate =
    (typeof message?.base64 === 'string' ? message.base64 : undefined) ??
    (typeof data?.base64 === 'string' ? data.base64 : undefined) ??
    (typeof mediaMessage?.base64 === 'string' ? mediaMessage.base64 : undefined);

  const fileLength =
    typeof documentMessage?.fileLength === 'number'
      ? documentMessage.fileLength
      : typeof documentMessage?.fileLength === 'string'
        ? Number(documentMessage.fileLength)
        : typeof mediaMessage?.fileLength === 'number'
          ? mediaMessage.fileLength
          : undefined;

  const captionCandidate =
    (typeof imageMessage?.caption === 'string' ? imageMessage.caption : undefined) ??
    (typeof documentMessage?.caption === 'string' ? documentMessage.caption : undefined) ??
    (typeof videoMessage?.caption === 'string' ? videoMessage.caption : undefined);

  const contextInfoCandidate =
    (isRecord(extendedText?.contextInfo) ? extendedText.contextInfo : undefined) ??
    (isRecord(imageMessage?.contextInfo) ? imageMessage.contextInfo : undefined) ??
    (isRecord(audioMessage?.contextInfo) ? audioMessage.contextInfo : undefined) ??
    (isRecord(documentMessage?.contextInfo) ? documentMessage.contextInfo : undefined) ??
    (isRecord(videoMessage?.contextInfo) ? videoMessage.contextInfo : undefined) ??
    (isRecord(stickerMessage?.contextInfo) ? stickerMessage.contextInfo : undefined);

  const mentionedJids = Array.isArray(contextInfoCandidate?.mentionedJid)
    ? contextInfoCandidate.mentionedJid.filter(
        (j: unknown): j is string => typeof j === 'string' && j.length > 0,
      )
    : undefined;
  const quotedMessageId =
    typeof contextInfoCandidate?.stanzaId === 'string' && contextInfoCandidate.stanzaId.length > 0
      ? contextInfoCandidate.stanzaId
      : undefined;
  const quotedParticipant =
    typeof contextInfoCandidate?.participant === 'string' &&
    contextInfoCandidate.participant.length > 0
      ? contextInfoCandidate.participant
      : undefined;

  return {
    event: payload.event,
    instance: payload.instance,
    messageId: key?.id,
    remoteJid: key?.remoteJid,
    remoteJidAlt: key?.remoteJidAlt,
    fromMe: key?.fromMe,
    participant: key?.participant,
    pushName: data?.pushName,
    status: data?.status,
    messageType: resolveMessageType(data?.messageType, message),
    text: message?.conversation ?? extendedText?.text,
    location: isRecord(message?.locationMessage)
      ? message.locationMessage
      : isRecord(message?.liveLocationMessage)
        ? message.liveLocationMessage
        : undefined,
    contactName:
      typeof message?.contactMessage?.displayName === 'string'
        ? message.contactMessage.displayName
        : undefined,
    pollName:
      typeof message?.pollCreationMessage?.name === 'string'
        ? message.pollCreationMessage.name
        : typeof message?.pollCreationMessageV3?.name === 'string'
          ? message.pollCreationMessageV3.name
          : undefined,
    caption: captionCandidate && captionCandidate.length > 0 ? captionCandidate : undefined,
    mediaMimeType: mediaMessage?.mimetype,
    mediaFileName: documentMessage?.fileName ?? documentMessage?.title,
    mediaUrl: mediaMessage?.url,
    mediaWidth: imageMessage?.width,
    mediaHeight: imageMessage?.height,
    mediaSeconds: typeof audioMessage?.seconds === 'number' ? audioMessage.seconds : undefined,
    mediaPageCount:
      typeof documentMessage?.pageCount === 'number' ? documentMessage.pageCount : undefined,
    mediaFileLength:
      typeof fileLength === 'number' && !Number.isNaN(fileLength) ? fileLength : undefined,
    base64: base64Candidate,
    timestamp: data?.messageTimestamp,
    source: data?.source,
    owner:
      typeof payload.owner === 'string'
        ? payload.owner
        : typeof data?.owner === 'string'
          ? data.owner
          : undefined,
    mentionedJids: mentionedJids && mentionedJids.length > 0 ? mentionedJids : undefined,
    quotedMessageId,
    quotedParticipant,
  };
}

const URGENT_PATTERN =
  /\b(urgent|asap|emergency|now|immediately|right away|critical|server is down|payment failed|call me|deadline (is|today|tomorrow)|client (is )?(waiting|wants))\b/i;

const QUESTION_PATTERN =
  /(\?|\bcan you\b|\bcould you\b|\bare you\b|\bdo you\b|\bdid you\b|\bwhen (can|will|are|is)\b|\bwhere (is|are|can)\b|\bwhat (is|are|time|about)\b|\bwhich\b|\bhow (do|can|much|long|many)\b|\bwhy\b|\bwho\b)/i;

const DEADLINE_PATTERN =
  /\b(by (monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight|eod|end of (day|week|month))|due (on|by|today|tomorrow)|deadline|before (monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|noon|\d{1,2}(am|pm)))\b/i;

const MEETING_PATTERN =
  /\b(meeting|meet up|let'?s meet|catch up|call at|zoom|google meet|gmeet|teams call|huddle|video call|conference call|schedule a (call|meeting|chat)|are you (free|available) (at|on|for)|standup|sync)\b/i;

export function detectFlags(text: string): {
  needsReply: boolean;
  isUrgent: boolean;
  hasDeadline: boolean;
  isMeeting: boolean;
} {
  const t = text.trim();
  return {
    needsReply: QUESTION_PATTERN.test(t) || ACTION_REQUEST_PATTERN.test(t),
    isUrgent: URGENT_PATTERN.test(t),
    hasDeadline: DEADLINE_PATTERN.test(t),
    isMeeting: MEETING_PATTERN.test(t),
  };
}

export type IngestArgs = {
  instance: string;
  remoteJid: string;
  remoteJidAlt?: string;
  messageId: string;
  fromMe: boolean;
  messageType: string;
  text: string;
  caption?: string;
  status: 'ready' | 'processing' | 'failed' | 'skipped';
  pushName?: string;
  timestamp?: number;
  mediaMimeType?: string;
  mediaFileName?: string;
  mediaSeconds?: number;
  mediaPageCount?: number;
  mediaFileLength?: number;
  participant?: string;
  participantPushName?: string;
  mentionedJids?: string[];
  quotedMessageId?: string;
  quotedParticipant?: string;
  owner?: string;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function buildPdfPlaceholder(args: {
  fileName?: string;
  pageCount?: number;
  fileLength?: number;
  tooLong: boolean;
}): string {
  const name = args.fileName ?? 'untitled.pdf';
  const parts: string[] = [name];
  if (args.pageCount !== undefined) parts.push(`${args.pageCount} pages`);
  if (args.fileLength !== undefined) parts.push(formatBytes(args.fileLength));
  const meta = parts.join(', ');
  return args.tooLong
    ? `[Long PDF: ${meta}. Too large to summarize — please review manually.]`
    : `[PDF: ${meta}. Auto-summary not yet implemented.]`;
}

function describeNonTextMessage(
  preview: NonNullable<ReturnType<typeof getMessagePreview>>,
): string {
  const caption = typeof preview.caption === 'string' ? `: ${preview.caption}` : '';
  switch (preview.messageType) {
    case 'videoMessage':
      return `[Video${caption}]`;
    case 'stickerMessage':
      return '[Sticker]';
    case 'locationMessage':
    case 'liveLocationMessage': {
      const loc = preview.location;
      const name = typeof loc?.name === 'string' ? loc.name : undefined;
      const lat = typeof loc?.degreesLatitude === 'number' ? loc.degreesLatitude : undefined;
      const lng = typeof loc?.degreesLongitude === 'number' ? loc.degreesLongitude : undefined;
      const where =
        name ??
        (lat !== undefined && lng !== undefined ? `${lat.toFixed(5)}, ${lng.toFixed(5)}` : '');
      return where ? `[Location: ${where}]` : '[Location]';
    }
    case 'contactMessage':
      return preview.contactName ? `[Contact: ${preview.contactName}]` : '[Contact card]';
    case 'contactsArrayMessage':
      return '[Contact cards]';
    case 'pollCreationMessage':
    case 'pollCreationMessageV3':
      return preview.pollName ? `[Poll: ${preview.pollName}]` : '[Poll]';
    default:
      return `[${preview.messageType}]`;
  }
}

export function planIngest(preview: ReturnType<typeof getMessagePreview>):
  | {
      args: IngestArgs;
      scheduleProcessing: boolean;
    }
  | { skipped: string } {
  if (!preview) return { skipped: 'no_preview' };
  if (typeof preview.instance !== 'string' || !preview.instance)
    return { skipped: 'missing_instance' };
  if (typeof preview.remoteJid !== 'string' || !preview.remoteJid)
    return { skipped: 'missing_remoteJid' };
  if (typeof preview.messageId !== 'string' || !preview.messageId)
    return { skipped: 'missing_messageId' };
  if (typeof preview.messageType !== 'string' || !preview.messageType)
    return { skipped: 'missing_messageType' };
  if (preview.remoteJid === 'status@broadcast') {
    return { skipped: 'status_broadcast' };
  }

  const isGroup = preview.remoteJid.endsWith('@g.us');
  const base: Omit<IngestArgs, 'text' | 'status'> = {
    instance: preview.instance,
    remoteJid: preview.remoteJid,
    remoteJidAlt:
      typeof preview.remoteJidAlt === 'string' && preview.remoteJidAlt.length > 0
        ? preview.remoteJidAlt
        : undefined,
    messageId: preview.messageId,
    fromMe: preview.fromMe === true,
    messageType: preview.messageType,
    caption: typeof preview.caption === 'string' ? preview.caption : undefined,
    pushName: typeof preview.pushName === 'string' ? preview.pushName : undefined,
    // Never store a message without a timestamp: it would sort to the oldest
    // end of the chat and never bump the conversation in the list.
    timestamp: coerceTimestamp(preview.timestamp) ?? Math.floor(Date.now() / 1000),
    mediaMimeType: typeof preview.mediaMimeType === 'string' ? preview.mediaMimeType : undefined,
    mediaFileName: typeof preview.mediaFileName === 'string' ? preview.mediaFileName : undefined,
    mediaSeconds: typeof preview.mediaSeconds === 'number' ? preview.mediaSeconds : undefined,
    mediaPageCount: typeof preview.mediaPageCount === 'number' ? preview.mediaPageCount : undefined,
    mediaFileLength:
      typeof preview.mediaFileLength === 'number' ? preview.mediaFileLength : undefined,
    participant:
      isGroup && typeof preview.participant === 'string' && preview.participant.length > 0
        ? preview.participant
        : undefined,
    participantPushName:
      isGroup && typeof preview.pushName === 'string' && preview.pushName.length > 0
        ? preview.pushName
        : undefined,
    mentionedJids: preview.mentionedJids,
    quotedMessageId: preview.quotedMessageId,
    quotedParticipant: preview.quotedParticipant,
    owner: typeof preview.owner === 'string' ? preview.owner : undefined,
  };

  switch (preview.messageType) {
    case 'conversation':
    case 'extendedTextMessage': {
      if (typeof preview.text !== 'string' || preview.text.length === 0) {
        return { skipped: 'empty_text' };
      }
      return {
        args: { ...base, text: preview.text, status: 'ready' },
        scheduleProcessing: false,
      };
    }
    case 'imageMessage': {
      const hasBase64 = typeof preview.base64 === 'string' && preview.base64.length > 0;
      return {
        args: {
          ...base,
          text: hasBase64
            ? '[Image received — describing...]'
            : '[Image received — no media payload]',
          status: hasBase64 ? 'processing' : 'failed',
        },
        scheduleProcessing: hasBase64,
      };
    }
    case 'audioMessage': {
      const hasBase64 = typeof preview.base64 === 'string' && preview.base64.length > 0;
      return {
        args: {
          ...base,
          text: hasBase64
            ? '[Voice note received — transcribing...]'
            : '[Voice note received — no media payload]',
          status: hasBase64 ? 'processing' : 'failed',
        },
        scheduleProcessing: hasBase64,
      };
    }
    case 'documentMessage': {
      const mt = (preview.mediaMimeType ?? '').toLowerCase();
      const fn = (preview.mediaFileName ?? '').toLowerCase();
      const isPdf = mt.includes('pdf') || fn.endsWith('.pdf');
      const isDocx =
        mt.includes('officedocument.wordprocessingml') ||
        mt.includes('msword') ||
        fn.endsWith('.docx') ||
        fn.endsWith('.doc');
      const isTxt =
        mt.startsWith('text/') || fn.endsWith('.txt') || fn.endsWith('.md') || fn.endsWith('.csv');
      const isSupported = isPdf || isDocx || isTxt;

      if (!isSupported) {
        return {
          args: {
            ...base,
            text: `[Document: ${preview.mediaFileName ?? 'unknown'} (${preview.mediaMimeType ?? 'unknown type'})]`,
            status: 'skipped',
          },
          scheduleProcessing: false,
        };
      }

      const tooLong =
        (typeof preview.mediaPageCount === 'number' && preview.mediaPageCount > PDF_PAGE_LIMIT) ||
        (typeof preview.mediaFileLength === 'number' && preview.mediaFileLength > PDF_BYTES_LIMIT);
      const hasBase64 = typeof preview.base64 === 'string' && preview.base64.length > 0;

      if (tooLong || !hasBase64) {
        return {
          args: {
            ...base,
            text: buildPdfPlaceholder({
              fileName: base.mediaFileName,
              pageCount: base.mediaPageCount,
              fileLength: base.mediaFileLength,
              tooLong: true,
            }),
            status: tooLong ? 'ready' : 'failed',
          },
          scheduleProcessing: false,
        };
      }

      const docLabel = isPdf ? 'PDF' : isDocx ? 'DOCX' : 'TXT';
      return {
        args: {
          ...base,
          text: `[${docLabel}: ${preview.mediaFileName ?? 'untitled'} — summarizing...]`,
          status: 'processing',
        },
        scheduleProcessing: true,
      };
    }
    case 'reactionMessage': {
      return { skipped: 'reaction_message' };
    }
    // Signalling, not content: edits/deletes/key exchange/ephemeral settings.
    case 'protocolMessage':
    case 'senderKeyDistributionMessage':
    case 'messageContextInfo':
    case 'pollUpdateMessage':
    case 'keepInChatMessage':
    case 'encReactionMessage': {
      return { skipped: 'protocol_message' };
    }
    case 'videoMessage':
    case 'stickerMessage':
    case 'locationMessage':
    case 'liveLocationMessage':
    case 'contactMessage':
    case 'contactsArrayMessage':
    case 'pollCreationMessage':
    case 'pollCreationMessageV3': {
      return {
        args: { ...base, text: describeNonTextMessage(preview), status: 'skipped' },
        scheduleProcessing: false,
      };
    }
    default: {
      return {
        args: {
          ...base,
          text: `[${preview.messageType} received — not handled]`,
          status: 'skipped',
        },
        scheduleProcessing: false,
      };
    }
  }
}

export type MessagePreview = NonNullable<ReturnType<typeof getMessagePreview>>;

export type IngestOutcome =
  | { kind: 'skipped'; reason: string }
  | {
      kind: 'ignored';
      contactId: Id<'contacts'>;
      incomingMessageMode: string;
    }
  | {
      kind: 'stored';
      contactId: Id<'contacts'>;
      messageId: Id<'messages'>;
      deduped: boolean;
      incomingMessageMode: string;
      scheduledProcessing: boolean;
    };

/**
 * Store one message from an Evolution payload and, when `automation` is on,
 * kick off the same follow-up work the webhook always has. Sync turns
 * automation off for old messages: replaying days-old messages through the
 * reply pipeline would answer conversations long after they ended.
 */
export async function ingestEvolutionPayload(
  ctx: ActionCtx,
  payload: unknown,
  opts: { automation: boolean },
): Promise<IngestOutcome> {
  const preview = getMessagePreview(payload);
  const plan = planIngest(preview);
  if ('skipped' in plan) return { kind: 'skipped', reason: plan.skipped };

  const ingestResult = await ctx.runMutation(internal.messages.ingestMessage, plan.args);
  if (ingestResult.ignored) {
    return {
      kind: 'ignored',
      contactId: ingestResult.contactId,
      incomingMessageMode: ingestResult.incomingMessageMode,
    };
  }

  const automaticProcessing =
    opts.automation && ingestResult.incomingMessageMode === 'save_and_process';

  if (!ingestResult.deduped && automaticProcessing) {
    if (!plan.args.fromMe) {
      const flags = detectFlags(plan.args.text + ' ' + (plan.args.caption ?? ''));

      const pref = await ctx.runQuery(internal.userPreferences.getInternal, {
        instance: plan.args.instance,
      });
      const mention =
        pref?.ownerJid || pref?.ownerName || pref?.ownerAliases?.length
          ? detectMentions({
              text: plan.args.text + ' ' + (plan.args.caption ?? ''),
              mentionedJids: plan.args.mentionedJids,
              quotedParticipant: plan.args.quotedParticipant,
              owner: {
                jid: pref?.ownerJid,
                phone: pref?.ownerPhone,
                name: pref?.ownerName,
                aliases: pref?.ownerAliases,
              },
            })
          : { mentionsUser: false };

      const noise = isNoiseMessage({
        text: plan.args.text,
        messageType: plan.args.messageType,
        mentionsUser: mention.mentionsUser,
      });

      const needsReplyEffective = flags.needsReply || mention.mentionsUser;

      if (
        needsReplyEffective ||
        flags.isUrgent ||
        flags.hasDeadline ||
        flags.isMeeting ||
        mention.mentionsUser ||
        noise
      ) {
        await ctx.runMutation(internal.messageActions.setFlagsInternal, {
          messageId: ingestResult.messageId,
          needsReply: needsReplyEffective || undefined,
          isUrgent: flags.isUrgent || undefined,
          hasDeadline: flags.hasDeadline || undefined,
          isMeeting: flags.isMeeting || undefined,
          mentionsUser: mention.mentionsUser || undefined,
          mentionReason: mention.reason,
          isNoise: noise || undefined,
        });
      }

      if (plan.args.status === 'ready') {
        await ctx.scheduler.runAfter(0, internal.classification.classifyMessageInternal, {
          messageId: ingestResult.messageId,
        });
      }
    }
  }

  if (!ingestResult.deduped && automaticProcessing && plan.scheduleProcessing && preview?.base64) {
    if (plan.args.messageType === 'documentMessage') {
      await ctx.scheduler.runAfter(0, internal.documents.processDocumentMessage, {
        messageId: ingestResult.messageId,
        base64: preview.base64,
      });
    } else {
      await ctx.scheduler.runAfter(0, internal.media.processMediaMessage, {
        messageId: ingestResult.messageId,
        base64: preview.base64,
      });
    }
  }

  return {
    kind: 'stored',
    contactId: ingestResult.contactId,
    messageId: ingestResult.messageId,
    deduped: ingestResult.deduped,
    incomingMessageMode: ingestResult.incomingMessageMode,
    scheduledProcessing: !ingestResult.deduped && automaticProcessing && plan.scheduleProcessing,
  };
}
