import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelayFallbackDecision } from './useRelayFallbackPolicy.ts';

describe('relay fallback policy', () => {
  it('asks for consent before site settings have arrived', () => {
    assert.equal(getRelayFallbackDecision({}, {}), 'confirm');
  });

  it('blocks relay when the feature is disabled', () => {
    assert.equal(getRelayFallbackDecision({ relay_enabled: false }, {}), 'blocked');
  });

  it('asks for consent when automatic fallback is disabled', () => {
    assert.equal(getRelayFallbackDecision(
      { relay_enabled: true },
      { relay_auto_fallback: 'false' },
    ), 'confirm');
  });

  it('allows relay by default when it is enabled', () => {
    assert.equal(getRelayFallbackDecision({ relay_enabled: true }, {}), 'allow');
    assert.equal(getRelayFallbackDecision({}, { relay_enabled: 'true' }), 'allow');
    assert.equal(getRelayFallbackDecision({}, { relay_auto_fallback: 'true' }), 'allow');
  });
});
