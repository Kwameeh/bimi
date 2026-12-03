/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import schema from './schema';
import { api, internal } from './_generated/api';
import { fillMissingAltJids } from './messageSync';
import { STALE_INBOUND_MS, isStaleInbound } from './replyRules';

const modules = import.meta.glob('./**/*.ts');

const sendText = vi.hoisted(() => vi.fn());
const generateText = vi.hoisted(() => vi.fn());
const generateReply = vi.hoisted(() => vi.fn());
vi.mock('./providers/evolution', () => ({
  sendText,
  fetchMediaBase64: vi.fn().mockRejectedValue(new Error('no media in tests')),
  fetchGroupInfo: vi.fn(),
  fetchProfilePictureUrl: vi.fn().mockResolvedValue(null),
  isProfilePictureAlive: vi.fn().mockResolvedValue(true),
}));
vi.mock('./providers/processing', () => ({ generateReply, generateText }));
vi.mock('./providers/aiSdk', () => ({ runJsonExtraction: vi.fn() }));

const INSTANCE = 'kwameeh';
const JID = '233200000000@s.whatsapp.net';

type Ctx = ReturnType<typeof convexTest>;
let active: Ctx | null = null;
const fetchMock = vi.fn();

function record(id: string, ageMs: number, text = `msg ${id}`) {
  return {
    key: { id, fromMe: false, remoteJid: JID },
    pushName: 'Ama',
    messageType: 'conversation',
    message: { conversation: text },
    messageTimestamp: Math.floor((Date.now() - ageMs) / 1000),
  };
}

/** Evolution returns newest first. */
function evolutionReturns(records: ReturnType<typeof record>[]) {
  fetchMock.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({ messages: { total: records.length, pages: 1, currentPage: 1, records } }),
        { status: 200 },
      ),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('EVOLUTION_API_BASE_URL', 'https://evolution.test');
  vi.stubEnv('EVOLUTION_API_KEY', 'test-key');
  vi.stubEnv('BIMI_INSTANCE', INSTANCE);
  fetchMock.mockReset();
  generateText
    .mockReset()
    .mockResolvedValue('{"category":"casual","priority":"normal","confidence":0.9}');
  generateReply.mockReset().mockResolvedValue('reply');
  sendText.mockReset().mockResolvedValue({ messageId: 'wamid.out', raw: {} });
});

