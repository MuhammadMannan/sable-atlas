import { useId, type ComponentProps, type MouseEvent, type ReactNode } from 'react';

type NativeButton = Omit<ComponentProps<'button'>, 'disabled' | 'aria-disabled'>;

/**
 * A blocked button stays focusable. The browser drops keyboard focus from a `disabled`
 * one, so a person would lose their place each time an action starts.
 */
function blockable(blocked: boolean, onClick: NativeButton['onClick']) {
  return {
    'aria-disabled': blocked || undefined,
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      if (blocked) event.preventDefault();
      else onClick?.(event);
    },
  };
}

const variants = {
  primary: 'border-action bg-action text-on-action hover:border-text',
  secondary: 'border-outline hover:bg-raised',
} as const;

export type ButtonProps = NativeButton & {
  variant?: keyof typeof variants;
  /** Ignores presses until the action ends. Focus stays here. */
  busy?: boolean;
  /** Shown in place of the label while busy, such as "Saving…". */
  busyLabel?: string;
  /** Disables the button. The reason is shown beside it. */
  disabledReason?: string | undefined;
  children: ReactNode;
};

export function Button({
  variant = 'secondary',
  busy = false,
  busyLabel,
  disabledReason,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const reasonId = useId();
  const blocked = busy || disabledReason !== undefined;
  const look = blocked ? 'cursor-default border-outline text-quiet' : variants[variant];
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      <button
        type="button"
        {...rest}
        {...blockable(blocked, onClick)}
        aria-busy={busy || undefined}
        aria-describedby={disabledReason === undefined ? undefined : reasonId}
        className={`label min-h-10 border-2 px-4 py-2 ${look} ${blocked ? '' : 'active:translate-y-px'}`}
      >
        {busy && busyLabel ? busyLabel : children}
      </button>
      {disabledReason !== undefined && (
        <span id={reasonId} className="text-label text-quiet">
          {disabledReason}
        </span>
      )}
    </span>
  );
}

/** A button that shows only an icon. The label is its name for assistive technology. */
export function IconButton({
  label,
  children,
  ...rest
}: Omit<ComponentProps<'button'>, 'aria-label' | 'className'> & { label: string }) {
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      title={label}
      className="grid size-10 shrink-0 place-items-center text-quiet hover:bg-raised hover:text-text"
    >
      {children}
    </button>
  );
}
