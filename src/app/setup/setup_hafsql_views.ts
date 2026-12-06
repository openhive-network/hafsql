import { query } from '../helpers/database.ts'

export const setupHafsqlViews = async () => {
	// Blocks
	await query(`CREATE OR REPLACE VIEW hafsql.haf_blocks
  AS SELECT b.num AS block_num,
    b.created_at as "timestamp",
    (SELECT a.name FROM hafd.accounts a WHERE a.id = b.producer_account_id) as witness,
    b.extensions as extensions,
    b.signing_key as signing_key,
    encode(b.hash, 'hex'::text) as hash,
    encode(b.prev, 'hex'::text) as prev,
    encode(b.witness_signature, 'hex'::text) as signature,
    encode(b.transaction_merkle_root, 'hex'::text) as transaction_merkle_root
    FROM hafd.blocks b;`)

	// Transactions
	await query(`CREATE OR REPLACE VIEW hafsql.haf_transactions
  AS SELECT x.block_num,
    x.trx_in_block,
    x.trx_hash,
    encode(x.trx_hash, 'hex') AS trx_id,
    x.ref_block_num,
    x.ref_block_prefix,
    x.expiration,
    array_fill(encode(x.signature, 'hex'), array[1]) || array(select encode(tm.signature, 'hex') from hafd.transactions_multisig tm where tm.trx_hash=x.trx_hash) as signatures
    FROM hafd.transactions x;`)

	// DynamicGlobalProperties
	await query(
		`CREATE OR REPLACE VIEW hafsql.dynamic_global_properties
  AS SELECT b.num AS block_num,
    b.created_at as "timestamp",
    b.total_vesting_fund_hive::numeric as total_vesting_fund_hive,
    b.total_vesting_shares::numeric as total_vesting_shares,
    b.total_reward_fund_hive::numeric as total_reward_fund_hive,
    b.virtual_supply::numeric as virtual_supply,
    b.current_supply::numeric as current_supply,
    b.current_hbd_supply::numeric as current_hbd_supply,
    b.hbd_interest_rate::numeric as hbd_interest_rate,
    b.dhf_interval_ledger::numeric as dhf_interval_ledger,
    (b.total_vesting_shares::numeric / b.total_vesting_fund_hive::numeric)/1000 as vests_per_hive
    FROM hafd.blocks b;`,
	)

	// Delegations
	await query(`CREATE OR REPLACE VIEW hafsql.delegations
  AS SELECT a.name as delegator,
    b.name as delegatee,
    (x.balance / 1000000.0)::numeric(27, 6) as vests,
    -- Uncorrelated subquery = InitPlan, runs once per query (vests_to_hive runs a query per row)
    ((x.balance / 1000000.0) / (SELECT vests_per_hive FROM hafsql.dynamic_global_properties ORDER BY block_num DESC LIMIT 1))::numeric(15, 3) AS hp_equivalent,
    hb.created_at AT TIME ZONE 'UTC' as "timestamp"
   FROM hafbe_bal.current_accounts_delegations x
   join hafd.accounts a on x.delegator=a.id
   join hafd.accounts b on x.delegatee=b.id
   left join hafd.blocks hb on hb.num = hafd.operation_id_to_block_num(x.source_op);`)

	// RC Delegations - tracked by balance_tracker
	await query(`CREATE OR REPLACE VIEW hafsql.rc_delegations
  AS SELECT a.name AS delegator,
    b.name AS delegatee,
    x.max_rc AS rc,
    ((x.max_rc / 1000000.0) / (SELECT vests_per_hive FROM hafsql.dynamic_global_properties ORDER BY block_num DESC LIMIT 1))::numeric(15, 3) AS hp_equivalent,
    hb.created_at AT TIME ZONE 'UTC' AS "timestamp"
    FROM hafbe_bal.current_rc_delegations x
    JOIN hafd.accounts a ON a.id = x.delegator
    JOIN hafd.accounts b ON b.id = x.delegatee
    JOIN hafd.blocks hb ON hb.num = hafd.operation_id_to_block_num(x.source_op);`)

	// Comments
	await query(`CREATE OR REPLACE VIEW hafsql.comments
  AS SELECT x.id,
	  x.title,
	  x.body,
    x.author,
    x.permlink,
    x.parent_author,
    x.parent_permlink,
    x.created,
    x.last_edited,
    CASE WHEN (NOW() - x.created) < '7 days' THEN (x.created + INTERVAL '7 days') ELSE '1969-12-31 23:59:59+00' END AS cashout_time,
    CASE WHEN (NOW() - x.created) < '7 days' THEN (x.created + INTERVAL '7 days') - NOW() ELSE '00:00:00.000' END AS remaining_till_cashout,
    CASE WHEN (NOW() - x.created) >= '7 days' THEN (x.created + INTERVAL '7 days') ELSE '1969-12-31 23:59:59+00' END AS last_payout,
    x.tags,
    x.category AS category,
    x.metadata AS json_metadata,
    x.root_author,
    x.root_permlink,
    x.pending_payout_value,
    x.author_rewards_hbd AS author_rewards,
    x.author_rewards_hive AS author_rewards_in_hive,
    x.payout AS total_payout_value,
    x.curation_rewards AS curator_payout_value,
    x.beneficiary_rewards AS beneficiary_payout_value,
    rs.net_rshares AS total_rshares,
    rs.net_rshares,
    rs.abs_rshares,
    COALESCE((SELECT (o.body_value->>'total_vote_weight')::numeric FROM hafd.operations o WHERE o.body_value->>'author'=x.author AND o.body_value->>'permlink'=x.permlink AND o.op_type_id=72 ORDER BY o.id DESC LIMIT 1), 0) AS total_vote_weight,
    COALESCE(co.extensions->0->'value'->>'beneficiaries', '[]') AS beneficiaries,
    COALESCE(co.max_accepted_payout, 1000000.0) AS max_accepted_payout,
    COALESCE(co.percent_hbd, '10000') AS percent_hbd,
    COALESCE(co.allow_votes, 'true') AS allow_votes,
    COALESCE(co.allow_curation_rewards, 'true') AS allow_curation_rewards,
    x.deleted
    FROM hafsql.comments_table x
    -- The planner drops these LEFT JOINs when none of their columns are selected
    -- Only the latest vote of each voter counts (a changed vote replaces the previous one)
    -- effective_comment_vote (op 72) read from hafd.operations directly - the view's blocks join isn't needed here
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(v.rshares), 0) AS net_rshares, COALESCE(SUM(ABS(v.rshares)), 0) AS abs_rshares
      FROM (SELECT DISTINCT ON (o.body_value->>'voter') (o.body_value->>'rshares')::numeric AS rshares
        FROM hafd.operations o
        WHERE o.body_value->>'author'=x.author AND o.body_value->>'permlink'=x.permlink AND o.op_type_id=72
        ORDER BY o.body_value->>'voter', o.id DESC) v
    ) rs ON true
    LEFT JOIN LATERAL (
      SELECT c.extensions, c.max_accepted_payout, c.percent_hbd, c.allow_votes, c.allow_curation_rewards
      FROM hafsql.operation_comment_options_table c
      WHERE c.author=x.author AND c.permlink=x.permlink ORDER BY c.id DESC LIMIT 1
    ) co ON true;`)

	// Community Subs
	await query(`CREATE OR REPLACE VIEW hafsql.community_subs
  AS SELECT a.haf_id AS account_id,
    b.haf_id AS community_id,
    a.name AS account_name,
    b.name AS community_name,
    hs.created_at,
    hs.block_num
    FROM hivemind_app.hive_subscriptions hs
    JOIN hivemind_app.hive_accounts a ON hs.account_id=a.id
    JOIN hivemind_app.hive_accounts b ON hs.community_id=b.id;`)

	// Community Roles
	await query(`CREATE OR REPLACE VIEW hafsql.community_roles
  AS SELECT a.haf_id AS account_id,
    b.haf_id  AS community_id,
    a.name AS account_name,
    b.name AS community_name,
    hr.created_at,
    hr.role_id,
    CASE WHEN hr.role_id=-2 THEN 'muted' WHEN hr.role_id=8 THEN 'owner' WHEN hr.role_id=2 THEN 'member' WHEN hr.role_id=4 THEN 'mod' WHEN hr.role_id=6 THEN 'admin' ELSE 'guest' END AS role,
    hr.title
    FROM hivemind_app.hive_roles hr
    JOIN hivemind_app.hive_accounts a ON hr.account_id=a.id
    JOIN hivemind_app.hive_accounts b ON hr.community_id=b.id;`)

	// Blacklists
	await query(`CREATE OR REPLACE VIEW hafsql.blacklists
  AS SELECT a.haf_id AS blacklister_id,
    b.haf_id AS blacklisted_id,
    x.block_num,
    a.name AS blacklister_name,
    b.name AS blacklisted_name
    FROM hivemind_app.blacklisted x
    JOIN hivemind_app.hive_accounts a ON x.follower=a.id
    JOIN hivemind_app.hive_accounts b ON x.following=b.id;`)

	// Mutes
	await query(`CREATE OR REPLACE VIEW hafsql.mutes
  AS SELECT a.haf_id AS muter_id,
    b.haf_id AS muted_id,
    x.block_num,
    a.name AS muter_name,
    b.name AS muted_name
    FROM hivemind_app.muted x
    JOIN hivemind_app.hive_accounts a ON x.follower=a.id
    JOIN hivemind_app.hive_accounts b ON x.following=b.id;`)

	// Blacklist Follows
	await query(`CREATE OR REPLACE VIEW hafsql.blacklist_follows
  AS SELECT a.haf_id AS account_id,
    b.haf_id AS blacklist_id,
    x.block_num,
    a.name AS account_name,
    b.name AS blacklist_name
    FROM hivemind_app.follow_blacklisted x
    JOIN hivemind_app.hive_accounts a ON x.follower=a.id
    JOIN hivemind_app.hive_accounts b ON x.following=b.id;`)

	// Mute Follows
	await query(`CREATE OR REPLACE VIEW hafsql.mute_follows
  AS SELECT a.haf_id AS account_id,
    b.haf_id AS mute_list_id,
    x.block_num,
    a.name AS account_name,
    b.name AS mute_list_name
    FROM hivemind_app.follow_muted x
    JOIN hivemind_app.hive_accounts a ON x.follower=a.id
    JOIN hivemind_app.hive_accounts b ON x.following=b.id;`)

	// Follows
	await query(`CREATE OR REPLACE VIEW hafsql.follows
  AS SELECT a.haf_id AS follower_id,
    ab.haf_id AS following_id,
    x.block_num,
    a.name as follower_name,
    ab.name AS following_name
  FROM hivemind_app.follows x
  JOIN hivemind_app.hive_accounts a ON x.follower = a.id
  JOIN hivemind_app.hive_accounts ab ON x.following = ab.id`)

	// Reblogs
	await query(`CREATE OR REPLACE VIEW hafsql.reblogs
  AS SELECT
    a.haf_id AS account_id,
    a."name" AS account_name,
    hr.post_id,
    b.name AS author,
    hpd."permlink",
    hr.block_num,
    hr.created_at
    FROM hivemind_app.hive_reblogs hr
    JOIN hivemind_app.hive_posts p ON hr.post_id=p.id
    JOIN hivemind_app.hive_accounts b ON p.author_id=b.id
    JOIN hivemind_app.hive_accounts a ON hr.blogger_id=a.id
    JOIN hivemind_app.hive_permlink_data hpd ON hpd.id=p.permlink_id`)

	// Proposal Approvals - tracked by hafbe
	await query(`CREATE OR REPLACE VIEW hafsql.proposal_approvals
  AS SELECT x.proposal_id,
    a.name AS voter
    FROM hafbe_app.current_proposal_votes x
    JOIN hafd.accounts a ON a.id = x.voter_id;`)

	// Reputations
	await query(`CREATE OR REPLACE VIEW hafsql.reputations
  AS SELECT ar.account_id,
    a.name AS account_name,
    ar.reputation,
    ar.is_implicit,
    hafsql.parse_reputation(ar.reputation) as rep
    FROM reptracker_app.account_reputations ar
    JOIN hivemind_app.hive_accounts a ON ar.account_id=a.haf_id;`)

	// Accounts
	await query(`CREATE OR REPLACE VIEW hafsql.accounts
  AS SELECT x.id,
    x.name,
    x.block_num,
    (SELECT ov.timestamp FROM hafsql.operation_vote_view ov WHERE ov.voter = x.name ORDER BY ov.id DESC LIMIT 1) AS last_vote_time,
    -- By created, not id - ids are not in time order (the 2.7.0 re-post repair gave old comments new ids)
    -- The row comparison keeps the planner on (author, created) - otherwise it may skip-scan (created, author, parent_author) for seconds
    (SELECT ct.created FROM hafsql.comments_table ct WHERE (ct.author, ct.created) <= (x.name, 'infinity'::timestamptz) AND ct.author = x.name AND ct.parent_author = '' ORDER BY ct.author DESC, ct.created DESC LIMIT 1) AS last_root_post,
    (SELECT ct.created FROM hafsql.comments_table ct WHERE (ct.author, ct.created) <= (x.name, 'infinity'::timestamptz) AND ct.author = x.name ORDER BY ct.author DESC, ct.created DESC LIMIT 1) AS last_post,
    (SELECT COUNT(1) FROM hafsql.comments_table ct WHERE ct.author = x.name) AS total_posts,
    -- hivemind keeps follow counts per account (same as counting hivemind_app.follows)
    COALESCE((SELECT hm.followers FROM hivemind_app.hive_accounts hm WHERE hm.name = x.name), 0)::bigint AS followers,
    COALESCE((SELECT hm.following FROM hivemind_app.hive_accounts hm WHERE hm.name = x.name), 0)::bigint AS followings,
    (SELECT r.rep FROM hafsql.reputations r WHERE r.account_name = x.name) AS reputation,
    (COALESCE(ad.received_vests, 0) / 1000000.0)::numeric(27, 6) AS incoming_vests,
    -- vests_per_hive subqueries are uncorrelated = InitPlan, run once per query (vests_to_hive runs a query per row)
    CASE WHEN ad.received_vests > 0 THEN ((ad.received_vests / 1000000.0) / (SELECT vests_per_hive FROM hafsql.dynamic_global_properties ORDER BY block_num DESC LIMIT 1))::numeric(15, 3) ELSE 0 END AS incoming_hp,
    -- Not ad.delegated_vests - it includes delegations still being returned (and is stale for some accounts)
    (SELECT COALESCE(SUM(d.balance), 0) / 1000000.0 FROM hafbe_bal.current_accounts_delegations d WHERE d.delegator = x.id)::numeric(27, 6) AS outgoing_vests,
    (SELECT CASE WHEN SUM(d.balance) > 0 THEN ((SUM(d.balance) / 1000000.0) / (SELECT vests_per_hive FROM hafsql.dynamic_global_properties ORDER BY block_num DESC LIMIT 1))::numeric(15, 3) ELSE 0 END FROM hafbe_bal.current_accounts_delegations d WHERE d.delegator = x.id) AS outgoing_hp,
    creatort."name" AS creator,
    ha.created_at,
    ha."owner",
    ha.active,
    ha.posting,
    ha.memo_key,
    ha.json_metadata,
    ha.posting_metadata,
    ha.last_update,
    ha.last_owner_update,
    recoveryt."name" AS "recovery",
    rw.reward_hive_balance,
    rw.reward_hbd_balance,
    rw.reward_vests_balance,
    (rw.reward_vests_balance / (SELECT vests_per_hive FROM hafsql.dynamic_global_properties ORDER BY block_num DESC LIMIT 1))::numeric(15, 3) AS reward_vests_balance_hp,
    CASE WHEN w.to_withdraw > w.withdrawn THEN ha.next_vesting_withdrawal END AS next_vesting_withdrawal,
    (COALESCE(w.to_withdraw, 0) / 1000000.0)::numeric(27, 6) AS to_withdraw,
    -- hived rounds the rate up since HF21 (btracker's vesting_withdraw_rate rounds down)
    (CEIL(COALESCE(w.to_withdraw, 0) / 13.0) / 1000000.0)::numeric(27, 6) AS vesting_withdraw_rate,
    (COALESCE(w.withdrawn, 0) / 1000000.0)::numeric(27, 6) AS withdrawn,
    ha.withdraw_routes,
    (SELECT "name" FROM hafd.accounts WHERE id = (SELECT p.proxy_id FROM hafbe_app.current_account_proxies p WHERE p.account_id = x.id)) AS proxy,
    (SELECT ABS(SUM(balance)/1000.0) FROM hafbe_bal.transfer_saving_id tsi WHERE tsi.account=x.id AND tsi.nai=21) AS pending_hive_savings_withdrawal,
    (SELECT ABS(SUM(balance)/1000.0) FROM hafbe_bal.transfer_saving_id tsi WHERE tsi.account=x.id AND tsi.nai=13) AS pending_hbd_savings_withdrawal
    FROM hafd.accounts x
    JOIN hafsql.accounts_table ha ON ha.account = x.id
    JOIN hafd.accounts creatort ON creatort.id = ha.creator
    JOIN hafd.accounts recoveryt ON recoveryt.id = ha."recovery"
    -- Reward balances, power down and proxy are tracked by balance_tracker / hafbe
    LEFT JOIN hafbe_bal.account_withdraws w ON w.account = x.id
    LEFT JOIN hafbe_bal.account_delegations ad ON ad.account = x.id
    LEFT JOIN LATERAL (
      SELECT
        (COALESCE(SUM(r.balance) FILTER (WHERE r.nai = 21), 0) / 1000.0)::numeric(21, 3) AS reward_hive_balance,
        (COALESCE(SUM(r.balance) FILTER (WHERE r.nai = 13), 0) / 1000.0)::numeric(21, 3) AS reward_hbd_balance,
        (COALESCE(SUM(r.balance) FILTER (WHERE r.nai = 37), 0) / 1000000.0)::numeric(27, 6) AS reward_vests_balance
      FROM hafbe_bal.account_rewards r WHERE r.account = x.id
    ) rw ON true;`)

	// Operations
	await query(`CREATE OR REPLACE VIEW hafsql.haf_operations
  AS SELECT x.id,
    hafd.operation_id_to_block_num(x.id) AS block_num,
    x.trx_in_block,
    x.op_pos,
    x.op_type_id,
    hb.created_at AS "timestamp",
    jsonb_build_object('type', replace(ot.name, 'hive::protocol::', ''), 'value', x.body_value) as body,
    hafsql.get_trx_id(x.id) as included_trx_id
    FROM hafd.operations x
    JOIN hafd.blocks hb ON hb.num = hafd.operation_id_to_block_num(x.id)
    JOIN hafd.operation_types ot ON ot.id = x.op_type_id;`)

	// Operation Types
	await query(`CREATE OR REPLACE VIEW hafsql.haf_operation_types
  AS SELECT x.id,
    x.name,
    x.is_virtual 
    FROM hafd.operation_types x;`)

	// Applied Hardforks
	await query(`CREATE OR REPLACE VIEW hafsql.haf_applied_hardforks
  AS SELECT x.hardfork_num,
    x.block_num,
    x.hardfork_vop_id
    FROM hafd.applied_hardforks x;`)

	// Balances
	// One pk lookup per column (no GROUP BY / ORDER BY) so joins and filters on
	// account_id/account_name stay index lookups instead of aggregating every account
	await query(`CREATE OR REPLACE VIEW hafsql.balances
  AS SELECT
      a.id AS account_id,
      a.name AS account_name,
      COALESCE((SELECT cab.balance FROM hafbe_bal.current_account_balances cab WHERE cab.account = a.id AND cab.nai = 21), 0.0)/1000 AS hive,
      COALESCE((SELECT cab.balance FROM hafbe_bal.current_account_balances cab WHERE cab.account = a.id AND cab.nai = 13), 0.0)/1000 AS hbd,
      COALESCE((SELECT cab.balance FROM hafbe_bal.current_account_balances cab WHERE cab.account = a.id AND cab.nai = 37), 0.0)/1000000 AS vests,
      -- vests_per_hive subquery is uncorrelated = InitPlan, runs once per query (vests_to_hive runs a query per row)
      (COALESCE((SELECT cab.balance FROM hafbe_bal.current_account_balances cab WHERE cab.account = a.id AND cab.nai = 37), 0)/1000000.0
        / (SELECT vests_per_hive FROM hafsql.dynamic_global_properties ORDER BY block_num DESC LIMIT 1))::numeric(15, 3) AS hp_equivalent,
      COALESCE((SELECT ss.balance FROM hafbe_bal.account_savings ss WHERE ss.account = a.id AND ss.nai = 21), 0.0)/1000 AS hive_savings,
      COALESCE((SELECT ss.balance FROM hafbe_bal.account_savings ss WHERE ss.account = a.id AND ss.nai = 13), 0.0)/1000 AS hbd_savings
    FROM hafd.accounts a;`)

	// Balances history
	await query(`CREATE OR REPLACE VIEW hafsql.balances_history
  AS WITH base AS (
    SELECT
      e.*,
      hafd.operation_id_to_block_num(e.source_op) AS block_num
    FROM hafbe_bal.account_balance_history e
  )
  SELECT
    a.id AS account_id,
    a.name AS account_name,
    base.block_num,
    (hbd.balance/1000.0)::numeric AS hbd,
    (hive.balance/1000.0)::numeric AS hive,
    (vests.balance/1000000.0)::numeric AS vests,
    (hive_savings.balance/1000.0)::numeric AS hive_savings,
    (hbd_savings.balance/1000.0)::numeric AS hbd_savings,
    base.hive_rowid
  FROM base
  JOIN hafd.accounts a ON a.id = base.account
  LEFT JOIN LATERAL (
    SELECT abh.balance
    FROM hafbe_bal.account_balance_history abh
    WHERE abh.account = base.account
      AND abh.nai = 13
      AND hafd.operation_id_to_block_num(abh.source_op) <= base.block_num
    ORDER BY hafd.operation_id_to_block_num(abh.source_op) DESC, abh.source_op DESC
    LIMIT 1
  ) hbd ON true
  LEFT JOIN LATERAL (
    SELECT abh.balance
    FROM hafbe_bal.account_balance_history abh
    WHERE abh.account = base.account
      AND abh.nai = 21
      AND hafd.operation_id_to_block_num(abh.source_op) <= base.block_num
    ORDER BY hafd.operation_id_to_block_num(abh.source_op) DESC, abh.source_op DESC
    LIMIT 1
  ) hive ON true
  LEFT JOIN LATERAL (
    SELECT abh.balance
    FROM hafbe_bal.account_balance_history abh
    WHERE abh.account = base.account
      AND abh.nai = 37
      AND hafd.operation_id_to_block_num(abh.source_op) <= base.block_num
    ORDER BY hafd.operation_id_to_block_num(abh.source_op) DESC, abh.source_op DESC
    LIMIT 1
  ) vests ON true
  LEFT JOIN LATERAL (
    SELECT ash.balance
    FROM hafbe_bal.account_savings_history ash
    WHERE ash.account = base.account
      AND ash.nai = 21
      AND hafd.operation_id_to_block_num(ash.source_op) <= base.block_num
    ORDER BY hafd.operation_id_to_block_num(ash.source_op) DESC, ash.source_op DESC
    LIMIT 1
  ) hive_savings ON true
  LEFT JOIN LATERAL (
    SELECT ash.balance
    FROM hafbe_bal.account_savings_history ash
    WHERE ash.account = base.account
      AND ash.nai = 13
      AND hafd.operation_id_to_block_num(ash.source_op) <= base.block_num
    ORDER BY hafd.operation_id_to_block_num(ash.source_op) DESC, ash.source_op DESC
    LIMIT 1
  ) hbd_savings ON true;`)

	// Total balances
	await query(`CREATE OR REPLACE VIEW hafsql.total_balances
  AS SELECT *, hafsql.vests_to_hive(vests_balance) AS hp_equivalent FROM
  (SELECT
  SUM(CASE WHEN nai=13 THEN balance ELSE 0 END)/1000.0 AS hbd_balance,
  SUM(CASE WHEN nai=21 THEN balance ELSE 0 END)/1000.0 AS hive_balance,
  SUM(CASE WHEN nai=37 THEN balance ELSE 0 END)/1000000.0 AS vests_balance
  FROM hafbe_bal.current_account_balances cab),
  (SELECT
  SUM(CASE WHEN nai=13 THEN balance ELSE 0 END)/1000.0 AS hbd_savings,
  SUM(CASE WHEN nai=21 THEN balance ELSE 0 END)/1000.0 AS hive_savings
  FROM hafbe_bal.account_savings t);`)

	// haf_account_operations
	await query(`CREATE OR REPLACE VIEW hafsql.haf_account_operations
  AS SELECT
    account_id,
    a."name" AS account_name,
    account_op_seq_no,
    operation_id
    FROM hafd.account_operations
    join hafd.accounts a ON account_id = a.id;`)

	// producer_rewards
	await query(`CREATE MATERIALIZED VIEW IF NOT EXISTS hafsql.producer_rewards
  AS SELECT
    producer,
    hafsql.vests_to_hive(SUM(CASE WHEN vesting_shares_symbol = 'VESTS' THEN vesting_shares ELSE 0 END))
    + SUM(CASE WHEN vesting_shares_symbol = 'HIVE' THEN vesting_shares ELSE 0 END) as producer_rewards_hp
  FROM hafsql.operation_producer_reward_table
  GROUP BY producer`)
	await query(
		'CREATE UNIQUE INDEX IF NOT EXISTS producer_rewards_producer_idx ON hafsql.producer_rewards (producer);',
	)

	// Daily usage of the public SQL user and the API from hourly cumulative snapshots.
	// First snapshot has no baseline (0); a stats reset restarts the counters.
	await query(`CREATE OR REPLACE VIEW hafsql.usage_daily
  AS SELECT (snapshot_at AT TIME ZONE 'UTC')::date AS day,
    source,
    SUM(calls)::int8 AS queries,
    round(SUM(exec_ms)::numeric / 3600000, 2) AS db_hours,
    SUM(rows)::int8 AS rows
  FROM (
    SELECT snapshot_at, source,
      CASE WHEN prev_calls IS NULL THEN 0 WHEN prev_reset IS DISTINCT FROM stats_reset THEN calls
        ELSE GREATEST(calls - prev_calls, 0) END AS calls,
      CASE WHEN prev_calls IS NULL THEN 0 WHEN prev_reset IS DISTINCT FROM stats_reset THEN exec_ms
        ELSE GREATEST(exec_ms - prev_exec_ms, 0) END AS exec_ms,
      CASE WHEN prev_calls IS NULL THEN 0 WHEN prev_reset IS DISTINCT FROM stats_reset THEN rows
        ELSE GREATEST(rows - prev_rows, 0) END AS rows
    FROM (
      SELECT u.*,
        lag(calls) OVER w AS prev_calls,
        lag(exec_ms) OVER w AS prev_exec_ms,
        lag(rows) OVER w AS prev_rows,
        lag(stats_reset) OVER w AS prev_reset
      FROM hafsql.usage_stats_table u
      WINDOW w AS (PARTITION BY source ORDER BY snapshot_at)
    ) s
  ) d
  GROUP BY 1, 2;`)
}

export const removeExtraViews = async () => {
	await query(`DROP VIEW IF EXISTS
    hafsql.haf_blocks,
    hafsql.haf_transactions,
    hafsql.dynamic_global_properties,
    hafsql.delegations,
    hafsql.rc_delegations,
    hafsql.comments,
    hafsql.blacklists,
    hafsql.mutes,
    hafsql.blacklist_follows,
    hafsql.mute_follows,
    hafsql.follows,
    hafsql.reblogs,
    hafsql.proposal_approvals,
    hafsql.accounts,
    hafsql.haf_operations,
    hafsql.haf_operation_types,
    hafsql.haf_applied_hardforks,
    hafsql.community_subs,
    hafsql.community_roles,
    hafsql.reputations,
    hafsql.balances,
    hafsql.balances_history,
    hafsql.total_balances,
    hafsql.haf_account_operations,
    hafsql.usage_daily;`)
	await query('DROP MATERIALIZED VIEW IF EXISTS hafsql.producer_rewards;')
}
