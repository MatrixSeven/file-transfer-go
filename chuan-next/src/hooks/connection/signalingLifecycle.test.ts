import assert from 'node:assert/strict';
import test from 'node:test';

import {
  initialSignalingLifecycleState,
  transitionSignalingLifecycle,
} from './signalingLifecycle.ts';

test('protocol mismatch message survives later socket error and close events', () => {
  const expectedRefreshMessage = '双方页面协议版本不一致，请刷新双方页面后重试';
  let state = initialSignalingLifecycleState();

  state = transitionSignalingLifecycle(state, {
    type: 'server-error',
    code: 'protocol-version-mismatch',
    message: 'server wording must not replace the client guidance',
  });
  assert.equal(state.error, expectedRefreshMessage);
  assert.equal(state.protocolMismatch, true);

  state = transitionSignalingLifecycle(state, { type: 'socket-error' });
  assert.equal(state.error, expectedRefreshMessage);

  state = transitionSignalingLifecycle(state, {
    type: 'socket-close',
    code: 1006,
    reason: 'connection lost',
  });
  assert.equal(state.error, expectedRefreshMessage);
});

test('ordinary signaling failures still report their own error', () => {
  let state = initialSignalingLifecycleState();
  state = transitionSignalingLifecycle(state, {
    type: 'server-error',
    code: 'role-occupied',
    message: '当前角色已连接',
  });
  assert.equal(state.error, '当前角色已连接');

  state = transitionSignalingLifecycle(initialSignalingLifecycleState(), {
    type: 'socket-error',
  });
  assert.equal(state.error, 'WebSocket连接失败');

  state = transitionSignalingLifecycle(initialSignalingLifecycleState(), {
    type: 'socket-close',
    code: 1006,
    reason: '',
  });
  assert.equal(state.error, 'WebSocket异常关闭 (1006): 连接意外断开');
});
