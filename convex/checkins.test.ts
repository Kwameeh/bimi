/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import schema from './schema';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import { AGENTS, agentForGoalKind, buildAgentPersona } from './agents';

const modules = import.meta.glob('./**/*.ts');

const sendText = vi.hoisted(() => vi.fn());
const generateText = vi.hoisted(() => vi.fn());
const generateReply = vi.hoisted(() => vi.fn());

vi.mock('./providers/evolution', () => ({
  sendText,
  fetchMediaBase64: vi.fn(),
  fetchGroupInfo: vi.fn(),
}));
vi.mock('./providers/processing', () => ({ generateReply, generateText }));
vi.mock('./providers/aiSdk', () => ({ runJsonExtraction: vi.fn() }));

const INSTANCE = 'test-instance';
const REMOTE_JID = '233200000000@s.whatsapp.net';

type Ctx = ReturnType<typeof convexTest>;
let active: Ctx | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  sendText.mockReset().mockResolvedValue({ messageId: 'wamid.checkin', raw: {} });
  generateText.mockReset().mockResolvedValue('Hey Ama, you crossed my mind. How have you been?');
});

afterEach(async () => {
  if (active) {
    await active.finishAllScheduledFunctions(vi.runAllTimers);
    active = null;
  }
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function seedDueContact(patch: Partial<Doc<'contacts'>> = {}) {
  const t = convexTest(schema, modules);
  active = t;
  const contactId = await t.run(async (ctx) =>
    ctx.db.insert('contacts', {
      instance: INSTANCE,
      remoteJid: REMOTE_JID,
      displayName: 'Ama',
      relationship: 'friend',
      checkInCadenceDays: 7,
      // Last spoke well past the cadence.
      lastUserMessageAt: Date.now() - 30 * 24 * 60 * 60 * 1000,
      ...patch,
    }),
  );
  return { t, contactId };
}

describe('agents', () => {
  test('goal kinds map to the right agent', () => {
    expect(agentForGoalKind('check_in')).toBe('check_in');
    expect(agentForGoalKind('catch_up')).toBe('catch_up');
    expect(agentForGoalKind('meeting')).toBe('goal');
    expect(agentForGoalKind('relationship')).toBe('goal');
    expect(agentForGoalKind('custom')).toBe('goal');
  });

  test('every persona carries the shared personality and its own playbook', () => {
    for (const agent of Object.values(AGENTS)) {
      const persona = buildAgentPersona(agent.id);
      expect(persona).toContain('Earn the ask');
      expect(persona).toContain(agent.playbook);
    }
  });
});

describe('cadence check-ins (catch-up agent)', () => {
  test('full-auto chat: the catch-up agent sends the message itself', async () => {
    const { t, contactId } = await seedDueContact({ aiMode: 'full_auto' });
    const result = await t.action(internal.checkins.scanForCheckInsInternal, {});
    expect(result).toEqual({ generated: 1, sent: 1 });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(generateText.mock.calls[0][0].system).toContain(AGENTS.catch_up.playbook);
    const drafts = await t.run((ctx) => ctx.db.query('drafts').collect());
    expect(drafts).toHaveLength(0);
    const contact = await t.run((ctx) => ctx.db.get(contactId));
    expect(contact?.lastCheckInAt).toBeDefined();
  });

  test('manual chat: drafts instead of sending', async () => {
    const { t } = await seedDueContact({ aiMode: 'manual' });
    const result = await t.action(internal.checkins.scanForCheckInsInternal, {});
    expect(result).toEqual({ generated: 1, sent: 0 });
    expect(sendText).not.toHaveBeenCalled();
    const drafts = await t.run((ctx) => ctx.db.query('drafts').collect());
    expect(drafts).toHaveLength(1);
  });

  test('full-auto group chat: still drafts for safety', async () => {
    const { t } = await seedDueContact({
      aiMode: 'full_auto',
      remoteJid: '1203630000@g.us',
      isGroup: true,
    });
    await t.action(internal.checkins.scanForCheckInsInternal, {});
    expect(sendText).not.toHaveBeenCalled();
    const drafts = await t.run((ctx) => ctx.db.query('drafts').collect());
    expect(drafts).toHaveLength(1);
  });

  test('a failed send falls back to a draft', async () => {
    sendText.mockRejectedValueOnce(new Error('evolution down'));
    const { t } = await seedDueContact({ aiMode: 'full_auto' });
    const result = await t.action(internal.checkins.scanForCheckInsInternal, {});
    expect(result).toEqual({ generated: 1, sent: 0 });
    const drafts = await t.run((ctx) => ctx.db.query('drafts').collect());
    expect(drafts).toHaveLength(1);
  });
});
