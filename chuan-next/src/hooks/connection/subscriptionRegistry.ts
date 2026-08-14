export interface IdentitySafeRegistry<K, V> {
  get(key: K): V | undefined;
  values(): IterableIterator<V>;
  register(key: K, value: V): () => void;
  clear(): void;
}

export function createIdentitySafeRegistry<K, V>(): IdentitySafeRegistry<K, V> {
  const entries = new Map<K, { value: V }>();

  return {
    get: key => entries.get(key)?.value,
    values: function* values() {
      for (const entry of entries.values()) {
        yield entry.value;
      }
    },
    register: (key, value) => {
      const entry = { value };
      entries.set(key, entry);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        if (entries.get(key) === entry) {
          entries.delete(key);
        }
      };
    },
    clear: () => entries.clear(),
  };
}
