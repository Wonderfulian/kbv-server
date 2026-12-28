/**
 * MCP server factory: defines the two Phase 1 tools as thin adapters over
 * the shared service layer (service.ts), which owns the upstream-first /
 * cache-fallback orchestration used by both MCP and REST.
 *
 * A fresh McpServer is built per HTTP request (stateless transport), while
 * `nts` and `cache` are process-wide singletons passed in as deps.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { blockedText, NOT_CHECKED, partialBatchText, type FreeTierInfo, type NotCheckedReason } from './free-tier.js';
import { isTestBusinessNumber, normalizeBusinessNumber, SOURCE, TEST_BUSINESS_NUMBER, type StatusResult, type VerifyResult } from './normalize.js';
import { importRequirements, TEST_HS_CODE } from './import-requirements.js';
import { classifyHsCodes, importRequirementsBatch, MAX_HS_BATCH } from './import-batch.js';
import { MAX_BATCH } from './nts.js';
import { observeToolRejections } from './tool-rejections.js';
import {
  checkStatus,
  checkStatusBatch,
  isServiceError,
  verifyBusiness,
  type BatchEntry,
  type BatchResult,
  type Deps,
  type ServiceResult,
} from './service.js';

export type { Deps, ToolOutcome } from './service.js';

/**
 * Per-request context. When `tryConsume` is present the free-tier quota is
 * enforced on MCP tool calls too (same per-IP counter as REST), so MCP
 * cannot be used to bypass the paid REST endpoints. Over-quota MCP calls get
 * a plain error (free-tier.ts) instead of an HTTP 402, and a business-number
 * batch is answered as far as the remaining free lookups reach.
 */
export interface McpRequestContext {
  tryConsume?: (units: number) => boolean;
  /** Gives back free lookups when the registry could not be reached. */
  refund?: (units: number) => void;
  /** Free lookups this caller has left today. */
  remaining?: () => number;
  dailyLimit?: number;
  /** Paid REST routes with prices, the given tool's own route first (free-tier.ts). */
  paidRoutes?: (tool: string) => string;
}

/**
 * All three tools are pure lookups against the live NTS registry: they modify
 * nothing (readOnly, non-destructive), repeating a call adds no effect beyond
 * the first (idempotent — the free-tier meter is billing bookkeeping, not a
 * world effect), and they talk to an external open-world system (NTS API).
 */
const LOOKUP_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const statusOutputShape = {
  business_number: z.string(),
  status: z.enum(['active', 'suspended', 'closed', 'not_registered']),
  status_code_raw: z.string(),
  tax_type: z.enum(['general', 'simplified', 'exempt', 'non_profit', 'unknown']),
  closed_date: z.string().nullable(),
  checked_at: z.string(),
  source: z.literal(SOURCE),
  cache: z.boolean(),
};

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function errorResult(error: string, message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error, message }, null, 2) }],
  };
}

/** Ten digits, or null when the entry is malformed. */
function tryNormalize(raw: string): string | null {
  try {
    return normalizeBusinessNumber(raw);
  } catch {
    return null;
  }
}

function toToolResult(res: ServiceResult<StatusResult | VerifyResult | BatchResult>): ToolResult {
  if (isServiceError(res)) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: res.error, message: res.message }, null, 2) }],
    };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(res.result, null, 2) }],
    structuredContent: res.result as unknown as Record<string, unknown>,
  };
}

