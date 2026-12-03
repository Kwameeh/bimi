/**
 * Catch-up sync: pulls recent messages straight from Evolution's own message
 * store and ingests any the webhook never delivered.
 *
 * The webhook is the fast path, but it is fire-and-forget: when it points at a
 * dead URL (as it did after the backend domain moved), Evolution drops every
 * message silently and the app just looks empty. This sync makes delivery
 * self-healing: whatever the webhook misses shows up within a few minutes.
 *
 * Messages older than AUTOMATION_WINDOW_MS are stored only. Running days-old
 * messages through classification and the reply pipeline would answer
 * conversations long after they ended.
 */
import { v } from 'convex/values';
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  query,
} from './_generated/server';
import { internal } from './_generated/api';
import { getEnvInstance } from './contactGoals';
import { coerceTimestamp, ingestEvolutionPayload, isRecord } from './evolutionIngest';
import { STALE_INBOUND_MS } from './replyRules';

/** Messages newer than this get the full webhook treatment (AI, auto-reply). */
export const AUTOMATION_WINDOW_MS = STALE_INBOUND_MS;
/** How far back the routine sync looks. Overlaps the cron interval generously. */
const ROUTINE_LOOKBACK_MS = 45 * 60 * 1000;
const PAGE_SIZE = 100;
/** Hard stop for one sync chain, so a bad cursor can't page through all history. */
const MAX_PAGES = 200;

type EvolutionRecord = Record<string, any>;

function evolutionConfig(): { baseUrl: string; apiKey: string; instance: string } | null {
  const baseUrl = process.env.EVOLUTION_API_BASE_URL;
  const apiKey = process.env.EVOLUTION_API_KEY;
  const instance = getEnvInstance();
  if (!baseUrl || !apiKey || !instance) return null;
  return { baseUrl: baseUrl.replace(/\/$/, ''), apiKey, instance };
}

async function fetchMessagePage(
  cfg: { baseUrl: string; apiKey: string; instance: string },
  page: number,
  offset: number = PAGE_SIZE,
): Promise<{ records: EvolutionRecord[]; pages: number }> {
  const response = await fetch(
    `${cfg.baseUrl}/chat/findMessages/${encodeURIComponent(cfg.instance)}`,
    {
      method: 'POST',
      headers: { apikey: cfg.apiKey, 'content-type': 'application/json' },
      // Evolution 2.3 ignores timestamp filters here; results come newest
      // first, so the caller pages back until it passes the window.
      body: JSON.stringify({ page, offset }),
    },
  );
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`Evolution findMessages failed (${response.status}): ${raw.slice(0, 200)}`);
  }
  const parsed = JSON.parse(raw) as Record<string, any>;
  const box = isRecord(parsed.messages) ? parsed.messages : parsed;
  const records = Array.isArray(box.records) ? (box.records as EvolutionRecord[]) : [];
  const pages = typeof box.pages === 'number' ? box.pages : page;
  return { records, pages };
}

function recordTimestamp(record: EvolutionRecord): number {
  return coerceTimestamp(record.messageTimestamp) ?? 0;
}

/**
 * Some records for a chat on WhatsApp's newer `@lid` addressing omit the phone
 * JID that others carry. Borrow it from a sibling record so the message lands
 * on the existing contact instead of creating a duplicate.
 */
export function fillMissingAltJids(records: EvolutionRecord[]): EvolutionRecord[] {
  const altByJid = new Map<string, string>();
  for (const r of records) {
    const key = r.key;
    if (
      isRecord(key) &&
      typeof key.remoteJid === 'string' &&
      typeof key.remoteJidAlt === 'string'
    ) {
      altByJid.set(key.remoteJid, key.remoteJidAlt);
    }
  }
  return records.map((r) => {
    const key = r.key;
    if (!isRecord(key) || typeof key.remoteJid !== 'string' || key.remoteJidAlt) return r;
    const alt = altByJid.get(key.remoteJid);
    return alt ? { ...r, key: { ...key, remoteJidAlt: alt } } : r;
  });
}

