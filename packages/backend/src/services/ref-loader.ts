/** Every row asked for in one microtask, read with one query for each type. */

interface Entry {
  type: string;
  id: string;
  resolve: (row: unknown) => void;
  reject: (err: unknown) => void;
}

/** The rows of `type` by id; a missing id is left out. */
export type BatchLoad = (type: string, ids: string[]) => Promise<Map<string, unknown>>;

export class RefLoader {
  private queue: Entry[] = [];

  constructor(private readonly loadByIds: BatchLoad) {}

  /** The row, or null when there is none. */
  load(type: string, id: string | null | undefined): Promise<unknown> {
    if (!id) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      if (this.queue.push({ type, id, resolve, reject }) === 1) queueMicrotask(() => this._flush());
    });
  }

  private _flush(): void {
    const byType = new Map<string, Entry[]>();
    for (const entry of this.queue) byType.set(entry.type, [...(byType.get(entry.type) ?? []), entry]);
    this.queue = [];
    for (const [type, entries] of byType) void this._read(type, entries);
  }

  /** A type that fails rejects only its own entries. */
  private async _read(type: string, entries: readonly Entry[]): Promise<void> {
    try {
      const rows = await this.loadByIds(type, [...new Set(entries.map(({ id }) => id))]);
      for (const { id, resolve } of entries) resolve(rows.get(id) ?? null);
    } catch (err) {
      for (const { reject } of entries) reject(err);
    }
  }
}
