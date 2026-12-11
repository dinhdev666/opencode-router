import type { ReactNode } from 'react';
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Copy, TriangleAlert } from 'lucide-react';
import { useCopy } from '../../lib/hooks';
import { formatNumber } from '../../lib/format';
import { pageSizeOptions, paginationPageCount } from '../../lib/pagination';
import { IconButton } from './Button';
import { useToast } from './Toast';

export function CopyButton({
  value,
  label = 'Copy',
  size = 'sm',
  className = '',
}: {
  value: string;
  label?: string;
  size?: 'sm' | 'md';
  className?: string;
}): ReactNode {
  const { copied, failed, copy } = useCopy();
  const toast = useToast();
  return (
    <button
      type="button"
      className={`btn btn-ghost btn-sm ${className}`}
      onClick={() => {
        // A16: never claim success for a copy that did not happen (one-time secrets are
        // lost otherwise). The modal stays open; the operator is told to copy manually.
        void copy(value).then((ok) => {
          if (!ok) toast.error('Copy failed', 'Select the value and copy it manually before closing this dialog.');
        });
      }}
      aria-label={copied ? 'Copied' : failed ? 'Copy failed — select and copy manually' : label}
      title={copied ? 'Copied' : failed ? 'Copy failed — select and copy manually' : label}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5" style={{ color: 'var(--ok)' }} aria-hidden />
      ) : failed ? (
        <TriangleAlert className="h-3.5 w-3.5" style={{ color: 'var(--warn)' }} aria-hidden />
      ) : (
        <Copy className="h-3.5 w-3.5" aria-hidden />
      )}
      {size === 'md' ? <span>{copied ? 'Copied' : failed ? 'Copy failed' : label}</span> : null}
    </button>
  );
}

