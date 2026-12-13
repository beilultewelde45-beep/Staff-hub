import { nowKampala } from '../utils/time.js';
import { markAbsences } from '../services/attendanceWorkflowService.js';
import { deactivateLeavers } from '../services/offboardingService.js';

/** Run the guide's daily absence and after-last-day account jobs in Kampala time. */
export function createDailyJobRunner({
  markAbsencesFn = markAbsences,
  deactivateLeaversFn = deactivateLeavers,
  logger = console,
} = {}) {
  const lastRun = { absence: '', deactivation: '' };
  return async function runDueJobs(now = new Date()) {
    const local = nowKampala(now);
    const date = local.format('YYYY-MM-DD');
    const clock = local.format('HH:mm');
    if (clock === '23:55' && lastRun.absence !== date) {
      lastRun.absence = date;
      try { await markAbsencesFn(date, { now }); }
      catch (err) { logger.error?.('Daily absence marking failed:', err); }
    }
    if (clock === '00:10' && lastRun.deactivation !== date) {
      lastRun.deactivation = date;
      try { await deactivateLeaversFn({ now }); }
      catch (err) { logger.error?.('Daily leaver deactivation failed:', err); }
    }
  };
}

export function startDailyJobs({ intervalMs = 30_000, logger = console } = {}) {
  const runDueJobs = createDailyJobRunner({ logger });
  const tick = () => { void runDueJobs().catch((err) => logger.error?.('Daily job scheduler failed:', err)); };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return timer;
}
