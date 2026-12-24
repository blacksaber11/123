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
  'config:read': true, 'config:write': true,
  // 四级角色与代理商体系
  'roles:read': true, 'roles:write': true,
  'applications:read': true, 'applications:write': true,
  'regions:read': true, 'regions:write': true,
  'employees:read': true, 'employees:write': true,
  'partners:read': true, 'partners:write': true,
  'accounts:read': true, 'accounts:write': true,
  'audit:read': true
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
    'config:read': true, 'config:write': true,
    'roles:read': true, 'roles:write': true,
    'applications:read': true, 'applications:write': true,
    'regions:read': true, 'regions:write': true,
    'employees:read': true, 'employees:write': true,
    'partners:read': true, 'partners:write': true,
    'accounts:read': true, 'accounts:write': true,
    'audit:read': true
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
    'config:read': true, 'config:write': true,
    'roles:read': true,
    'applications:read': true,
    'regions:read': true,
    'employees:read': true,
    'partners:read': true,
    'audit:read': true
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
    'config:read': true,
    'applications:read': true,
    'employees:read': true,
    'partners:read': true, 'partners:write': true,
    'accounts:read': true,
    'audit:read': true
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
    'config:read': true,
    'roles:read': true,
    'applications:read': true,
    'regions:read': true,
    'employees:read': true, 'employees:write': true,
    'partners:read': true,
    'audit:read': true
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
