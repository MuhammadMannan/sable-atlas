import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

export type MenuItem = { label: string; onSelect: () => void };

/** A button that opens a short list of actions. Arrow keys move, Escape closes. */
export function Menu({ label, items }: { label: string; items: readonly MenuItem[] }) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** The item to focus when the menu opens, or null while it's closed. */
  const [openAt, setOpenAt] = useState<number | null>(null);
  const open = openAt !== null;

  const focusItem = (index: number) => {
    const options = list.current?.querySelectorAll<HTMLElement>('[role=menuitem]');
    options?.[(index + items.length) % items.length]?.focus();
  };

  useEffect(() => {
    if (openAt === null) return;
    list.current?.querySelectorAll<HTMLElement>('[role=menuitem]')[openAt]?.focus();
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpenAt(null);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
    };
  }, [openAt]);

  const close = () => {
    setOpenAt(null);
    button.current?.focus();
  };

  const onListKey = (event: KeyboardEvent) => {
    const options = [
      ...(list.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? []),
    ];
    const current = options.indexOf(document.activeElement as HTMLElement);
    const moves: Record<string, () => void> = {
      ArrowDown: () => {
        focusItem(current + 1);
      },
      ArrowUp: () => {
        focusItem(current - 1);
      },
      Home: () => {
        focusItem(0);
      },
      End: () => {
        focusItem(items.length - 1);
      },
      Escape: close,
    };
    if (event.key === 'Tab') {
      // Back to the button first, so that Tab continues from there.
      close();
      return;
    }
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    move();
  };

  return (
    <div ref={root} className="relative inline-block">
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          setOpenAt(open ? null : 0);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          setOpenAt(event.key === 'ArrowDown' ? 0 : items.length - 1);
        }}
        className="label min-h-10 border-2 border-outline px-4 py-2 hover:bg-raised aria-expanded:bg-raised"
      >
        {label} <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div
          ref={list}
          id={id}
          role="menu"
          tabIndex={-1}
          aria-label={label}
          onKeyDown={onListKey}
          className="absolute top-full left-0 z-20 mt-1 grid min-w-full border-2 border-outline bg-panel p-1"
        >
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                close();
                item.onSelect();
              }}
              className="label min-h-10 px-3 py-2 text-left whitespace-nowrap hover:bg-raised focus:bg-raised"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
