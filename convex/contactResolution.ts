/**
 * Finding the contact (chat) a WhatsApp message belongs to.
 *
 * WhatsApp addresses one-to-one chats two ways: the phone JID
 * (`233…@s.whatsapp.net`) and a privacy id (`…@lid`). Some payloads carry both
 * (`remoteJid` + `remoteJidAlt`), some only the `@lid`. Without remembering the
 * pairing, an `@lid`-only message would open a second, phantom chat for the
 * same person, and messages would seem to vanish from the real one.
 */
import type { MutationCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { internal } from './_generated/api';
import { canonicalWhatsAppJid } from './whatsappJid';

export function isLidJid(jid: string | undefined): boolean {
  return typeof jid === 'string' && jid.endsWith('@lid');
}

export function phoneFromJid(jid: string): string | undefined {
  // An @lid's digits are not a phone number; never treat them as one.
  if (isLidJid(jid) || jid.endsWith('@g.us')) return undefined;
  const phone = jid.split('@')[0]?.replace(/\D/g, '');
  return phone && phone.length >= 7 ? phone : undefined;
}

export type ResolvedChat = {
  /** Best JID for this chat: the phone JID when known, else what arrived. */
  canonicalRemoteJid: string;
  /** The `@lid` seen on this message, if any. */
  lidJid?: string;
  existingContact: Doc<'contacts'> | null;
};

export async function resolveChat(
  ctx: MutationCtx,
  args: { instance: string; remoteJid: string; remoteJidAlt?: string },
): Promise<ResolvedChat> {
  const { instance } = args;
  let canonicalRemoteJid = canonicalWhatsAppJid(args.remoteJid, args.remoteJidAlt);
  const lidJid: string | undefined = isLidJid(args.remoteJid)
    ? args.remoteJid
    : isLidJid(args.remoteJidAlt)
      ? args.remoteJidAlt
      : undefined;

  const byJid = (jid: string) =>
    ctx.db
      .query('contacts')
      .withIndex('by_instance_and_remoteJid', (q) =>
        q.eq('instance', instance).eq('remoteJid', jid),
      )
      .first();

  // 1. Exact chat (phone JID, group JID, or an @lid chat we only know by lid).
  let existingContact = await byJid(canonicalRemoteJid);

  // 2. A phone contact that has learned this @lid. Preferred over an @lid-only
  //    contact, which is the phantom duplicate this module exists to avoid.
  if (lidJid && (!existingContact || isLidJid(existingContact.remoteJid))) {
    const byLid = await ctx.db
      .query('contacts')
      .withIndex('by_instance_and_lidJid', (q) => q.eq('instance', instance).eq('lidJid', lidJid))
      .first();
    if (byLid && !isLidJid(byLid.remoteJid)) {
      existingContact = byLid;
      canonicalRemoteJid = byLid.remoteJid;
    } else if (!existingContact && byLid) {
      existingContact = byLid;
    }
  }

  // 3. Older rows stored under the raw JID before canonicalisation.
  if (!existingContact && canonicalRemoteJid !== args.remoteJid) {
    existingContact = await byJid(args.remoteJid);
  }

  // 4. Same phone number saved another way (device contacts, `bimi:` ids).
  const phone = phoneFromJid(canonicalRemoteJid);
  if (!existingContact && phone) {
    existingContact = await ctx.db
      .query('contacts')
      .withIndex('by_instance_and_normalizedPhone', (q) =>
        q.eq('instance', instance).eq('normalizedPhone', phone),
      )
      .first();
  }

  return { canonicalRemoteJid, lidJid, existingContact };
}

/**
 * Record that `lidJid` belongs to `contact` (a phone-JID contact), and fold any
 * phantom `@lid` chat for the same person into it.
 */
export async function rememberLid(
  ctx: MutationCtx,
  contact: Doc<'contacts'>,
  lidJid: string | undefined,
): Promise<void> {
  if (!lidJid || isLidJid(contact.remoteJid) || contact.remoteJid.endsWith('@g.us')) return;
  if (contact.lidJid !== lidJid) {
    await ctx.db.patch(contact._id, { lidJid });
  }
  const phantom = await ctx.db
    .query('contacts')
    .withIndex('by_instance_and_remoteJid', (q) =>
      q.eq('instance', contact.instance).eq('remoteJid', lidJid),
    )
    .first();
  if (phantom && phantom._id !== contact._id) {
    await ctx.scheduler.runAfter(0, internal.contactMerge.mergeContactInternal, {
      fromId: phantom._id,
      intoId: contact._id,
    });
  }
}
