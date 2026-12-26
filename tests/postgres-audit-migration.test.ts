import { expect, test } from "bun:test"
import { randomBytes } from "node:crypto"

import { createPostgresConfigStore } from "@copilot-api/runtime/config/postgres-config-store"
import postgres from "postgres"

import { createPostgresUsageStore } from "~/lib/token-usage/configured-operations"
import {
  isCanonicalTokenUsageDeduplicationIndex,
  migrateClusterDatabase,
} from "../scripts/cluster-postgres/migrate"

const primary =
  process.env.COPILOT_API_TEST_POSTGRES_URL
  ?? process.env.COPILOT_API_TEST_CONFIG_POSTGRES_URL

function recordV4Migration(
  constraints: ReadonlyArray<string>,
  index?: Parameters<typeof isCanonicalTokenUsageDeduplicationIndex>[0],
): { sql: postgres.Sql; queries: Array<string> } {
  const queries: Array<string> = []
  const recordQuery = (
    statement: string,
  ): Promise<ReadonlyArray<Record<string, unknown>>> => {
    const query = statement.replace(/\s+/g, " ").trim()
    queries.push(query)
    if (query.includes("AS tracked")) {
      return Promise.resolve([{ tracked: true, occupied: true }])
    }
    if (query.startsWith("SELECT version")) {
      return Promise.resolve([{ version: 4 }])
    }
    if (query.includes("FROM pg_constraint")) {
      return Promise.resolve(
        constraints.map((conname) => ({
          quoted_conname: `"${conname.replaceAll('"', '""')}"`,
        })),
      )
    }
    if (query.includes("FROM pg_index AS i")) {
      return Promise.resolve(index ? [index] : [])
    }
    if (
      query.startsWith("SELECT pg_advisory_xact_lock")
      || query.startsWith("ALTER TABLE")
      || query.startsWith("WITH ranked")
      || query.startsWith("DROP INDEX")
      || query.startsWith("CREATE UNIQUE INDEX")
    ) {
      const rows: Array<Record<string, unknown>> = []
      return Promise.resolve(Object.assign(rows, { count: 0 }))
    }
    throw new Error(`Unexpected migration query: ${query}`)
  }
  const tx = Object.assign(
    (strings: TemplateStringsArray, ...values: Array<unknown>) =>
      recordQuery(
        strings.reduce(
          (text, part, position) =>
            text
            + part
            + (position < values.length ? String(values[position]) : ""),
          "",
        ),
      ),
    {
      unsafe: (statement: string) =>
        statement.includes("DROP CONSTRAINT") ?
          recordQuery(statement)
        : {
            simple: () =>
              Promise.resolve<ReadonlyArray<Record<string, unknown>>>([]),
          },
    },
  )
  const sql = {
    begin: (task: (transaction: postgres.TransactionSql) => Promise<unknown>) =>
      task(tx as unknown as postgres.TransactionSql),
  } as unknown as postgres.Sql
  return { sql, queries }
}

const canonicalUpstreamIndex =
  "CREATE UNIQUE INDEX token_usage_events_upstream_request_id ON copilot_usage.token_usage_events USING btree (source, COALESCE(provider_name, ''::text), endpoint, upstream_request_id) WHERE (upstream_request_id IS NOT NULL)"

const canonicalUpstreamIndexRow = {
  indisunique: true,
  indisvalid: true,
  indisready: true,
  indexdef: canonicalUpstreamIndex,
  predicate: "(upstream_request_id IS NOT NULL)",
}

