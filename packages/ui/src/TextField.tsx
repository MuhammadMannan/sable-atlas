import { useId, type ComponentProps } from 'react';

export type TextFieldProps = Omit<
  ComponentProps<'input'>,
  'id' | 'className' | 'aria-invalid' | 'aria-describedby'
> & {
  label: string;
  hint?: string;
  error?: string | undefined;
};

/** One line of text. An error replaces nothing: what was typed and the hint both stay. */
export function TextField({ label, hint, error, ...input }: TextFieldProps) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean);
  return (
    <div className="grid max-w-md gap-1.5">
      <label htmlFor={id} className="label">
        {label}
      </label>
      {hint && (
        <p id={`${id}-hint`} className="text-label text-quiet">
          {hint}
        </p>
      )}
      <input
        type="text"
        {...input}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={described.join(' ') || undefined}
        className="min-h-10 w-full min-w-0 border-2 border-outline bg-page px-3 py-2 hover:border-text disabled:text-quiet disabled:hover:border-outline aria-invalid:border-danger-text"
      />
      {/* Always present, so that a screen reader announces an error added later. */}
      <p id={`${id}-error`} role="alert" className="text-label text-danger-text">
        {error}
      </p>
    </div>
  );
}
