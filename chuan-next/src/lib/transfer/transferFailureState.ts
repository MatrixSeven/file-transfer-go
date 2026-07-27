export type TransferFailureKind =
  | 'recovery'
  | 'completion-ack'
  | 'completion-delete'
  | 'completion-final-ack';

export interface ScopedTransferFailure {
  fileId: string;
  generation: string;
  kind: TransferFailureKind;
  reason: string;
}

export interface TransferFailureState {
  connectionError: string | null;
  fileFailures: Record<string, ScopedTransferFailure>;
}

export type TransferFailureAction =
  | { type: 'connection-changed'; error: string | null }
  | { type: 'file-failed'; failure: ScopedTransferFailure }
  | { type: 'file-recovered'; fileId: string; generation: string; kind: TransferFailureKind };

export function createTransferFailureState(): TransferFailureState {
  return { connectionError: null, fileFailures: {} };
}

export function captureRecoveryFailureGeneration(
  fileFailures: Readonly<Record<string, ScopedTransferFailure>>,
  fileId: string,
): string | undefined {
  const failure = fileFailures[fileId];
  return failure?.kind === 'recovery' ? failure.generation : undefined;
}

export function reduceTransferFailures(
  state: TransferFailureState,
  action: TransferFailureAction,
): TransferFailureState {
  switch (action.type) {
    case 'connection-changed':
      return state.connectionError === action.error
        ? state
        : { ...state, connectionError: action.error };
    case 'file-failed': {
      const current = state.fileFailures[action.failure.fileId];
      if (
        current?.generation === action.failure.generation
        && current.kind === action.failure.kind
        && current.reason === action.failure.reason
      ) return state;
      const priority: Record<TransferFailureKind, number> = {
        'completion-ack': 1,
        'completion-final-ack': 2,
        'completion-delete': 3,
        recovery: 4,
      };
      if (
        current?.generation === action.failure.generation
        && priority[current.kind] > priority[action.failure.kind]
      ) return state;
      return {
        ...state,
        fileFailures: {
          ...state.fileFailures,
          [action.failure.fileId]: action.failure,
        },
      };
    }
    case 'file-recovered': {
      const current = state.fileFailures[action.fileId];
      if (
        !current
        || current.generation !== action.generation
        || current.kind !== action.kind
      ) return state;
      const fileFailures = { ...state.fileFailures };
      delete fileFailures[action.fileId];
      return { ...state, fileFailures };
    }
  }
}

export function shouldClearTransferQueue(context: {
  hasRoom: boolean;
  isConnecting: boolean;
  isConnected: boolean;
  connectionError: string | null;
}): boolean {
  return context.hasRoom
    && !context.isConnecting
    && (!context.isConnected || Boolean(context.connectionError));
}

export function canRequestFile(context: {
  mode: 'send' | 'receive';
  isConnected: boolean;
  connectionError: string | null;
}): boolean {
  return context.mode === 'receive'
    && context.isConnected
    && !context.connectionError;
}