const historicalScenarios: ReadonlyArray<{
  name: string
  constraints: ReadonlyArray<string>
  index?: Parameters<typeof isCanonicalTokenUsageDeduplicationIndex>[0]
}> = [
  {
    name: "upgrades a v4 table UNIQUE constraint after repairing historical duplicates",
    constraints: ["legacy upstream identity"],
  },
  {
    name: "upgrades legacy constraint names containing dots or quotes as single identifiers",
    constraints: ["legacy.upstream", 'legacy"upstream'],
  },
  {
    name: "upgrades the 91acc9d8 active-only index after repairing historical duplicates",
    constraints: [],
    index: {
      ...canonicalUpstreamIndexRow,
      indexdef: canonicalUpstreamIndex + " AND NOT deleted",
      predicate: "((upstream_request_id IS NOT NULL) AND (NOT deleted))",
    },
  },
  {
    name: "rebuilds a v4 upstream identity index restricted by deleted = false",
    constraints: [],
    index: {
      ...canonicalUpstreamIndexRow,
      indexdef: canonicalUpstreamIndex.replace(
        "(upstream_request_id IS NOT NULL)",
        "(upstream_request_id IS NOT NULL AND deleted = false)",
      ),
      predicate: "(upstream_request_id IS NOT NULL AND deleted = false)",
    },
  },
  {
    name: "rebuilds a non-unique v4 upstream identity index",
    constraints: [],
    index: {
      ...canonicalUpstreamIndexRow,
      indisunique: false,
      indexdef: canonicalUpstreamIndex.replace(
        "CREATE UNIQUE INDEX",
        "CREATE INDEX",
      ),
    },
  },
  {
    name: "rebuilds a v4 upstream identity index with different key order",
    constraints: [],
    index: {
      ...canonicalUpstreamIndexRow,
      indexdef: canonicalUpstreamIndex.replace(
        "endpoint, upstream_request_id",
        "upstream_request_id, endpoint",
      ),
    },
  },
  {
    name: "rebuilds an invalid v4 upstream identity index",
    constraints: [],
    index: {
      ...canonicalUpstreamIndexRow,
      indisvalid: false,
    },
  },
  {
    name: "rebuilds an unready v4 upstream identity index",
    constraints: [],
    index: {
      ...canonicalUpstreamIndexRow,
      indisready: false,
    },
  },
]

for (const scenario of historicalScenarios) {
  test(scenario.name, async () => {
    const { sql, queries } = recordV4Migration(
      scenario.constraints,
      scenario.index,
    )
    expect(await migrateClusterDatabase(sql)).toBe(
      "PostgreSQL cluster schema is already initialized.",
    )
    const changes = queries.filter(
      (query) =>
        query.includes("DROP CONSTRAINT")
        || query.startsWith("WITH ranked")
        || query.startsWith("DROP INDEX")
        || query.startsWith("CREATE UNIQUE INDEX"),
    )
    expect(changes.slice(0, scenario.constraints.length)).toEqual(
      scenario.constraints.map(
        (name) =>
          `ALTER TABLE copilot_usage.token_usage_events DROP CONSTRAINT IF EXISTS "${name.replaceAll('"', '""')}"`,
      ),
    )
    const [repair, ...indexes] = changes.slice(scenario.constraints.length)
    expect(repair).toMatch(
      /^WITH ranked AS .*UPDATE copilot_usage\.token_usage_events AS events SET upstream_request_id = NULL,/,
    )
    expect(indexes).toEqual([
      "DROP INDEX IF EXISTS copilot_usage.token_usage_events_upstream_request_id",
      "CREATE UNIQUE INDEX token_usage_events_upstream_request_id ON copilot_usage.token_usage_events(source, COALESCE(provider_name, ''), endpoint, upstream_request_id) WHERE upstream_request_id IS NOT NULL",
    ])
    expect(repair).toContain("ORDER BY deleted ASC, id ASC")
    expect(repair).toContain("WHERE upstream_request_id IS NOT NULL")
    expect(repair).toContain("updated_by = 'migration', updated_at = now()")
    expect(repair).toContain("events.id = ranked.id AND ranked.rn > 1")
  })
}

test("leaves a canonical v4 upstream identity index unchanged", async () => {
  expect(
    isCanonicalTokenUsageDeduplicationIndex(canonicalUpstreamIndexRow),
  ).toBe(true)
  const { sql, queries } = recordV4Migration([], {
    ...canonicalUpstreamIndexRow,
    indexdef: canonicalUpstreamIndex.toLowerCase().replaceAll(" ", "  "),
  })
  expect(await migrateClusterDatabase(sql)).toBe(
    "PostgreSQL cluster schema is already initialized.",
  )
  expect(
    queries.filter(
      (query) =>
        query.includes("DROP CONSTRAINT")
        || query.startsWith("DROP INDEX")
        || query.startsWith("CREATE UNIQUE INDEX")
        || query.includes("UPDATE copilot_usage.token_usage_events"),
    ),
  ).toEqual([])
})

async function withTestDatabase(
  task: (sql: postgres.Sql, url: string) => Promise<void>,
) {
  const maintenance = postgres(primary!, { max: 1, onnotice: () => {} })
  const name = "audit_migration_" + randomBytes(8).toString("hex")
  const target = new URL(primary!)
  target.pathname = "/" + name
  let sql: postgres.Sql | undefined
  let created = false
  try {
    await maintenance`CREATE DATABASE ${maintenance(name)}`
    created = true
    sql = postgres(target.href, { max: 1, onnotice: () => {} })
    await task(sql, target.href)
  } finally {
    await sql?.end()
    if (created) await maintenance`DROP DATABASE ${maintenance(name)}`
    await maintenance.end()
  }
}

