import { readFile } from "node:fs/promises"

import consola from "consola"
import type postgres from "postgres"

import { runPostgresCli, PostgresCliError } from "./shared"

const canonicalTokenUsageDeduplicationIndex =
  "create unique index token_usage_events_upstream_request_id on copilot_usage.token_usage_events using btree (source, coalesce(provider_name, ''::text), endpoint, upstream_request_id) where (upstream_request_id is not null)"

export function isCanonicalTokenUsageDeduplicationIndex(row: {
  indisunique: boolean
  indisvalid: boolean
  indisready: boolean
  indexdef: string
  predicate: string | null
}): boolean {
  return (
    row.indisunique === true
    && row.indisvalid === true
    && row.indisready === true
    && row.indexdef.replace(/\s+/g, " ").trim().toLowerCase()
      === canonicalTokenUsageDeduplicationIndex
    && row.predicate?.replace(/\s+/g, " ").trim().toLowerCase()
      === "(upstream_request_id is not null)"
  )
}

export async function upgradeTokenUsageDeduplicationIndex(
  tx: postgres.TransactionSql,
): Promise<void> {
  const constraints = await tx<Array<{ quoted_conname: string }>>`
    SELECT quote_ident(c.conname) AS quoted_conname
    FROM pg_constraint AS c
    JOIN pg_attribute AS a
      ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'copilot_usage.token_usage_events'::regclass
      AND c.contype = 'u'
    GROUP BY c.oid, c.conname
    HAVING array_agg(a.attname::text ORDER BY a.attname::text)
      = ARRAY['endpoint', 'provider_name', 'source', 'upstream_request_id']::text[]
  `
  for (const constraint of constraints) {
    await tx.unsafe(
      `ALTER TABLE copilot_usage.token_usage_events DROP CONSTRAINT IF EXISTS ${constraint.quoted_conname}`,
    )
  }

  const [index] = await tx<
    Array<Parameters<typeof isCanonicalTokenUsageDeduplicationIndex>[0]>
  >`
    SELECT i.indisunique, i.indisvalid, i.indisready,
      pg_get_indexdef(i.indexrelid) AS indexdef,
      pg_get_expr(i.indpred, i.indrelid) AS predicate
    FROM pg_index AS i
    JOIN pg_class AS idx ON idx.oid = i.indexrelid
    JOIN pg_class AS tbl ON tbl.oid = i.indrelid
    JOIN pg_namespace AS ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'copilot_usage'
      AND tbl.relname = 'token_usage_events'
      AND idx.relname = 'token_usage_events_upstream_request_id'
  `
  if (
    constraints.length === 0
    && index
    && isCanonicalTokenUsageDeduplicationIndex(index)
  ) {
    return
  }

  // Keep billing history intact while retaining one replay-fencing identity.
  const repaired = await tx`
    WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY source, COALESCE(provider_name, ''), endpoint, upstream_request_id
        ORDER BY deleted ASC, id ASC
      ) AS rn
      FROM copilot_usage.token_usage_events
      WHERE upstream_request_id IS NOT NULL
    )
    UPDATE copilot_usage.token_usage_events AS events
    SET upstream_request_id = NULL, updated_by = 'migration', updated_at = now()
    FROM ranked
    WHERE events.id = ranked.id AND ranked.rn > 1
  `
  if (repaired.count > 0) {
    consola.warn(
      `Cleared duplicate upstream request IDs on ${repaired.count} copilot_usage.token_usage_events rows during migration.`,
    )
  }
  await tx`DROP INDEX IF EXISTS copilot_usage.token_usage_events_upstream_request_id`
  await tx`
    CREATE UNIQUE INDEX token_usage_events_upstream_request_id
    ON copilot_usage.token_usage_events(source, COALESCE(provider_name, ''), endpoint, upstream_request_id)
    WHERE upstream_request_id IS NOT NULL
  `
}

export async function migrateClusterDatabase(
  sql: postgres.Sql,
): Promise<string> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(28617, 4101)`
    const [state] = await tx<Array<{ tracked: boolean; occupied: boolean }>>`
      SELECT to_regclass('copilot_usage.schema_migrations') IS NOT NULL AS tracked,
        (to_regnamespace('copilot_usage') IS NOT NULL OR to_regnamespace('copilot_config') IS NOT NULL) AS occupied
    `
    const traces = await readFile(
      new URL("./request-traces.sql", import.meta.url),
      "utf8",
    )
    if (state.occupied) {
      if (state.tracked) {
        const rows = await tx<
          Array<{ version: number }>
        >`SELECT version FROM copilot_usage.schema_migrations`
        if (rows.length === 1 && rows[0].version === 4) {
          await tx.unsafe(traces).simple()
          await tx`
            ALTER TABLE copilot_usage.token_usage_events
              ADD COLUMN IF NOT EXISTS nano_cost_input BIGINT,
              ADD COLUMN IF NOT EXISTS nano_cost_output BIGINT,
              ADD COLUMN IF NOT EXISTS nano_cost_cache_read BIGINT,
              ADD COLUMN IF NOT EXISTS nano_cost_cache_write BIGINT
          `
          await upgradeTokenUsageDeduplicationIndex(tx)
          return "PostgreSQL cluster schema is already initialized."
        }
      }
      throw new PostgresCliError(
        "Unsupported PostgreSQL cluster schema. Back up the existing database and initialize a fresh database.",
      )
    }
    const ddl = await readFile(new URL("./schema.sql", import.meta.url), "utf8")
    await tx.unsafe(ddl).simple()
    await tx.unsafe(traces).simple()
    return "Installed PostgreSQL cluster schema version 4."
  })
}

if (import.meta.main) {
  await runPostgresCli(async (sql) => {
    if (process.argv.length !== 2) {
      throw new PostgresCliError(
        "Usage: bun scripts/cluster-postgres/migrate.ts",
      )
    }
    return migrateClusterDatabase(sql)
  })
}
