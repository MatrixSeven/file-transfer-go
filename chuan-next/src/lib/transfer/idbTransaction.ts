export interface TransactionEventTarget {
  oncomplete: ((event: Event) => unknown) | null;
  onerror: ((event: Event) => unknown) | null;
  onabort: ((event: Event) => unknown) | null;
  error: unknown;
}

export interface AbortableTransactionEventTarget extends TransactionEventTarget {
  abort(): void;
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

export function createTransactionSettlement<T>(
  transaction: AbortableTransactionEventTarget,
  result: () => T,
): { promise: Promise<T>; abortWith(error: unknown): void } {
  let pendingError: unknown;
  const error = (fallback: string): Error => {
    if (pendingError instanceof Error) return pendingError;
    if (pendingError !== undefined) return new Error(String(pendingError));
    return transactionError(transaction, fallback);
  };
  const promise = new Promise<T>((resolve, reject) => {
    transaction.oncomplete = () => resolve(result());
    transaction.onerror = () => reject(error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(error('IndexedDB transaction aborted'));
  });
  return {
    promise,
    abortWith(domainError: unknown) {
      if (pendingError === undefined) pendingError = domainError;
      try {
        transaction.abort();
      } catch (abortError) {
        if (pendingError === undefined) pendingError = abortError;
      }
    },
  };
}