const usageTables = [
  "api_key_quota_usage",
  "api_key_video_jobs",
  "copilot_chat_attachments",
  "oauth_session_accounts",
  "request_traces",
  "token_usage_events",
]
const configTables = ["client_api_keys", "document", "oauth_account"]

async function assertAuditColumns(
  sql: postgres.Sql,
  schema: string,
  tables: ReadonlyArray<string>,
) {
  const rows = await sql<
    Array<{
      table_name: string
      column_name: string
      data_type: string
      is_nullable: string
    }>
  >`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = ${schema}
      AND column_name IN ('created_by', 'created_at', 'updated_by', 'updated_at', 'deleted')
    ORDER BY table_name, column_name
  `
  expect([...rows]).toEqual(
    tables.flatMap((table) =>
      [
        ["created_at", "timestamp with time zone"],
        ["created_by", "text"],
        ["deleted", "boolean"],
        ["updated_at", "timestamp with time zone"],
        ["updated_by", "text"],
      ].map(([name, type]) => ({
        table_name: table,
        column_name: name,
        data_type: type,
        is_nullable: "NO",
      })),
    ),
  )
}

test.skipIf(!primary)(
  "one cluster baseline creates all nine audited tables and reruns without changing data",
  async () => {
    await withTestDatabase(async (sql, url) => {
      const config = createPostgresConfigStore(
        url,
        randomBytes(32).toString("base64"),
      )
      try {
        await expect(config.provision({})).rejects.toThrow()
        expect(
          (
            await sql`SELECT to_regnamespace('copilot_config') IS NULL AS untouched`
          )[0].untouched,
        ).toBe(true)
        // Run the operator entry point on two independent connections. Exactly
        // one installer wins; the other observes the committed baseline.
        const install = async () => {
          const child = Bun.spawn(
            [process.execPath, "scripts/cluster-postgres/migrate.ts"],
            {
              env: { ...process.env, COPILOT_API_POSTGRES_URL: url },
              stdout: "pipe",
              stderr: "pipe",
            },
          )
          const [exit, output, error] = await Promise.all([
            child.exited,
            child.stdout.text(),
            child.stderr.text(),
          ])
          expect(error).toBe("")
          expect(exit).toBe(0)
          return output.trim()
        }
        const messages = await Promise.all([install(), install()])
        expect(messages.sort()).toEqual([
          "Installed PostgreSQL cluster schema version 4.",
          "PostgreSQL cluster schema is already initialized.",
        ])
        await assertAuditColumns(sql, "copilot_config", configTables)
        await assertAuditColumns(sql, "copilot_usage", usageTables)
        await config.provision({ auth: { adminApiKey: "fixture-admin" } })
        expect(await migrateClusterDatabase(sql)).toInclude("already")
        expect((await config.read()).revision).toBe(1)
      } finally {
        await config.close()
      }
      await sql`INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
        VALUES ('key-id','fixture','fingerprint')`
      await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms)
        VALUES ('fixture-account','fixture-sha','old-url',1735689600000)`
      await sql`INSERT INTO copilot_usage.token_usage_events (usage_event_id,created_at_ms,created_at_utc,trace_id,source,endpoint,model)
        VALUES ('00000000-0000-4000-8000-000000000001',0,'fixture','trace','provider','responses','fixture-model')`
      // Old natural-key records survive and cannot conflict with a new active row.
      await sql`UPDATE copilot_config.client_api_keys SET deleted=true WHERE id='key-id'`
      await sql`INSERT INTO copilot_config.client_api_keys (id, encrypted_key, key_fingerprint)
      VALUES ('key-id','replacement','fingerprint')`
      await expect(sql`INSERT INTO copilot_config.client_api_keys (id,encrypted_key,key_fingerprint)
      VALUES ('other-id','duplicate','fingerprint')`).rejects.toThrow()
      expect(
        (
          await sql`SELECT count(*)::int AS count FROM copilot_config.client_api_keys`
        )[0]?.count,
      ).toBe(2)
      await sql`UPDATE copilot_usage.copilot_chat_attachments SET deleted=true`
      await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms)
      VALUES ('fixture-account','fixture-sha','new-url',1735689600457)`
      expect([
        ...(await sql`SELECT attachment_url, deleted FROM copilot_usage.copilot_chat_attachments ORDER BY row_id`),
      ]).toEqual([
        { attachment_url: "old-url", deleted: true },
        { attachment_url: "new-url", deleted: false },
      ])
      // Global billing identities, including tombstones, still fence replay.
      await sql`UPDATE copilot_usage.token_usage_events SET deleted=true`
      await expect(sql`INSERT INTO copilot_usage.token_usage_events (usage_event_id, created_at_ms, created_at_utc, trace_id, source, endpoint, model)
      VALUES ('00000000-0000-4000-8000-000000000001',0,'fixture','trace','provider','responses','fixture-model')`).rejects.toThrow()
      expect(
        (
          await sql`SELECT count(*)::int AS count FROM copilot_usage.token_usage_events`
        )[0]?.count,
      ).toBe(1)
    })
  },
)

