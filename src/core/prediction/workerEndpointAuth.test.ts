import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import worker, { Env, ExecutionContext, ScheduledEvent } from '../../worker/index';
import { D1Database, D1PreparedStatement, D1Result } from '../storage/d1StorageAdapter';

const PROTECTED_OPERATIONAL_ENDPOINTS = [
  {
    name: 'migrate',
    path: '/api/migrate',
    validQuery: '',
    assertSuccessBody: (
      body: Record<string, unknown>,
      db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.match(String(body.message), /D1 schema ensured/i);
      assert.ok(db.queryCount > 0, '/api/migrate must run D1 schema statements');
      assert.equal(fetchCallsDelta, 0);
    },
  },
  {
    name: 'live_collect',
    path: '/api/live/collect',
    validQuery: '?date=2026-10-03&time=10:30:00&overrideGate=true',
    assertSuccessBody: (
      body: Record<string, unknown>,
      db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.equal(body.status, 'INSERTED');
      assert.equal(fetchCallsDelta, 1, '/api/live/collect must fetch upstream /live feed');
      assert.ok(
        db.mutationLog.some((m) => m.sql.includes('INTO live_observations')),
        '/api/live/collect must write to live_observations'
      );
    },
  },
  {
    name: 'live_cleanup',
    path: '/api/live/cleanup',
    validQuery: '?hours=24',
    assertSuccessBody: (
      body: Record<string, unknown>,
      db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.equal(typeof body.deletedCount, 'number');
      assert.ok(
        db.queryLog.some((q) => q.sql.includes('DELETE FROM live_observations')),
        '/api/live/cleanup must execute live_observations retention delete'
      );
      assert.equal(fetchCallsDelta, 0);
    },
  },
  {
    name: 'predict_cycle',
    path: '/api/predict/cycle',
    validQuery: '?date=2026-10-03&clock=2026-10-03T16:05:00%2B07:00',
    assertSuccessBody: (
      body: Record<string, unknown>,
      db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.equal(body.date, '2026-10-03');
      assert.ok(body.amResult && body.pmResult, '/api/predict/cycle must invoke ServerSideV2Coordinator');
      assert.ok(db.queryCount > 0);
      assert.equal(fetchCallsDelta, 0);
    },
  },
  {
    name: 'set_last_digit_cycle',
    path: '/api/set-last-digit/cycle',
    validQuery: '?date=2026-10-03',
    assertSuccessBody: (
      body: Record<string, unknown>,
      _db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.equal(body.date, '2026-10-03');
      assert.ok(
        body.amResult &&
          typeof body.amResult === 'object' &&
          (body.amResult as Record<string, unknown>).status === 'MARKET_CLOSED',
        '/api/set-last-digit/cycle must invoke ServerSideSetLastDigitCoordinator'
      );
      assert.equal(fetchCallsDelta, 0);
    },
  },
  {
    name: 'sync_run',
    path: '/api/sync/run',
    validQuery: '?date=2026-10-03',
    assertSuccessBody: (
      body: Record<string, unknown>,
      db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.ok(body.result && typeof body.result === 'object');
      assert.equal((body.result as Record<string, unknown>).date, '2026-10-03');
      assert.equal(fetchCallsDelta, 1, '/api/sync/run must fetch upstream /2d_result');
      assert.ok(
        db.mutationLog.some((m) => m.sql.includes('INTO sync_audit_logs')),
        '/api/sync/run must persist audit logs'
      );
    },
  },
  {
    name: 'backfill_run',
    path: '/api/backfill/run',
    validQuery: '?startDate=2026-10-03&endDate=2026-10-03&delayMs=0&resume=false',
    assertSuccessBody: (
      body: Record<string, unknown>,
      db: AuthTrackingMockD1,
      fetchCallsDelta: number
    ) => {
      assert.equal(body.success, true);
      assert.ok(body.summary && typeof body.summary === 'object');
      assert.equal((body.summary as Record<string, unknown>).startDate, '2026-10-03');
      assert.equal(fetchCallsDelta, 1, '/api/backfill/run must execute HistoricalBackfillEngine fetch');
      assert.ok(db.mutationCount > 0);
    },
  },
] as const;

/**
 * D1 mock that counts every query, write/DDL mutation, and supports all queries
 * executed by the 7 operational endpoints and scheduled Cron handlers.
 */
class AuthTrackingMockD1 implements D1Database {
  public queryLog: Array<{ kind: 'all' | 'first' | 'run' | 'exec'; sql: string }> = [];
  public mutationLog: Array<{ kind: 'run' | 'exec'; sql: string }> = [];

