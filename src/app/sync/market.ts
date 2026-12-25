import { customClient, query, transaction } from '../helpers/database.ts'
import { getBlockRange } from '../helpers/utils/get_block_range.ts'
import { print } from '../helpers/utils/print.ts'
import { sleep } from '../helpers/utils/sleep.ts'
import { updateLastBlockNum } from '../helpers/utils/update_last_block_num.ts'
import { createMarketIndexes } from '../indexes/hafsql_indexes.ts'

let started = false
// Run this file in a separate worker thread than the main application
// Start when receiving a command "start"
// @ts-ignore: lack of types in deno
self.onmessage = (e: MessageEvent) => {
	if (e.data === 'start') {
		if (!started) {
			started = true
			print('[Market] Start massive sync... ⏳')
			syncMarket()
		}
	}
}

let firstRun = true
const syncMarket = async () => {
	const intervalTime = 250
	if (firstRun) {
		firstRun = false
		await fillMarket()
		print('[Market] Massive sync done ✅')
		await createMarketIndexes()
		print('[Market] Switched to live sync 🟢')
		await sleep(intervalTime)
	}
	await fillMarket()
	await sleep(intervalTime)
	syncMarket()
}

const fillMarket = async () => {
	let blockRange = await getBlockRange('market')
	while (blockRange) {
		const ordersStart = await getOrdersStart()
		const data = await getData(blockRange, ordersStart)
		await insertData(data, blockRange, ordersStart)
		blockRange = await getBlockRange('market')
	}
}

/**
 * Since HF20 orders expire in 28 days at most (HIVE_MAX_LIMIT_ORDER_EXPIRATION), so the ones
 * created more than 30 days (864000 blocks) ago are already closed.
 * We only keep the newer orders and skip every order change before this block.
 */
const getOrdersStart = async () => {
	const headBlock = (await query<{ block_num: number }>(
		`SELECT block_num FROM hafsql.haf_blocks ORDER BY block_num DESC LIMIT 1`,
	)).rows[0].block_num
	return headBlock - 864000
}

const getData = async (blockRange: number[], ordersStart: number) => {
	const ordersRange = [Math.max(blockRange[0], ordersStart), blockRange[1]]
	const limitCreate = await query(
		`SELECT id, owner, orderid, amount_to_sell, min_to_receive, amount_to_sell_symbol, expiration,
		hafsql.get_timestamp(id) AS timestamp, 'limitCreate' AS type
    FROM hafsql.operation_limit_order_create_table
    WHERE id >= hafsql.first_op_id_from_block_num($1)
    AND id <= hafsql.last_op_id_from_block_num($2)
    ORDER BY id ASC`,
		ordersRange,
	)
	const limitCreate2 = await query(
		`SELECT id, owner, orderid, amount_to_sell, amount_to_sell_symbol, exchange_rate_base, exchange_rate_base_symbol,
		exchange_rate_quote, expiration, hafsql.get_timestamp(id) AS timestamp, 'limitCreate2' AS type
    FROM hafsql.operation_limit_order_create2_table
    WHERE id >= hafsql.first_op_id_from_block_num($1)
    AND id <= hafsql.last_op_id_from_block_num($2)
    ORDER BY id ASC`,
		ordersRange,
	)
	const fillOrder = await query(
		`SELECT id, current_owner, open_owner, current_orderid, open_orderid, current_pays, open_pays,
		open_pays_symbol, hafsql.get_timestamp(id) AS timestamp,
		hafd.operation_id_to_block_num(id) >= $3 AS changes_orders, 'fillOrder' AS type
    FROM hafsql.operation_fill_order_table
    WHERE id >= hafsql.first_op_id_from_block_num($1)
    AND id <= hafsql.last_op_id_from_block_num($2)
    ORDER BY id ASC`,
		[...blockRange, ordersStart],
	)
	const limitCancelled = await query(
		`SELECT id, seller, orderid, 'limitCancelled' AS type
    FROM hafsql.operation_limit_order_cancelled_table
    WHERE id >= hafsql.first_op_id_from_block_num($1)
    AND id <= hafsql.last_op_id_from_block_num($2)
    ORDER BY id ASC`,
		ordersRange,
	)
	// deno-lint-ignore no-explicit-any
	let temp: any[] = []
	temp = temp.concat(
		limitCreate.rows,
		limitCreate2.rows,
		fillOrder.rows,
		limitCancelled.rows,
	)
	temp.sort((a, b) => {
		if (BigInt(a.id) - BigInt(b.id) > 0) {
			return 1
		}
		if (BigInt(a.id) - BigInt(b.id) < 0) {
			return -1
		}
		return 0
	})
	return temp
}

