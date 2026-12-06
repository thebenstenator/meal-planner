import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { RecipeIngredientDraft } from '@/features/recipes/api';

import { IngredientEditor } from './ingredient-editor';

// The combobox pulls the household's ingredient list over the network; it isn't
// what these tests are about.
vi.mock('@/features/ingredients/components/canonical-combobox', () => ({
  CanonicalCombobox: () => null,
}));

function Harness({ initial = [] }: { initial?: RecipeIngredientDraft[] }) {
  const [rows, setRows] = useState(initial);
  return (
    <IngredientEditor
      householdId="h1"
      value={rows}
      onChange={setRows}
      showPaste={false}
    />
  );
}

describe('IngredientEditor adding rows', () => {
  it('offers an add button below the list once there are rows, and focuses the new row', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.queryByRole('button', { name: /add another ingredient/i })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Add row' }));
    expect(screen.getByLabelText('Ingredient 1 text')).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /add another ingredient/i }));
    expect(screen.getByLabelText('Ingredient 2 text')).toHaveFocus();
  });

  it('Enter in a row adds the next row below it and moves focus there', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Add row' }));
    await user.keyboard('2 cups flour{Enter}3 eggs{Enter}');

    expect(screen.getByLabelText('Ingredient 1 text')).toHaveValue('2 cups flour');
    expect(screen.getByLabelText('Ingredient 2 text')).toHaveValue('3 eggs');
    expect(screen.getByLabelText('Ingredient 3 text')).toHaveFocus();
  });
});
