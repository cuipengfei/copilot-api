import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import postgres from "postgres"

import {
  persistApiKeyQuotaLedger,
  readApiKeyQuotaLedger,
} from "~/lib/auth/api-key-quota-store"
import type { SqliteDatabase, SqliteStatement } from "~/lib/storage/sqlite"
import { initializeTokenUsageDb } from "~/lib/token-usage/db"

import { importSqliteRuntimeState } from "../scripts/cluster-postgres/import-state"
import { importSqliteUsageSnapshot } from "../scripts/cluster-postgres/import-sqlite"
import { migrateClusterDatabase } from "../scripts/cluster-postgres/migrate"

const maintenanceUrl = process.env.COPILOT_API_TEST_POSTGRES_URL
const database = `copilot_usage_import_test_${process.pid}_${crypto.randomUUID().slice(0, 8)}`

let maintenance: postgres.Sql | undefined
let sql: postgres.Sql
let snapshotPath: string
let scratch: string | undefined
let created = false

beforeAll(async () => {
  if (!maintenanceUrl) return
  maintenance = postgres(maintenanceUrl, { max: 1, onnotice: () => {} })
  await maintenance`CREATE DATABASE ${maintenance(database)}`
  created = true
  const target = new URL(maintenanceUrl)
  target.pathname = `/${database}`
  sql = postgres(target.href, { max: 1, onnotice: () => {} })
  scratch = await mkdtemp(path.join(tmpdir(), "copilot-usage-import-"))
  snapshotPath = path.join(scratch, "usage.sqlite")
})

// Bun sqlite statements finalize only on GC, which can keep the snapshot
// files locked on Windows after the database is closed.
async function removeTestDirectory(path: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await rm(path, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 20,
      })
      return
    } catch (error) {
      lastError = error
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "EBUSY"
      ) {
        throw error
      }
      Bun.gc(true)
      await Bun.sleep(10)
    }
  }
  throw lastError
}

afterAll(async () => {
  try {
    await sql?.end()
    if (created && maintenance) {
      await maintenance`DROP DATABASE ${maintenance(database)}`
    }
  } finally {
    await maintenance?.end()
    if (scratch) await removeTestDirectory(scratch)
  }
})

function makeSnapshot(filename = snapshotPath): void {
  const db = new Database(filename)
  try {
    // Fixtures use the production SQLite schema and quota ledger.
    const source: SqliteDatabase = {
      exec: (sql) => {
        db.exec(sql)
      },
      prepare: <Row>(sql: string): SqliteStatement<Row> =>
        db.prepare<Row, Array<string | number | null>>(sql),
    }
    initializeTokenUsageDb(source)
    const insert = db.prepare(`
      INSERT INTO token_usage_events (created_at_ms, created_at_utc, trace_id, source,
        endpoint, model, api_key_id, api_key_cost_nanos, input_tokens, output_tokens,
        total_tokens, request_id, first_token_ms, request_outcome,
        nano_cost_input, nano_cost_output, nano_cost_cache_read, nano_cost_cache_write)
      VALUES (1733011200000, '2024-12-01T00:00:00.000Z', 'trace', 'copilot',
        'responses', 'test-model', 'test-key', ?, 2, 3, 5, 'request', 0.75, 'completed', ?, ?, ?, ?)
    `)
    insert.run(7, 1, 2, 3, 4)
    persistApiKeyQuotaLedger(source)
    db.exec("DELETE FROM token_usage_events WHERE id = 1")
    insert.run(11, 100, 200, 300, 400)
    insert.run(0, null, null, null, null)
    db.exec(`
      INSERT INTO api_key_video_jobs (provider_name, request_id, api_key_id, model,
        trace_id, session_id, settled)
      VALUES ('test-provider', 'test-video', 'test-key', 'test-model', 'trace', '', 3)
    `)
    db.exec(
      `INSERT INTO oauth_session_accounts VALUES ('test-provider', 'test-key', 'session', 'account')`,
    )
  } finally {
    db.close()
  }
}

function updateSnapshot(query: string, filename = snapshotPath): void {
  const db = new Database(filename)
  try {
    db.exec(query)
  } finally {
    db.close()
  }
}