export function buildMcpServer(deps: Deps, ctx?: McpRequestContext): McpServer {
  const server = new McpServer({ name: 'korea-business-verify', version: '0.3.2' });

  /**
   * Returns an error result when the free tier is exhausted, null otherwise.
   * `units` mirrors pricing (status/verify = 1, batch = one per number).
   */
  function quotaGate(tool: string, units: number, numbersSent?: number): ToolResult | null {
    if (units <= 0 || !ctx?.tryConsume || ctx.tryConsume(units)) return null;
    deps.log?.({ tool, outcome: 'free_tier_exceeded', ms: 0 });
    return errorResult('free_tier_exceeded', blockedText(units, freeTierInfo(tool), numbersSent));
  }

  function freeTierInfo(tool: string): FreeTierInfo {
    return { dailyLimit: ctx?.dailyLimit ?? 10, left: ctx?.remaining?.() ?? 0, paidRoutes: ctx?.paidRoutes?.(tool) };
  }

  server.registerTool(
    'check_korean_business_status',
    {
      title: 'Check Korean business status',
      description:
        'Check the registration status of a Korean business by its 10-digit business registration number ' +
        '(사업자등록번호). Returns whether the business is active, suspended, or closed, plus tax type. ' +
        'Data source: Korea National Tax Service, real-time. The number ' + TEST_BUSINESS_NUMBER + ' (Samsung ' +
        'Electronics) is exempt from the daily free tier, so you can exercise this tool while building without ' +
        'spending your allowance.',
      annotations: LOOKUP_TOOL_ANNOTATIONS,
      inputSchema: {
        business_number: z
          .string()
          .describe('10-digit Korean business registration number; hyphens/spaces allowed, e.g. "123-45-67890"'),
      },
      outputSchema: statusOutputShape,
    },
    async ({ business_number }) => {
      // The documented test number is free here too, so an agent author can
      // exercise the tool without spending the day's allowance.
      const gate = quotaGate('check_korean_business_status', isTestBusinessNumber(business_number) ? 0 : 1);
      if (gate) return gate;
      return toToolResult(await checkStatus(deps, business_number));
    },
  );

  server.registerTool(
    'check_korean_business_batch',
    {
      title: 'Batch check Korean business status',
      description:
        'Screen a list of up to 100 Korean businesses in a single call by their 10-digit business ' +
        'registration numbers (사업자등록번호). About 10 numbers a day are free: a longer list is checked as far as ' +
        'the free lookups left today reach, and every other entry comes back as "status": "not_checked", which ' +
        'means no result, not active or clear — never report those as fine. Malformed numbers are also ' +
        '"not_checked" and use no free lookup. Returns one entry per input number (order preserved) with ' +
        'registration status, tax type, and any public-procurement debarment ("부정당업자 제재") on record — ' +
        'a company can be perfectly active and still barred from public contracts. The summary counts how ' +
        'many are currently debarred. Use this for supplier, vendor or customer list screening instead of ' +
        'repeated single checks. Recently checked numbers may be answered from a cache up to 24 hours old ' +
        '(marked "cache": true). Sources: Korea National Tax Service, Public Procurement Service.',
      annotations: LOOKUP_TOOL_ANNOTATIONS,
      inputSchema: {
        business_numbers: z
          .array(z.string())
          .min(1)
          .describe('1-100 Korean business registration numbers; hyphens/spaces allowed'),
      },
      outputSchema: {
        notice: z.string().optional().describe('Present when some entries were not checked, and why'),
        results: z.array(
          z.union([
            z.object({
              ...statusOutputShape,
              // Absent when this server has no debarment data loaded; an empty
              // array means screened and clear. The two are not the same.
              sanctions: z
                .array(
                  z.object({
                    institution: z.string().optional(),
                    law: z.string().optional(),
                    begins_on: z.string().optional(),
                    ends_on: z.string().optional(),
                    status: z.string().optional(),
                    active: z.boolean(),
                  }),
                )
                .optional(),
            }),
            // No registry fields at all: nothing here can be read as a result.
            z.object({
              business_number: z.string(),
              status: z.literal(NOT_CHECKED),
              reason: z.enum(['free_limit_reached', 'invalid_number']),
            }),
          ]),
        ),
        summary: z.object({
          total: z.number(),
          active: z.number(),
          suspended: z.number(),
          closed: z.number(),
          not_registered: z.number(),
          sanctioned: z.number().optional(),
          // Present only when some entries were not checked; the counts above then cover the checked ones.
          checked: z.number().optional(),
          not_checked: z.number().optional(),
        }),
      },
    },
    async ({ business_numbers }) => {
      const tool = 'check_korean_business_batch';
      const entries = business_numbers.map((raw) => ({ raw, number: tryNormalize(raw) }));
      const valid = entries.flatMap((e) => (e.number === null ? [] : [e.number]));
      // Too long, or nothing well-formed: the service refuses it before any
      // query, and no free lookup is spent.
      if (business_numbers.length > MAX_BATCH || valid.length === 0) {
        return toToolResult(await checkStatusBatch(deps, business_numbers));
      }

      // One free lookup per distinct number; the test number is exempt.
      const metered = [...new Set(valid)].filter((n) => !isTestBusinessNumber(n));
      const grant = ctx?.remaining ? Math.min(metered.length, ctx.remaining()) : metered.length;
      if (metered.length > 0) {
        const gate = quotaGate(tool, grant > 0 ? grant : metered.length, entries.length);
        if (gate) return gate;
      }
      const withheld = new Set(metered.slice(grant));

      const asked = valid.filter((n) => !withheld.has(n));
      // An answer that leaves entries out is logged as "partial", not "ok".
      const batchDeps: Deps =
        asked.length === entries.length
          ? deps
          : { ...deps, log: (info) => deps.log?.({ ...info, outcome: info.outcome === 'ok' ? 'partial' : info.outcome }) };
      const out = await checkStatusBatch(batchDeps, asked);
      if (isServiceError(out)) {
        ctx?.refund?.(grant); // no answer, so no free lookup spent
        return toToolResult(out);
      }
      if (out.result.results.length === entries.length) return toToolResult(out);

      // Input order is kept, and what was not looked up says so in its own row.
      const answered = [...out.result.results];
      const results = entries.map(({ raw, number }) => {
        if (number !== null && !withheld.has(number)) return answered.shift() as BatchEntry;
        const reason: NotCheckedReason = number === null ? 'invalid_number' : 'free_limit_reached';
        return { business_number: number ?? raw, status: NOT_CHECKED, reason };
      });
      const checked = out.result.results.length;
      const invalid = entries.length - valid.length;
      const body = {
        // First, so it is read before the rows.
        notice: partialBatchText(
          { total: entries.length, checked, overLimit: entries.length - checked - invalid, invalid },
          ctx?.remaining ? freeTierInfo(tool) : undefined,
        ),
        results,
        summary: { ...out.result.summary, total: entries.length, checked, not_checked: entries.length - checked },
      };
      return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], structuredContent: body };
    },
  );

  if (deps.search) {
    server.registerTool(
      'find_korean_business',
      {
        title: 'Find a Korean business by name',
        description:
          'Find a Korean company by name (English or Korean) when you do not know its 10-digit business ' +
          'registration number — the number every other tool here needs. Returns ranked candidates with a ' +
          'confidence score and discriminating evidence (registration status, tax type, region), because a ' +
          'name can match several distinct companies: "Samsung Electronics" matches four. Sources: DART ' +
          '(disclosure filers, English names) and the Public Procurement Service registry (small businesses).',
        annotations: LOOKUP_TOOL_ANNOTATIONS,
        inputSchema: {
          name: z.string().min(1).describe('Company name in English or Korean, e.g. "Samsung Electronics" or "삼성전자"'),
          limit: z.number().int().min(1).max(10).optional().describe('Maximum candidates to return (default 5)'),
        },
      },
      async ({ name, limit }) => {
        const gate = quotaGate('find_korean_business', 1);
        if (gate) return gate;
        const started = Date.now();
        try {
          // MCP callers get the full response: they have already spent a free
          // lookup on it, and a candidate list without evidence would just
          // force a second call to tell the candidates apart.
          const out = await (deps.search as NonNullable<Deps['search']>)(name, { full: true, limit: limit ?? 5 });
          deps.log?.({ tool: 'find_korean_business', outcome: 'ok', ms: Date.now() - started });
          return {
            content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            structuredContent: out as unknown as Record<string, unknown>,
          };
        } catch {
          deps.log?.({ tool: 'find_korean_business', outcome: 'upstream_unavailable', ms: Date.now() - started });
          return errorResult('upstream_unavailable', 'The name index could not be read. Please retry shortly.');
        }
      },
    );
  }

  server.registerTool(
    'verify_korean_business',
    {
      title: 'Verify Korean business identity',
      description:
        'Verify that a Korean business registration number matches the provided representative name and ' +
        'opening date. Use for KYB / due-diligence before transacting with a Korean company. ' +
        'Returns match result plus current status.',
      annotations: LOOKUP_TOOL_ANNOTATIONS,
      inputSchema: {
        business_number: z
          .string()
          .describe('10-digit Korean business registration number; hyphens/spaces allowed'),
        representative_name: z.string().min(1).describe('Representative (CEO) name as registered, e.g. "홍길동"'),
        opening_date: z.string().describe('Business opening date in YYYY-MM-DD format, e.g. "2015-03-02"'),
        address: z
          .string()
          .optional()
          .describe('Optional business address to include in the match (maps to NTS b_adr)'),
      },
      outputSchema: { ...statusOutputShape, identity_match: z.boolean() },
    },
    async ({ business_number, representative_name, opening_date, address }) => {
      // Test number: no quota spent, but the identity match is still the real one.
      const gate = quotaGate('verify_korean_business', isTestBusinessNumber(business_number) ? 0 : 1);
      if (gate) return gate;
      return toToolResult(await verifyBusiness(deps, { business_number, representative_name, opening_date, address }));
    },
  );

  // Import/export clearance requirements (Trade Desk), present only with
  // TRADE_DESK_ENABLED. The code is validated against the HS master BEFORE the
  // free-tier quota is touched: an unknown code would otherwise come back from
  // the upstream as "no requirements", and a typo must not cost a lookup.
  if (deps.trade && deps.hsMaster) {
    const trade = deps.trade;
    const loadMaster = deps.hsMaster;
    server.registerTool(
      'check_korea_import_requirements',
      {
        title: 'Check Korean import/export clearance requirements by HS code',
        description:
          'Check what Korean customs clearance requirements apply to a product by its 10-digit HS code. Goods ' +
          'that need an unmet approval are held or returned at Korean customs. Returns which statutes require ' +
          'clearance, which agencies can approve (often several, any one of which suffices), the certificate to ' +
          "obtain, and each requirement's condition quoted from the governing notice (Korean original, which is " +
          'authoritative) — plus tariff rates for imports. Data: Korea Customs Service and the Ministry of ' +
          'Government Legislation. Fact lookup only — not a legal customs determination; whether a condition ' +
          `applies to your product is not decided here. Test code ${TEST_HS_CODE} (coffee makers) is free.`,
        annotations: LOOKUP_TOOL_ANNOTATIONS,
        inputSchema: {
          hs_code: z
            .string()
            .describe('10-digit Korean HS (HSK) code, dots/hyphens allowed. 6 digits returns the 10-digit candidates.'),
          direction: z.enum(['import', 'export']).optional().describe('Default "import" (goods entering Korea)'),
        },
      },
      async ({ hs_code, direction }) => {
        const started = Date.now();
        let master;
        try {
          master = await loadMaster();
        } catch {
          deps.log?.({ tool: 'check_korea_import_requirements', outcome: 'upstream_unavailable', ms: Date.now() - started });
          return errorResult('hs_master_unavailable', 'The HS code table could not be loaded, so the code cannot be validated. Retry shortly.');
        }
        const today = trade.today?.() ?? new Date().toISOString().slice(0, 10);
        const found = master.lookup(hs_code, today);
        if (found.kind !== 'valid') {
          deps.log?.({ tool: 'check_korea_import_requirements', outcome: 'invalid_input', ms: Date.now() - started });
          if (found.kind === 'candidates') {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      error: 'hs_code_incomplete',
                      prefix: found.prefix,
                      message: `${found.candidates.length} Korean 10-digit codes fall under ${found.prefix}; requirements differ between them. Choose one and ask again. Nothing was charged.`,
                      candidates: found.candidates,
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }
          return errorResult(
            found.kind === 'invalid_input' ? 'invalid_input' : 'hs_code_not_found',
            found.kind === 'invalid_input'
              ? found.message
              : 'Not a current 10-digit Korean HS (HSK) code. Send the full 10-digit code, or 6 digits to list the codes under that subheading. Nothing was charged.',
          );
        }
        const gate = quotaGate('check_korea_import_requirements', found.hs_code === TEST_HS_CODE ? 0 : 1);
        if (gate) return gate;
        const out = await importRequirements(trade, found, direction ?? 'import', { full: true });
        deps.log?.({
          tool: 'check_korea_import_requirements',
          outcome: out.status === 200 ? 'ok' : 'upstream_unavailable',
          ms: Date.now() - started,
        });
        return {
          ...(out.status === 200 ? {} : { isError: true }),
          content: [{ type: 'text', text: JSON.stringify(out.body, null, 2) }],
          ...(out.status === 200 ? { structuredContent: out.body } : {}),
        };
      },
    );

    server.registerTool(
      'check_korea_import_requirements_batch',
      {
        title: 'Screen a product catalog for Korean import restrictions',
        description:
          'Screen a product catalog for Korean import restrictions in one call. Submit up to 100 HS codes and get ' +
          'back what is restricted, with the statute, the approving agencies and the certificate required for ' +
          'each. Restricted codes come first, then codes that could not be checked, then clear ones. Invalid codes ' +
          'are listed in summary.invalid_hs and not counted. Use before opening a Korea shipping lane or listing a ' +
          'catalog for Korean buyers. Fact lookup only — not a legal customs determination.',
        annotations: LOOKUP_TOOL_ANNOTATIONS,
        inputSchema: {
          hs_codes: z.array(z.string()).min(1).max(MAX_HS_BATCH).describe('1-100 Korean 10-digit HS (HSK) codes; dots/hyphens allowed'),
          direction: z.enum(['import', 'export']).optional().describe('Default "import" (goods entering Korea)'),
        },
      },
      async ({ hs_codes, direction }) => {
        const tool = 'check_korea_import_requirements_batch';
        const started = Date.now();
        let master;
        try {
          master = await loadMaster();
        } catch {
          deps.log?.({ tool, outcome: 'upstream_unavailable', ms: Date.now() - started });
          return errorResult('hs_master_unavailable', 'The HS code table could not be loaded, so the codes cannot be validated. Retry shortly.');
        }
        const batch = classifyHsCodes(master, hs_codes, trade.today?.() ?? new Date().toISOString().slice(0, 10));
        if (batch.valid.length === 0) {
          deps.log?.({ tool, outcome: 'invalid_input', ms: Date.now() - started });
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { error: 'no_valid_hs_codes', message: 'None of the submitted codes is a current 10-digit Korean HS (HSK) code. Nothing was looked up.', invalid_hs: batch.invalid },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        // One count for the allowance: valid codes, test code excluded — the same `billable` the REST settlement uses.
        const gate = quotaGate(tool, batch.billable);
        if (gate) return gate;
        const out = await importRequirementsBatch(trade, batch, direction ?? 'import', { full: true });
        deps.log?.({ tool, outcome: out.status === 200 ? 'ok' : 'upstream_unavailable', ms: Date.now() - started });
        return {
          ...(out.status === 200 ? {} : { isError: true }),
          content: [{ type: 'text', text: JSON.stringify(out.body, null, 2) }],
          ...(out.status === 200 ? { structuredContent: out.body } : {}),
        };
      },
    );
  }

  if (deps.onToolRejected && !observeToolRejections(server, deps.onToolRejected)) {
    // The SDK moved its internals: calls are still answered, but rejections are invisible again.
    deps.onToolRejected({ tool: '(observer_inactive)', stage: 'schema', issues: [] });
  }

  return server;
}