const insertData = async (
	// deno-lint-ignore no-explicit-any
	data: any[],
	blockRange: number[],
	ordersStart: number,
) => {
	await transaction(async (client) => {
		// getData skipped the ops that closed these, e.g. after a long downtime
		await client.query(
			`DELETE FROM hafsql.market_open_orders_table
			WHERE timestamp < hafsql.get_timestamp($1::int4)`,
			[ordersStart],
		)
		const buckets: Buckets = new Map(
			bucketSizes.map((size) => [size, new Map()]),
		)
		for (const item of data) {
			if (item.type === 'limitCreate') {
				const {
					owner,
					orderid,
					amount_to_sell,
					min_to_receive,
					amount_to_sell_symbol,
					expiration,
					timestamp,
				} = item
				// HBD amount / HIVE amount = rate
				const rate = amount_to_sell_symbol === 'HBD'
					? Number(amount_to_sell) / Number(min_to_receive)
					: Number(min_to_receive) / Number(amount_to_sell)
				await client.query(
					`INSERT INTO hafsql.market_open_orders_table (expiration, timestamp, owner, orderid, amount, symbol, rate)
					VALUES ($1, $2, $3, $4, $5, $6, $7)`,
					[
						expiration,
						timestamp,
						owner,
						orderid,
						amount_to_sell,
						amount_to_sell_symbol,
						rate,
					],
				)
			}
			if (item.type === 'limitCreate2') {
				const {
					owner,
					orderid,
					amount_to_sell,
					amount_to_sell_symbol,
					exchange_rate_base,
					exchange_rate_base_symbol,
					exchange_rate_quote,
					expiration,
					timestamp,
				} = item
				// HBD amount / HIVE amount = rate
				const rate = exchange_rate_base_symbol === 'HBD'
					? Number(exchange_rate_base) / Number(exchange_rate_quote)
					: Number(exchange_rate_quote) / Number(exchange_rate_base)
				await client.query(
					`INSERT INTO hafsql.market_open_orders_table (expiration, timestamp, owner, orderid, amount, symbol, rate)
					VALUES ($1, $2, $3, $4, $5, $6, $7)`,
					[
						expiration,
						timestamp,
						owner,
						orderid,
						amount_to_sell,
						amount_to_sell_symbol,
						rate,
					],
				)
			}
			if (item.type === 'fillOrder') {
				const {
					current_owner,
					current_orderid,
					current_pays,
					open_owner,
					open_orderid,
					open_pays,
					open_pays_symbol,
					timestamp,
					changes_orders,
				} = item
				if (changes_orders) {
					await reduceOrder(open_owner, open_orderid, open_pays, client)
					await reduceOrder(
						current_owner,
						current_orderid,
						current_pays,
						client,
					)
				}
				// Skip trades below 1 HIVE as it results in inaccurate price representation
				if (
					(open_pays_symbol === 'HIVE' && open_pays >= 1) ||
					(open_pays_symbol === 'HBD' && current_pays >= 1)
				) {
					// Fill buckets - used to draw charts
					addToBuckets(
						buckets,
						timestamp,
						open_pays,
						current_pays,
						open_pays_symbol,
					)
				}
			}
			if (item.type === 'limitCancelled') {
				const { seller, orderid } = item
				await client.query(
					`DELETE FROM hafsql.market_open_orders_table
					WHERE owner = $1 AND orderid = $2`,
					[seller, orderid],
				)
			}
		}
		await writeBuckets(buckets, client)
		await updateLastBlockNum('market', blockRange[1], client)
	})
}

