import { query } from '../helpers/database.ts'
import { opId } from '../helpers/operation_id.ts'
import { print } from '../helpers/utils/print.ts'
import { sleep } from '../helpers/utils/sleep.ts'

export const createHiveIndexes = async (isRetry = false) => {
	try {
		// Kill the index creations and drops that are left behind when we
		// terminate HafSQL in the middle of them
		// Not on a retry - our own workers could be creating their indexes by then
		if (!isRetry) {
			await query(
				`SELECT pg_cancel_backend(sa.pid) FROM pg_catalog.pg_stat_activity sa WHERE sa.application_name=$1 AND sa.query ~ $2`,
				['hafsql', '^(CREATE|DROP INDEX)'],
			)
		}

		// Wait for hivemind to reach live sync before creating any indexes.
		// Index creation generates heavy IO that delays hivemind sync.
		await waitForAppLive('hivemind_app')
		print('[Indexes] Hivemind is in sync, proceeding with index creation...')

		for (let i = 0; i < hiveIndexes.length; i++) {
			const name = hiveIndexes[i].name
			const params = hiveIndexes[i].params
			const ids = hiveIndexes[i].ids
			const skip = hiveIndexes[i].skip
			if (skip) {
				continue
			}
			let condition = ''
			if (ids.length > 0) {
				if (ids.length > 1) {
					condition = `WHERE op_type_id IN (${ids.join()})`
				} else {
					condition = `WHERE op_type_id = ${ids[0]}`
				}
				// for now only used by one index so should be fine
				if (hiveIndexes[i].condition) {
					condition += ` AND ${hiveIndexes[i].condition}`
				}
			}

			if (await doesIndexExist(name)) {
				continue
			}
			const table = hiveIndexes[i].table || 'hafd.operations'
			// One at a time: keeps our order, and if hived restarts it builds the
			// missing ones non-concurrently before going live
			// IF NOT EXISTS is needed: we could ask again just as hived finishes, and
			// hived drops the index when its CREATE INDEX fails
			while (!(await doesIndexExist(name))) {
				await dropInvalidIndexes()
				await requestIndex(
					name,
					table,
					`CREATE INDEX IF NOT EXISTS ${name} ON ${table} ${params} ${condition}`
						.trim(),
				)
				await sleep(10000)
			}
			print(`[Indexes] Index ${name} done! ✅`)
		}
		print('[Indexes] All indexes have been created! ✅')
		print('[Indexes] Creating Hivemind indexes...')
		await createHivemindIndexes()
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e)
		print(
			`[Indexes] Error during index creation: ${message}. Retrying in 10s...`,
		)
		await sleep(10000)
		await createHiveIndexes(true)
	}
}

/**
 * Ask hived to build an index on a HAF table - does nothing if already asked.
 * hived builds the indexes of the other apps on the same tables, and two
 * CREATE INDEX CONCURRENTLY on one table deadlock, so we can't build it ourselves.
 */
const requestIndex = async (name: string, table: string, command: string) => {
	// No contexts: context 0 would make every HAF app wait for this index
	// 'created' without a valid index means the index was lost, so ask again
	const result = await query(
		`INSERT INTO hafd.indexes_constraints AS ic
			(table_name, index_constraint_name, command, is_constraint, is_index, is_foreign_key, contexts, status)
			VALUES ($1, $2, $3, FALSE, TRUE, FALSE, '{}', 'missing')
			ON CONFLICT (table_name, index_constraint_name) DO UPDATE
			SET command = EXCLUDED.command, contexts = '{}', status = 'missing'
			WHERE ic.status NOT IN ('missing', 'creating')`,
		[table, name, command],
	)
	if (result.rowCount) {
		print(`[Indexes] Waiting for hived to build index ${name}... ⏳`)
	}
}

/**
 * Return true if the index was created
 */
export const doesIndexExist = async (name: string) => {
	const result = await query<{ indisvalid: boolean }>(
		`SELECT i.indisvalid
			FROM pg_index i
			JOIN pg_class c ON c.oid = i.indrelid
			JOIN pg_class t ON t.oid = i.indexrelid
			WHERE t.relname = $1`,
		[name],
	)
	if (result.rows.length < 1) {
		return false
	}
	return result.rows[0].indisvalid
}

/**
 * Drop what failed index creations left behind.
 * Skips the tables with an index creation in progress: the invalid index could
 * be the one being built, and a waiting DROP would deadlock with that build.
 */
const dropInvalidIndexes = async () => {
	const result = await query<{ nspname: string; relname: string }>(
		`SELECT n.nspname, c.relname
		FROM pg_catalog.pg_class c, pg_catalog.pg_namespace n, pg_catalog.pg_index i
		WHERE  (i.indisvalid = false OR i.indisready = false) AND
			i.indexrelid = c.oid AND c.relnamespace = n.oid AND
			c.relname LIKE 'hafsql_%' AND
			NOT EXISTS (
				SELECT 1 FROM pg_catalog.pg_stat_progress_create_index p
				WHERE p.relid = i.indrelid
			) AND
			NOT EXISTS (
				SELECT 1 FROM hafd.indexes_constraints ic
				WHERE ic.status = 'creating' AND to_regclass(ic.table_name) = i.indrelid
			)`,
	)
	for (const { nspname, relname } of result.rows) {
		print(`[Indexes] Dropping invalid index ${nspname}.${relname}...`)
		await query(`DROP INDEX CONCURRENTLY IF EXISTS ${nspname}.${relname};`)
	}
}