export const findExistingMessageIdsInternal = internalQuery({
  args: { instance: v.string(), messageIds: v.array(v.string()) },
  handler: async (ctx, args): Promise<string[]> => {
    const found: string[] = [];
    for (const messageId of args.messageIds) {
      const row = await ctx.db
        .query('messages')
        .withIndex('by_instance_and_messageId', (q) =>
          q.eq('instance', args.instance).eq('messageId', messageId),
        )
        .first();
      if (row) found.push(messageId);
    }
    return found;
  },
});

/**
 * One page of the sync. Ingests anything missing on this page, then schedules
 * the next page if the window extends past it. Chained through the scheduler so
 * a long backfill never hits an action timeout.
 */
export const syncPageInternal = internalAction({
  args: {
    /** Unix seconds: stop once messages are older than this. */
    sinceSec: v.number(),
    page: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ page: number; scanned: number; ingested: number; done: boolean }> => {
    const cfg = evolutionConfig();
    if (!cfg) {
      console.warn('messageSync: Evolution is not configured; skipping');
      return { page: 0, scanned: 0, ingested: 0, done: true };
    }
    const page = args.page ?? 1;
    const { records, pages } = await fetchMessagePage(cfg, page);
    const inWindow = fillMissingAltJids(records).filter((r) => recordTimestamp(r) >= args.sinceSec);

    const candidateIds = inWindow
      .map((r) => (isRecord(r.key) && typeof r.key.id === 'string' ? r.key.id : null))
      .filter((id): id is string => id !== null);
    const existing = new Set(
      candidateIds.length > 0
        ? await ctx.runQuery(internal.messageSync.findExistingMessageIdsInternal, {
            instance: cfg.instance,
            messageIds: candidateIds,
          })
        : [],
    );

    const automationCutoffSec = Math.floor((Date.now() - AUTOMATION_WINDOW_MS) / 1000);
    let ingested = 0;
    // Oldest first, so contact "last message" ordering and chat previews end
    // on the newest message, as they would have live.
    for (const record of inWindow.slice().reverse()) {
      const id = isRecord(record.key) ? record.key.id : undefined;
      if (typeof id !== 'string' || existing.has(id)) continue;
      const automation = recordTimestamp(record) >= automationCutoffSec;
      const data: EvolutionRecord = { ...record };
      // The webhook carries media inline; the history API does not. Only fetch
      // it for fresh messages, which are the ones that get processed.
      if (
        automation &&
        typeof record.messageType === 'string' &&
        /^(image|audio|document)Message$/.test(record.messageType)
      ) {
        try {
          const { fetchMediaBase64 } = await import('./providers/evolution');
          const media = await fetchMediaBase64({ instance: cfg.instance, messageId: id });
          data.base64 = media.base64;
        } catch (error) {
          console.warn('messageSync: media fetch failed', {
            messageId: id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      try {
        const outcome = await ingestEvolutionPayload(
          ctx,
          { event: 'messages.upsert', instance: cfg.instance, data },
          { automation },
        );
        if (outcome.kind === 'stored' && !outcome.deduped) ingested++;
      } catch (error) {
        console.error('messageSync: ingest failed', {
          messageId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const oldestOnPage = records.length > 0 ? recordTimestamp(records[records.length - 1]) : 0;
    const done =
      records.length === 0 || oldestOnPage < args.sinceSec || page >= pages || page >= MAX_PAGES;
    if (!done) {
      await ctx.scheduler.runAfter(0, internal.messageSync.syncPageInternal, {
        sinceSec: args.sinceSec,
        page: page + 1,
      });
    }
    if (ingested > 0) {
      console.log('messageSync: recovered messages the webhook missed', {
        page,
        ingested,
      });
    }
    return { page, scanned: inWindow.length, ingested, done };
  },
});

/** Cron entry point: the last ROUTINE_LOOKBACK_MS of messages. */
export const syncRecentInternal = internalAction({
  args: {},
  handler: async (ctx): Promise<null> => {
    await ctx.runAction(internal.messageSync.syncPageInternal, {
      sinceSec: Math.floor((Date.now() - ROUTINE_LOOKBACK_MS) / 1000),
    });
    return null;
  },
});

/**
 * One-off recovery for a longer outage, e.g.
 *   npx convex run messageSync:backfillInternal '{"sinceIso":"2026-11-30T00:00:00Z"}'
 */
export const backfillInternal = internalAction({
  args: { sinceIso: v.string() },
  handler: async (ctx, args): Promise<null> => {
    const sinceMs = Date.parse(args.sinceIso);
    if (!Number.isFinite(sinceMs)) throw new Error(`Invalid sinceIso: ${args.sinceIso}`);
    await ctx.scheduler.runAfter(0, internal.messageSync.syncPageInternal, {
      sinceSec: Math.floor(sinceMs / 1000),
    });
    return null;
  },
});

// --- Delivery health -----------------------------------------------------------
// Two separate ways delivery breaks, both silent without this:
//  1. the webhook points somewhere else (domain moved) — the sync still covers
//     it, just minutes late;
//  2. the WhatsApp session goes stale while reporting "open" — Evolution stops
//     receiving anything, and nothing on our side can recover those messages.

/** Silence this long from a busy account usually means a stale session. */
export const STALE_CONNECTION_MS = 6 * 60 * 60 * 1000;

function expectedWebhookBase(): string | null {
  const site = process.env.CONVEX_SITE_URL;
  return site ? `${site.replace(/\/$/, '')}/webhooks/evolution` : null;
}

export const upsertHealthInternal = internalMutation({
  args: {
    instance: v.string(),
    webhookOk: v.boolean(),
    webhookUrl: v.optional(v.string()),
    connectionState: v.optional(v.string()),
    lastEvolutionMessageAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('deliveryHealth')
      .withIndex('by_instance', (q) => q.eq('instance', args.instance))
      .unique();
    const row = { ...args, checkedAt: Date.now() };
    if (existing) await ctx.db.patch(existing._id, row);
    else await ctx.db.insert('deliveryHealth', row);
    return null;
  },
});

/**
 * Checks webhook target, connection state, and how recently Evolution itself
 * received a message, and stores the result for the app's banner.
 */
export const checkDeliveryInternal = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    webhookOk: boolean;
    webhookUrl: string | null;
    expected: string | null;
    connectionState: string | null;
    lastEvolutionMessageAt: number | null;
  } | null> => {
    const cfg = evolutionConfig();
    if (!cfg) return null;
    const expected = expectedWebhookBase();
    const headers = { apikey: cfg.apiKey };

    let webhookUrl: string | null = null;
    let webhookEnabled = false;
    try {
      const res = await fetch(`${cfg.baseUrl}/webhook/find/${encodeURIComponent(cfg.instance)}`, {
        headers,
      });
      const body = (await res.json().catch(() => null)) as Record<string, any> | null;
      webhookUrl = body && typeof body.url === 'string' ? body.url.split('?')[0] : null;
      webhookEnabled = body?.enabled === true;
    } catch (error) {
      console.warn('delivery check: webhook lookup failed', String(error));
    }

    let connectionState: string | null = null;
    try {
      const res = await fetch(
        `${cfg.baseUrl}/instance/connectionState/${encodeURIComponent(cfg.instance)}`,
        { headers },
      );
      const body = (await res.json().catch(() => null)) as Record<string, any> | null;
      const state = body?.instance?.state ?? body?.state;
      connectionState = typeof state === 'string' ? state : null;
    } catch (error) {
      console.warn('delivery check: connection state lookup failed', String(error));
    }

    let lastEvolutionMessageAt: number | null = null;
    try {
      const { records } = await fetchMessagePage(cfg, 1, 1);
      const ts = records.length > 0 ? recordTimestamp(records[0]) : 0;
      lastEvolutionMessageAt = ts > 0 ? ts * 1000 : null;
    } catch (error) {
      console.warn('delivery check: newest message lookup failed', String(error));
    }

    let webhookOk = webhookEnabled && expected !== null && webhookUrl === expected;
    if (!webhookOk && expected !== null) {
      // Self-heal: a webhook pointing anywhere else (e.g. after a domain move)
      // means nothing arrives in realtime. Re-point it rather than just warn.
      console.warn('delivery check: Evolution webhook does not point here; repairing', {
        webhookUrl,
        webhookEnabled,
        expected,
      });
      try {
        await setWebhook();
        webhookUrl = expected;
        webhookOk = true;
      } catch (error) {
        console.error('delivery check: webhook repair failed', String(error));
      }
    }
    await ctx.runMutation(internal.messageSync.upsertHealthInternal, {
      instance: cfg.instance,
      webhookOk,
      webhookUrl: webhookUrl ?? undefined,
      connectionState: connectionState ?? undefined,
      lastEvolutionMessageAt: lastEvolutionMessageAt ?? undefined,
    });
    return { webhookOk, webhookUrl, expected, connectionState, lastEvolutionMessageAt };
  },
});

async function setWebhook(): Promise<string> {
  const cfg = evolutionConfig();
  const expected = expectedWebhookBase();
  if (!cfg || !expected) throw new Error('Evolution or CONVEX_SITE_URL is not configured');
  const secret = process.env.EVOLUTION_WEBHOOK_SECRET;
  const url = secret ? `${expected}?secret=${encodeURIComponent(secret)}` : expected;
  const response = await fetch(`${cfg.baseUrl}/webhook/set/${encodeURIComponent(cfg.instance)}`, {
    method: 'POST',
    headers: { apikey: cfg.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      webhook: {
        enabled: true,
        url,
        byEvents: false,
        base64: true,
        events: ['MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'SEND_MESSAGE'],
      },
    }),
  });
  if (!response.ok) {
    throw new Error(`Evolution webhook/set failed (${response.status}): ${await response.text()}`);
  }
  return expected;
}

/**
 * Points Evolution's webhook at this deployment. Run by hand:
 *   npx convex run messageSync:repairWebhookInternal
 */
export const repairWebhookInternal = internalAction({
  args: {},
  handler: async (ctx): Promise<{ url: string }> => {
    const url = await setWebhook();
    await ctx.runAction(internal.messageSync.checkDeliveryInternal, {});
    return { url };
  },
});

/** For the app's connection banner. */
export const getDeliveryHealth = query({
  args: { instance: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query('deliveryHealth')
      .withIndex('by_instance', (q) => q.eq('instance', args.instance))
      .unique();
    if (!row) return null;
    const silentFor =
      row.lastEvolutionMessageAt !== undefined ? row.checkedAt - row.lastEvolutionMessageAt : null;
    return {
      checkedAt: row.checkedAt,
      webhookOk: row.webhookOk,
      connectionState: row.connectionState ?? null,
      lastEvolutionMessageAt: row.lastEvolutionMessageAt ?? null,
      connectionLooksStale:
        (row.connectionState !== undefined && row.connectionState !== 'open') ||
        (silentFor !== null && silentFor > STALE_CONNECTION_MS),
    };
  },
});

/** "Fix" button on the banner when the webhook points elsewhere. */
export const repairWebhook = action({
  args: {},
  handler: async (ctx): Promise<null> => {
    await setWebhook();
    await ctx.runAction(internal.messageSync.checkDeliveryInternal, {});
    return null;
  },
});

/**
 * "Reconnect" button on the banner. Restarting the Evolution instance revives a
 * session that reports "open" but has stopped receiving. If WhatsApp wants the
 * device re-linked, that still needs the QR code in the Evolution manager.
 */
export const reconnectWhatsApp = action({
  args: {},
  handler: async (ctx): Promise<{ ok: boolean; status: number }> => {
    const cfg = evolutionConfig();
    if (!cfg) throw new Error('Evolution is not configured');
    const response = await fetch(
      `${cfg.baseUrl}/instance/restart/${encodeURIComponent(cfg.instance)}`,
      { method: 'POST', headers: { apikey: cfg.apiKey } },
    );
    // Give the session a moment to come back, then refresh the banner and pull
    // in anything that arrived meanwhile.
    await ctx.scheduler.runAfter(30_000, internal.messageSync.checkDeliveryInternal, {});
    await ctx.scheduler.runAfter(30_000, internal.messageSync.syncRecentInternal, {});
    return { ok: response.ok, status: response.status };
  },
});
