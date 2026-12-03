/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import schema from './schema';
import { api, internal } from './_generated/api';
import { coerceTimestamp, getMessagePreview, splitEvolutionPayload } from './evolutionIngest';

const modules = import.meta.glob('./**/*.ts');

const sendText = vi.hoisted(() => vi.fn());
vi.mock('./providers/evolution', () => ({
  sendText,
  fetchMediaBase64: vi.fn().mockRejectedValue(new Error('no media in tests')),
  fetchGroupInfo: vi.fn(),
  fetchProfilePictureUrl: vi.fn().mockResolvedValue(null),
  isProfilePictureAlive: vi.fn().mockResolvedValue(true),
  lookupPhoneJidForLid: vi.fn().mockResolvedValue(null),
}));
vi.mock('./providers/processing', () => ({
  generateReply: vi.fn().mockResolvedValue('reply'),
  generateText: vi
    .fn()
    .mockResolvedValue('{"category":"casual","priority":"normal","confidence":0.9}'),
}));
vi.mock('./providers/aiSdk', () => ({ runJsonExtraction: vi.fn() }));

const INSTANCE = 'kwameeh';
const PHONE_JID = '233200000000@s.whatsapp.net';
const LID = '130292245336229@lid';

type Ctx = ReturnType<typeof convexTest>;
let active: Ctx | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')));
  sendText.mockReset().mockResolvedValue({ messageId: 'WA-OUT-1', raw: {} });
});

afterEach(async () => {
  if (active) {
    await active.finishAllScheduledFunctions(vi.runAllTimers);
    active = null;
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function setup() {
  const t = convexTest(schema, modules);
  active = t;
  return t;
}

function upsertItem(opts: {
  id: string;
  text: string;
  fromMe?: boolean;
  remoteJid?: string;
  remoteJidAlt?: string;
  timestamp?: unknown;
}) {
  return {
    key: {
      id: opts.id,
      fromMe: opts.fromMe ?? false,
      remoteJid: opts.remoteJid ?? PHONE_JID,
      ...(opts.remoteJidAlt ? { remoteJidAlt: opts.remoteJidAlt } : {}),
    },
    pushName: opts.fromMe ? 'Me' : 'Ama',
    messageType: 'conversation',
    message: { conversation: opts.text },
    messageTimestamp: opts.timestamp ?? Math.floor(Date.now() / 1000),
  };
}

async function postWebhook(t: Ctx, body: unknown) {
  const res = await t.fetch('/webhooks/evolution', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return res.json();
}

const allMessages = (t: Ctx) => t.run((ctx) => ctx.db.query('messages').collect());
const allContacts = (t: Ctx) => t.run((ctx) => ctx.db.query('contacts').collect());

describe('payload parsing', () => {
  test('timestamps: numbers, strings, Longs and milliseconds all become seconds', () => {
    expect(coerceTimestamp(1796258306)).toBe(1796258306);
    expect(coerceTimestamp('1796258306')).toBe(1796258306);
    expect(coerceTimestamp({ low: 1796258306, high: 0 })).toBe(1796258306);
    expect(coerceTimestamp(1796258306123)).toBe(1796258306);
    expect(coerceTimestamp(undefined)).toBeUndefined();
    expect(coerceTimestamp('nope')).toBeUndefined();
  });

  test('a batched payload splits into one payload per message', () => {
    const parts = splitEvolutionPayload({
      event: 'messages.upsert',
      instance: INSTANCE,
      data: [upsertItem({ id: 'a', text: 'one' }), upsertItem({ id: 'b', text: 'two' })],
    });
    expect(parts.map((p) => getMessagePreview(p)?.messageId)).toEqual(['a', 'b']);
  });

  test('disappearing-message wrappers are unwrapped to their content', () => {
    const preview = getMessagePreview({
      event: 'messages.upsert',
      instance: INSTANCE,
      data: {
        key: { id: 'x', remoteJid: PHONE_JID, fromMe: false },
        messageType: 'ephemeralMessage',
        message: { ephemeralMessage: { message: { conversation: 'hidden hi' } } },
      },
    });
    expect(preview).toMatchObject({ messageType: 'conversation', text: 'hidden hi' });
  });
});

describe('webhook', () => {
  test('stores every message in a batched upsert', async () => {
    const t = setup();
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: [upsertItem({ id: 'a', text: 'one' }), upsertItem({ id: 'b', text: 'two' })],
    });
    expect((await allMessages(t)).map((m) => m.messageId).sort()).toEqual(['a', 'b']);
  });

  test('a string timestamp is kept, so the message sorts as the newest', async () => {
    const t = setup();
    const ts = Math.floor(Date.now() / 1000);
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'a', text: 'hello', timestamp: String(ts) }),
    });
    const [msg] = await allMessages(t);
    expect(msg.timestamp).toBe(ts);
    const [contact] = await allContacts(t);
    expect(contact.lastMessageAt).toBe(ts);
  });

  test('Evolution v2 receipts (flat keyId) update ticks, and never move backwards', async () => {
    const t = setup();
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'mine', text: 'yo', fromMe: true }),
    });
    await postWebhook(t, {
      event: 'messages.update',
      instance: INSTANCE,
      data: { keyId: 'mine', remoteJid: PHONE_JID, fromMe: true, status: 'READ' },
    });
    await postWebhook(t, {
      event: 'messages.update',
      instance: INSTANCE,
      data: { keyId: 'mine', remoteJid: PHONE_JID, fromMe: true, status: 'DELIVERY_ACK' },
    });
    const [msg] = await allMessages(t);
    expect(msg.deliveryStatus).toBe('read');
  });

  test('an @lid-only message lands in the phone chat once the pairing is known', async () => {
    const t = setup();
    // First message carries both ids: the pairing is learned.
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'a', text: 'one', remoteJid: LID, remoteJidAlt: PHONE_JID }),
    });
    // Later messages only carry the @lid (incoming, and one sent from my phone).
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: [
        upsertItem({ id: 'b', text: 'two', remoteJid: LID }),
        upsertItem({ id: 'c', text: 'from my phone', remoteJid: LID, fromMe: true }),
      ],
    });
    const contacts = await allContacts(t);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ remoteJid: PHONE_JID, lidJid: LID });
    // My own pushName must not rename the contact.
    expect(contacts[0].pushName).toBe('Ama');
    const messages = await allMessages(t);
    expect(new Set(messages.map((m) => m.contactId))).toEqual(new Set([contacts[0]._id]));
  });

  test('an existing phantom @lid chat is merged into the phone chat', async () => {
    const t = setup();
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'p1', text: 'phone chat', remoteJid: PHONE_JID }),
    });
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'l1', text: 'phantom chat', remoteJid: LID }),
    });
    expect(await allContacts(t)).toHaveLength(2);
    // A message that reveals the pairing triggers the merge.
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'x', text: 'both', remoteJid: LID, remoteJidAlt: PHONE_JID }),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const contacts = await allContacts(t);
    expect(contacts).toHaveLength(1);
    expect(contacts[0].remoteJid).toBe(PHONE_JID);
    expect((await allMessages(t)).every((m) => m.contactId === contacts[0]._id)).toBe(true);
  });
});

