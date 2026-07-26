export interface TransactionEventTarget {
  oncomplete: ((event: Event) => unknown) | null;
  onerror: ((event: Event) => unknown) | null;
  onabort: ((event: Event) => unknown) | null;
  error: unknown;
}

function transactionError(transaction: TransactionEventTarget, fallback: string): Error {
  return transaction.error instanceof Error
    ? transaction.error
    : new Error(transaction.error ? String(transaction.error) : fallback);
}

export function waitForTransaction<T>(
  transaction: TransactionEventTarget,
  result: () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(result());
    transaction.onerror = () => reject(transactionError(transaction, 'IndexedDB transaction failed'));
    transaction.onabort = () => reject(transactionError(transaction, 'IndexedDB transaction aborted'));
  });
}
