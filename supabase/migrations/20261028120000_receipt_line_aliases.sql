-- Remembered receipt lines (ADR 0023). Receipts print abbreviations and store
-- codes ("GV WHL MLK GAL", "4011", a Target DPCI) that no matcher can decode on
-- its own. When a household confirms what a line was, remember it — per store,
-- keyed by the printed code or the normalised line text — so the same line
-- matches itself next time. Saving a trip is the confirmation; re-confirming a
-- line as something else overwrites it.
--
-- store_key: normalised store name from the receipt ('' when unknown).
-- line_key: 'code:<digits>' or 'text:<normalised description>'.

create table public.receipt_line_alias (
  household_id uuid not null references public.household (id) on delete cascade,
  store_key text not null default '',
  line_key text not null,
  canonical_ingredient_id uuid not null
    references public.canonical_ingredient (id) on delete cascade,
  updated_at timestamptz not null default now(),
  primary key (household_id, store_key, line_key)
);

create index receipt_line_alias_lookup_idx
  on public.receipt_line_alias (household_id, line_key);

alter table public.receipt_line_alias enable row level security;

create policy "receipt_line_alias: members manage"
  on public.receipt_line_alias for all
  to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));
