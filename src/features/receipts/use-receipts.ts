import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useHousehold } from '@/features/household/use-household';
import { pricingKeys } from '@/features/pricing/api';
import {
  deleteTrip,
  listTrips,
  parseReceiptImages,
  receiptKeys,
  saveTrip,
  toReceiptDrafts,
  type ParsedReceipt,
  type ReceiptLineDraft,
  type ReceiptHints,
  type SaveTripInput,
} from '@/features/receipts/api';

export interface ScanResult {
  parsed: ParsedReceipt;
  drafts: ReceiptLineDraft[];
}

/** Scan receipt photos → parsed receipt + matched, reviewable line drafts. */
export function useScanReceipt() {
  const { householdId } = useHousehold();
  return useMutation<
    ScanResult,
    Error,
    { images: { media_type: string; data: string }[]; hints?: ReceiptHints }
  >({
    mutationFn: async ({ images, hints }) => {
      const id = householdId as string;
      const parsed = await parseReceiptImages(id, images, hints);
      const drafts = await toReceiptDrafts(id, parsed);
      return { parsed, drafts };
    },
  });
}

export function useTrips() {
  const { householdId } = useHousehold();
  return useQuery({
    queryKey: receiptKeys.trips(householdId ?? 'none'),
    queryFn: () => listTrips(householdId as string),
    enabled: !!householdId,
  });
}

/** Refresh every trip- and spend-derived query after spend changes. */
export function useInvalidateSpend() {
  const qc = useQueryClient();
  const { householdId } = useHousehold();
  return () => {
    void qc.invalidateQueries({ queryKey: receiptKeys.trips(householdId ?? 'none') });
    void qc.invalidateQueries({ queryKey: receiptKeys.tripTotalsAll() });
    for (const prefix of pricingKeys.spendAffected()) {
      void qc.invalidateQueries({ queryKey: prefix });
    }
  };
}

export function useSaveTrip() {
  const { householdId } = useHousehold();
  const invalidate = useInvalidateSpend();
  return useMutation<string, Error, SaveTripInput>({
    mutationFn: (input) => saveTrip(householdId as string, input),
    onSuccess: invalidate,
  });
}

export function useDeleteTrip() {
  const invalidate = useInvalidateSpend();
  return useMutation<void, Error, string>({
    mutationFn: (id) => deleteTrip(id),
    onSuccess: invalidate,
  });
}
