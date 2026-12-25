import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Button, Menu, TextField } from '.';

afterEach(cleanup);

it('keeps focus and ignores presses while busy', () => {
  const onClick = vi.fn();
  const view = (busy: boolean) => (
    <Button busy={busy} busyLabel="Saving…" onClick={onClick}>
      Save
    </Button>
  );
  const { rerender } = render(view(false));
  const button = screen.getByRole('button', { name: 'Save' });
  button.focus();
  fireEvent.click(button);

  rerender(view(true));
  expect(screen.getByRole('button', { name: 'Saving…' })).toBe(button);
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);

  rerender(view(false));
  expect(button.hasAttribute('aria-disabled')).toBe(false);
  expect(document.activeElement).toBe(button);
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('does not submit a form while blocked, and says why', () => {
  const onSubmit = vi.fn((event: Event) => {
    event.preventDefault();
  });
  render(
    <form
      onSubmit={(event) => {
        onSubmit(event.nativeEvent);
      }}
    >
      <Button type="submit" disabledReason="Add a name first.">
        Create
      </Button>
    </form>,
  );
  const button = screen.getByRole('button', { name: 'Create' });
  fireEvent.click(button);
  expect(onSubmit).not.toHaveBeenCalled();
  const reason = document.getElementById(button.getAttribute('aria-describedby') ?? '');
  expect(reason?.textContent).toBe('Add a name first.');
});

it('ties a hint and an error to their field', () => {
  render(<TextField label="Name" hint="Up to 80 characters." error="Add a name." />);
  const field = screen.getByRole('textbox', { name: 'Name' });
  expect(field.getAttribute('aria-invalid')).toBe('true');
  const description = (field.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent);
  expect(description).toEqual(['Up to 80 characters.', 'Add a name.']);
});

it('moves through a menu by keyboard and gives focus back', () => {
  const onSelect = vi.fn();
  render(
    <Menu
      label="New"
      items={['Town', 'Map', 'Note'].map((label) => ({
        label,
        onSelect: () => {
          onSelect(label);
        },
      }))}
    />,
  );
  const button = screen.getByRole('button', { name: 'New' });
  const press = (key: string) => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key });
    return document.activeElement?.textContent;
  };
  button.focus();
  expect(press('ArrowUp')).toBe('Note');
  expect(press('ArrowDown')).toBe('Town');
  expect(press('End')).toBe('Note');
  expect(press('Home')).toBe('Town');
  press('Escape');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(button);

  fireEvent.click(button);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Map' }));
  expect(onSelect.mock.calls).toEqual([['Map']]);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(button);

  fireEvent.click(button);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('menu')).toBeNull();
});
