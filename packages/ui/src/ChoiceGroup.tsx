import { useId } from 'react';

export type Choice<T extends string> = { value: T; label: string; hint?: string };

/** Pick one of a few. Native radio buttons bring the arrow keys and announcements. */
export function ChoiceGroup<T extends string>({
  legend,
  choices,
  value,
  onChange,
}: {
  legend: string;
  choices: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const id = useId();
  return (
    <fieldset className="grid gap-2">
      <legend className="label mb-2">{legend}</legend>
      {choices.map((choice) => (
        <label
          key={choice.value}
          className="flex min-h-10 cursor-pointer items-start gap-3 border-2 border-outline px-3 py-2 hover:bg-raised has-checked:border-action"
        >
          <input
            type="radio"
            name={id}
            value={choice.value}
            checked={choice.value === value}
            onChange={() => {
              onChange(choice.value);
            }}
            aria-describedby={choice.hint ? `${id}-${choice.value}` : undefined}
            aria-label={choice.label}
            className="mt-px size-4 shrink-0 accent-action"
          />
          <span>
            <span className="label block">{choice.label}</span>
            {choice.hint && (
              <span id={`${id}-${choice.value}`} className="text-label text-quiet">
                {choice.hint}
              </span>
            )}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
