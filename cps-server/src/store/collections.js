'use strict';

/**
 * 数据集合（与 PRD 附录 C 对齐）：MySQL 下每个集合对应一张文档表：
 *   id VARCHAR(128) PK, doc JSON, version INT, created_at BIGINT, updated_at BIGINT
 * 表名白名单在此固定，SQL 表名不可由外部输入拼接。
 */
const COLLECTIONS = [
  'users', 'user_sessions', 'agreement_records', 'user_relations', 'leader_applies',
  'teams', 'team_members', 'leader_monthly_reviews', 'promoter_level_configs', 'configs',
  'config_versions', 'channels', 'promotion_slots', 'supply_channels', 'aggregator_configs',
  'products', 'same_product_maps', 'activities', 'resource_slots', 'sensitive_words',
  'click_logs', 'orders', 'commission_snapshots', 'profit_flows', 'gold_bean_accounts',
  'gold_bean_flows', 'cash_accounts', 'cash_flows', 'exchange_records', 'withdraws',
  'tax_records', 'withdraw_batches', 'reconciliations', 'channel_fee_records',
  'settlement_batches', 'risk_events', 'risk_rules', 'tickets', 'content_inspections',
  'dead_letters', 'audit_logs', 'alerts', 'notifications', 'idempotency_keys',
  'unique_keys', 'nonces', 'system_params', 'channel_tests', 'admin_users',
  'admin_sessions', 'locks', 'job_runs', 'record_index', 'review_grants', 'webhook_events', 'webhook_pending', 'channel_defs',
  'channel_campaigns', 'channel_changes', 'channel_watch_states', 'claims', 'city_catalogs', 'nearby_catalogs',
  'tier_plans', 'tier_plan_versions', 'tier_payment_info', 'tier_applications', 'region_agents',
  'employees', 'employee_reports', 'employee_change_requests', 'uploads',
  'role_fee_orders', 'user_role_history', 'region_agent_events', 'employee_change_logs',
  'profit_sharing_receivers', 'location_places', 'stores'
];

/**
 * 二级索引定义：用于高并发点查（避免全表扫描）。
 *  - unique: 同一非空值只允许一个文档（空值不建索引，如未绑定手机号）
 *  - fields: 支持单字段或复合字段（按顺序拼接作为索引键）
 * 由 IndexedStore 自动维护，业务层通过 store.findBy(col, indexName, value) 使用。
 */
const INDEX_DEFS = {
  users: {
    openid: { fields: ['openid'], unique: true },
    phoneHash: { fields: ['phoneHash'], unique: true },
    inviteCode: { fields: ['inviteCode'], unique: true },
    idNumberHash: { fields: ['idNumberHash'], unique: true },
    leaderStatus: { fields: ['leaderStatus'] }
  },
  admin_users: { username: { fields: ['username'], unique: true }, userId: { fields: ['userId'] } },
  user_sessions: { tokenHash: { fields: ['tokenHash'], unique: true } },
  admin_sessions: { tokenHash: { fields: ['tokenHash'], unique: true }, adminId: { fields: ['adminId'] } },
  teams: { inviteCode: { fields: ['inviteCode'], unique: true }, memberInviteCode: { fields: ['memberInviteCode'], unique: true }, leaderId: { fields: ['leaderId'] } },
  orders: {
    buyerId: { fields: ['buyerId'] },
    sharerId: { fields: ['sharerId'] },
    teamId: { fields: ['teamId'] },
    channelOrder: { fields: ['channelKey', 'upstreamOrderId'], unique: true }
  },
  profit_flows: { orderId: { fields: ['orderId'] }, userId: { fields: ['userId'] } },
  gold_bean_flows: { userId: { fields: ['userId'] } },
  cash_flows: { userId: { fields: ['userId'] } },
  withdraws: { userId: { fields: ['userId'] }, outBillNo: { fields: ['outBillNo'] } },
  notifications: { userId: { fields: ['userId'] } },
  user_relations: { inviterId: { fields: ['inviterId'] }, inviteeId: { fields: ['inviteeId'] } },
  webhook_pending: { orderEvents: { fields: ['channelKey', 'upstreamOrderId'] } },
  team_members: { teamId: { fields: ['teamId'] }, userId: { fields: ['userId'] } },
  tickets: { userId: { fields: ['userId'] } },
  exchange_records: { userId: { fields: ['userId'] } },
  leader_monthly_reviews: { leaderId: { fields: ['leaderId'] } },
  leader_applies: { userId: { fields: ['userId'] } },
  agreement_records: { userId: { fields: ['userId'] } },
  claims: {
    userId: { fields: ['userId'] },
    clickToken: { fields: ['clickToken'] }
  },
  products: {
    spuKey: { fields: ['spuKey'] },
    storeId: { fields: ['storeId'] },
    roomId: { fields: ['roomId'] }
  },
  tier_plan_versions: { planId: { fields: ['planId'] } },
  tier_applications: { userId: { fields: ['userId'] }, cityName: { fields: ['cityName'] } },
  region_agents: { userId: { fields: ['userId'] }, cityCode: { fields: ['cityCode'] } },
  employees: { phoneHash: { fields: ['phoneHash'] }, ownerId: { fields: ['ownerId'] }, employeeUserId: { fields: ['employeeUserId'] } },
  employee_reports: { phoneHash: { fields: ['phoneHash'] }, ownerId: { fields: ['ownerId'] }, partnerAccountId: { fields: ['partnerAccountId'] } },
  employee_change_requests: { employeeId: { fields: ['employeeId'] }, partnerAccountId: { fields: ['partnerAccountId'] } },
  location_places: { city: { fields: ['city'] } }
};

const SET = new Set(COLLECTIONS);

class StoreError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
class ConflictError extends StoreError {
  constructor(message = '记录已存在或并发冲突') { super(409, 'CONFLICT', message); }
}
class VersionConflictError extends StoreError {
  constructor(message = '版本冲突，请重试') { super(409, 'VERSION_CONFLICT', message); }
}

function assertCollection(col) {
  if (!SET.has(col) || !/^[a-z_]+$/.test(col)) throw new Error(`非法集合: ${col}`);
  return col;
}

module.exports = { COLLECTIONS, SET, INDEX_DEFS, StoreError, ConflictError, VersionConflictError, assertCollection };
