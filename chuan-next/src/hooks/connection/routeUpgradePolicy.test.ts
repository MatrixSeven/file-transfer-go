import assert from 'node:assert/strict';
import test from 'node:test';
import { decideLanRelayUpgrade } from './routeUpgradePolicy.ts';

const confirmedLan = {
  sameEgress: true,
  relayScope: 'lan' as const,
  confidence: 'confirmed' as const,
};

test('upgrades public direct and TURN P2P through a confirmed LAN relay', () => {
  for (const activeRoute of ['p2p-direct', 'p2p-turn'] as const) {
    assert.equal(decideLanRelayUpgrade({
      transportMode: 'p2p',
      isPeerConnected: true,
      transferActive: false,
      activeRoute,
      networkHint: confirmedLan,
    }), 'connect');
  }
});

test('keeps LAN P2P and cancels an obsolete relay candidate', () => {
  assert.equal(decideLanRelayUpgrade({
    transportMode: 'p2p',
    isPeerConnected: true,
    transferActive: false,
    activeRoute: 'p2p-lan',
    networkHint: confirmedLan,
  }), 'cancel');
});

test('waits for a safe transfer boundary before changing transport', () => {
  assert.equal(decideLanRelayUpgrade({
    transportMode: 'p2p',
    isPeerConnected: true,
    transferActive: true,
    activeRoute: 'p2p-turn',
    networkHint: confirmedLan,
  }), 'none');
});

test('does not route on likely or unknown LAN evidence', () => {
  assert.equal(decideLanRelayUpgrade({
    transportMode: 'p2p',
    isPeerConnected: true,
    transferActive: false,
    activeRoute: 'p2p-direct',
    networkHint: { ...confirmedLan, confidence: 'likely' },
  }), 'cancel');
});
