export const SERVER_CONTROL_ORIGIN = 'chuan-server-control-v1' as const;

export type ServerControlTransport = 'signaling' | 'relay';

const SIGNALING_SERVER_CONTROL_TYPES = new Set([
  'session-ready',
  'network-hint',
  'peer-joined',
  'disconnection',
  'error',
  'protocol-version-mismatch',
]);

const RELAY_SERVER_CONTROL_TYPES = new Set([
  'relay-ready',
  'relay-peer-joined',
  'relay-peer-left',
  'error',
]);

export function isReservedServerControlType(
  messageType: unknown,
  transport: ServerControlTransport,
): messageType is string {
  if (typeof messageType !== 'string') return false;
  return (transport === 'signaling'
    ? SIGNALING_SERVER_CONTROL_TYPES
    : RELAY_SERVER_CONTROL_TYPES
  ).has(messageType);
}

export function isTrustedServerControlMessage(
  value: unknown,
  transport: ServerControlTransport,
): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  return isReservedServerControlType(message.type, transport)
    && message.origin === SERVER_CONTROL_ORIGIN;
}
