/**
 * Transport-agnostic core flows shared by the MCP tools (mcp.ts) and the
 * REST routes (rest.ts): validate input → call NTS → cache on success →
 * cache-fallback on upstream failure.
 *
 * Both channels get identical semantics because they call the same two
 * functions; only the response envelope (MCP tool result vs HTTP status)
 * differs per channel.
 */

import { statusKey, verifyKey, type KbvCache } from './cache.js';
import type { HsCheckOutcome } from './hs-guard.js';
import type { HsMaster } from './hs-master.js';
import type { TradeDeps } from './import-requirements.js';
import type { SanctionsLookup, SanctionView } from './sanctions.js';
import type { SearchResponse } from './search.js';
import {
  buildStatusResult,
  InvalidInputError,
  normalizeBusinessNumber,
  toNtsDate,
  type StatusResult,
  type VerifyResult,
} from './normalize.js';
import { MAX_BATCH, NtsError, type NtsClient, type NtsStatusItem } from './nts.js';
import type { ToolRejection } from './tool-rejections.js';

export type ToolOutcome =
  | 'ok'
  /** MCP batch: some entries answered, the rest not checked. */
  | 'partial'
  | 'cache_fallback'
  | 'invalid_input'
  | 'upstream_unavailable'
  | 'internal_error'
  | 'free_tier_exceeded';

export interface Deps {
  nts: NtsClient;
  cache: KbvCache;
  /** Metrics only — implementations must not receive or log query contents. */
  log?: (info: { tool: string; outcome: ToolOutcome; ms: number }) => void;
  /** MCP calls the SDK rejected before any handler ran: tool, field and failure kind only — never values. */
  onToolRejected?: (r: ToolRejection) => void;
  /**
   * Name search, injected only where a name index is configured. Absent on a
   * plain deployment, which then answers 503 for the search route rather than
   * pretending to have an empty index.
   */
  search?: (query: string, opts: { full: boolean; limit?: number }) => Promise<SearchResponse>;
  /**
   * Debarment lookup for batch screening. Absent on a server without the
   * data, which then omits the field entirely rather than reporting an empty
   * array — "not checked" and "none found" must stay distinguishable.
   */
  sanctions?: SanctionsLookup;
  /**
   * HS code master for the import-requirements route. Absent where no index
   * bucket is configured; the route's validation then never mounts.
   */
  hsMaster?: () => Promise<HsMaster>;
  /** Metrics for HS validation — outcome only, never the code. */
  hsLog?: (info: { outcome: HsCheckOutcome; stale_master?: boolean }) => void;
  /** Import/export requirements (Trade Desk). Present only with TRADE_DESK_ENABLED. */
  trade?: TradeDeps;
}

export interface ServiceError {
  outcome: 'invalid_input' | 'upstream_unavailable' | 'internal_error';
  error: string;
  message: string;
}

export type ServiceResult<T> = { outcome: 'ok' | 'cache_fallback'; result: T } | ServiceError;

export function isServiceError<T>(res: ServiceResult<T>): res is ServiceError {
  return res.outcome !== 'ok' && res.outcome !== 'cache_fallback';
}

export const UPSTREAM_UNAVAILABLE_MESSAGE =
  'The Korea NTS upstream API is currently unavailable and no cached result exists for this query. Please retry later.';

export interface VerifyInput {
  business_number: string;
  representative_name: string;
  opening_date: string;
  address?: string | undefined;
}

export interface BatchSummary {
  total: number;
  active: number;
  suspended: number;
  closed: number;
  not_registered: number;
  /** Entries under a debarment in force today; absent when unchecked. */
  sanctioned?: number;
}

/** A batch row: registration status, plus debarments when available. */
export type BatchEntry = StatusResult & { sanctions?: SanctionView[] };

export interface BatchResult {
  results: BatchEntry[];
  summary: BatchSummary;
}

/**
 * Shared flow: validate via `prepare` (throws InvalidInputError), fetch fresh
 * from the upstream, cache on success, fall back to the cache on NtsError.
 */
