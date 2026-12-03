/**
 * Folding a duplicate chat into the real one.
 *
 * Duplicates come from WhatsApp's `@lid` addressing (see contactResolution.ts):
 * a message that only carried the `@lid` opened a second chat for a person we
 * already had under their phone number. Merging moves that chat's history and
 * related records across, then removes the duplicate.
 */
import { v } from 'convex/values';
import { internalAction, internalMutation, internalQuery } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { refreshChatState } from './chatState';
import { getEnvInstance } from './contactGoals';
import { isLidJid, phoneFromJid, rememberLid } from './contactResolution';

/** Documents moved per transaction; the merge reschedules itself for the rest. */
const BATCH = 200;

export const mergeContactInternal = internalMutation({
  args: { fromId: v.id('contacts'), intoId: v.id('contacts') },
  handler: async (ctx, args): Promise<{ moved: number; done: boolean }> => {
    if (args.fromId === args.intoId) return { moved: 0, done: true };
    const from = await ctx.db.get(args.fromId);
    const into = await ctx.db.get(args.intoId);
    if (!from || !into) return { moved: 0, done: true };

    let budget = BATCH;
    let moved = 0;

    const messages = await ctx.db
      .query('messages')
      .withIndex('by_contact', (q) => q.eq('contactId', args.fromId))
      .take(budget);
    for (const m of messages) {
      await ctx.db.patch(m._id, { contactId: args.intoId, remoteJid: into.remoteJid });
    }
    budget -= messages.length;
    moved += messages.length;

    const repoint = async (
      rows: Array<{
        _id: Id<'drafts' | 'tasks' | 'reminders' | 'meetings' | 'contactGoals' | 'memories'>;
      }>,
    ) => {
      for (const row of rows) {
        await ctx.db.patch(row._id, { contactId: args.intoId });
      }
      budget -= rows.length;
      moved += rows.length;
    };

    if (budget > 0)
      await repoint(
        await ctx.db
          .query('drafts')
          .withIndex('by_contact_and_status', (q) => q.eq('contactId', args.fromId))
          .take(budget),
      );
    if (budget > 0)
      await repoint(
        await ctx.db
          .query('tasks')
          .withIndex('by_contact', (q) => q.eq('contactId', args.fromId))
          .take(budget),
      );
    if (budget > 0)
      await repoint(
        await ctx.db
          .query('reminders')
          .withIndex('by_contact', (q) => q.eq('contactId', args.fromId))
          .take(budget),
      );
    if (budget > 0)
      await repoint(
        await ctx.db
          .query('meetings')
          .withIndex('by_contact_and_status', (q) => q.eq('contactId', args.fromId))
          .take(budget),
      );
    if (budget > 0)
      await repoint(
        await ctx.db
          .query('contactGoals')
          .withIndex('by_contact_and_status', (q) => q.eq('contactId', args.fromId))
          .take(budget),
      );
    if (budget > 0)
      await repoint(
        await ctx.db
          .query('memories')
          .withIndex('by_contact_scope_status', (q) => q.eq('contactId', args.fromId))
          .take(budget),
      );

    if (budget <= 0) {
      await ctx.scheduler.runAfter(0, internal.contactMerge.mergeContactInternal, args);
      return { moved, done: false };
    }

    // Derived per-contact profiles are rebuilt from the moved messages.
    for (const p of await ctx.db
      .query('replyStyleProfiles')
      .withIndex('by_contactId', (q) => q.eq('contactId', args.fromId))
      .take(20)) {
      await ctx.db.delete(p._id);
    }
    for (const p of await ctx.db
      .query('contactMemoryProfiles')
      .withIndex('by_contact', (q) => q.eq('contactId', args.fromId))
      .take(20)) {
      await ctx.db.delete(p._id);
    }

    const patch: Record<string, unknown> = {};
    if (isLidJid(from.remoteJid) && !into.lidJid) patch.lidJid = from.remoteJid;
    if (
      from.lastMessageAt !== undefined &&
      (into.lastMessageAt === undefined || from.lastMessageAt > into.lastMessageAt)
    ) {
      patch.lastMessageAt = from.lastMessageAt;
    }
    if (!into.pushName && from.pushName) patch.pushName = from.pushName;
    if (Object.keys(patch).length > 0) await ctx.db.patch(args.intoId, patch);

    await ctx.db.delete(args.fromId);
    await refreshChatState(ctx, args.intoId);
    console.log('contactMerge: merged duplicate chat', {
      from: from.remoteJid,
      into: into.remoteJid,
    });
    return { moved, done: true };
  },
});

// --- One-off repair for duplicates created before LID tracking ------------------