function historicalSnapshotDigest(
  filename: string,
  includeNanoCosts: boolean,
): string {
  const db = new Database(filename, { readonly: true })
  try {
    // The 0a50fb63 projection is independent of the importer's column helpers.
    const columns = [
      "id",
      "created_at_ms",
      "created_at_utc",
      "trace_id",
      "session_id",
      "user_id",
      "user_agent",
      "source",
      "endpoint",
      "provider_name",
      "model",
      "input_tokens",
      "output_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "total_tokens",
      "total_nano_aiu",
      ...(includeNanoCosts ?
        [
          "nano_cost_input",
          "nano_cost_output",
          "nano_cost_cache_read",
          "nano_cost_cache_write",
        ]
      : []),
      "cost_currency",
      "total_cost_nanos",
      "cost_source",
      "api_key_id",
      "api_key_name",
      "api_key_cost_nanos",
      "request_id",
      "upstream_request_id",
      "upstream_credential",
      "root_session_id",
      "first_token_ms",
      "duration_ms",
      "safeguard_duration_ms",
      "request_outcome",
    ]
    const events = db
      .query<Record<string, string | number | null>, []>(
        `
      SELECT ${columns.join(", ")} FROM token_usage_events ORDER BY id
    `,
      )
      .all()
    const digest = createHash("sha256")
    for (const event of events)
      digest.update(JSON.stringify(event)).update("\n")
    const sequence =
      db
        .query<{ seq: number }, []>(
          "SELECT seq FROM sqlite_sequence WHERE name = 'token_usage_events'",
        )
        .get()?.seq ?? 0
    const nextId = Math.max(Number(events.at(-1)?.id ?? 0), sequence) + 1
    digest.update(`sequence:${nextId}\n`)
    const source: SqliteDatabase = {
      exec: (query) => {
        db.exec(query)
      },
      prepare: <Row>(query: string): SqliteStatement<Row> =>
        db.prepare<Row, Array<string | number | null>>(query),
    }
    const buckets = readApiKeyQuotaLedger(source)
      .snapshot()
      .sort(
        (a, b) =>
          a.api_key_id.localeCompare(b.api_key_id, "en")
          || a.period.localeCompare(b.period, "en")
          || a.period_start_ms - b.period_start_ms,
      )
    for (const bucket of buckets)
      digest.update(JSON.stringify(bucket)).update("\n")
    const jobs = db
      .query<Record<string, string | number | null>, []>(
        `
      SELECT provider_name, request_id, api_key_id, api_key_name, upstream_credential,
        oauth_account_id, model, trace_id, root_session_id, session_id, settled, next_poll_at_ms
      FROM api_key_video_jobs ORDER BY provider_name, request_id
    `,
      )
      .all()
    for (const job of jobs) digest.update(JSON.stringify(job)).update("\n")
    return digest.digest("hex")
  } finally {
    db.close()
  }
}

function previouslyImportedUsageSql(snapshot: string): postgres.Sql {
  const tx = (strings: TemplateStringsArray) => {
    const query = strings.join("").replace(/\s+/g, " ").trim()
    if (query.startsWith("SELECT pg_advisory_xact_lock")) {
      return Promise.resolve([])
    }
    if (query.startsWith("SELECT version, usage_snapshot")) {
      return Promise.resolve([{ version: 4, usage_snapshot: snapshot }])
    }
    throw new Error(
      `Unexpected PostgreSQL query on an imported snapshot: ${query}`,
    )
  }
  return {
    begin: (task: (transaction: postgres.TransactionSql) => Promise<unknown>) =>
      task(tx as unknown as postgres.TransactionSql),
  } as unknown as postgres.Sql
}

test("recognizes a nonempty 0a50fb63 snapshot and rejects changed legacy data", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "copilot-legacy-digest-"))
  const filename = path.join(directory, "usage.sqlite")
  try {
    makeSnapshot(filename)
    updateSnapshot("UPDATE api_key_video_jobs SET settled = 0", filename)
    const target = previouslyImportedUsageSql(
      historicalSnapshotDigest(filename, false),
    )
    expect(await importSqliteUsageSnapshot(target, filename)).toBe(
      "This SQLite snapshot was already imported; no rows changed.",
    )
    updateSnapshot(
      "UPDATE token_usage_events SET output_tokens = 4 WHERE id = 2",
      filename,
    )
    await expect(importSqliteUsageSnapshot(target, filename)).rejects.toThrow(
      "different SQLite snapshot",
    )
  } finally {
    await removeTestDirectory(directory)
  }
})