test.skipIf(!primary)(
  "upgrades historical v4 replay indexes without losing billing rows or quota balances",
  async () => {
    for (const historicalIndex of [
      "constraint",
      "active-only",
      "deleted-false",
      "non-unique",
    ]) {
      const legacyConstraint = historicalIndex === "constraint"
      await withTestDatabase(async (sql) => {
        await migrateClusterDatabase(sql)
        await sql`DROP INDEX copilot_usage.token_usage_events_upstream_request_id`
        if (legacyConstraint) {
          await sql`
            ALTER TABLE copilot_usage.token_usage_events
            ADD CONSTRAINT "legacy.upstream"
            UNIQUE (source, provider_name, endpoint, upstream_request_id)
          `
        } else if (historicalIndex === "active-only") {
          await sql`
            CREATE UNIQUE INDEX token_usage_events_upstream_request_id
            ON copilot_usage.token_usage_events(source, COALESCE(provider_name, ''), endpoint, upstream_request_id)
            WHERE upstream_request_id IS NOT NULL AND NOT deleted
          `
        } else if (historicalIndex === "deleted-false") {
          await sql`
            CREATE UNIQUE INDEX token_usage_events_upstream_request_id
            ON copilot_usage.token_usage_events(source, COALESCE(provider_name, ''), endpoint, upstream_request_id)
            WHERE upstream_request_id IS NOT NULL AND deleted = false
          `
        } else {
          await sql`
            CREATE INDEX token_usage_events_upstream_request_id
            ON copilot_usage.token_usage_events(source, COALESCE(provider_name, ''), endpoint, upstream_request_id)
            WHERE upstream_request_id IS NOT NULL
          `
        }
        const provider = legacyConstraint ? null : "fixture-provider"
        await sql`
          INSERT INTO copilot_usage.token_usage_events
            (id, usage_event_id, created_at_ms, created_at_utc, trace_id, source,
              provider_name, endpoint, model, upstream_request_id, input_tokens,
              total_cost_nanos, deleted)
          VALUES
            (11, '00000000-0000-4000-8000-000000000011', 0, 'fixture', 'trace', 'provider',
              ${provider}, 'responses', 'fixture-model', 'upstream-replay', 2, 7, ${!legacyConstraint}),
            (22, '00000000-0000-4000-8000-000000000022', 0, 'fixture', 'trace', 'provider',
              ${provider}, 'responses', 'fixture-model', 'upstream-replay', 3, 11, false)
        `
        await sql`
          INSERT INTO copilot_usage.api_key_quota_usage
            (api_key_id, period, period_start_ms, used_cost_nanos)
          VALUES ('fixture-key', 'lifetime', 0, 18)
        `
        expect(await migrateClusterDatabase(sql)).toInclude("already")
        const canonicalId = legacyConstraint ? "11" : "22"
        const rows = await sql`
          SELECT id::text, upstream_request_id, deleted, total_cost_nanos::text, updated_by
          FROM copilot_usage.token_usage_events ORDER BY id
        `
        expect([...rows]).toEqual([
          {
            id: "11",
            upstream_request_id:
              canonicalId === "11" ? "upstream-replay" : null,
            deleted: !legacyConstraint,
            total_cost_nanos: "7",
            updated_by: canonicalId === "11" ? "system" : "migration",
          },
          {
            id: "22",
            upstream_request_id:
              canonicalId === "22" ? "upstream-replay" : null,
            deleted: false,
            total_cost_nanos: "11",
            updated_by: canonicalId === "22" ? "system" : "migration",
          },
        ])
        const [totals] = await sql`
          SELECT SUM(input_tokens)::text AS tokens, SUM(total_cost_nanos)::text AS cost
          FROM copilot_usage.token_usage_events
        `
        expect(totals).toEqual({ tokens: "5", cost: "18" })
        const [quota] = await sql`
          SELECT used_cost_nanos::text AS cost FROM copilot_usage.api_key_quota_usage
          WHERE api_key_id = 'fixture-key' AND period = 'lifetime' AND period_start_ms = 0
        `
        expect(quota.cost).toBe("18")
        const retry = await sql`
          INSERT INTO copilot_usage.token_usage_events
            (created_at_ms, created_at_utc, trace_id, source, provider_name,
              endpoint, model, upstream_request_id)
          VALUES (0, 'fixture', 'retry', 'provider', ${provider ?? ""},
            'responses', 'fixture-model', 'upstream-replay')
          ON CONFLICT DO NOTHING RETURNING id
        `
        expect([...retry]).toEqual([])
        await sql`
          UPDATE copilot_usage.token_usage_events SET deleted = true
          WHERE upstream_request_id = 'upstream-replay'
        `
        const tombstoneRetry = await sql`
          INSERT INTO copilot_usage.token_usage_events
            (created_at_ms, created_at_utc, trace_id, source, provider_name,
              endpoint, model, upstream_request_id)
          VALUES (0, 'fixture', 'tombstone-retry', 'provider', ${provider ?? ""},
            'responses', 'fixture-model', 'upstream-replay')
          ON CONFLICT DO NOTHING RETURNING id
        `
        expect([...tombstoneRetry]).toEqual([])
        await expect(sql`
          INSERT INTO copilot_usage.token_usage_events
            (usage_event_id, created_at_ms, created_at_utc, trace_id, source, endpoint, model)
          VALUES ('00000000-0000-4000-8000-000000000011', 0, 'fixture', 'retry', 'provider', 'responses', 'fixture-model')
        `).rejects.toThrow()
        const before = await sql`
          SELECT id::text, upstream_request_id, updated_at
          FROM copilot_usage.token_usage_events ORDER BY id
        `
        await migrateClusterDatabase(sql)
        expect([
          ...(await sql`
            SELECT id::text, upstream_request_id, updated_at
            FROM copilot_usage.token_usage_events ORDER BY id
          `),
        ]).toEqual([...before])
      })
    }
  },
)

