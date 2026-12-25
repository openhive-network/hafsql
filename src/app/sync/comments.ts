import { DiffMatchPatch } from '../../deps.ts'
import { print } from '../helpers/utils/print.ts'
import {
	AuthorPermlink,
	CommentObj,
	CommentOp,
	DeletedComment,
} from '../helpers/types.ts'
import { sleep } from '../helpers/utils/sleep.ts'
import { createCommentsIndexes } from '../indexes/hafsql_indexes.ts'
import { cleanString } from '../helpers/utils/clean_string.ts'
import { getBlockRange } from '../helpers/utils/get_block_range.ts'
import { updateLastBlockNum } from '../helpers/utils/update_last_block_num.ts'
import { getLastBlockNum } from '../helpers/utils/get_last_block_num.ts'
import { customClient, query, transaction } from '../helpers/database.ts'

let started = false
// Run this file in a separate worker thread than the main application
// Start when receiving a command "start"
// @ts-ignore: lack of types in deno
self.onmessage = (e: MessageEvent) => {
	if (e.data === 'start') {
		if (!started) {
			started = true
			print('[Comments] Start massive sync... ⏳')
			syncComments()
		}
	}
}

// TODO: This dies somehow?????
// Probably fixed, probably
// Nope not fixed
let firstRun = true
const syncComments = async () => {
	const intervalTime = 250
	if (firstRun) {
		firstRun = false
		await repairRecreatedComments()
		await fillComments()
		print('[Comments] Massive sync done ✅')
		print('[Comments] Creating indexes... ⏳')
		await createCommentsIndexes()
		print('[Comments] Indexes have been created ✅')
		print('[Comments] Switched to live sync 🟢')
		await sleep(intervalTime)
	}
	await fillComments()
	await sleep(intervalTime)
	syncComments()
}

const fillComments = async () => {
	let blockRange = await getBlockRange('comments')
	while (blockRange) {
		const comments = await getComments(blockRange)
		await insertComments(comments, blockRange)
		blockRange = await getBlockRange('comments')
	}
}

type DeleteOp = DeletedComment & { type: 'delete' }

// Get comment and effective delete operations, merged in op order
// Deletes are handled here (not in a separate worker) so a re-post after a delete is seen in order
const getComments = async (blockRange: number[]) => {
	const comments = await query<CommentOp>(
		`SELECT id, "timestamp", author, permlink, parent_author, parent_permlink, title, body, json_metadata
      FROM hafsql.operation_comment_view
			WHERE id >= hafsql.first_op_id_from_block_num($1)
			AND id <= hafsql.last_op_id_from_block_num($2)
			ORDER BY id ASC`,
		[blockRange[0], blockRange[1]],
	)
	const deletes = await query<DeletedComment>(
		`SELECT d.id, d.author, d.permlink FROM hafsql.operation_delete_comment_table d
			WHERE d.id >= hafsql.first_op_id_from_block_num($1)
			AND d.id <= hafsql.last_op_id_from_block_num($2)
			AND ${effectiveDelete}
			ORDER BY d.id ASC`,
		[blockRange[0], blockRange[1]],
	)
	const ops: (CommentOp | DeleteOp)[] = [
		...comments.rows,
		...deletes.rows.map((d) => ({ ...d, type: 'delete' as const })),
	]
	return ops.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1)
}

// A delete_comment is ineffective when an ineffective_delete_comment follows it in the same block
const effectiveDelete = `NOT EXISTS (
	SELECT 1 FROM hafsql.operation_ineffective_delete_comment_table i
	WHERE i.author = d.author AND i.permlink = d.permlink
	AND hafd.operation_id_to_block_num(i.id) = hafd.operation_id_to_block_num(d.id))`

// Ops applied per round of queries - limits the memory used by the bodies
const chunkSize = 1000

// Create a transaction then insert or update comments
const insertComments = async (
	comments: (CommentOp | DeleteOp)[],
	blockRange: number[],
) => {
	try {
		await transaction(async (client) => {
			for (let i = 0; i < comments.length; i += chunkSize) {
				await applyOps(comments.slice(i, i + chunkSize), client)
			}
			await updateLastBlockNum('comments', blockRange[1], client)
		})
		// deno-lint-ignore no-explicit-any
	} catch (e: any) {
		if (e.message === 'deadlock detected') {
			console.log('deadlock comments')
			await sleep(5000)
			return insertComments(comments, blockRange)
		} else {
			print(e)
			throw e
		}
	}
}

