/**
 * What an MCP caller reads when the daily free tier stops a lookup.
 *
 * An MCP client such as claude.ai cannot answer an HTTP 402, so this text is
 * the only thing between a blocked caller and a next step. It says what was
 * and was not checked, when the allowance refills, where to ask for more, and
 * the paid REST routes. Routes and prices come from the table behind the 402s.
 */

import { BASE_URL, REPO_URL, routePrices, type PricedRoutes } from './discovery.js';

export const ISSUES_URL = `${REPO_URL}/issues`;

/** Marks a batch entry that was not looked up. Never one of the registry statuses. */
export const NOT_CHECKED = 'not_checked';
export type NotCheckedReason = 'free_limit_reached' | 'invalid_number';

/** Query strings and path placeholders a caller needs to turn a route into a URL. */
const URL_SUFFIX: Record<string, string> = {
  '/v1/business/search': '?q={name}',
  '/v1/korea-import/requirements': '?hs_code={hs_code}',
};

/** The paid route that does the same job as each MCP tool. */
const TOOL_ROUTE: Record<string, string> = {
  check_korean_business_status: '/v1/business/:brno/status',
  check_korean_business_batch: '/v1/business/batch',
  find_korean_business: '/v1/business/search',
  verify_korean_business: '/v1/business/verify',
  check_korea_import_requirements: '/v1/korea-import/requirements',
  check_korea_import_requirements_batch: '/v1/korea-import/requirements/batch',
};

/**
 * "- GET https://…/v1/business/search?q={name} — $0.02", one line per paid
 * route, starting with the one that matches the tool the caller just used.
 */
export function paidRouteLines(routes: PricedRoutes, unitNotes: Record<string, string> = {}, tool?: string): string {
  const own = tool === undefined ? undefined : TOOL_ROUTE[tool];
  const all = routePrices(routes, unitNotes);
  return [...all.filter((r) => r.path === own), ...all.filter((r) => r.path !== own)]
    .map(({ method, path, price }) => `- ${method} ${BASE_URL}${path.replace(':brno', '{business_number}')}${URL_SUFFIX[path] ?? ''} — ${price}`)
    .join('\n');
}

export interface FreeTierInfo {
  dailyLimit: number;
  /** Lookups left today, after this call. */
  left: number;
  /** Output of paidRouteLines; absent when this deployment is not charging. */
  paidRoutes?: string;
}

/** The part every blocked caller gets, whatever tool they called. */
export function moreLookupsText(info: FreeTierInfo): string {
  return [
    `Free use is about ${info.dailyLimit} lookups a day, refilled at 00:00 UTC (09:00 in Korea). ` +
      'They are counted per IP address, so other people on the same network or AI app may share them.',
    `Need more? Leave your list size and how often you need it checked at ${ISSUES_URL} . ` +
      'It is a public board, so do not post business registration numbers there.',
    ...(info.paidRoutes
      ? [`Clients with an x402 wallet (USDC on Base) can pay per call at these REST endpoints:\n${info.paidRoutes}`]
      : []),
  ].join('\n\n');
}

/** Nothing was looked up: the call needs more free lookups than are left. */
export function blockedText(needed: number, info: FreeTierInfo, numbersSent?: number): string {
  const why =
    info.left > 0
      ? `Nothing was checked. This call needs ${needed} free lookups and ${info.left} are left today, so send ${info.left} or fewer at a time.`
      : numbersSent !== undefined
        ? `Checked 0 of ${numbersSent} business numbers. Not checked: ${numbersSent}. Free lookups left today: 0.`
        : 'Nothing was checked. Free lookups left today: 0.';
  return `${why}\n\n${moreLookupsText(info)}`;
}

/** Some entries of a business-number batch were answered and some were not. */
export function partialBatchText(
  counts: { total: number; checked: number; overLimit: number; invalid: number },
  info: FreeTierInfo | undefined,
): string {
  const { total, checked, overLimit, invalid } = counts;
  const reasons = [
    ...(overLimit > 0 ? [`${overLimit} because today's free lookups ran out`] : []),
    ...(invalid > 0 ? [`${invalid} because the entry is not a 10-digit number (no free lookup used)`] : []),
  ].join(', ');
  const head =
    `Checked ${checked} of ${total} business numbers. Not checked: ${total - checked} (${reasons}). ` +
    'Entries marked "not_checked" have no result: they are not confirmed as active, clear or problem-free.' +
    (info ? ` Free lookups left today: ${info.left}.` : '');
  return overLimit > 0 && info ? `${head}\n\n${moreLookupsText(info)}` : head;
}