test.skipIf(!primary)(
  "refuses to change untracked or legacy cluster schemas",
  async () => {
    await withTestDatabase(async (sql) => {
      await sql`CREATE SCHEMA copilot_config`
      await expect(migrateClusterDatabase(sql)).rejects.toThrow(
        "fresh database",
      )
      expect(
        (
          await sql`SELECT to_regnamespace('copilot_usage') IS NULL AS untouched`
        )[0].untouched,
      ).toBe(true)
      await sql`CREATE SCHEMA copilot_usage`
      await sql`CREATE TABLE copilot_usage.schema_migrations (version integer PRIMARY KEY, imported_snapshot text)`
      await sql`INSERT INTO copilot_usage.schema_migrations VALUES (1, 'original'), (2, NULL), (3, NULL)`
      await expect(migrateClusterDatabase(sql)).rejects.toThrow(
        "fresh database",
      )
      expect(
        (
          await sql`SELECT imported_snapshot FROM copilot_usage.schema_migrations WHERE version=1`
        )[0].imported_snapshot,
      ).toBe("original")
      expect(
        (
          await sql`SELECT to_regclass('copilot_config.oauth_account') IS NULL AS untouched`
        )[0].untouched,
      ).toBe(true)
    })
  },
)

test.skipIf(!primary)(
  "persists, filters and expires trace JSON on the shared store",
  async () => {
    await withTestDatabase(async (sql, url) => {
      await migrateClusterDatabase(sql)
      const store = createPostgresUsageStore(url)
      try {
        const trace = {
          request_id: "request-1",
          trace_id: "test",
          created_at_ms: 123,
          api_key_id: "test-key",
          requested_model: "team",
          actual_model: "m",
          provider_name: "p",
          outcome: "error" as const,
          status: 503,
          duration_ms: 30.5,
          first_token_ms: null,
          attempt_count: 1,
          detail: {
            version: 1 as const,
            client: "API",
            protocol: "messages" as const,
            stream: true,
            attempts: [{ provider: "p", model: "m", startMs: 0, status: 503 }],
          },
        }
        await store.writeRequestTrace(trace)
        await store.writeRequestTrace(trace)
        await migrateClusterDatabase(sql)
        const filter = {
          apiKeyId: "test-key",
          traceId: "test",
          startMs: 0,
          page: 1,
          pageSize: 20,
        }
        const page = await store.listRequestTraces(filter)
        expect(page.total).toBe(1)
        expect(page.items[0]).not.toHaveProperty("detail")
        expect(await store.getRequestTrace("request-1", "other")).toBeNull()
        const result = await store.getRequestTrace("request-1", "test-key")
        expect(result?.detail).toEqual(trace.detail)
        expect(result?.usage).toEqual([])
        await store.pruneRequestTraces(124)
        expect((await store.listRequestTraces(filter)).total).toBe(0)
      } finally {
        await store.close()
      }
    })
  },
)
