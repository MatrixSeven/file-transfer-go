import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateScreenShareSupport } from './useScreenShareSupport.ts';

describe('screen share support evaluation', () => {
  it('accepts a browser that exposes getDisplayMedia', () => {
    assert.deepEqual(evaluateScreenShareSupport({
      hasDisplayMedia: true,
      isMobile: false,
      isSecureContext: true,
      isLocalhost: false,
    }), { isSupported: true, reason: '' });
  });

  it('does not report support when the API is missing in a secure context', () => {
    assert.deepEqual(evaluateScreenShareSupport({
      hasDisplayMedia: false,
      isMobile: false,
      isSecureContext: true,
      isLocalhost: false,
    }), { isSupported: false, reason: 'api-not-supported' });
  });

  it('explains mobile and insecure-context failures', () => {
    assert.equal(evaluateScreenShareSupport({
      hasDisplayMedia: false,
      isMobile: true,
      isSecureContext: false,
      isLocalhost: false,
    }).reason, 'mobile');
    assert.equal(evaluateScreenShareSupport({
      hasDisplayMedia: false,
      isMobile: false,
      isSecureContext: false,
      isLocalhost: false,
    }).reason, 'insecure-context');
  });
});
