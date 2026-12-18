'use strict';

const ALL = {
  'dashboard:read': true,
  'channels:read': true, 'channels:write': true,
  'catalog:read': true, 'catalog:write': true,
  'users:read': true, 'users:write': true,
  'promoters:read': true, 'promoters:write': true,
  'leaders:read': true, 'leaders:write': true,
  'orders:read': true, 'orders:write': true,
  'dlq:read': true, 'dlq:write': true,
  'recon:read': true, 'recon:write': true,
  'finance:read': true, 'finance:write': true,
  'withdraw:read': true, 'withdraw:write': true,
  'tax:read': true,
  'risk:read': true, 'risk:write': true,
  'tickets:read': true, 'tickets:write': true,
  'reports:read': true, 'reports:export': true,
  'system:read': true, 'system:write': true,
  'admins:write': true,
  'config:read': true, 'config:write': true
};

const READ_ONLY = Object.fromEntries(Object.keys(ALL).filter(k => k.endsWith(':read') || k === 'reports:export').map(k => [k, true]));

const ROLE_PERMS = {
  super_admin: ALL,
  ops: {
    'dashboard:read': true,
    'channels:read': true, 'channels:write': true,
    'catalog:read': true, 'catalog:write': true,
    'users:read': true, 'users:write': true,
    'promoters:read': true, 'promoters:write': true,
    'leaders:read': true, 'leaders:write': true,
    'orders:read': true, 'orders:write': true,
    'dlq:read': true, 'dlq:write': true,
    'recon:read': true,
    'finance:read': true,
    'withdraw:read': true,
    'risk:read': true, 'risk:write': true,
    'tickets:read': true, 'tickets:write': true,
    'reports:read': true, 'reports:export': true,
    'system:read': true,
    'config:read': true, 'config:write': true
  },
  finance: {
    'dashboard:read': true,
    'channels:read': true,
    'catalog:read': true,
    'users:read': true,
    'promoters:read': true,
    'leaders:read': true,
    'orders:read': true,
    'dlq:read': true, 'dlq:write': true,
    'recon:read': true, 'recon:write': true,
    'finance:read': true, 'finance:write': true,
    'withdraw:read': true, 'withdraw:write': true,
    'tax:read': true,
    'risk:read': true,
    'tickets:read': true,
    'reports:read': true, 'reports:export': true,
    'system:read': true,
    'config:read': true, 'config:write': true
  },
  service: {
    'dashboard:read': true,
    'users:read': true,
    'promoters:read': true,
    'leaders:read': true,
    'orders:read': true,
    'tickets:read': true, 'tickets:write': true,
    'reports:read': true,
    'withdraw:read': true,
    'risk:read': true,
    'config:read': true
  },
  risk: {
    'dashboard:read': true,
    'users:read': true, 'users:write': true,
    'promoters:read': true,
    'leaders:read': true,
    'orders:read': true, 'orders:write': true,
    'dlq:read': true, 'dlq:write': true,
    'withdraw:read': true,
    'risk:read': true, 'risk:write': true,
    'tickets:read': true,
    'reports:read': true,
    'catalog:read': true,
    'config:read': true
  },
  auditor: READ_ONLY
};

function hasPerm(role, perm) {
  if (!perm) return true;
  const perms = ROLE_PERMS[role] || {};
  return perms['*'] === true || perms[perm] === true;
}

const ROLE_LABELS = {
  super_admin: '超级管理员',
  ops: '运营',
  finance: '财务',
  service: '客服',
  risk: '风控',
  auditor: '只读审计'
};

function listRoles() {
  return Object.entries(ROLE_LABELS).map(([role, name]) => ({
    role, name, permissions: Object.keys(ROLE_PERMS[role] || {})
  }));
}

module.exports = { ROLE_PERMS, ROLE_LABELS, listRoles, hasPerm, ALL };