describe('outbox send', () => {
  async function seedContact(t: Ctx) {
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'seed', text: 'hi' }),
    });
    return (await allContacts(t))[0]._id;
  }

  test('the message is stored as pending immediately, then confirmed', async () => {
    const t = setup();
    const contactId = await seedContact(t);
    const rowId = await t.mutation(api.messages.sendText, {
      contactId,
      text: 'on my way',
      clientId: 'client123',
    });
    const pending = await t.run((ctx) => ctx.db.get(rowId));
    expect(pending).toMatchObject({ deliveryStatus: 'pending', messageId: 'local:client123' });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sent = await t.run((ctx) => ctx.db.get(rowId));
    expect(sent).toMatchObject({ deliveryStatus: 'sent', messageId: 'WA-OUT-1' });
    expect(sendText).toHaveBeenCalledOnce();
  });

  test('the same tap sent twice stores one message', async () => {
    const t = setup();
    const contactId = await seedContact(t);
    const a = await t.mutation(api.messages.sendText, { contactId, text: 'x', clientId: 'dupe01' });
    const b = await t.mutation(api.messages.sendText, { contactId, text: 'x', clientId: 'dupe01' });
    expect(a).toBe(b);
  });

  test('an echo that arrives first claims the pending row: no duplicate', async () => {
    const t = setup();
    const contactId = await seedContact(t);
    const rowId = await t.mutation(api.messages.sendText, {
      contactId,
      text: 'echo me',
      clientId: 'echo01',
    });
    await postWebhook(t, {
      event: 'send.message',
      instance: INSTANCE,
      data: upsertItem({ id: 'WA-OUT-1', text: 'echo me', fromMe: true }),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const mine = (await allMessages(t)).filter((m) => m.fromMe);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ _id: rowId, messageId: 'WA-OUT-1', deliveryStatus: 'sent' });
  });

  test('an echo filed under a phantom chat is folded back after confirmation', async () => {
    const t = setup();
    const contactId = await seedContact(t);
    const rowId = await t.mutation(api.messages.sendText, {
      contactId,
      text: 'to lid',
      clientId: 'lidecho',
    });
    // Echo arrives under an unknown @lid, before delivery confirms.
    await postWebhook(t, {
      event: 'messages.upsert',
      instance: INSTANCE,
      data: upsertItem({ id: 'WA-OUT-1', text: 'to lid', fromMe: true, remoteJid: LID }),
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const mine = (await allMessages(t)).filter((m) => m.fromMe);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ _id: rowId, contactId, messageId: 'WA-OUT-1' });
    const contacts = await allContacts(t);
    expect(contacts).toHaveLength(1);
    expect(contacts[0].lidJid).toBe(LID);
  });

  test('a failed send is marked as an error and can be retried', async () => {
    const t = setup();
    const contactId = await seedContact(t);
    sendText.mockRejectedValue(new Error('Evolution sendText failed (500)'));
    const rowId = await t.mutation(api.messages.sendText, {
      contactId,
      text: 'will fail',
      clientId: 'fail01',
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sendText).toHaveBeenCalledTimes(2);
    const failed = await t.run((ctx) => ctx.db.get(rowId));
    expect(failed).toMatchObject({ deliveryStatus: 'error' });
    expect(failed?.sendError).toContain('500');

    sendText.mockReset().mockResolvedValue({ messageId: 'WA-RETRY', raw: {} });
    await t.mutation(api.messages.retryOutgoing, { messageId: rowId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const retried = await t.run((ctx) => ctx.db.get(rowId));
    expect(retried).toMatchObject({ deliveryStatus: 'sent', messageId: 'WA-RETRY' });
    expect(retried?.sendError).toBeUndefined();
  });

  test('pending messages show in the chat immediately', async () => {
    const t = setup();
    const contactId = await seedContact(t);
    await t.mutation(api.messages.sendText, { contactId, text: 'instant', clientId: 'inst01' });
    const page = await t.query(api.messages.listForContact, {
      contactId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page[0]).toMatchObject({ text: 'instant', deliveryStatus: 'pending' });
  });
});

describe('repair helpers', () => {
  test('backfills missing timestamps from creation time', async () => {
    const t = setup();
    const contactId = await t.run((ctx) =>
      ctx.db.insert('contacts', { instance: INSTANCE, remoteJid: PHONE_JID, displayName: 'A' }),
    );
    await t.run((ctx) =>
      ctx.db.insert('messages', {
        contactId,
        instance: INSTANCE,
        remoteJid: PHONE_JID,
        messageId: 'old',
        fromMe: false,
        messageType: 'conversation',
        text: 'no ts',
        status: 'ready',
      }),
    );
    await t.mutation(internal.messages.backfillMissingTimestampsInternal, { instance: INSTANCE });
    const [msg] = await allMessages(t);
    expect(typeof msg.timestamp).toBe('number');
  });
});

describe('owner-name repair', () => {
  test("restores a chat titled with the owner's name from the contact's own messages", async () => {
    const t = setup();
    const contactId = await t.run((ctx) =>
      ctx.db.insert('contacts', {
        instance: INSTANCE,
        remoteJid: PHONE_JID,
        displayName: 'Kwameeh',
        pushName: 'Kwameeh',
        normalizedPhone: '233200000000',
      }),
    );
    for (const [id, fromMe, pushName] of [
      ['in', false, 'Ama'],
      ['out', true, 'Kwameeh'],
    ] as const) {
      await t.run((ctx) =>
        ctx.db.insert('messages', {
          contactId,
          instance: INSTANCE,
          remoteJid: PHONE_JID,
          messageId: id,
          fromMe,
          pushName,
          messageType: 'conversation',
          text: id,
          status: 'ready',
          timestamp: fromMe ? 200 : 100,
        }),
      );
    }
    const dry = await t.mutation(internal.contactMerge.repairOwnerNamedContactsInternal, {
      instance: INSTANCE,
      ownerName: 'Kwameeh',
      dryRun: true,
    });
    expect(dry.fixed).toBe(1);
    expect((await allContacts(t))[0].displayName).toBe('Kwameeh');

    await t.mutation(internal.contactMerge.repairOwnerNamedContactsInternal, {
      instance: INSTANCE,
      ownerName: 'Kwameeh',
      dryRun: false,
    });
    expect((await allContacts(t))[0]).toMatchObject({ displayName: 'Ama', pushName: 'Ama' });
  });
});
