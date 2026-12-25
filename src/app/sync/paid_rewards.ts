import { getBlockRange } from '../helpers/utils/get_block_range.ts'
import { print } from '../helpers/utils/print.ts'
import { sleep } from '../helpers/utils/sleep.ts'
import { updateLastBlockNum } from '../helpers/utils/update_last_block_num.ts'
import { transaction } from '../helpers/database.ts'

let started = false
// Run this file in a separate worker thread than the main application
// Start when receiving a command "start"
// @ts-ignore: lack of types in deno
self.onmessage = (e: MessageEvent) => {
	if (e.data === 'start') {
		if (!started) {
			started = true
			print('[Paid Rewards] Syncing alongside with comments 🟢')
			syncRewards()
		}
	}
}

let firstRun = true
export const syncRewards = async () => {
	const intervalTime = 250
	if (firstRun) {
		firstRun = false
	}
	await fillPaidRewards()
	await sleep(intervalTime)
	syncRewards()
}

const fillPaidRewards = async () => {
	let blockRange = await getBlockRange('paid_rewards')
	while (blockRange) {
		await insertPaidRewards(blockRange)
		blockRange = await getBlockRange('paid_rewards')
	}
}

// getBlockRange keeps this behind the comments sync
const insertPaidRewards = async (blockRange: number[]) => {
	try {
		await transaction(async (client) => {
			// SUM - a comment can be paid more than once in a range
			await client.query(
				`UPDATE hafsql.comments_table c SET payout = c.payout + r.payout,
					author_rewards_hive = c.author_rewards_hive + r.author_rewards,
					author_rewards_hbd = c.author_rewards_hbd + r.total_payout_value,
					curation_rewards = c.curation_rewards + r.curator_payout_value,
					beneficiary_rewards = c.beneficiary_rewards + r.beneficiary_payout_value
					FROM (SELECT author, permlink, SUM(payout) AS payout,
						SUM(author_rewards) AS author_rewards,
						SUM(total_payout_value) AS total_payout_value,
						SUM(curator_payout_value) AS curator_payout_value,
						SUM(beneficiary_payout_value) AS beneficiary_payout_value
						FROM hafsql.operation_comment_reward_table
						WHERE id >= hafsql.first_op_id_from_block_num($1)
						AND id <= hafsql.last_op_id_from_block_num($2)
						GROUP BY author, permlink) r
					WHERE c.author = r.author AND c.permlink = r.permlink`,
				[blockRange[0], blockRange[1]],
			)
			await updateLastBlockNum('paid_rewards', blockRange[1], client)
		})
		// deno-lint-ignore no-explicit-any
	} catch (e: any) {
		// Because we are syncing concurrently we need to catch deadlocks and retry
		if (e.message === 'deadlock detected') {
			console.log('deadlock paid')
			await sleep(5000)
			return insertPaidRewards(blockRange)
		} else {
			print(e)
			throw e
		}
	}
}
