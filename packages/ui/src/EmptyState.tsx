import type { ReactNode } from 'react';

/** Says what belongs here and what to do next, in place of an empty list. */
export function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-l-4 border-rule py-2 pl-6">
      <h2 className="text-heading font-semibold">{title}</h2>
      <div className="mt-2 max-w-prose text-quiet">{children}</div>
    </section>
  );
}