  public get queryCount(): number {
    return this.queryLog.length;
  }

  public get mutationCount(): number {
    return this.mutationLog.length;
  }

  public resetTracking(): void {
    this.queryLog = [];
    this.mutationLog = [];
  }

  public async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    for (const stmt of statements) {
      results.push(await stmt.run<T>());
    }
    return results;
  }

  public async exec(query: string): Promise<D1Result> {
    this.queryLog.push({ kind: 'exec', sql: query });
    this.mutationLog.push({ kind: 'exec', sql: query });
    return { results: [], success: true, meta: { changes: 0 } };
  }

  public prepare(query: string): D1PreparedStatement {
    const self = this;
    const normalizedSql = query.replace(/\s+/g, ' ').trim();

    const stmt: D1PreparedStatement = {
      bind() {
        return stmt;
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        self.queryLog.push({ kind: 'first', sql: normalizedSql });
        if (normalizedSql.includes('COUNT(*) as total')) {
          return (colName ? 0 : { total: 0 }) as T;
        }
        return null;
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        self.queryLog.push({ kind: 'all', sql: normalizedSql });
        return { results: [] as T[], success: true, meta: { changes: 0 } };
      },
      async run<T = unknown>(): Promise<D1Result<T>> {
        self.queryLog.push({ kind: 'run', sql: normalizedSql });
        const upper = normalizedSql.toUpperCase();
        const isMutation =
          upper.startsWith('INSERT') ||
          upper.startsWith('UPDATE') ||
          upper.startsWith('DELETE') ||
          upper.startsWith('CREATE') ||
          upper.startsWith('ALTER') ||
          upper.startsWith('DROP');
        if (isMutation) {
          self.mutationLog.push({ kind: 'run', sql: normalizedSql });
        }
        return {
          results: [] as T[],
          success: true,
          meta: { changes: upper.startsWith('DELETE') ? 0 : 1 },
        };
      },
    };

    return stmt;
  }
}