// op is set on comments that are not in comments_table yet
type CommentRow = CommentObj & { op?: CommentOp }

const commentKey = (author: string, permlink: string) => `${author}/${permlink}`

// Load the rows the ops touch, apply the ops in order in memory, then write the result
const applyOps = async (
	ops: (CommentOp | DeleteOp)[],
	client: customClient,
) => {
	const rows = await getRows(ops, client)
	const removed: number[] = []
	const changes = new Map<CommentRow, Partial<CommentObj>>()
	for (const op of ops) {
		const key = commentKey(op.author, op.permlink)
		const row = rows.get(key)
		if (!('type' in op) && (!row || row.deleted)) {
			if (row) {
				// Re-posted after a delete - it is a new comment (new id, like hivemind)
				// Map keeps insertion order, so delete it to get its id in op order
				rows.delete(key)
				changes.delete(row)
				if (row.id) {
					removed.push(row.id)
				}
			}
			rows.set(key, newComment(op, rows))
			continue
		}
		if (!row) {
			continue
		}
		const change = 'type' in op ? { deleted: true } : getEdit(op, row)
		if (change) {
			Object.assign(row, change)
			if (row.id) {
				changes.set(row, { ...changes.get(row), ...change })
			}
		}
	}
	if (removed.length > 0) {
		await client.query(
			'DELETE FROM hafsql.comments_table WHERE id = ANY($1::int[])',
			[removed],
		)
	}
	await insertRows([...rows.values()].filter((row) => row.op), client)
	await updateRows([...changes], client)
}

// Get the existing rows of the comments and their parents
const getRows = async (
	ops: (CommentOp | DeleteOp)[],
	client: customClient,
) => {
	// true = needs the content, only the root is used from a parent
	const keys = new Map<string, [string, string, boolean]>()
	for (const op of ops) {
		keys.set(commentKey(op.author, op.permlink), [op.author, op.permlink, true])
	}
	for (const op of ops) {
		if (!('type' in op) && op.parent_author) {
			const key = commentKey(op.parent_author, op.parent_permlink)
			if (!keys.has(key)) {
				keys.set(key, [op.parent_author, op.parent_permlink, false])
			}
		}
	}
	const params = [...keys.values()]
	const result = await client.query<CommentRow & AuthorPermlink>(
		`SELECT c.id, c.author, c.permlink, c.deleted, c.root_author, c.root_permlink, c.category,
			CASE WHEN k.content THEN c.title END AS title,
			CASE WHEN k.content THEN c.body END AS body,
			CASE WHEN k.content THEN c.tags END AS tags,
			CASE WHEN k.content THEN c.metadata END AS metadata
			FROM UNNEST($1::text[], $2::text[], $3::bool[]) AS k (author, permlink, content)
			JOIN hafsql.comments_table c ON c.author = k.author AND c.permlink = k.permlink`,
		[
			params.map((k) => k[0]),
			params.map((k) => k[1]),
			params.map((k) => k[2]),
		],
	)
	return new Map<string, CommentRow>(
		result.rows.map((row) => [commentKey(row.author, row.permlink), row]),
	)
}

const newComment = (
	op: CommentOp,
	rows: Map<string, CommentRow>,
): CommentRow => {
	// Root of a post is itself, a reply has the root of its parent
	const root = op.parent_author
		? rows.get(commentKey(op.parent_author, op.parent_permlink))
		: {
			root_author: op.author,
			root_permlink: op.permlink,
			category: op.parent_permlink,
		}
	if (!root) {
		throw new Error(
			`Parent of @${op.author}/${op.permlink} is missing in comments_table`,
		)
	}
	return {
		op,
		title: cleanString(op.title),
		body: cleanString(op.body),
		tags: extractTags(op.json_metadata),
		// already validated in the view by hafsql.to_json()
		metadata: op.json_metadata,
		deleted: false,
		root_author: root.root_author,
		root_permlink: root.root_permlink,
		category: root.category,
	}
}

