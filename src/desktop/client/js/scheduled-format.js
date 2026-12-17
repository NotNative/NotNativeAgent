// SPDX-License-Identifier: Apache-2.0

export function scheduleSummary(schedule) {
  if (!schedule || typeof schedule !== 'object') return 'Invalid schedule';
  if (schedule.kind === 'once') return `Once · ${formatScheduledTimestamp(schedule.at)}`;
  if (schedule.kind === 'daily') return `Daily at ${schedule.time}`;
  if (schedule.kind === 'cron') return `Cron · ${schedule.cron}`;
  if (schedule.kind === 'interval') {
    const minutes = schedule.minutes;
    if (minutes >= 60 && minutes % 60 === 0) {
      const hours = minutes / 60;
      return `Every ${hours} hour${hours === 1 ? '' : 's'}`;
    }
    return `Every ${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  return 'Invalid schedule';
}

export function formatScheduledTimestamp(timestamp) {
  if (!Number.isFinite(timestamp)) return '—';
  return new Date(timestamp).toLocaleString([], {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

export function scheduledStatusSummary(task) {
  if (task.lastStatus === 'running') return 'Running…';
  if (task.lastStatus === 'sent') return `Sent ${formatScheduledTimestamp(task.lastRunAt)}`;
  if (task.lastStatus === 'error') return `Failed ${formatScheduledTimestamp(task.lastRunAt)}`;
  if (task.lastStatus === 'skipped') return `Skipped ${formatScheduledTimestamp(task.lastRunAt)}`;
  return 'Never run';
}

export function toLocalDateTimeInput(timestamp) {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromLocalDateTimeInput(value) {
  if (typeof value !== 'string' || !value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function pad(value) {
  return String(value).padStart(2, '0');
}