async function run<T extends StatusResult | VerifyResult>(
  deps: Deps,
  tool: string,
  prepare: () => {
    cacheKey: string;
    fetchFresh: () => Promise<T>;
    onSuccess?: (result: T) => void;
  },
): Promise<ServiceResult<T>> {
  const started = Date.now();
  const done = (outcome: ToolOutcome, value: ServiceResult<T>): ServiceResult<T> => {
    deps.log?.({ tool, outcome, ms: Date.now() - started });
    return value;
  };
  let plan: ReturnType<typeof prepare>;
  try {
    plan = prepare();
  } catch (err) {
    if (err instanceof InvalidInputError) {
      return done('invalid_input', { outcome: 'invalid_input', error: err.code, message: err.message });
    }
    return done('internal_error', { outcome: 'internal_error', error: 'internal_error', message: 'Unexpected server error.' });
  }
  try {
    const result = await plan.fetchFresh();
    deps.cache.set(plan.cacheKey, { result, fetchedAt: result.checked_at });
    plan.onSuccess?.(result);
    return done('ok', { outcome: 'ok', result });
  } catch (err) {
    if (err instanceof NtsError) {
      const entry = deps.cache.get(plan.cacheKey);
      if (entry) {
        const stale = { ...(entry.result as T), cache: true, checked_at: entry.fetchedAt };
        return done('cache_fallback', { outcome: 'cache_fallback', result: stale });
      }
      return done('upstream_unavailable', {
        outcome: 'upstream_unavailable',
        error: 'upstream_unavailable',
        message: UPSTREAM_UNAVAILABLE_MESSAGE,
      });
    }
    return done('internal_error', { outcome: 'internal_error', error: 'internal_error', message: 'Unexpected server error.' });
  }
}

export async function checkStatus(
  deps: Deps,
  rawBusinessNumber: string,
  logAs = 'check_korean_business_status',
): Promise<ServiceResult<StatusResult>> {
  return run(deps, logAs, () => {
    const bNo = normalizeBusinessNumber(rawBusinessNumber);
    return {
      cacheKey: statusKey(bNo),
      fetchFresh: async () => {
        const items = await deps.nts.checkStatus([bNo]);
        const item: NtsStatusItem = items.find((i) => i.b_no === bNo) ?? items[0] ?? { b_no: bNo };
        return buildStatusResult(bNo, item, { cache: false, checkedAt: new Date().toISOString() });
      },
    };
  });
}

/**
 * Batch status check (PHASE2 stage 1): up to MAX_BATCH numbers in ONE NTS
 * /status call. Unlike the single-number flow (always fresh, cache only as
 * outage fallback), the batch flow reuses cached per-number results — cache
 * hits are excluded from the NTS request to conserve the daily quota, and
 * are marked `cache: true` with their original checked_at.
 */
