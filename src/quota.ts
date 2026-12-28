/**
 * Free-tier quota: N lookup units per client IP per UTC day, shared by every
 * entry point (REST and MCP) so neither channel can be used to bypass the
 * other's limit. Units mirror pricing: status = 1, verify = 1, batch = one
 * per number.
 *
 * In-memory and per-instance by design (pilot scale, Cloud Run max 2
 * instances → worst case the free tier is 2x the configured limit).
 * IPs are used only as counter keys and are never logged.
 */

const SWEEP_THRESHOLD = 10_000;

export interface Quota {
  /** Consume `units` for `ip`; false when the daily limit would be exceeded. */
  tryConsume(ip: string, units: number): boolean;
  /** Give back units spent on a lookup that got no answer. */
  refund(ip: string, units: number): void;
  /** Units `ip` can still consume today. */
  remaining(ip: string): number;
}

export function createQuota(dailyLimit: number, now: () => Date = () => new Date()): Quota {
  const used = new Map<string, { day: string; units: number }>();

  function sweep(today: string): void {
    if (used.size < SWEEP_THRESHOLD) return;
    for (const [key, entry] of used) {
      if (entry.day !== today) used.delete(key);
    }
  }

  function usedToday(ip: string, today: string): number {
    const entry = used.get(ip);
    return entry && entry.day === today ? entry.units : 0;
  }

  return {
    remaining(ip) {
      return Math.max(0, dailyLimit - usedToday(ip, now().toISOString().slice(0, 10)));
    },
    refund(ip, units) {
      const today = now().toISOString().slice(0, 10);
      const current = usedToday(ip, today);
      if (current > 0) used.set(ip, { day: today, units: Math.max(0, current - units) });
    },
    tryConsume(ip, units) {
      const today = now().toISOString().slice(0, 10);
      sweep(today);
      const current = usedToday(ip, today);
      if (current + units > dailyLimit) return false;
      used.set(ip, { day: today, units: current + units });
      return true;
    },
  };
}
