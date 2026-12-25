import type { ChangeSet } from './changes';
import { copyJson } from './json';
import type { Scope } from './port';

type Listener = (change: ChangeSet) => void;

/** Tells listeners about saved changes. Every store uses it for `subscribe`. */
export class Subscribers {
  private readonly entries = new Set<{ scope: Scope; listener: Listener }>();

  add(scope: Scope, listener: Listener): () => void {
    const entry = { scope, listener };
    this.entries.add(entry);
    return () => void this.entries.delete(entry);
  }

  /** Runs listeners afterwards, so an error in one can't look like a failed write. */
  notify(change: ChangeSet): void {
    for (const entry of this.entries) {
      const { scope, listener } = entry;
      const matches =
        scope.by === 'all' ||
        change.ops.some((op) => op.target.recordId === scope.recordId);
      if (!matches) continue;
      void Promise.resolve().then(() => {
        if (this.entries.has(entry)) listener(copyJson(change) as ChangeSet);
      });
    }
  }
}
