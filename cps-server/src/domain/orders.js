'use strict';

/**
 * 订单状态机：
 * paid（待收货 / 团购待核销）→ pending_review（待审核，售后期计时）→ credited（已入账）| completed（已完成，无奖励）
 * 异常分支：refunded（入账前退款 / 取消，终态）| reversed（入账后退款已冲正，终态）| suspended（挂起 / 异常待处理）
 */
const STATUS = {
  PAID: 'paid',
  PENDING_REVIEW: 'pending_review',
  CREDITED: 'credited',
  COMPLETED: 'completed',
  REFUNDED: 'refunded',
  REVERSED: 'reversed',
  SUSPENDED: 'suspended'
};

const STATUS_LABEL = {
  paid: '待收货',
  pending_review: '待审核',
  credited: '已入账',
  completed: '已完成',
  refunded: '已退款',
  reversed: '已冲正',
  suspended: '异常待处理'
};

const TRANSITIONS = {
  paid: ['pending_review', 'refunded', 'suspended'],
  pending_review: ['credited', 'completed', 'refunded', 'suspended'],
  credited: ['reversed'],
  completed: ['refunded'],
  suspended: ['pending_review', 'credited', 'refunded', 'completed'],
  refunded: [],
  reversed: []
};

function canTransition(from, to) {
  return !!(TRANSITIONS[from] && TRANSITIONS[from].includes(to));
}

function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    const err = new Error(`订单状态不允许从 ${from} 变更为 ${to}`);
    err.code = 'INVALID_ORDER_TRANSITION';
    err.status = 409;
    throw err;
  }
}

function refundable(status) {
  return ['paid', 'pending_review', 'credited', 'completed', 'suspended'].includes(status);
}

function isFinal(status) {
  return ['refunded', 'reversed'].includes(status);
}

/** 首单/有效下单：已付款且未退款、未冲正、未因异常挂起 */
function isFirstOrderStatus(status) {
  return ['paid', 'pending_review', 'credited', 'completed'].includes(status);
}

module.exports = { STATUS, STATUS_LABEL, TRANSITIONS, canTransition, assertTransition, refundable, isFinal, isFirstOrderStatus };