async function withMockedUpstreamFetch<T>(fn: (getFetchCount: () => number) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.includes('api.thaistock2d.com/live')) {
      return new Response(
        JSON.stringify({
          server_time: '2026-10-03 10:00:00',
          live: {
            set: '1467.57',
            value: '35210.45',
            time: '2026-10-03 10:00:00',
            date: '2026-10-03',
            twod: '57',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('api.thaistock2d.com/2d_result')) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({}), { status: 404 });
  }) as typeof fetch;

  try {
    return await fn(() => fetchCount);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe('Worker Operational Endpoint Authentication (Stage 3)', () => {
  const TEST_SECRET = 'stage3-test-sync-secret-94127';

  it('rejects requests without X-Sync-Secret with HTTP 401 and zero DB/fetch side effects across all 7 operational endpoints', async () => {
    await withMockedUpstreamFetch(async (getFetchCount) => {
      const db = new AuthTrackingMockD1();
      const env: Env = { DB: db, SYNC_SECRET: TEST_SECRET };

      for (const ep of PROTECTED_OPERATIONAL_ENDPOINTS) {
        for (const method of ['GET', 'POST'] as const) {
          db.resetTracking();
          const beforeFetch = getFetchCount();

          const req = new Request(`https://worker.local${ep.path}${ep.validQuery}`, { method });
          const res = await worker.fetch(req, env);
          const rawText = await res.text();
          const body = JSON.parse(rawText) as Record<string, unknown>;

          assert.equal(res.status, 401, `${method} ${ep.path} without secret must return 401`);
          assert.equal(body.success, false);
          assert.ok(!rawText.includes(TEST_SECRET), '401 response must never expose SYNC_SECRET');
          assert.equal(db.queryCount, 0, `${method} ${ep.path} must execute zero DB queries when unauthenticated`);
          assert.equal(db.mutationCount, 0, `${method} ${ep.path} must execute zero DB writes when unauthenticated`);
          assert.equal(getFetchCount(), beforeFetch, `${method} ${ep.path} must perform zero upstream fetches when unauthenticated`);
        }
      }
    });
  });

  it('rejects incorrect X-Sync-Secret with HTTP 401 and zero DB/fetch side effects across all 7 operational endpoints', async () => {
    await withMockedUpstreamFetch(async (getFetchCount) => {
      const db = new AuthTrackingMockD1();
      const env: Env = { DB: db, SYNC_SECRET: TEST_SECRET };

      for (const ep of PROTECTED_OPERATIONAL_ENDPOINTS) {
        db.resetTracking();
        const beforeFetch = getFetchCount();

        const req = new Request(`https://worker.local${ep.path}${ep.validQuery}`, {
          method: 'POST',
          headers: { 'X-Sync-Secret': 'wrong-secret-value' },
        });
        const res = await worker.fetch(req, env);
        const rawText = await res.text();
        const body = JSON.parse(rawText) as Record<string, unknown>;

        assert.equal(res.status, 401, `POST ${ep.path} with invalid secret must return 401`);
        assert.equal(body.success, false);
        assert.ok(!rawText.includes(TEST_SECRET), '401 response must never expose SYNC_SECRET');
        assert.equal(db.queryCount, 0);
        assert.equal(db.mutationCount, 0);
        assert.equal(getFetchCount(), beforeFetch);
      }
    });
  });

  it('fails closed with explicit 503 configuration error when env.SYNC_SECRET is missing, empty, or whitespace', async () => {
    await withMockedUpstreamFetch(async (getFetchCount) => {
      const db = new AuthTrackingMockD1();
      const misconfiguredSecrets: Array<string | undefined> = [undefined, '', '   '];

      for (const secretValue of misconfiguredSecrets) {
        const env: Env = { DB: db, SYNC_SECRET: secretValue };

        for (const ep of PROTECTED_OPERATIONAL_ENDPOINTS) {
          for (const clientSecret of [undefined, '', 'any-secret']) {
            db.resetTracking();
            const beforeFetch = getFetchCount();

            const headers: Record<string, string> = {};
            if (clientSecret !== undefined) {
              headers['X-Sync-Secret'] = clientSecret;
            }

            const req = new Request(`https://worker.local${ep.path}${ep.validQuery}`, {
              method: 'POST',
              headers,
            });
            const res = await worker.fetch(req, env);
            const body = (await res.json()) as Record<string, unknown>;

            assert.equal(res.status, 503, `POST ${ep.path} with unconfigured SYNC_SECRET must fail closed with 503`);
            assert.equal(body.success, false);
            assert.match(String(body.error), /SYNC_SECRET is not configured/i);
            assert.equal(db.queryCount, 0);
            assert.equal(db.mutationCount, 0);
            assert.equal(getFetchCount(), beforeFetch);
          }
        }
      }
    });
  });

  it('enforces POST-only (HTTP 405, Allow: POST, OPTIONS) on all 7 operational endpoints when authenticated', async () => {
    await withMockedUpstreamFetch(async (getFetchCount) => {
      const db = new AuthTrackingMockD1();
      const env: Env = { DB: db, SYNC_SECRET: TEST_SECRET };

      for (const ep of PROTECTED_OPERATIONAL_ENDPOINTS) {
        for (const method of ['GET', 'PUT', 'DELETE', 'PATCH'] as const) {
          db.resetTracking();
          const beforeFetch = getFetchCount();

          const req = new Request(`https://worker.local${ep.path}${ep.validQuery}`, {
            method,
            headers: { 'X-Sync-Secret': TEST_SECRET },
          });
          const res = await worker.fetch(req, env);
          const rawText = await res.text();
          const body = JSON.parse(rawText) as Record<string, unknown>;

          assert.equal(res.status, 405, `${method} ${ep.path} must return 405 Method Not Allowed`);
          assert.equal(res.headers.get('Allow'), 'POST, OPTIONS');
          assert.equal(body.success, false);
          assert.match(String(body.error), /POST only/i);
          assert.ok(!rawText.includes(TEST_SECRET));
          assert.equal(db.queryCount, 0);
          assert.equal(db.mutationCount, 0);
          assert.equal(getFetchCount(), beforeFetch);
        }
      }
    });
  });

  it('allows authorized POST requests with matching X-Sync-Secret (including lowercase header) to reach all 7 handlers', async () => {
    await withMockedUpstreamFetch(async (getFetchCount) => {
      const db = new AuthTrackingMockD1();
      const env: Env = { DB: db, SYNC_SECRET: TEST_SECRET };

      for (const ep of PROTECTED_OPERATIONAL_ENDPOINTS) {
        for (const headerName of ['X-Sync-Secret', 'x-sync-secret'] as const) {
          db.resetTracking();
          const beforeFetch = getFetchCount();

          const req = new Request(`https://worker.local${ep.path}${ep.validQuery}`, {
            method: 'POST',
            headers: { [headerName]: TEST_SECRET },
          });
          const res = await worker.fetch(req, env);
          const rawText = await res.text();
          const body = JSON.parse(rawText) as Record<string, unknown>;
          const fetchDelta = getFetchCount() - beforeFetch;

          assert.equal(
            res.status,
            200,
            `Authorized POST ${ep.path} (${headerName}) failed with ${res.status}: ${rawText}`
          );
          ep.assertSuccessBody(body, db, fetchDelta);
          assert.ok(!rawText.includes(TEST_SECRET), 'Authorized response must never echo SYNC_SECRET');
        }
      }
    });
  });

  it('preserves CORS OPTIONS preflight (zero handler execution on all operational routes), read-only public GET endpoints, and unattended Cron execution without HTTP auth', async () => {
    await withMockedUpstreamFetch(async (getFetchCount) => {
      const db = new AuthTrackingMockD1();
      const env: Env = { DB: db, SYNC_SECRET: TEST_SECRET };

      // 1. CORS OPTIONS preflight across all 7 operational endpoints + /api/set-last-digit/signal
      for (const epPath of [
        ...PROTECTED_OPERATIONAL_ENDPOINTS.map((e) => `${e.path}${e.validQuery}`),
        '/api/set-last-digit/signal?date=2026-10-03&session=AM',
      ]) {
        db.resetTracking();
        const beforeFetch = getFetchCount();
        const optionsRes = await worker.fetch(
          new Request(`https://worker.local${epPath}`, { method: 'OPTIONS' }),
          env
        );
        assert.equal(optionsRes.status, 204, `OPTIONS ${epPath} must return 204`);
        assert.equal(db.queryCount, 0, `OPTIONS ${epPath} must trigger zero DB queries`);
        assert.equal(db.mutationCount, 0, `OPTIONS ${epPath} must trigger zero DB mutations`);
        assert.equal(getFetchCount(), beforeFetch, `OPTIONS ${epPath} must trigger zero upstream fetches`);
      }

      // 2. Public read-only endpoints remain accessible without X-Sync-Secret
      for (const publicPath of [
        '/health',
        '/api/stats',
        '/api/records',
        '/api/predictions',
        '/api/set-last-digit/signal?date=2026-10-03&session=AM',
        '/api/set-last-digit/history',
        '/api/audit-logs',
      ]) {
        const res = await worker.fetch(new Request(`https://worker.local${publicPath}`, { method: 'GET' }), env);
        assert.equal(res.status, 200, `Public read endpoint ${publicPath} must remain accessible`);
      }

      // 3. Internal Cloudflare Cron scheduled() runs directly without HTTP requests or SYNC_SECRET
      db.resetTracking();
      const cronEnvWithoutSecret: Env = { DB: db };
      const pendingPromises: Promise<unknown>[] = [];
      const ctx: ExecutionContext = {
        waitUntil(promise: Promise<unknown>) {
          pendingPromises.push(promise);
        },
        passThroughOnException() {
          // no-op
        },
      };
      const event: ScheduledEvent = {
        cron: '* * * * *',
        type: 'scheduled',
        scheduledTime: Date.now(),
      };

      const fetchBeforeCron = getFetchCount();
      await worker.scheduled(event, cronEnvWithoutSecret, ctx);
      assert.equal(pendingPromises.length, 1);
      await Promise.all(pendingPromises);
      assert.ok(db.queryCount > 0, 'Cron scheduled() must execute internal D1 cycles directly');
      assert.ok(db.mutationCount > 0, 'Cron scheduled() must execute internal sync/cleanup cycles directly');
      assert.ok(getFetchCount() > fetchBeforeCron, 'Cron scheduled() must perform internal sync fetches directly');
    });
  });

  it('ensures SYNC_SECRET, VITE_SYNC_SECRET, and X-Sync-Secret are absent from frontend entry/client files', () => {
    const projectRoot = process.cwd();
    const checkedFiles = [
      path.join(projectRoot, 'index.html'),
      path.join(projectRoot, 'vite.config.ts'),
      path.join(projectRoot, 'src/App.tsx'),
      path.join(projectRoot, 'src/core/storage/storageAbstraction.ts'),
    ];

    const componentsDir = path.join(projectRoot, 'src/components');
    if (fs.existsSync(componentsDir)) {
      for (const entry of fs.readdirSync(componentsDir)) {
        if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
          checkedFiles.push(path.join(componentsDir, entry));
        }
      }
    }

    for (const filePath of checkedFiles) {
      if (!fs.existsSync(filePath)) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        /VITE_SYNC_SECRET|SYNC_SECRET|X-Sync-Secret/i.test(content),
        false,
        `Frontend file ${filePath} must not contain SYNC_SECRET, VITE_SYNC_SECRET, or X-Sync-Secret`
      );
    }
  });
});
