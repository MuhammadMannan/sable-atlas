import type { ReactNode } from 'react';

const tones = {
  neutral: 'border-outline text-text',
  private: 'border-text bg-text text-page',
  shared: 'border-shared text-shared-text',
  action: 'border-action text-action',
  danger: 'border-danger-text text-danger-text',
} as const;

export type BadgeTone = keyof typeof tones;

/** The words carry the meaning. The tone only supports them. */
export function Badge({
  tone = 'neutral',
  children,
}: {
  tone?: BadgeTone;
  children: ReactNode;
}) {
  return (
    <span className={`label inline-block border px-2 py-0.5 ${tones[tone]}`}>
      {children}
    </span>
  );
}