// Get the changed columns of an edited comment
const getEdit = (op: CommentOp, row: CommentRow) => {
	const change: Partial<CommentObj> = {}
	const tags = extractTags(op.json_metadata)
	if (tags.join() !== row.tags.join()) {
		change.tags = tags
	}
	if (JSON.stringify(op.json_metadata) !== JSON.stringify(row.metadata)) {
		change.metadata = op.json_metadata
	}
	if (row.body.length > 0 && row.body !== op.body) {
		// A patch can cut an emoji in half - Postgres would store U+FFFD for it, and the
		// next edit must be applied to what is stored
		change.body = cleanString(patchBody(row.body, op.body)).toWellFormed()
	}
	// Empty title on edit means unchanged (same as hivemind)
	if (op.title !== '' && op.title !== row.title) {
		change.title = cleanString(op.title)
	}
	if (Object.keys(change).length === 0) {
		return null
	}
	change.last_edited = op.timestamp
	return change
}

const insertRows = async (rows: CommentRow[], client: customClient) => {
	if (rows.length === 0) {
		return
	}
	await client.query(
		`INSERT INTO hafsql.comments_table
			(title, body, tags, author, permlink, parent_author, parent_permlink, metadata, created,
			last_edited, deleted, root_author, root_permlink, category)
			SELECT * FROM UNNEST($1::text[], $2::text[], $3::jsonb[], $4::text[], $5::text[],
				$6::text[], $7::text[], $8::jsonb[], $9::timestamptz[],
				$10::timestamptz[], $11::bool[], $12::text[], $13::text[], $14::text[])`,
		[
			rows.map((row) => row.title),
			rows.map((row) => row.body),
			rows.map((row) => JSON.stringify(row.tags)),
			rows.map((row) => row.op!.author),
			rows.map((row) => row.op!.permlink),
			rows.map((row) => row.op!.parent_author),
			rows.map((row) => row.op!.parent_permlink),
			rows.map((row) => JSON.stringify(row.metadata)),
			rows.map((row) => row.op!.timestamp),
			rows.map((row) => row.last_edited),
			rows.map((row) => row.deleted),
			rows.map((row) => row.root_author),
			rows.map((row) => row.root_permlink),
			rows.map((row) => row.category),
		],
	)
}

// NULL = unchanged
const updateRows = async (
	changes: [CommentRow, Partial<CommentObj>][],
	client: customClient,
) => {
	if (changes.length === 0) {
		return
	}
	await client.query(
		`UPDATE hafsql.comments_table c SET title = COALESCE(v.title, c.title),
			body = COALESCE(v.body, c.body), tags = COALESCE(v.tags, c.tags),
			metadata = COALESCE(v.metadata, c.metadata),
			last_edited = COALESCE(v.last_edited, c.last_edited),
			deleted = COALESCE(v.deleted, c.deleted)
			FROM UNNEST($1::int[], $2::text[], $3::text[], $4::jsonb[], $5::jsonb[],
				$6::timestamptz[], $7::bool[])
				AS v (id, title, body, tags, metadata, last_edited, deleted)
			WHERE c.id = v.id`,
		[
			changes.map(([row]) => row.id),
			changes.map(([, change]) => change.title),
			changes.map(([, change]) => change.body),
			changes.map(([, change]) => change.tags && JSON.stringify(change.tags)),
			changes.map(([, change]) =>
				change.metadata && JSON.stringify(change.metadata)
			),
			changes.map(([, change]) => change.last_edited),
			changes.map(([, change]) => change.deleted),
		],
	)
}

// Extract tags from metadata
// deno-lint-ignore no-explicit-any
const extractTags = (parsedJson: any) => {
	try {
		const temp = []
		if (Object.hasOwn(parsedJson, 'tags')) {
			const tags = parsedJson.tags
			if (Array.isArray(tags)) {
				for (let i = 0; i < tags.length; i++) {
					if (tags[i].length <= 24) {
						// Tags can be anything, e.g. [] - an empty one is kept as ''
						temp.push(tags[i].length > 0 ? cleanString(tags[i]) : '')
					}
					if (i > 10) {
						break
					}
				}
			}
		}
		return temp
	} catch {
		return []
	}
}

