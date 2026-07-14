export interface ArrayBufferConvertible {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type InboundPayload = string | ArrayBuffer | ArrayBufferConvertible;

interface OrderedInboundQueueOptions<Admission> {
  isCurrent(admission: Admission): boolean;
  dispatchText(text: string, admission: Admission): void | Promise<void>;
  dispatchBinary(data: ArrayBuffer, admission: Admission): void | Promise<void>;
  onError(error: unknown, admission: Admission): void;
}

function isArrayBufferConvertible(value: InboundPayload): value is ArrayBufferConvertible {
  return typeof value === 'object'
    && value !== null
    && !(value instanceof ArrayBuffer)
    && 'arrayBuffer' in value
    && typeof value.arrayBuffer === 'function';
}

/** Serializes every message belonging to one physical transport. */
export class OrderedInboundQueue<Admission> {
  private tail: Promise<void> = Promise.resolve();
  private readonly options: OrderedInboundQueueOptions<Admission>;

  constructor(options: OrderedInboundQueueOptions<Admission>) {
    this.options = options;
  }

  enqueue(payload: InboundPayload, admission: Admission): Promise<void> {
    const task = this.tail.then(async () => {
      if (!this.options.isCurrent(admission)) return;
      if (typeof payload === 'string') {
        await this.options.dispatchText(payload, admission);
        return;
      }
      if (payload instanceof ArrayBuffer) {
        await this.options.dispatchBinary(payload, admission);
        return;
      }
      if (isArrayBufferConvertible(payload)) {
        const buffer = await payload.arrayBuffer();
        if (!this.options.isCurrent(admission)) return;
        await this.options.dispatchBinary(buffer, admission);
      }
    });
    this.tail = task.catch(error => {
      if (this.options.isCurrent(admission)) this.options.onError(error, admission);
    });
    return task;
  }
}