// Remove the order if it is fully filled, otherwise reduce its amount
// Does nothing when the order was created before ordersStart
const reduceOrder = async (
	owner: string,
	orderid: string,
	pays: string,
	client: customClient,
) => {
	const filled = await client.query(
		`DELETE FROM hafsql.market_open_orders_table
		WHERE owner = $1 AND orderid = $2 AND amount = $3`,
		[owner, orderid, pays],
	)
	if (!filled.rowCount) {
		await client.query(
			`UPDATE hafsql.market_open_orders_table SET amount = amount - $3
			WHERE owner = $1 AND orderid = $2`,
			[owner, orderid, pays],
		)
	}
}

const bucketSizes = ['5m', '30m', '1h', '4h', '1d', '1w', '4w']

type Bucket = {
	open: number
	high: number
	low: number
	close: number
	baseVol: number
	quoteVol: number
}
// bucket size -> bucket start -> bucket
type Buckets = Map<string, Map<string, Bucket>>

// Trades must be added in op order - the first one opens and the last one closes the bucket
const addToBuckets = (
	buckets: Buckets,
	timestamp: string,
	open_pays: string,
	current_pays: string,
	open_pays_symbol: string,
) => {
	// base: hive & quote: hbd
	let baseVol = Number(open_pays)
	let quoteVol = Number(current_pays)
	if (open_pays_symbol === 'HBD') {
		baseVol = Number(current_pays)
		quoteVol = Number(open_pays)
	}
	const rate = quoteVol / baseVol
	for (const [size, sizeBuckets] of buckets) {
		const start = getBucketStart(new Date(timestamp), size)
		const bucket = sizeBuckets.get(start)
		if (bucket) {
			bucket.high = Math.max(bucket.high, rate)
			bucket.low = Math.min(bucket.low, rate)
			bucket.close = rate
			bucket.baseVol += baseVol
			bucket.quoteVol += quoteVol
		} else {
			sizeBuckets.set(start, {
				open: rate,
				high: rate,
				low: rate,
				close: rate,
				baseVol,
				quoteVol,
			})
		}
	}
}

// Written once per batch - updating the same bucket on every trade piles up
// dead rows that can't be cleaned up while there is a long running query
const writeBuckets = async (buckets: Buckets, client: customClient) => {
	for (const [size, sizeBuckets] of buckets) {
		if (sizeBuckets.size === 0) {
			continue
		}
		const rows = [...sizeBuckets.values()]
		await client.query(
			`INSERT INTO hafsql.market_bucket_${size}_table AS b
				(timestamp, open, high, low, close, base_vol, quote_vol)
				SELECT * FROM UNNEST($1::timestamptz[], $2::numeric[], $3::numeric[],
					$4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[])
				ON CONFLICT (timestamp) DO UPDATE
				SET high = GREATEST(b.high, EXCLUDED.high), low = LEAST(b.low, EXCLUDED.low),
				close = EXCLUDED.close, base_vol = b.base_vol + EXCLUDED.base_vol,
				quote_vol = b.quote_vol + EXCLUDED.quote_vol`,
			[
				[...sizeBuckets.keys()],
				rows.map((bucket) => bucket.open),
				rows.map((bucket) => bucket.high),
				rows.map((bucket) => bucket.low),
				rows.map((bucket) => bucket.close),
				rows.map((bucket) => bucket.baseVol),
				rows.map((bucket) => bucket.quoteVol),
			],
		)
	}
}

// Credits to grok ai (2026 oct. update: grok was wrong :) opus 5.5 fixed it)
const getBucketStart = (date: Date, bucketSize: string) => {
	let ms = 1000 * 60 // 1 minute in milliseconds
	switch (bucketSize) {
		case '5m':
			ms *= 5
			break
		case '30m':
			ms *= 30
			break
		case '1h':
			ms *= 60
			break
		case '4h':
			ms *= 60 * 4
			break
		case '1d': // 1 day
			return new Date(date.setUTCHours(0, 0, 0, 0)).toISOString()
		case '1w':
			// Weeks start on Monday (getUTCDay: 0 = Sunday)
			return new Date(
				date.setUTCHours(0, 0, 0, 0) -
					((date.getUTCDay() + 6) % 7) * 24 * 60 * 60 * 1000,
			).toISOString()
		case '4w':
			// First day of the month at midnight UTC
			return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
				.toISOString()
		default:
			throw new Error('Unsupported bucket size')
	}
	return new Date(Math.floor(date.getTime() / ms) * ms).toISOString()
}
