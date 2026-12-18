-- 算利聚合 CPS 后端 MySQL 结构（与 PRD 附录 C 对齐）
-- 每个集合表统一为文档结构：id + doc(JSON) + version(乐观锁) + created_at/updated_at
-- 生产执行：node scripts/migrate.js；migrate 会自动追加热点生成列、复合索引与商品 ngram 全文索引。
-- 所有表名均为固定白名单，服务端 SQL 全部参数化 / 白名单拼接。

CREATE TABLE IF NOT EXISTS `schema_migrations` (`id` VARCHAR(64) PRIMARY KEY, `applied_at` BIGINT NOT NULL, `note` VARCHAR(200) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `users` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_users_updated` (`updated_at`),
  KEY `idx_users_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `user_sessions` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_user_sessions_updated` (`updated_at`),
  KEY `idx_user_sessions_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `agreement_records` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_agreement_records_updated` (`updated_at`),
  KEY `idx_agreement_records_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `user_relations` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_user_relations_updated` (`updated_at`),
  KEY `idx_user_relations_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `leader_applies` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_leader_applies_updated` (`updated_at`),
  KEY `idx_leader_applies_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `teams` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_teams_updated` (`updated_at`),
  KEY `idx_teams_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `team_members` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_team_members_updated` (`updated_at`),
  KEY `idx_team_members_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `leader_monthly_reviews` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_leader_monthly_reviews_updated` (`updated_at`),
  KEY `idx_leader_monthly_reviews_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `promoter_level_configs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_promoter_level_configs_updated` (`updated_at`),
  KEY `idx_promoter_level_configs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `configs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_configs_updated` (`updated_at`),
  KEY `idx_configs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `config_versions` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_config_versions_updated` (`updated_at`),
  KEY `idx_config_versions_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `channels` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_channels_updated` (`updated_at`),
  KEY `idx_channels_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `promotion_slots` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_promotion_slots_updated` (`updated_at`),
  KEY `idx_promotion_slots_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `supply_channels` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_supply_channels_updated` (`updated_at`),
  KEY `idx_supply_channels_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `aggregator_configs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_aggregator_configs_updated` (`updated_at`),
  KEY `idx_aggregator_configs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `products` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_products_updated` (`updated_at`),
  KEY `idx_products_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `same_product_maps` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_same_product_maps_updated` (`updated_at`),
  KEY `idx_same_product_maps_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `activities` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_activities_updated` (`updated_at`),
  KEY `idx_activities_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `resource_slots` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_resource_slots_updated` (`updated_at`),
  KEY `idx_resource_slots_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sensitive_words` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_sensitive_words_updated` (`updated_at`),
  KEY `idx_sensitive_words_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `click_logs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_click_logs_updated` (`updated_at`),
  KEY `idx_click_logs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `orders` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_orders_updated` (`updated_at`),
  KEY `idx_orders_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `commission_snapshots` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_commission_snapshots_updated` (`updated_at`),
  KEY `idx_commission_snapshots_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `profit_flows` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_profit_flows_updated` (`updated_at`),
  KEY `idx_profit_flows_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `gold_bean_accounts` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_gold_bean_accounts_updated` (`updated_at`),
  KEY `idx_gold_bean_accounts_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `gold_bean_flows` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_gold_bean_flows_updated` (`updated_at`),
  KEY `idx_gold_bean_flows_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cash_accounts` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_cash_accounts_updated` (`updated_at`),
  KEY `idx_cash_accounts_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `cash_flows` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_cash_flows_updated` (`updated_at`),
  KEY `idx_cash_flows_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `exchange_records` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_exchange_records_updated` (`updated_at`),
  KEY `idx_exchange_records_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `withdraws` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_withdraws_updated` (`updated_at`),
  KEY `idx_withdraws_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `tax_records` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_tax_records_updated` (`updated_at`),
  KEY `idx_tax_records_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `withdraw_batches` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_withdraw_batches_updated` (`updated_at`),
  KEY `idx_withdraw_batches_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `reconciliations` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_reconciliations_updated` (`updated_at`),
  KEY `idx_reconciliations_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `channel_fee_records` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_channel_fee_records_updated` (`updated_at`),
  KEY `idx_channel_fee_records_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `settlement_batches` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_settlement_batches_updated` (`updated_at`),
  KEY `idx_settlement_batches_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `risk_events` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_risk_events_updated` (`updated_at`),
  KEY `idx_risk_events_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `risk_rules` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_risk_rules_updated` (`updated_at`),
  KEY `idx_risk_rules_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `tickets` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_tickets_updated` (`updated_at`),
  KEY `idx_tickets_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `content_inspections` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_content_inspections_updated` (`updated_at`),
  KEY `idx_content_inspections_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dead_letters` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_dead_letters_updated` (`updated_at`),
  KEY `idx_dead_letters_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `audit_logs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_audit_logs_updated` (`updated_at`),
  KEY `idx_audit_logs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `alerts` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_alerts_updated` (`updated_at`),
  KEY `idx_alerts_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `notifications` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_notifications_updated` (`updated_at`),
  KEY `idx_notifications_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `idempotency_keys` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_idempotency_keys_updated` (`updated_at`),
  KEY `idx_idempotency_keys_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `unique_keys` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_unique_keys_updated` (`updated_at`),
  KEY `idx_unique_keys_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `nonces` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_nonces_updated` (`updated_at`),
  KEY `idx_nonces_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `system_params` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_system_params_updated` (`updated_at`),
  KEY `idx_system_params_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `channel_tests` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_channel_tests_updated` (`updated_at`),
  KEY `idx_channel_tests_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `admin_users` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_admin_users_updated` (`updated_at`),
  KEY `idx_admin_users_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `admin_sessions` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_admin_sessions_updated` (`updated_at`),
  KEY `idx_admin_sessions_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `locks` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_locks_updated` (`updated_at`),
  KEY `idx_locks_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `job_runs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_job_runs_updated` (`updated_at`),
  KEY `idx_job_runs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `record_index` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_record_index_updated` (`updated_at`),
  KEY `idx_record_index_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `review_grants` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_review_grants_updated` (`updated_at`),
  KEY `idx_review_grants_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `webhook_events` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_webhook_events_updated` (`updated_at`),
  KEY `idx_webhook_events_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `webhook_pending` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_webhook_pending_updated` (`updated_at`),
  KEY `idx_webhook_pending_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `channel_defs` (
  `id` VARCHAR(128) PRIMARY KEY,
  `doc` JSON NOT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `created_at` BIGINT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  KEY `idx_channel_defs_updated` (`updated_at`),
  KEY `idx_channel_defs_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