// Apply edits to the body of the post/comment
const patchBody = (oldBody: string, newBody: string) => {
	try {
		const dmp = new DiffMatchPatch()
		const patch = dmp.patch_fromText(newBody)
		const [temp] = dmp.patch_apply(patch, oldBody)
		return temp
	} catch {
		return newBody
	}
}

/**
 * One-off repair requested by upgrade.ts (marker in hafsql.version).
 * Comments re-posted after a delete were treated as edits and stayed deleted.
 * Rebuild them by replaying their comment ops after the last effective delete.
 * Safe to re-run - repaired rows are no longer deleted.
 */
const repairRecreatedComments = async () => {
	const marker = await query(
		'SELECT 1 FROM hafsql.version WHERE name=$1',
		['repair_recreated_comments'],
	)
	if (marker.rows.length === 0) {
		return
	}
	print('[Comments] Repairing comments re-posted after delete... ⏳')
	// Don't replay ops the live sync hasn't reached - it will handle them
	const lastBlock = await getLastBlockNum('comments')
	const maxId = (await query<{ max: number }>(
		'SELECT COALESCE(MAX(id), 0) AS max FROM hafsql.comments_table',
	)).rows[0].max
	const batch = 1000000
	let repaired = 0
	for (let start = 0; start <= maxId; start += batch) {
		const rows = await query<
			{ id: number; author: string; permlink: string; last_delete: string }
		>(
			`SELECT c.id, c.author, c.permlink, ld.last_delete
				FROM hafsql.comments_table c,
				LATERAL (SELECT MAX(d.id) AS last_delete FROM hafsql.operation_delete_comment_table d
					WHERE d.author = c.author AND d.permlink = c.permlink AND ${effectiveDelete}) ld
				WHERE c.id BETWEEN $1 AND $2 AND c.deleted
				AND EXISTS (SELECT 1 FROM hafd.operations o
					WHERE o.op_type_id = 1
					AND o.body_value->>'author' = c.author AND o.body_value->>'permlink' = c.permlink
					AND o.id > ld.last_delete AND o.id <= hafsql.last_op_id_from_block_num($3))`,
			[start, start + batch - 1, lastBlock],
		)
		for (const row of rows.rows) {
			const ops = await query<CommentOp>(
				`SELECT id, "timestamp", author, permlink, parent_author, parent_permlink, title, body, json_metadata
					FROM hafsql.operation_comment_view
					WHERE author = $1 AND permlink = $2
					AND id > $3 AND id <= hafsql.last_op_id_from_block_num($4)
					ORDER BY id ASC`,
				[row.author, row.permlink, row.last_delete, lastBlock],
			)
			await transaction(async (client) => {
				// Rewards on the row belong to the re-post - a paid comment can't be deleted
				const old = (await client.query<Record<string, string>>(
					`SELECT pending_payout_value, payout, author_rewards_hive, author_rewards_hbd,
						curation_rewards, beneficiary_rewards
						FROM hafsql.comments_table WHERE id = $1 FOR UPDATE`,
					[row.id],
				)).rows[0]
				await applyOps(ops.rows, client)
				await client.query(
					`UPDATE hafsql.comments_table SET pending_payout_value = $3, payout = $4,
						author_rewards_hive = $5, author_rewards_hbd = $6,
						curation_rewards = $7, beneficiary_rewards = $8
						WHERE author = $1 AND permlink = $2`,
					[
						row.author,
						row.permlink,
						old.pending_payout_value,
						old.payout,
						old.author_rewards_hive,
						old.author_rewards_hbd,
						old.curation_rewards,
						old.beneficiary_rewards,
					],
				)
			})
			repaired++
		}
		print(
			`[Comments] Repair: ${
				Math.min(start + batch, maxId)
			}/${maxId} - ${repaired} rebuilt`,
		)
	}
	await query('DELETE FROM hafsql.version WHERE name=$1', [
		'repair_recreated_comments',
	])
	print(`[Comments] Repair done - ${repaired} comments rebuilt ✅`)
}
