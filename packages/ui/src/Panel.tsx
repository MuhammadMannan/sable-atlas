import { useId, type ReactNode } from 'react';

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="rounded-panel border-2 border-rule bg-panel p-6"
    >
      <h2 id={id} className="mb-4 text-heading font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}