/**
 * Check if a HAF app context is near live sync (within threshold blocks of head).
 * Returns true if the context doesn't exist (app not installed) or is near head.
 */
const isAppNearLive = async (
	contextName: string,
	threshold = 1000,
): Promise<boolean> => {
	try {
		const result = await query<{ behind: number }>(
			`SELECT (s.consistent_block - c.current_block_num) AS behind
			 FROM hafd.contexts c
			 CROSS JOIN hafd.hive_state s
			 WHERE c.name = $1`,
			[contextName],
		)
		if (result.rows.length === 0) {
			return true // context doesn't exist, don't block on it
		}
		return result.rows[0].behind < threshold
	} catch {
		return false
	}
}

/**
 * Wait until a HAF app context reaches near-live sync.
 */
export const waitForAppLive = async (contextName: string): Promise<void> => {
	let logged = false
	while (true) {
		if (await isAppNearLive(contextName)) {
			return
		}
		if (!logged) {
			try {
				const result = await query<{
					current: number
					head: number
				}>(
					`SELECT c.current_block_num AS current, s.consistent_block AS head
					 FROM hafd.contexts c
					 CROSS JOIN hafd.hive_state s
					 WHERE c.name = $1`,
					[contextName],
				)
				if (result.rows.length > 0) {
					const { current, head } = result.rows[0]
					print(
						`[Indexes] Waiting for ${contextName} to reach live sync (${current}/${head})...`,
					)
				}
			} catch {
				// ignore
			}
			logged = true
		}
		await sleep(60000)
	}
}

/**
 * Return the jsonb cast of the parameter from the operation body
 */
const param = (param: string, jsonb = false): string => {
	if (jsonb) {
		return `(body_value->'${param}')`
	}
	return `(body_value->>'${param}')`
}

// Indexes on hafd.operations
// The first ones are needed to sync so we create them first
export const hiveIndexes: {
	name: string
	params: string
	ids: number[] | null[]
	skip: boolean
	table?: string
	condition?: string
}[] = [
	// sorting by ID (op_id) on op_* & vo_* views - needed for sync
	{
		name: 'hafsql_hive_operations_op_type_id_id',
		params: '(op_type_id, id)',
		ids: [],
		skip: false,
	},
	// author, permlink - used in rewards and reputations
	{
		name: 'hafsql_author_permlink_idx',
		params: `(${param('author')}, ${param('permlink')}, op_type_id, id DESC)`,
		ids: [
			opId.vote,
			opId.comment,
			opId.effective_comment_vote,
		],
		skip: false,
	},
	// id - used in follows, reblogs, communities & rc_delegations sync
	{
		name: 'hafsql_id_opid_idx',
		params: `(${param('id')}, id)`,
		ids: [opId.custom_json],
		skip: false,
	},
	// voter - op_
	{
		name: 'hafsql_voter_idx',
		params: `(${param('voter')}, op_type_id, id)`,
		ids: [
			opId.vote,
			opId.effective_comment_vote,
		],
		skip: false,
	},
	// author - op_
	{
		name: 'hafsql_author_idx',
		params: `(${param('author')}, op_type_id, id DESC)`,
		ids: [
			opId.vote,
			opId.comment,
			opId.effective_comment_vote,
		],
		skip: false,
	},
	// parent_author - op_
	{
		name: 'hafsql_parent_author_idx',
		params: `(${param('parent_author')}, id DESC)`,
		ids: [opId.comment],
		skip: false,
	},
	// parent_author, parent_permlink
	{
		name: 'hafsql_parent_author_parent_permlink_idx',
		params: `(${param('parent_author')}, ${param('parent_permlink')})`,
		ids: [opId.comment],
		skip: false,
	},
	// json_metadata ->> content_type - for peakd polls
	{
		name: 'hafsql_content_type_idx',
		params: `(hafsql.get_content_type(body_value), id DESC)`,
		ids: [opId.comment],
		skip: false,
	},
]

// We don't need this but people need it to run queries on hivemind tables
export const createHivemindIndexes = async () => {
	try {
		await waitForAppLive('hivemind_app')
		await dropInvalidIndexes()
		await query(
			`CREATE INDEX CONCURRENTLY IF NOT EXISTS hafsql_last_update_rshares_idx ON hivemind_app.hive_votes USING btree (last_update, rshares);`,
		)
		await query(
			`CREATE index CONCURRENTLY IF NOT EXISTS hafsql_last_update_vote_percent_idx ON hivemind_app.hive_votes USING btree (last_update, vote_percent);`,
		)
		print(`[Indexes] Hivemind indexes done! ✅`)
	} catch {
		print('Hivemind is probably not installed yet, retrying in 5 minutes...')
		await sleep(300000)
		await createHivemindIndexes()
	}
}
