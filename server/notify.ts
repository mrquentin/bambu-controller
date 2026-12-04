import type { PushEventKind } from '../shared/api.ts';
import { printerPage } from '../shared/pages.ts';
import { hmsCode, hmsSeverity, printErrorCode } from '../shared/printer.ts';
import type { JobSnapshot, PrinterEvent } from './bambu/job-events.ts';
import { sendToChannels } from './channels.ts';
import { log } from './log.ts';
import { pushToSubscribers, type PushMessage } from './push.ts';

/**
 * Printer-event notifications: what to say about an event, said once, then
 * delivered to every browser push subscription and every notification
 * channel (ntfy, Gotify, Discord, Telegram, webhook) that wants that event.
 */

/** The same HMS alert on the same printer is notified at most once per window. */
const HMS_REPEAT_MS = 30 * 60_000;

const HMS_SEVERITY: Record<number, string> = { 1: 'Fatal', 2: 'Serious', 3: 'Common', 4: 'Info' };

function duration(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

function progress(job: JobSnapshot) {
  const parts = [job.task ? job.task.slice(0, 100) : 'Print job'];
  if (job.percent !== null) parts.push(`${job.percent}%`);
  if (job.layer !== null && job.totalLayers) parts.push(`layer ${job.layer}/${job.totalLayers}`);
  return parts.join(' · ');
}

/** A printer event's notification, and the preference that enables it. */
export type EventMessage = PushMessage & { kind: PushEventKind };

/** Notification for a printer event, or null when it isn't notified. */
export function messageFor(printer: { id: number; name: string }, event: PrinterEvent): EventMessage | null {
  const name = printer.name.slice(0, 60);
  const base = { url: printerPage(printer.id), ttl: 12 * 3600 };
  const make = (kind: PushEventKind, title: string, body: string, urgency: PushMessage['urgency'] = 'normal'): EventMessage => ({
    ...base,
    kind,
    title: `${name}: ${title}`,
    body,
    tag: `printer-${printer.id}-${kind}`,
    // One collapse slot per printer and kind, so e.g. a pending HMS alert is
    // never replaced by a later "finished" while the device is offline.
    topic: `printer-${printer.id}-${kind}`,
    urgency,
  });
  const job = event.job;
  switch (event.type) {
    case 'job_started': {
      if (event.observedMidway) return null;
      const eta = job.remainingMinutes ? ` · ${duration(job.remainingMinutes)} left` : '';
      return make('started', 'print started', `${job.task?.slice(0, 100) ?? 'Print job'}${eta}`);
    }
    case 'job_finished':
      return make('finished', 'print finished', job.task?.slice(0, 100) ?? 'Print job');
    case 'job_failed': {
      const error = event.printError ? ` · error ${printErrorCode(event.printError)}` : '';
      return make('failed', 'print failed or cancelled', `${progress(job)}${error}`, 'high');
    }
    case 'job_paused': {
      if (event.printError) {
        return make('paused', 'print paused, needs attention', `${progress(job)} · error ${printErrorCode(event.printError)}`, 'high');
      }
      return make('paused', 'print paused', progress(job));
    }
    case 'hms_raised': {
      const shown = event.alerts.slice(0, 3).map((a) => `HMS_${hmsCode(a).code} (${HMS_SEVERITY[hmsSeverity(a)] ?? 'Unknown'})`);
      if (event.alerts.length > 3) shown.push(`+${event.alerts.length - 3} more`);
      return make('hms', event.alerts.length > 1 ? 'health alerts' : 'health alert', shown.join(', '), 'high');
    }
    default:
      return null;
  }
}

const recentHms = new Map<string, number>();

/** Drop HMS alerts already notified for this printer within the repeat window (flapping alerts). */
function freshAlerts(printerId: number, alerts: { attr: number; code: number }[], now: number) {
  for (const [key, at] of recentHms) if (now - at > HMS_REPEAT_MS) recentHms.delete(key);
  return alerts.filter((a) => {
    const key = `${printerId}:${a.attr}:${a.code}`;
    if (recentHms.has(key)) return false;
    recentHms.set(key, now);
    return true;
  });
}

/**
 * Fan a printer event out to every push subscription and channel that wants
 * it. Never throws: notifications must not affect the printer connection.
 */
export async function notifyPrinterEvent(printer: { id: number; name: string }, event: PrinterEvent): Promise<void> {
  try {
    if (event.type === 'hms_raised') {
      const alerts = freshAlerts(printer.id, event.alerts, Date.now());
      if (!alerts.length) return;
      event = { ...event, alerts };
    }
    const message = messageFor(printer, event);
    if (!message) return;
    await Promise.all([pushToSubscribers(message), sendToChannels(message, { printer, event })]);
  } catch (err) {
    log.error({ err }, 'notification failed');
  }
}
