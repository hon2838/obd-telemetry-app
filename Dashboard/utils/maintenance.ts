const MILLIS_PER_HOUR = 60 * 60 * 1000;
const MILLIS_PER_DAY = 24 * MILLIS_PER_HOUR;

export interface MaintenanceStatus {
  okCount: number;
  dueSoonCount: number;
  overdueCount: number;
  unknownCount?: number;
  nextUpcoming?: { name: string; kmRemaining: number | null; daysRemaining: number | null } | null;
  nextUpcomingByDate?: { name: string; dueAt: number; timeRemainingMs: number } | null;
  nextUpcomingByMileage?: { name: string; kmRemaining: number } | null;
}

export function formatMaintenanceDueTime(timeRemainingMs: number): string {
  if (timeRemainingMs < MILLIS_PER_HOUR) return 'Due today';
  if (timeRemainingMs < MILLIS_PER_DAY) {
    const hours = Math.ceil(timeRemainingMs / MILLIS_PER_HOUR);
    return `Due in ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  const days = Math.ceil(timeRemainingMs / MILLIS_PER_DAY);
  return `Due in ${days} ${days === 1 ? 'day' : 'days'}`;
}

export function formatMaintenanceMileage(kmRemaining: number): string {
  return kmRemaining < 1 ? 'less than 1 km' : `${Math.round(kmRemaining).toLocaleString()} km`;
}

export function getUpcomingMaintenanceLabels(status: MaintenanceStatus | null): string[] {
  const labels: string[] = [];
  if (!status) return labels;

  if (status.nextUpcomingByDate) {
    const { name, timeRemainingMs } = status.nextUpcomingByDate;
    labels.push(`Next by date · ${name} (${formatMaintenanceDueTime(timeRemainingMs).toLowerCase()})`);
  }
  if (status.nextUpcomingByMileage) {
    const { name, kmRemaining } = status.nextUpcomingByMileage;
    labels.push(`Next by mileage · ${name} (${formatMaintenanceMileage(kmRemaining)})`);
  }

  if (status.nextUpcomingByDate === undefined && status.nextUpcomingByMileage === undefined && status.nextUpcoming) {
    const { name, kmRemaining, daysRemaining } = status.nextUpcoming;
    const remaining = typeof kmRemaining === 'number' ? `${kmRemaining.toLocaleString()} km`
      : typeof daysRemaining === 'number' ? `${daysRemaining} days`
      : '';
    labels.push(`Next: ${name}${remaining ? ` (${remaining})` : ''}`);
  }
  return labels;
}
