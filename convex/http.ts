import { httpRouter } from 'convex/server';
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { getMessagePreview, ingestEvolutionPayload, isRecord } from './evolutionIngest';

const http = httpRouter();

function redactSensitiveFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactSensitiveFields);
  }

  if (!isRecord(value)) {
    return value;
  }

  const redacted: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === 'base64' ||
      lowerKey.includes('apikey') ||
      lowerKey.includes('api_key') ||
      lowerKey.includes('token') ||
      lowerKey.includes('secret') ||
      lowerKey.includes('authorization')
    ) {
      redacted[key] = '[REDACTED]';
    } else {
      redacted[key] = redactSensitiveFields(nestedValue);
    }
  }
  return redacted;
}

type DeliveryStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'played' | 'error';

function normalizeStatus(raw: unknown): DeliveryStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.toUpperCase();
  if (s === 'PENDING') return 'pending';
  if (s === 'SERVER_ACK') return 'sent';
  if (s === 'DELIVERY_ACK') return 'delivered';
  if (s === 'READ') return 'read';
  if (s === 'PLAYED') return 'played';
  if (s === 'ERROR') return 'error';
  return undefined;
}

function collectStatusUpdates(payload: unknown): Array<{
  messageId: string;
  deliveryStatus: DeliveryStatus;
}> {
  const updates: Array<{ messageId: string; deliveryStatus: DeliveryStatus }> = [];
  if (!isRecord(payload)) return updates;
  const data = payload.data;
  const items = Array.isArray(data) ? data : data !== undefined ? [data] : [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const key = isRecord(item.key) ? item.key : undefined;
    const messageId = typeof key?.id === 'string' ? key.id : undefined;
    if (!messageId) continue;
    const status = normalizeStatus(item.status) ?? normalizeStatus(item.update?.status);
    if (!status) continue;
    updates.push({ messageId, deliveryStatus: status });
  }
  return updates;
}

export type ExtractedReaction = {
  instance: string;
  targetMessageId: string;
  emoji: string;
  fromMe: boolean;
  participant?: string;
  remoteJid?: string;
  pushName?: string;
  timestamp?: number;
};

export function extractReactions(payload: unknown): ExtractedReaction[] {
  if (!isRecord(payload)) return [];
  const instance = typeof payload.instance === 'string' ? payload.instance : '';
  if (!instance) return [];

  const results: ExtractedReaction[] = [];
  const event = typeof payload.event === 'string' ? payload.event : undefined;

  // Case 1: Baileys / Evolution event messages.reaction
  if (event === 'messages.reaction') {
    const dataItems = Array.isArray(payload.data)
      ? payload.data
      : isRecord(payload.data)
        ? [payload.data]
        : [];
    for (const item of dataItems) {
      if (!isRecord(item)) continue;
      const reactionObj = isRecord(item.reaction) ? item.reaction : undefined;
      const reactionKey = isRecord(reactionObj?.key)
        ? reactionObj.key
        : isRecord(item.key)
          ? item.key
          : undefined;
      const targetMessageId =
        typeof reactionKey?.id === 'string'
          ? reactionKey.id
          : typeof item.messageId === 'string'
            ? item.messageId
            : undefined;
      const emoji =
        typeof reactionObj?.text === 'string'
          ? reactionObj.text
          : typeof item.text === 'string'
            ? item.text
            : undefined;
      if (!targetMessageId || emoji === undefined) continue;

      const fromMe =
        typeof item.fromMe === 'boolean'
          ? item.fromMe
          : typeof reactionKey?.fromMe === 'boolean'
            ? reactionKey.fromMe
            : false;

      const participant =
        typeof item.participant === 'string'
          ? item.participant
          : typeof item.sender === 'string'
            ? item.sender
            : typeof reactionKey?.participant === 'string'
              ? reactionKey.participant
              : undefined;

      const remoteJid =
        typeof item.remoteJid === 'string'
          ? item.remoteJid
          : typeof reactionKey?.remoteJid === 'string'
            ? reactionKey.remoteJid
            : undefined;

      const pushName = typeof item.pushName === 'string' ? item.pushName : undefined;
      const ts =
        typeof item.timestamp === 'number'
          ? item.timestamp
          : typeof reactionObj?.senderTimestampMs === 'number'
            ? Math.floor(reactionObj.senderTimestampMs / 1000)
            : typeof reactionObj?.senderTimestampMs === 'string'
              ? Math.floor(Number(reactionObj.senderTimestampMs) / 1000)
              : undefined;

      results.push({
        instance,
        targetMessageId,
        emoji,
        fromMe,
        participant,
        remoteJid,
        pushName,
        timestamp: ts,
      });
    }
    return results;
  }

  // Case 2: messages.upsert with reactionMessage
  const data = isRecord(payload.data) ? payload.data : undefined;
  if (!data) return results;

  const message = isRecord(data.message) ? data.message : undefined;
  const reactionMessage = isRecord(message?.reactionMessage) ? message.reactionMessage : undefined;

  if (reactionMessage || data.messageType === 'reactionMessage') {
    const rxKey = isRecord(reactionMessage?.key) ? reactionMessage.key : undefined;
    const targetMessageId = typeof rxKey?.id === 'string' ? rxKey.id : undefined;
    const emoji = typeof reactionMessage?.text === 'string' ? reactionMessage.text : '';

    if (targetMessageId !== undefined) {
      const outerKey = isRecord(data.key) ? data.key : undefined;
      const fromMe = outerKey?.fromMe === true;
      const participant =
        typeof outerKey?.participant === 'string' && outerKey.participant.length > 0
          ? outerKey.participant
          : typeof data.participant === 'string' && data.participant.length > 0
            ? data.participant
            : undefined;
      const remoteJid = typeof outerKey?.remoteJid === 'string' ? outerKey.remoteJid : undefined;
      const pushName = typeof data.pushName === 'string' ? data.pushName : undefined;

      const ts =
        typeof data.messageTimestamp === 'number'
          ? data.messageTimestamp
          : typeof reactionMessage?.senderTimestampMs === 'number'
            ? Math.floor(reactionMessage.senderTimestampMs / 1000)
            : typeof reactionMessage?.senderTimestampMs === 'string'
              ? Math.floor(Number(reactionMessage.senderTimestampMs) / 1000)
              : undefined;

      results.push({
        instance,
        targetMessageId,
        emoji,
        fromMe,
        participant,
        remoteJid,
        pushName,
        timestamp: ts,
      });
    }
  }

  return results;
}