/** Monospace identifier with an inline copy affordance (used for model / request ids). */
export function CopyableId({
  value,
  truncateAt = 0,
  className = '',
  title,
}: {
  value: string;
  truncateAt?: number;
  className?: string;
  title?: string;
}): ReactNode {
  const { copied, failed, copy } = useCopy();
  const toast = useToast();
  const display = truncateAt > 0 && value.length > truncateAt ? `${value.slice(0, truncateAt)}…` : value;
  return (
    <span className={`copy-id inline-flex max-w-full items-center gap-1 ${className}`}>
      <code className="mono truncate t-fg" title={title ?? value}>
        {display}
      </code>
      <button
        type="button"
        className="copy-btn flex-none rounded p-0.5 transition-opacity"
        style={{ color: copied ? 'var(--ok)' : failed ? 'var(--warn)' : 'var(--fg-subtle)' }}
        onClick={() => {
          void copy(value).then((ok) => {
            if (!ok) toast.error('Copy failed', 'Select the value and copy it manually.');
          });
        }}
        aria-label={copied ? 'Copied' : failed ? 'Copy failed' : `Copy ${value}`}
      >
        {copied ? (
          <Check className="h-3 w-3" aria-hidden />
        ) : failed ? (
          <TriangleAlert className="h-3 w-3" aria-hidden />
        ) : (
          <Copy className="h-3 w-3" aria-hidden />
        )}
      </button>
    </span>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  pageCount: pageCountOverride,
  onPageChange,
  onPageSizeChange,
  pageSizes = [10, 25, 50, 100],
}: {
  page: number;
  pageSize: number;
  total: number;
  /**
   * Reachable page count. Callers whose server caps the offset window (Logs) pass their own
   * clamp, otherwise the widget would advertise pages the API can never serve. `total` keeps
   * describing the unfiltered row count for the range label.
   */
  pageCount?: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  pageSizes?: number[];
}): ReactNode {
  const pageCount = paginationPageCount(total, pageSize, pageCountOverride);
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  // WEB-5: a size that is not a preset (e.g. `?size=20` from the Logs URL) must still
  // appear, otherwise the select renders with no selection and shows an empty field.
  const sizes = pageSizeOptions(pageSizes, pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-[11.5px] t-subtle num">
        {total === 0 ? 'No results' : `${formatNumber(from)}–${formatNumber(to)} of ${formatNumber(total)}`}
      </p>
      <div className="flex items-center gap-1.5">
        {onPageSizeChange ? (
          <label className="mr-2 flex items-center gap-1.5 text-[11.5px] t-subtle">
            Rows
            <select
              className="select !w-auto !py-1 !text-[11.5px]"
              value={pageSize}
              onChange={(event) => onPageSizeChange(Number(event.target.value))}
              aria-label="Rows per page"
            >
              {sizes.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <IconButton label="First page" size="sm" icon={<ChevronsLeft className="h-3.5 w-3.5" />} disabled={page <= 1} onClick={() => onPageChange(1)} />
        <IconButton label="Previous page" size="sm" icon={<ChevronLeft className="h-3.5 w-3.5" />} disabled={page <= 1} onClick={() => onPageChange(page - 1)} />
        <span className="px-1.5 text-[11.5px] t-muted num">
          {page} / {pageCount}
        </span>
        <IconButton label="Next page" size="sm" icon={<ChevronRight className="h-3.5 w-3.5" />} disabled={page >= pageCount} onClick={() => onPageChange(page + 1)} />
        <IconButton label="Last page" size="sm" icon={<ChevronsRight className="h-3.5 w-3.5" />} disabled={page >= pageCount} onClick={() => onPageChange(pageCount)} />
      </div>
    </div>
  );
}

/**
 * The bordered footer Keys and Models wrap their table in. Extracted so the two pages
 * cannot drift: it renders exactly the `<div className="px-4 py-3">` with a top border that
 * both used, around the same `Pagination` widget.
 */
export function TablePagination({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
}): ReactNode {
  return (
    <div className="px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
      <Pagination
        page={page}
        pageSize={pageSize}
        total={total}
        onPageChange={onPageChange}
        onPageSizeChange={onPageSizeChange}
      />
    </div>
  );
}

/**
 * A wrapping row of toggle pills: each option is a `pill` button whose `aria-pressed`
 * mirrors membership in `selected`, with a check glyph when active. Shared by the three
 * Models form groups (input modalities, output modalities, reasoning efforts).
 *
 * `keyPrefix` must be unique per group so two groups sharing an option value keep distinct
 * React keys.
 */
export function TogglePills<T extends string>({
  options,
  selected,
  onToggle,
  keyPrefix,
  keyFor = (option) => `${keyPrefix}-${option}`,
}: {
  options: readonly T[];
  selected: readonly T[];
  onToggle: (option: T) => void;
  keyPrefix: string;
  keyFor?: (option: T) => string;
}): ReactNode {
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {options.map((option) => {
        const active = selected.includes(option);
        return (
          <button
            key={keyFor(option)}
            type="button"
            aria-pressed={active}
            onClick={() => onToggle(option)}
            className={`pill cursor-pointer ${active ? 'pill-accent' : ''}`}
          >
            {active ? <Check className="h-3 w-3" aria-hidden /> : null}
            {option}
          </button>
        );
      })}
    </div>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
}): ReactNode {
  return (
    <div
      className="inline-flex items-center gap-0.5 rounded-lg border p-0.5"
      style={{ borderColor: 'var(--border)', background: 'var(--panel-2)' }}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className="rounded-[0.4rem] px-2.5 py-1 text-[11.5px] font-medium transition-colors"
            style={{
              background: active ? 'var(--panel-strong)' : 'transparent',
              color: active ? 'var(--fg)' : 'var(--fg-subtle)',
              boxShadow: active ? '0 1px 2px rgba(0,0,0,.12)' : 'none',
            }}
          >
            {option.label}
            {typeof option.count === 'number' ? <span className="ml-1 num opacity-60">{option.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function InfoRow({
  label,
  value,
  mono = false,
}: {
  label: ReactNode;
  value: ReactNode;
  mono?: boolean;
}): ReactNode {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <span className="flex-none text-[12px] t-subtle">{label}</span>
      <span className={`min-w-0 break-words text-right text-[12.5px] t-fg ${mono ? 'mono' : 'num'}`}>{value}</span>
    </div>
  );
}
