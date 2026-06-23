export function isCurrentSocketEvent<TSocket>(
  currentSocket: TSocket | null,
  eventSocket: TSocket,
): boolean {
  return currentSocket === eventSocket;
}