http.route({
  path: '/webhooks/evolution',
  method: 'POST',
  handler: httpAction(async (ctx, request) => {
    const expectedSecret = process.env.EVOLUTION_WEBHOOK_SECRET;
    const url = new URL(request.url);
    const receivedSecret =
      request.headers.get('x-bimi-webhook-secret') ?? url.searchParams.get('secret');

    if (expectedSecret && receivedSecret !== expectedSecret) {
      return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }

    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = key.toLowerCase() === 'x-bimi-webhook-secret' ? '[REDACTED]' : value;
    });
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'invalid_json' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }

    const safePayload = redactSensitiveFields(payload);
    const safeRequestUrl = new URL(request.url);
    if (safeRequestUrl.searchParams.has('secret')) {
      safeRequestUrl.searchParams.set('secret', '[REDACTED]');
    }
    const preview = getMessagePreview(payload);
    const previewForLog = preview
      ? { ...preview, base64: preview.base64 ? '[REDACTED]' : undefined }
      : null;
    const event = isRecord(payload) ? payload.event : undefined;

    if (event === 'messages.update') {
      const updates = collectStatusUpdates(payload);
      const instance =
        isRecord(payload) && typeof payload.instance === 'string' ? payload.instance : undefined;
      let applied = 0;
      if (instance) {
        for (const u of updates) {
          await ctx.runMutation(internal.messages.updateDeliveryStatus, {
            instance,
            messageId: u.messageId,
            deliveryStatus: u.deliveryStatus,
          });
          applied += 1;
        }
      }
      console.log('Evolution status updates applied', { instance, applied });
      return new Response(JSON.stringify({ ok: true, event, applied }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const reactions = extractReactions(payload);
    if (reactions.length > 0) {
      let applied = 0;
      for (const rx of reactions) {
        await ctx.runMutation(internal.messages.applyReaction, {
          instance: rx.instance,
          targetMessageId: rx.targetMessageId,
          emoji: rx.emoji,
          fromMe: rx.fromMe,
          participant: rx.participant,
          remoteJid: rx.remoteJid,
          pushName: rx.pushName,
          timestamp: rx.timestamp,
        });
        applied += 1;
      }
      console.log('Evolution reactions applied', {
        instance: isRecord(payload) ? payload.instance : undefined,
        count: applied,
      });
      return new Response(
        JSON.stringify({
          ok: true,
          event,
          reactionsApplied: applied,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }

    if (preview?.messageType === 'reactionMessage') {
      return new Response(
        JSON.stringify({
          ok: true,
          event,
          ignored: true,
          reason: 'unhandled_reaction_payload',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }

    if (event !== 'messages.upsert' && event !== 'send.message') {
      return new Response(
        JSON.stringify({
          ok: true,
          logged: false,
          ignored: true,
          event,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }

    const outcome = await ingestEvolutionPayload(ctx, payload, { automation: true });
    if (outcome.kind === 'skipped') {
      return new Response(
        JSON.stringify({
          ok: true,
          logged: true,
          event,
          preview: previewForLog,
          ingest: { skipped: outcome.reason },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }

    if (outcome.kind === 'ignored') {
      // Do not retain message text or payload data in logs for ignored chats.
      console.log('Evolution message ignored by chat policy', {
        receivedAt: new Date().toISOString(),
        event,
        instance: preview?.instance,
        remoteJid: preview?.remoteJid,
        messageId: preview?.messageId,
        messageType: preview?.messageType,
      });
      return new Response(
        JSON.stringify({
          ok: true,
          logged: false,
          event,
          ingest: {
            contactId: outcome.contactId,
            ignored: true,
            incomingMessageMode: outcome.incomingMessageMode,
            scheduledProcessing: false,
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }

    console.log('Evolution webhook received', {
      receivedAt: new Date().toISOString(),
      event,
      instance: isRecord(payload) ? payload.instance : undefined,
      preview: previewForLog,
      incomingMessageMode: outcome.incomingMessageMode,
    });

    console.log(
      'Evolution webhook payload',
      JSON.stringify(
        {
          receivedAt: new Date().toISOString(),
          request: {
            method: request.method,
            url: safeRequestUrl.toString(),
            headers,
          },
          preview: previewForLog,
          payload: safePayload,
        },
        null,
        2,
      ),
    );

    return new Response(
      JSON.stringify({
        ok: true,
        logged: true,
        event,
        preview: previewForLog,
        ingest: {
          contactId: outcome.contactId,
          messageId: outcome.messageId,
          deduped: outcome.deduped,
          ignored: false,
          incomingMessageMode: outcome.incomingMessageMode,
          scheduledProcessing: outcome.scheduledProcessing,
        },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }),
});

http.route({
  path: '/health',
  method: 'GET',
  handler: httpAction(async () => {
    return new Response(JSON.stringify({ ok: true, service: 'bimi-convex' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }),
});

export default http;
