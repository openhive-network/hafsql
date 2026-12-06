import { removeExtraViews, setupHafsqlViews } from './setup_hafsql_views.ts'
import { setupFunctions } from './setup_functions.ts'
import { setupOperationTables } from './setup_operation_tables.ts'
import {
	removeOperationViews,
	setupOperationViews,
} from './setup_operation_views.ts'
import { setupSchema } from './setup_schema.ts'
import { setupTables } from './setup_tables.ts'
import { query } from '../helpers/database.ts'

export const setup = async (): Promise<void> => {
	await setupSchema()

	await setupFunctions()

	await setupTables()

	await setupOperationTables()

	// Remove the views to recreate them in case they have changed
	await removeExtraViews()

	await removeOperationViews()

	await setupOperationViews()

	await setupHafsqlViews()

	// HAF drops indexes and needs some permissions to re-create them
	await query(
		'GRANT USAGE, CREATE ON SCHEMA hafsql TO hived;',
	)
	await query(
		'GRANT SELECT ON ALL TABLES IN SCHEMA hafsql TO hived;',
	)
	await query(
		'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA hafsql TO hived;',
	)

	// cronjobs
	// every hour refresh the materialized view producer_rewards
	await query(
		`SELECT cron.schedule('hafsql-refresh-producer-rewards', '0 * * * *', 'REFRESH MATERIALIZED VIEW CONCURRENTLY hafsql.producer_rewards;')`,
	)

	// every hour snapshot public SQL & API usage (hafsql.usage_daily)
	const statements = await query<{ schema: string }>(
		`SELECT extnamespace::regnamespace::text AS schema FROM pg_extension WHERE extname = 'pg_stat_statements'`,
	)
	if (statements.rows.length > 0) {
		await query(
			`SELECT cron.schedule('hafsql-usage-snapshot', '0 * * * *', $1)`,
			[usageSnapshotSql(statements.rows[0].schema)],
		)
	}
}

const publicUser = Deno.env.get('HAFSQL_PUBLICUSERNAME') || 'hafsql_public'
// Connection-pool and driver housekeeping - not user queries
const housekeeping = String
	.raw`^\s*(DISCARD|SET|SHOW|RESET|BEGIN|COMMIT|ROLLBACK|DEALLOCATE)\y|^SELECT \$1$|^SELECT oid, typname FROM pg_catalog\.pg_type|^SELECT \* FROM pg_catalog\.unnest`

const usageSnapshotSql = (schema: string) =>
	`INSERT INTO hafsql.usage_stats_table (snapshot_at, source, calls, exec_ms, rows, stats_reset)
  SELECT now(), CASE r.rolname WHEN 'hafsql_user' THEN 'api' ELSE 'sql' END,
    COALESCE(SUM(s.calls), 0), COALESCE(SUM(s.total_exec_time), 0), COALESCE(SUM(s.rows), 0),
    (SELECT stats_reset FROM ${schema}.pg_stat_statements_info)
  FROM pg_roles r
  -- toplevel: with track = all, statements nested in functions are counted again (time included in the caller)
  LEFT JOIN ${schema}.pg_stat_statements s ON s.userid = r.oid AND s.toplevel
    AND s.query !~* '${housekeeping}'
  WHERE r.rolname IN ('hafsql_user', '${publicUser.replaceAll("'", "''")}')
  GROUP BY r.rolname`
