import type { ReactNode } from 'react';

/** A message about the page. An error is announced at once. */
export function Notice({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'error';
  children: ReactNode;
}) {
  const error = tone === 'error';
  return (
    <div
      role={error ? 'alert' : undefined}
      className={`max-w-prose border-l-4 pl-4 break-words ${error ? 'border-danger-text' : 'border-outline'}`}
    >
      {children}
    </div>
  );
}
