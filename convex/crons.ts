import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';

const crons = cronJobs();

crons.interval('daily summary', { hours: 4 }, internal.summaries.generateDailySummaryAll, {});

crons.cron('check-in scan', '0 9 * * *', internal.checkins.scanForCheckInsInternal, {});

crons.cron('memory expiry sweep', '30 3 * * *', internal.memories.sweepExpiredInternal, {});

crons.interval(
  'contact memory profiles',
  { hours: 1 },
  internal.contactMemory.processDueProfilesInternal,
  {},
);

// Safety net for the webhook: pulls anything Evolution has that we don't.
crons.interval(
  'message catch-up sync',
  { minutes: 2 },
  internal.messageSync.syncRecentInternal,
  {},
);

crons.interval(
  'delivery health check',
  { minutes: 10 },
  internal.messageSync.checkDeliveryInternal,
  {},
);

crons.interval('contact goals', { minutes: 5 }, internal.contactGoals.runDueGoalsInternal, {});

// Profile-picture URLs from WhatsApp are signed and rotate, so cached ones are
// re-verified on a rolling basis rather than trusted indefinitely.
crons.interval('avatar refresh', { hours: 6 }, internal.contacts.sweepAvatarsInternal, {});

export default crons;