export const listLidContactsPageInternal = internalQuery({
  args: { instance: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query('contacts')
      .withIndex('by_instance', (q) => q.eq('instance', args.instance))
      .paginate({ numItems: 200, cursor: args.cursor });
    return {
      lidContacts: result.page
        .filter((c) => isLidJid(c.remoteJid))
        .map((c) => ({ _id: c._id, remoteJid: c.remoteJid, displayName: c.displayName })),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

export const linkLidContactInternal = internalMutation({
  args: {
    lidContactId: v.id('contacts'),
    phoneJid: v.string(),
    dryRun: v.boolean(),
  },
  handler: async (ctx, args): Promise<'merge' | 'convert' | 'skip'> => {
    const lidContact = await ctx.db.get(args.lidContactId);
    if (!lidContact || !isLidJid(lidContact.remoteJid)) return 'skip';
    const phone = phoneFromJid(args.phoneJid);
    const target =
      (await ctx.db
        .query('contacts')
        .withIndex('by_instance_and_remoteJid', (q) =>
          q.eq('instance', lidContact.instance).eq('remoteJid', args.phoneJid),
        )
        .first()) ??
      (phone
        ? await ctx.db
            .query('contacts')
            .withIndex('by_instance_and_normalizedPhone', (q) =>
              q.eq('instance', lidContact.instance).eq('normalizedPhone', phone),
            )
            .first()
        : null);

    if (target && target._id !== lidContact._id) {
      if (!args.dryRun) await rememberLid(ctx, target, lidContact.remoteJid);
      return 'merge';
    }
    // No phone contact yet: this chat simply becomes the phone-number chat.
    if (!args.dryRun) {
      await ctx.db.patch(lidContact._id, {
        remoteJid: args.phoneJid,
        lidJid: lidContact.remoteJid,
        normalizedPhone: phone,
        phoneNumber: phone,
      });
    }
    return 'convert';
  },
});

/**
 * Finds every `@lid` chat, asks Evolution for its phone JID, and merges or
 * converts it. Run dry first:
 *   npx convex run contactMerge:repairLidContactsInternal '{"dryRun":true}'
 */
export const repairLidContactsInternal = internalAction({
  args: { dryRun: v.boolean() },
  handler: async (
    ctx,
    args,
  ): Promise<{ scanned: number; merge: number; convert: number; unresolved: number }> => {
    const { lookupPhoneJidForLid } = await import('./providers/evolution');
    const instance = getEnvInstance();
    if (!instance) throw new Error('No instance configured');

    const report = { scanned: 0, merge: 0, convert: 0, unresolved: 0 };
    let cursor: string | null = null;
    for (;;) {
      const page: {
        lidContacts: Array<{ _id: Id<'contacts'>; remoteJid: string; displayName?: string }>;
        continueCursor: string;
        isDone: boolean;
      } = await ctx.runQuery(internal.contactMerge.listLidContactsPageInternal, {
        instance,
        cursor,
      });
      for (const c of page.lidContacts) {
        report.scanned++;
        const phoneJid = await lookupPhoneJidForLid({ instance, lidJid: c.remoteJid });
        if (!phoneJid) {
          report.unresolved++;
          continue;
        }
        const outcome: 'merge' | 'convert' | 'skip' = await ctx.runMutation(
          internal.contactMerge.linkLidContactInternal,
          { lidContactId: c._id, phoneJid, dryRun: args.dryRun },
        );
        if (outcome !== 'skip') report[outcome]++;
        console.log('repairLidContacts', {
          lid: c.remoteJid,
          name: c.displayName,
          phoneJid,
          outcome,
          dryRun: args.dryRun,
        });
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    return report;
  },
});

// --- One-off repair: chats renamed to the owner's own name -----------------------
// Older ingest copied pushName from messages *I* sent onto the contact, so many
// chats ended up titled with my own WhatsApp name. Restore each from the latest
// message the contact sent themselves.

export const repairOwnerNamedContactsInternal = internalMutation({
  args: {
    instance: v.string(),
    ownerName: v.string(),
    dryRun: v.boolean(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ checked: number; fixed: number; changes: string[]; done: boolean }> => {
    const page = await ctx.db
      .query('contacts')
      .withIndex('by_instance', (q) => q.eq('instance', args.instance))
      .paginate({ numItems: 100, cursor: args.cursor ?? null });
    const changes: string[] = [];
    for (const c of page.page) {
      if (c.isGroup || c.remoteJid.endsWith('@g.us')) continue;
      const pushWrong = c.pushName === args.ownerName;
      const displayWrong = c.displayName === args.ownerName;
      if (!pushWrong && !displayWrong) continue;

      const recent = await ctx.db
        .query('messages')
        .withIndex('by_contact_and_timestamp', (q) => q.eq('contactId', c._id))
        .order('desc')
        .take(100);
      const theirs = recent.find(
        (m) => !m.fromMe && typeof m.pushName === 'string' && m.pushName.length > 0,
      )?.pushName;
      const realName = theirs && theirs !== args.ownerName ? theirs : undefined;
      const fallback = c.normalizedPhone ?? c.phoneNumber ?? c.remoteJid.split('@')[0];

      const patch: { pushName?: string; displayName?: string } = {};
      if (pushWrong) patch.pushName = realName;
      if (displayWrong) patch.displayName = realName ?? fallback;
      changes.push(
        `${c.remoteJid}: "${args.ownerName}" -> "${patch.displayName ?? c.displayName}"`,
      );
      if (!args.dryRun) await ctx.db.patch(c._id, patch);
    }
    if (!page.isDone && !args.dryRun) {
      await ctx.scheduler.runAfter(0, internal.contactMerge.repairOwnerNamedContactsInternal, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return {
      checked: page.page.length,
      fixed: changes.length,
      changes,
      done: page.isDone,
    };
  },
});