export async function checkStatusBatch(
  deps: Deps,
  rawNumbers: string[],
  logAs = 'check_korean_business_batch',
): Promise<ServiceResult<BatchResult>> {
  const started = Date.now();
  const done = (outcome: ToolOutcome, value: ServiceResult<BatchResult>): ServiceResult<BatchResult> => {
    deps.log?.({ tool: logAs, outcome, ms: Date.now() - started });
    return value;
  };

  // All validation happens before any network call (PHASE2 stage 1 rule).
  if (rawNumbers.length === 0) {
    return done('invalid_input', {
      outcome: 'invalid_input',
      error: 'invalid_business_number',
      message: 'business_numbers must contain at least 1 entry.',
    });
  }
  if (rawNumbers.length > MAX_BATCH) {
    return done('invalid_input', {
      outcome: 'invalid_input',
      error: 'batch_limit_exceeded',
      message: `business_numbers accepts at most ${MAX_BATCH} entries per call (got ${rawNumbers.length}).`,
    });
  }
  let normalized: string[];
  try {
    normalized = rawNumbers.map((raw, i) => {
      try {
        return normalizeBusinessNumber(raw);
      } catch (err) {
        throw new InvalidInputError(`business_numbers[${i}]: ${(err as Error).message}`);
      }
    });
  } catch (err) {
    return done('invalid_input', {
      outcome: 'invalid_input',
      error: 'invalid_business_number',
      message: (err as Error).message,
    });
  }

  const resultByNumber = new Map<string, StatusResult>();
  const toFetch: string[] = [];
  for (const bNo of new Set(normalized)) {
    const entry = deps.cache.get(statusKey(bNo));
    if (entry) {
      // statusKey entries only ever hold StatusResult (verify warms them
      // with identity_match already stripped).
      resultByNumber.set(bNo, { ...(entry.result as StatusResult), cache: true, checked_at: entry.fetchedAt });
    } else {
      toFetch.push(bNo);
    }
  }

  if (toFetch.length > 0) {
    try {
      const items = await deps.nts.checkStatus(toFetch);
      const checkedAt = new Date().toISOString();
      for (const bNo of toFetch) {
        const item: NtsStatusItem = items.find((i) => i.b_no === bNo) ?? { b_no: bNo };
        const result = buildStatusResult(bNo, item, { cache: false, checkedAt });
        deps.cache.set(statusKey(bNo), { result, fetchedAt: checkedAt });
        resultByNumber.set(bNo, result);
      }
    } catch (err) {
      if (err instanceof NtsError) {
        return done('upstream_unavailable', {
          outcome: 'upstream_unavailable',
          error: 'upstream_unavailable',
          message: UPSTREAM_UNAVAILABLE_MESSAGE,
        });
      }
      return done('internal_error', { outcome: 'internal_error', error: 'internal_error', message: 'Unexpected server error.' });
    }
  }

  // One entry per input element, order preserved; duplicates share a result.
  let results: BatchEntry[] = normalized.map((bNo) => resultByNumber.get(bNo) as StatusResult);
  const summary: BatchSummary = { total: results.length, active: 0, suspended: 0, closed: 0, not_registered: 0 };
  for (const r of results) summary[r.status] += 1;

  // Screening layer: a company can be active and still barred from public
  // contracts, which is the answer a procurement list is really after.
  if (deps.sanctions) {
    try {
      const found = await deps.sanctions([...new Set(normalized)]);
      results = results.map((r) => ({ ...r, sanctions: found.get(r.business_number) ?? [] }));
      summary.sanctioned = results.filter((r) => r.sanctions?.some((s) => s.active)).length;
    } catch {
      // Debarment data is an enrichment: losing it must not cost the caller
      // the status answers they already paid for. The field stays absent,
      // which reads as "not checked" rather than "none found".
    }
  }
  return done('ok', { outcome: 'ok', result: { results, summary } });
}

export async function verifyBusiness(
  deps: Deps,
  input: VerifyInput,
  logAs = 'verify_korean_business',
): Promise<ServiceResult<VerifyResult>> {
  return run(deps, logAs, () => {
    const bNo = normalizeBusinessNumber(input.business_number);
    const startDt = toNtsDate(input.opening_date);
    const address = input.address;
    return {
      cacheKey: verifyKey(bNo, { p_nm: input.representative_name, start_dt: startDt, b_adr: address }),
      fetchFresh: async () => {
        const [validateItems, statusItems] = await Promise.all([
          deps.nts.validate([
            { b_no: bNo, start_dt: startDt, p_nm: input.representative_name, ...(address ? { b_adr: address } : {}) },
          ]),
          deps.nts.checkStatus([bNo]),
        ]);
        const statusItem: NtsStatusItem = statusItems.find((i) => i.b_no === bNo) ?? statusItems[0] ?? { b_no: bNo };
        const base = buildStatusResult(bNo, statusItem, { cache: false, checkedAt: new Date().toISOString() });
        return { ...base, identity_match: validateItems[0]?.valid === '01' };
      },
      // A successful verify also warms the status flow's fallback cache.
      onSuccess: (result) => {
        const { identity_match: _ignored, ...statusOnly } = result;
        deps.cache.set(statusKey(bNo), { result: statusOnly, fetchedAt: result.checked_at });
      },
    };
  });
}
