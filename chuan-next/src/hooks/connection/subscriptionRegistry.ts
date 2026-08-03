export interface IdentitySafeRegistry<K, V> {
  get(key: K): V | undefined;
  values(): IterableIterator<V>;
  register(key: K, value: V): () => void;
  clear(): void;
}

export function createIdentitySafeRegistry<K, V>(): IdentitySafeRegistry<K, V> {
  const entries = new Map<K, V>();

  return {
    get: key => entries.get(key),
    values: () => entries.values(),
    register: (key, value) => {
      entries.set(key, value);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (entries.get(key) === value) {
          entries.delete(key);
        }
      };
    },
    clear: () => entries.clear(),
  };
}
