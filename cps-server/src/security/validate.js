'use strict';

const { badRequest } = require('../util');

const ID_CARD_RE = /^[1-9]\d{14}(\d{2}[\dXx])?$/;
const PHONE_RE = /^1[3-9]\d{9}$/;
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const REQ_ID_RE = /^[a-zA-Z0-9_.:-]{6,80}$/;

function str(v, opts = {}) {
  const { name = '字段', min = 1, max = 200, required = true, pattern } = opts;
  if (v === undefined || v === null || v === '') {
    if (!required) return '';
    throw badRequest(`${name}不能为空`);
  }
  if (typeof v !== 'string') throw badRequest(`${name}必须为字符串`);
  const s = v.trim();
  if (s.length < min) throw badRequest(`${name}长度不能少于 ${min}`);
  if (s.length > max) throw badRequest(`${name}长度不能超过 ${max}`);
  if (pattern && !pattern.test(s)) throw badRequest(`${name}格式不正确`);
  return s;
}
function num(v, opts = {}) {
  const { name = '数值', min = -Infinity, max = Infinity, required = true, integer = false } = opts;
  if (v === undefined || v === null || v === '') {
    if (!required) return undefined;
    throw badRequest(`${name}不能为空`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw badRequest(`${name}必须为数字`);
  if (integer && !Number.isInteger(n)) throw badRequest(`${name}必须为整数`);
  if (n < min) throw badRequest(`${name}不能小于 ${min}`);
  if (n > max) throw badRequest(`${name}不能大于 ${max}`);
  return n;
}
function enumVal(v, list, opts = {}) {
  const { name = '字段', required = true } = opts;
  if ((v === undefined || v === null || v === '') && !required) return undefined;
  if (!list.includes(v)) throw badRequest(`${name}取值不合法`);
  return v;
}
function boolVal(v, opts = {}) {
  const { name = '字段', required = false } = opts;
  if (v === undefined || v === null || v === '') {
    if (required) throw badRequest(`${name}不能为空`);
    return false;
  }
  if (typeof v !== 'boolean') throw badRequest(`${name}必须为布尔值`);
  return v;
}
function phone(v, name = '手机号') {
  const s = str(v, { name, min: 11, max: 11 });
  if (!PHONE_RE.test(s)) throw badRequest(`${name}格式不正确`);
  return s;
}
function requestId(v, name = '请求号') {
  return str(v, { name, min: 6, max: 80, pattern: REQ_ID_RE });
}
function idNumber(v) {
  const s = str(v, { name: '身份证号', min: 15, max: 18 });
  if (!ID_CARD_RE.test(s)) throw badRequest('身份证号格式不正确');
  return s;
}
function realName(v) {
  const s = str(v, { name: '姓名', min: 2, max: 20 });
  if (!/^[\u4e00-\u9fa5·A-Za-z\s]+$/.test(s)) throw badRequest('姓名格式不正确');
  return s;
}
function username(v) {
  return str(v, { name: '账号', min: 3, max: 32, pattern: USERNAME_RE });
}
function password(v) {
  const s = str(v, { name: '密码', min: 6, max: 64 });
  if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) {
    // 演示账号 123456 仅开发环境，生产强校验在种子/改密时执行
    if (process.env.NODE_ENV === 'production') throw badRequest('密码需包含字母与数字');
  }
  return s;
}
function obj(v, name = '请求体') {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw badRequest(`${name}格式不正确`);
  return v;
}
function array(v, opts = {}) {
  const { name = '列表', max = 200, required = true } = opts;
  if (v === undefined || v === null) {
    if (!required) return [];
    throw badRequest(`${name}不能为空`);
  }
  if (!Array.isArray(v)) throw badRequest(`${name}必须为数组`);
  if (v.length > max) throw badRequest(`${name}数量不能超过 ${max}`);
  return v;
}
function moneyCents(v, opts = {}) {
  const { name = '金额', min = 1, max = 100000000 } = opts;
  const n = num(v, { name, min, max, integer: true });
  return n;
}
function paging(query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
  return { page, pageSize };
}

module.exports = {
  str, num, enumVal, boolVal, phone, requestId, idNumber, realName, username,
  password, obj, array, moneyCents, paging, ID_CARD_RE, PHONE_RE
};