test("rejects changes to legacy or nano-cost fields after a full-digest import", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "copilot-full-digest-"))
  const filename = path.join(directory, "usage.sqlite")
  try {
    makeSnapshot(filename)
    updateSnapshot("UPDATE api_key_video_jobs SET settled = 0", filename)
    const target = previouslyImportedUsageSql(
      historicalSnapshotDigest(filename, true),
    )
    expect(await importSqliteUsageSnapshot(target, filename)).toBe(
      "This SQLite snapshot was already imported; no rows changed.",
    )
    for (const [column, value] of [
      ["output_tokens", 3],
      ["nano_cost_input", 100],
      ["nano_cost_output", 200],
      ["nano_cost_cache_read", 300],
      ["nano_cost_cache_write", 400],
    ] as const) {
      updateSnapshot(
        `UPDATE token_usage_events SET ${column} = ${value + 1} WHERE id = 2`,
        filename,
      )
      await expect(importSqliteUsageSnapshot(target, filename)).rejects.toThrow(
        "different SQLite snapshot",
      )
      updateSnapshot(
        `UPDATE token_usage_events SET ${column} = ${value} WHERE id = 2`,
        filename,
      )
      expect(await importSqliteUsageSnapshot(target, filename)).toBe(
        "This SQLite snapshot was already imported; no rows changed.",
      )
    }
  } finally {
    await removeTestDirectory(directory)
  }
})

