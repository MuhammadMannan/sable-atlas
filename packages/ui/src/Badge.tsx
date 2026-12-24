import type { ReactNode } from 'react';

const tones = {
  neutral: 'border-outline text-text',
  signal: 'border-signal text-signal',
  amber: 'border-amber text-amber',
  teal: 'border-teal text-teal',
} as const;

export type BadgeTone = keyof typeof tones;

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