afterEach(async () => {
  if (active) {
    await active.finishAllScheduledFunctions(vi.runAllTimers);
    active = null;
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('isStaleInbound', () => {
  test('fresh messages are not stale; old ones are', () => {
    const now = Date.now();
    expect(isStaleInbound(Math.floor(now / 1000) - 60, now)).toBe(false);
    expect(isStaleInbound(Math.floor((now - STALE_INBOUND_MS - 60_000) / 1000), now)).toBe(true);
    expect(isStaleInbound(undefined, now)).toBe(false);
  });
});

describe('fillMissingAltJids', () => {
  test('borrows the phone JID from a sibling record of the same @lid chat', () => {
    const out = fillMissingAltJids([
      { key: { id: 'a', remoteJid: '123@lid', remoteJidAlt: '233200000000@s.whatsapp.net' } },
      { key: { id: 'b', remoteJid: '123@lid' } },
      { key: { id: 'c', remoteJid: '999@lid' } },
    ]);
    expect(out[1].key.remoteJidAlt).toBe('233200000000@s.whatsapp.net');
    expect(out[2].key.remoteJidAlt).toBeUndefined();
  });
});

describe('message catch-up sync', () => {
  test('stores missed messages, skips ones already stored, and never replays old ones through AI', async () => {
    const t = convexTest(schema, modules);
    active = t;
    const DAY = 24 * 60 * 60 * 1000;
    evolutionReturns([record('fresh', 60_000), record('old', 2 * DAY), record('too-old', 9 * DAY)]);

    const result = await t.action(internal.messageSync.syncPageInternal, {
      sinceSec: Math.floor((Date.now() - 3 * DAY) / 1000),
    });
    expect(result).toMatchObject({ scanned: 2, ingested: 2, done: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const messages = await t.run((ctx) => ctx.db.query('messages').collect());
    const byId = new Map(messages.map((m) => [m.messageId, m]));
    expect([...byId.keys()].sort()).toEqual(['fresh', 'old']);
    // Fresh message went through classification like a webhook message would.
    expect(byId.get('fresh')?.category).toBeDefined();
    // Old message was stored only: no classification, so no reply pipeline.
    expect(byId.get('old')?.category).toBeUndefined();
    expect(sendText).not.toHaveBeenCalled();

    // Running again finds nothing new.
    const again = await t.action(internal.messageSync.syncPageInternal, {
      sinceSec: Math.floor((Date.now() - 3 * DAY) / 1000),
    });
    expect(again.ingested).toBe(0);
    expect(await t.run((ctx) => ctx.db.query('messages').collect())).toHaveLength(2);
  });

  test('does nothing when Evolution is not configured', async () => {
    vi.stubEnv('EVOLUTION_API_BASE_URL', '');
    const t = convexTest(schema, modules);
    active = t;
    const result = await t.action(internal.messageSync.syncPageInternal, { sinceSec: 0 });
    expect(result.done).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('delivery health', () => {
  function evolutionHealth(opts: {
    webhookUrl: string;
    state: string;
    newestAgeMs: number;
    webhookSetStatus?: number;
  }) {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/webhook/set/')) {
        return new Response('{}', { status: opts.webhookSetStatus ?? 200 });
      }
      if (url.includes('/webhook/find/')) {
        return new Response(JSON.stringify({ enabled: true, url: `${opts.webhookUrl}?secret=x` }));
      }
      if (url.includes('/instance/connectionState/')) {
        return new Response(JSON.stringify({ instance: { state: opts.state } }));
      }
      return new Response(
        JSON.stringify({
          messages: { pages: 1, records: [record('newest', opts.newestAgeMs)] },
        }),
      );
    });
  }

  test('healthy: right webhook, open, recent traffic', async () => {
    vi.stubEnv('CONVEX_SITE_URL', 'https://site.example');
    const t = convexTest(schema, modules);
    active = t;
    evolutionHealth({
      webhookUrl: 'https://site.example/webhooks/evolution',
      state: 'open',
      newestAgeMs: 5 * 60_000,
    });
    await t.action(internal.messageSync.checkDeliveryInternal, {});
    const health = await t.query(api.messageSync.getDeliveryHealth, { instance: INSTANCE });
    expect(health).toMatchObject({ webhookOk: true, connectionLooksStale: false });
  });

  test('re-points a webhook aimed elsewhere and flags a session that went quiet', async () => {
    vi.stubEnv('CONVEX_SITE_URL', 'https://site.example');
    const t = convexTest(schema, modules);
    active = t;
    evolutionHealth({
      webhookUrl: 'https://old-domain.example/webhooks/evolution',
      state: 'open',
      newestAgeMs: 17 * 60 * 60_000,
    });
    await t.action(internal.messageSync.checkDeliveryInternal, {});
    const setCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/webhook/set/'));
    expect(setCall).toBeDefined();
    expect(JSON.parse(String(setCall![1].body)).webhook.url).toMatch(
      /^https:\/\/site\.example\/webhooks\/evolution/,
    );
    const health = await t.query(api.messageSync.getDeliveryHealth, { instance: INSTANCE });
    expect(health).toMatchObject({ webhookOk: true, connectionLooksStale: true });
  });

  test('still flags the webhook when the repair fails', async () => {
    vi.stubEnv('CONVEX_SITE_URL', 'https://site.example');
    const t = convexTest(schema, modules);
    active = t;
    evolutionHealth({
      webhookUrl: 'https://old-domain.example/webhooks/evolution',
      state: 'open',
      newestAgeMs: 5 * 60_000,
      webhookSetStatus: 500,
    });
    await t.action(internal.messageSync.checkDeliveryInternal, {});
    const health = await t.query(api.messageSync.getDeliveryHealth, { instance: INSTANCE });
    expect(health).toMatchObject({ webhookOk: false });
  });
});