test.skipIf(!maintenanceUrl)(
  "migrates and imports SQLite atomically with quota reconciliation and safe reruns",
  async () => {
    expect(await migrateClusterDatabase(sql)).toInclude("Installed")
    expect(await migrateClusterDatabase(sql)).toInclude("already")
    const oldSnapshotPath = path.join(path.dirname(snapshotPath), "old.sqlite")
    const oldSnapshot = new Database(oldSnapshotPath)
    oldSnapshot.close()
    await expect(
      importSqliteUsageSnapshot(sql, oldSnapshotPath),
    ).rejects.toThrow("older or incompatible schema")
    makeSnapshot()
    await sql`INSERT INTO copilot_usage.schema_migrations (version) VALUES (99)`
    await expect(migrateClusterDatabase(sql)).rejects.toThrow("Unsupported")
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "migration before importing",
    )
    await sql`DELETE FROM copilot_usage.schema_migrations WHERE version = 99`
    await sql`
      INSERT INTO copilot_usage.api_key_quota_usage (api_key_id, period, period_start_ms, used_cost_nanos)
      VALUES ('existing-key', 'lifetime', 0, 1)
    `
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "not empty",
    )
    await sql`UPDATE copilot_usage.api_key_quota_usage SET deleted = true WHERE api_key_id = 'existing-key'`
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "not empty",
    )
    await sql`DELETE FROM copilot_usage.api_key_quota_usage WHERE api_key_id = 'existing-key'`
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow()
    const [empty] = await sql`
    SELECT COUNT(*)::int AS events FROM copilot_usage.token_usage_events
  `
    expect(empty.events).toBe(0)
    const [rolledBack] = await sql`
      SELECT COUNT(*)::int AS buckets FROM copilot_usage.api_key_quota_usage
    `
    expect(rolledBack.buckets).toBe(0)
    updateSnapshot("UPDATE api_key_video_jobs SET settled = 0")
    updateSnapshot(
      "UPDATE token_usage_events SET api_key_cost_nanos = 9007199254740993 WHERE id = 2",
    )
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "outside the exact integer range",
    )
    updateSnapshot(
      "UPDATE token_usage_events SET api_key_cost_nanos = 11 WHERE id = 2",
    )

    expect(await importSqliteUsageSnapshot(sql, snapshotPath)).toInclude(
      "2 usage events, 3 quota buckets, and 1 video jobs",
    )
    expect(await importSqliteUsageSnapshot(sql, snapshotPath)).toInclude(
      "already",
    )
    const events = await sql`
      SELECT id::text, first_token_ms,
        nano_cost_input::text, nano_cost_output::text,
        nano_cost_cache_read::text, nano_cost_cache_write::text
      FROM copilot_usage.token_usage_events ORDER BY id
    `
    expect([...events]).toEqual([
      {
        id: "2",
        first_token_ms: 0.75,
        nano_cost_input: "100",
        nano_cost_output: "200",
        nano_cost_cache_read: "300",
        nano_cost_cache_write: "400",
      },
      {
        id: "3",
        first_token_ms: 0.75,
        nano_cost_input: null,
        nano_cost_output: null,
        nano_cost_cache_read: null,
        nano_cost_cache_write: null,
      },
    ])
    const [nanoCosts] = await sql`
      SELECT SUM(nano_cost_input)::text AS input,
        SUM(nano_cost_output)::text AS output,
        SUM(nano_cost_cache_read)::text AS cache_read,
        SUM(nano_cost_cache_write)::text AS cache_write
      FROM copilot_usage.token_usage_events
    `
    expect(nanoCosts).toEqual({
      input: "100",
      output: "200",
      cache_read: "300",
      cache_write: "400",
    })

    for (const [column, value] of [
      ["nano_cost_input", 100],
      ["nano_cost_output", 200],
      ["nano_cost_cache_read", 300],
      ["nano_cost_cache_write", 400],
    ] as const) {
      updateSnapshot(
        `UPDATE token_usage_events SET ${column} = ${value + 1} WHERE id = 2`,
      )
      await expect(
        importSqliteUsageSnapshot(sql, snapshotPath),
      ).rejects.toThrow("different SQLite snapshot")
      updateSnapshot(
        `UPDATE token_usage_events SET ${column} = ${value} WHERE id = 2`,
      )
      updateSnapshot(`UPDATE token_usage_events SET ${column} = 0 WHERE id = 3`)
      await expect(
        importSqliteUsageSnapshot(sql, snapshotPath),
      ).rejects.toThrow("different SQLite snapshot")
      updateSnapshot(
        `UPDATE token_usage_events SET ${column} = NULL WHERE id = 3`,
      )
      expect(await importSqliteUsageSnapshot(sql, snapshotPath)).toInclude(
        "already",
      )
    }
    const buckets = await sql`
    SELECT used_cost_nanos::text AS nanos FROM copilot_usage.api_key_quota_usage
    ORDER BY period
  `
    expect([...buckets]).toEqual([
      { nanos: "18" },
      { nanos: "18" },
      { nanos: "18" },
    ])
    const [job] =
      await sql`SELECT request_id, settled FROM copilot_usage.api_key_video_jobs`
    expect(job).toEqual({ request_id: "test-video", settled: 0 })
    const [existingBinding] =
      await sql`SELECT count(*)::int AS count FROM copilot_usage.oauth_session_accounts`
    expect(existingBinding.count).toBe(0)

    updateSnapshot(
      "INSERT INTO copilot_chat_attachments VALUES ('account','hash','https://example.invalid/image',1000)",
    )
    await sql`INSERT INTO copilot_usage.copilot_chat_attachments (account_key,image_sha256,attachment_url,updated_at_ms,deleted) VALUES ('existing','hash','fixture',1,true)`
    await expect(importSqliteRuntimeState(sql, snapshotPath)).rejects.toThrow(
      "empty target",
    )
    await sql`DELETE FROM copilot_usage.copilot_chat_attachments WHERE account_key='existing'`
    expect(await importSqliteRuntimeState(sql, snapshotPath)).toInclude(
      "Imported",
    )
    expect(await importSqliteRuntimeState(sql, snapshotPath)).toInclude(
      "already",
    )
    const [binding] =
      await sql`SELECT account_id FROM copilot_usage.oauth_session_accounts WHERE provider='test-provider'`
    expect(binding.account_id).toBe("account")
    const [attachment] =
      await sql`SELECT image_sha256 FROM copilot_usage.copilot_chat_attachments WHERE account_key='account'`
    expect(attachment.image_sha256).toBe("hash")
    updateSnapshot("UPDATE copilot_chat_attachments SET updated_at_ms=1001")
    await expect(importSqliteRuntimeState(sql, snapshotPath)).rejects.toThrow(
      "different runtime state",
    )
    updateSnapshot("UPDATE token_usage_events SET output_tokens = 4")
    await expect(importSqliteUsageSnapshot(sql, snapshotPath)).rejects.toThrow(
      "different SQLite snapshot",
    )
    const [inserted] = await sql`
    INSERT INTO copilot_usage.token_usage_events (created_at_ms, created_at_utc, trace_id,
      source, endpoint, model)
    VALUES (1733011200000, '2024-12-01T00:00:00.000Z', 'new', 'copilot', 'responses', 'test-model')
    RETURNING id::text
  `
    expect(inserted.id).toBe("4")
  },
  15_000,
)
