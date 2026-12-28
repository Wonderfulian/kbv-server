/**
 * The MCP business-number batch at the edge of the free tier, over real HTTP
 * and the shared per-IP counter. No payment is ever made: the facilitator
 * stand-in throws if a test reaches verify or settle.
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FacilitatorClient } from '@x402/core/server';
import { buildApp } from '../src/app.js';
import { createCache } from '../src/cache.js';
import { buildHsMasterFile, HsMaster } from '../src/hs-master.js';
import { NtsError, type NtsClient } from '../src/nts.js';

const TEST_NUMBER = '1248100998';
const CODES = Array.from({ length: 11 }, (_, i) => `84713${String(i).padStart(5, '0')}`);
const MASTER = new HsMaster(
  buildHsMasterFile(
    [['HS부호', '적용시작일자', '적용종료일자', '한글품목명', '영문품목명'], ...CODES.map((c) => [c, '41275', '46387', '품목', 'Item'])],
    { source: 't', dataset: 'x', file_name: 'x', fetched_at: 'x' },
    1,
  ),
);
const refuse = async (): Promise<never> => {
  throw new Error('no payment in these tests');
};
const facilitatorClient = {
  getSupported: async () => ({ kinds: ['exact', 'upto'].map((scheme) => ({ x402Version: 2, scheme, network: 'eip155:84532' })) }),
  verify: refuse,
  settle: refuse,
} as unknown as FacilitatorClient;

const numbers = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => String(3000000000 + from + i));

type Row = { business_number: string; status: string; reason?: string; tax_type?: string; sanctions?: unknown };
interface Body {
  error?: string;
  message?: string;
  notice?: string;
  results: Row[];
  summary: Record<string, number>;
}

describe('MCP business batch and the free tier', () => {
  let server: Server;
  let client: Client;
  let asked: string[];
  let down: boolean;
  let logged: Record<string, unknown>[];

  beforeEach(async () => {
    asked = [];
    down = false;
    logged = [];
    const nts = {
      async checkStatus(b: string[]) {
        if (down) throw new NtsError('network', 'down');
        asked.push(...b);
        return b.map((b_no) => ({ b_no, b_stt_cd: '01', tax_type_cd: '01' }));
      },
      async validate() {
        return [];
      },
    } as unknown as NtsClient;
    const app = buildApp(
      {
        nts,
        log: (info) => logged.push(info),
        cache: createCache(),
        sanctions: async () => new Map(),
        search: async () => {
          throw new Error('not reached in these tests');
        },
        hsMaster: async () => MASTER,
        trade: { customs: { requirements: async () => [] }, today: () => '2026-10-27' },
      },
      {
        payTo: '0x0000000000000000000000000000000000000001',
        facilitatorUrl: 'http://127.0.0.1:1',
        network: 'eip155:84532',
        dailyFreeTier: 10,
        facilitatorClient,
        tradeDesk: true,
      },
    );
    server = app.listen(0);
    await new Promise<void>((r) => server.once('listening', r));
    client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)));
    await client.listTools(); // makes the client validate results against outputSchema
  });
  afterEach(async () => {
    await client.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Body }> {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: res.isError === true, body: JSON.parse(res.content[0].text) as Body };
  }
  const batch = (n: string[]) => call('check_korean_business_batch', { business_numbers: n });

  it.each([1, 10])('%i numbers: all checked, no notice', async (n) => {
    const { isError, body } = await batch(numbers(n));
    expect(isError).toBe(false);
    expect(body.notice).toBeUndefined();
    expect(body.results.map((r) => r.status)).toEqual(Array(n).fill('active'));
    expect(body.summary).not.toHaveProperty('not_checked');
    expect(asked).toHaveLength(n);
  });

  it.each([11, 100])('%i numbers: ten checked, the rest not_checked in place', async (n) => {
    const input = numbers(n);
    const { isError, body } = await batch(input);
    expect(isError).toBe(false);
    expect(asked).toEqual(input.slice(0, 10));
    expect(body.results.map((r) => r.business_number)).toEqual(input);
    expect(body.results.slice(0, 10).every((r) => r.status === 'active')).toBe(true);
    // Nothing on an unchecked row can be read as an answer.
    for (const r of body.results.slice(10)) expect(Object.keys(r)).toEqual(['business_number', 'status', 'reason']);
    expect(body.results.slice(10).every((r) => r.status === 'not_checked' && r.reason === 'free_limit_reached')).toBe(true);
    expect(body.summary).toMatchObject({ total: n, active: 10, sanctioned: 0, checked: 10, not_checked: n - 10 });
    expect(body.notice).toContain(`Checked 10 of ${n} business numbers. Not checked: ${n - 10}`);
    expect(body.notice).toContain('Free lookups left today: 0.');
  });

  it('uses only what is left when some was spent earlier', async () => {
    await batch(numbers(7));
    const { body } = await batch(numbers(5, 100));
    expect(body.summary).toMatchObject({ checked: 3, not_checked: 2 });
  });

  it('none left: nothing is checked, only the notice', async () => {
    await batch(numbers(10));
    asked.length = 0;
    const { isError, body } = await batch([TEST_NUMBER, ...numbers(3, 50)]);
    expect(isError).toBe(true);
    expect(body.error).toBe('free_tier_exceeded');
    expect(body.results).toBeUndefined();
    expect(body.message).toContain('Checked 0 of 4 business numbers. Not checked: 4. Free lookups left today: 0.');
    expect(asked).toHaveLength(0);
    // The documented test number stays free on its own.
    expect((await batch([TEST_NUMBER])).body.results[0].status).toBe('active');
  });

  it('malformed numbers use no free lookup and keep their place', async () => {
    const good = numbers(10);
    const { body } = await batch(['123', ...good, 'not-a-number']);
    expect(asked).toEqual(good); // all ten free lookups went to real numbers
    expect(body.results[0]).toEqual({ business_number: '123', status: 'not_checked', reason: 'invalid_number' });
    expect(body.results[11].reason).toBe('invalid_number');
    expect(body.summary).toMatchObject({ total: 12, checked: 10, not_checked: 2 });
    expect(body.notice).toContain('2 because the entry is not a 10-digit number (no free lookup used)');
  });

  it('only malformed numbers: refused, allowance untouched', async () => {
    expect((await batch(['1', '2'])).body.error).toBe('invalid_business_number');
    expect((await batch(numbers(10))).body.notice).toBeUndefined();
  });

  it('a registry outage gives the free lookups back', async () => {
    down = true;
    expect((await batch(numbers(11))).body.error).toBe('upstream_unavailable');
    down = false;
    expect((await batch(numbers(11))).body.summary).toMatchObject({ checked: 10, not_checked: 1 });
  });

  it('logs a partly answered batch as partial, with no number and no address in the line', async () => {
    await batch(['x', numbers(1)[0]]); // malformed left out
    await batch(numbers(2)); // everything answered
    await batch(numbers(11)); // over the limit
    await batch(numbers(1, 50)); // none left
    down = true;
    await batch(['x', TEST_NUMBER]); // no answer at all
    expect(logged.map((l) => l.outcome)).toEqual(['partial', 'ok', 'partial', 'free_tier_exceeded', 'upstream_unavailable']);
    for (const l of logged) expect(Object.keys(l).sort()).toEqual(['ms', 'outcome', 'tool']);
    expect(JSON.stringify(logged)).not.toMatch(/\d{10}|127\.0\.0\.1|::1/);
  });

  it('lists the paid route of the tool just used first', async () => {
    const first = (text: string) => text.split('\n').find((l) => l.startsWith('- '))?.replace(/^- (\w+) https:\/\/[^/]+/, '$1 ');
    expect(first((await batch(numbers(11))).body.notice as string)).toMatch(/^POST \/v1\/business\/batch — /);
    const n = numbers(1)[0];
    for (const [tool, args, route] of [
      ['check_korean_business_status', { business_number: n }, /^GET \/v1\/business\/\{business_number\}\/status — /],
      ['find_korean_business', { name: 'x' }, /^GET \/v1\/business\/search\?q=\{name\} — /],
      ['verify_korean_business', { business_number: n, representative_name: 'x', opening_date: '2000-01-01' }, /^POST \/v1\/business\/verify — /],
      ['check_korea_import_requirements', { hs_code: CODES[0] }, /^GET \/v1\/korea-import\/requirements\?hs_code=\{hs_code\} — /],
      ['check_korea_import_requirements_batch', { hs_codes: CODES }, /^POST \/v1\/korea-import\/requirements\/batch — /],
    ] as const) {
      const text = (await call(tool, args)).body.message as string;
      expect(first(text), tool).toMatch(route);
      expect(text.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(6);
    }
  });

  it('mixes malformed and over-limit entries', async () => {
    const { body } = await batch(['x', ...numbers(12)]);
    expect(body.summary).toMatchObject({ total: 13, checked: 10, not_checked: 3 });
    expect(body.notice).toContain("2 because today's free lookups ran out, 1 because the entry");
  });

  it('a repeated number costs one lookup and gets the same answer', async () => {
    const [a] = numbers(1);
    const { body } = await batch([...Array(12).fill(a), TEST_NUMBER]);
    expect(body.notice).toBeUndefined();
    expect(body.results).toHaveLength(13);
    expect((await batch(numbers(9, 10))).body.notice).toBeUndefined(); // nine still left
  });

  it('the notice carries the refill time, the board, and every paid route at its 402 price', async () => {
    const { body } = await batch(numbers(11));
    const text = body.notice as string;
    expect(text).toContain('about 10 lookups a day, refilled at 00:00 UTC (09:00 in Korea)');
    expect(text).toContain('https://github.com/Wonderfulian/kbv-server/issues ');
    expect(text).toContain('do not post business registration numbers');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const manifest = (await (await fetch(`${base}/.well-known/x402`)).json()) as { resources: { url: string; method: string; accepts: { price: string }[] }[] };
    expect(manifest.resources).toHaveLength(6);
    for (const r of manifest.resources) {
      const line = text.split('\n').find((l) => l.replace('{business_number}', ':brno').split(/[ ?]/).slice(1, 3).join(' ') === `${r.method} ${r.url}`);
      expect(line, r.url).toContain(r.accepts[0].price);
    }
    // Every tool that can be blocked says the same thing.
    const single = await call('check_korean_business_status', { business_number: numbers(1)[0] });
    expect(single.body.message).toContain('Nothing was checked. Free lookups left today: 0.');
    expect(single.body.message).toContain('/v1/korea-import/requirements/batch');
  });

  it('the import batch is not split, and its notice does not claim the allowance is used up', async () => {
    const { isError, body } = await call('check_korea_import_requirements_batch', { hs_codes: CODES });
    expect(isError).toBe(true);
    expect(body.message).toContain('This call needs 11 free lookups and 10 are left today, so send 10 or fewer at a time.');
  });
});
