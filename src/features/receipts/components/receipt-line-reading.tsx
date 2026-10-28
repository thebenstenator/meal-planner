import type { ReceiptLineDraft } from '@/features/receipts/api';
import type { MatchSource } from '@/features/receipts/resolve-line';
import { cn } from '@/lib/utils/cn';

const SOURCE_LABEL: Record<MatchSource, { label: string; title: string }> = {
  remembered: { label: 'Remembered', title: 'You confirmed this line on an earlier receipt' },
  produce: { label: 'Produce code', title: 'Matched by its standard produce (PLU) code' },
  barcode: { label: 'Barcode', title: 'Matched by the product barcode printed on the receipt' },
  ai: { label: 'AI read', title: 'Our reading of the receipt abbreviation — check it' },
  text: { label: 'Text match', title: 'Matched on the printed text alone — check it' },
};

/** Why a line matched what it did — or that it didn't. */
export function MatchBadge({ line }: { line: ReceiptLineDraft }) {
  if (!line.canonicalId) {
    return (
      <span className="shrink-0 rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-medium text-amber-900 dark:bg-amber-900 dark:text-amber-100">
        Needs a match
      </span>
    );
  }
  const source = line.matchSource ? SOURCE_LABEL[line.matchSource] : null;
  if (!source) return null;
  return (
    <span
      title={source.title}
      className={cn(
        'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium',
        line.needsReview
          ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
          : 'bg-muted text-muted-foreground',
      )}
    >
      {source.label}
    </span>
  );
}

/**
 * A receipt line as printed ("GV WHL MLK GAL · 078742351862") under what we
 * think it is ("whole milk") — so an odd match is easy to spot.
 */
export function ReceiptLineReading({
  line,
  className,
}: {
  line: ReceiptLineDraft;
  className?: string;
}) {
  const reading = line.canonicalName ?? line.product;
  return (
    <div className={cn('min-w-0', className)}>
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'min-w-0 truncate text-sm',
            reading ? 'font-medium' : 'text-muted-foreground italic',
          )}
        >
          {reading ?? 'Not sure what this is'}
        </span>
        <MatchBadge line={line} />
      </div>
      <div className="text-muted-foreground truncate font-mono text-[11px]">
        {line.raw}
        {line.code ? ` · ${line.code}` : ''}
      </div>
    </div>
  );
}
