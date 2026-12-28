/**
 * The paid REST batch, pinned: price, what is billed, and that it is never cut
 * short the way the free MCP batch is. This file uses nothing that is newer than
 * 2d5db6c, so it can be run against that commit to compare the two. No payment
 * is made: the settlement amount is captured, and the facilitator refuses.
 */

import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { FacilitatorClient } from '@x402/core/server';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settled: string[] = [];
vi.mock('@x402/express', async (orig) => ({
  ...(await orig<typeof import('@x402/express')>()),
  setSettlementOverrides: (_res: unknown, o: { amount: string }) => void settled.push(o.amount),
}));

const { buildApp } = await import('../src/app.js');
const { createCache } = await import('../src/cache.js');
const { NtsError } = await import('../src/nts.js');
const { buildRestRouter } = await import('../src/rest.js');
type Deps = import('../src/service.js').Deps;

const TEST_NUMBER = '1248100998';
const numbers = (n: number): string[] => Array.from({ length: n }, (_, i) => String(3000000000 + i));
const refuse = async (): Promise<never> => {
  throw new Error('no payment in these tests');
};
const facilitatorClient = {
  getSupported: async () => ({ kinds: ['exact', 'upto'].map((scheme) => ({ x402Version: 2, scheme, network: 'eip155:84532' })) }),
  verify: refuse,
  settle: refuse,
} as unknown as FacilitatorClient;

describe('paid REST batch', () => {
  let servers: Server[];
  let down: boolean;
  let asked: string[];
  let logged: string[];

  const deps = (): Deps =>
    ({
      cache: createCache(),
      log: (l: { tool: string; outcome: string }) => logged.push(`${l.tool}:${l.outcome}`),
      nts: {
        async checkStatus(b: string[]) {
          if (down) throw new NtsError('network', 'down');
          asked.push(...b);
          return b.map((b_no) => ({ b_no, b_stt_cd: '01', tax_type_cd: '01' }));
        },
      },
    }) as unknown as Deps;

  beforeEach(() => {
    servers = [];
    down = false;
    asked = [];
    logged = [];
    settled.length = 0;
  });
  afterEach(async () => {
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  });

  async function listen(app: express.Express): Promise<string> {
    const s = app.listen(0);
    servers.push(s);
    await new Promise<void>((r) => s.once('listening', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1/business/batch`;
  }
  const post = (url: string, business_numbers: string[]) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_numbers }) });

  /** The router as the payment middleware leaves it after a verified payment. */
  const paid = () => {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
      res.locals.paid = true;
      next();
    });
    return listen(app.use(buildRestRouter(deps())));
  };
  const charging = () =>
    listen(
      buildApp(deps(), {
        payTo: '0x0000000000000000000000000000000000000001',
        facilitatorUrl: 'http://127.0.0.1:1',
        network: 'eip155:84532',
        dailyFreeTier: 10,
        facilitatorClient,
      }),
    );

  it('asks for up to $2.00 with a 402 and looks nothing up', async () => {
    const res = await post(await charging(), numbers(11));
    expect(res.status).toBe(402);
    const challenge = JSON.parse(Buffer.from(res.headers.get('payment-required') as string, 'base64').toString()) as {
      accepts: { scheme: string; amount: string; network: string }[];
    };
    expect(challenge.accepts).toHaveLength(1);
    expect(challenge.accepts[0]).toMatchObject({ scheme: 'upto', amount: '2000000', network: 'eip155:84532' });
    expect(asked).toHaveLength(0);
  });

  it('?free=1 is all or nothing: 11 numbers get a 402 and cost no free lookup', async () => {
    const url = `${await charging()}?free=1`;
    expect((await post(url, numbers(11))).status).toBe(402);
    expect((await post(url, numbers(10))).status).toBe(200);
    expect((await post(url, numbers(1))).status).toBe(402);
  });

  it.each([
    [1, '20000'],
    [11, '220000'],
    [100, '2000000'],
  ])('%i paid numbers: every one answered, settled at %s', async (n, amount) => {
    const input = numbers(n);
    const res = await post(await paid(), input);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { business_number: string; status: string }[]; summary: unknown };
    expect(Object.keys(body)).toEqual(['results', 'summary']);
    expect(body.results.map((r) => [r.business_number, r.status])).toEqual(input.map((b) => [b, 'active']));
    expect(body.summary).toEqual({ total: n, active: n, suspended: 0, closed: 0, not_registered: 0 });
    expect(settled).toEqual([amount]);
    expect(logged).toEqual(['rest_batch:ok']);
  });

  it('bills a repeated number each time and the test number never', async () => {
    const [a] = numbers(1);
    expect((await post(await paid(), [a, a, TEST_NUMBER])).status).toBe(200);
    expect(settled).toEqual(['40000']);
  });

  it('charges nothing for a malformed number, 101 numbers or a registry outage', async () => {
    const url = await paid();
    const bad = await post(url, ['123', ...numbers(2)]);
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, 'invalid_business_number']);
    expect((await post(url, numbers(101))).status).toBe(400);
    expect(asked).toHaveLength(0);
    down = true;
    expect((await post(url, numbers(2))).status).toBe(503);
    expect(settled).toEqual(['0', '0', '0']);
  });
});
