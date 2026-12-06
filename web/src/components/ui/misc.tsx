import type { ReactNode } from 'react';
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Copy } from 'lucide-react';
import { useCopy } from '../../lib/hooks';
import { formatNumber } from '../../lib/format';
import { IconButton } from './Button';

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
  const { copied, copy } = useCopy();
  return (
    <button
      type="button"
      className={`btn btn-ghost btn-sm ${className}`}
      onClick={() => copy(value)}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
    >
      {copied ? <Check className="h-3.5 w-3.5" style={{ color: 'var(--ok)' }} aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
      {size === 'md' ? <span>{copied ? 'Copied' : label}</span> : null}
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
  const { copied, copy } = useCopy();
  const display = truncateAt > 0 && value.length > truncateAt ? `${value.slice(0, truncateAt)}…` : value;
  return (
    <span className={`group/id inline-flex max-w-full items-center gap-1 ${className}`}>
      <code className="mono truncate t-fg" title={title ?? value}>
        {display}
      </code>
      <button
        type="button"
        className="flex-none rounded p-0.5 opacity-0 transition-opacity group-hover/id:opacity-100 focus-visible:opacity-100"
        style={{ color: copied ? 'var(--ok)' : 'var(--fg-subtle)' }}
        onClick={() => copy(value)}
        aria-label={copied ? 'Copied' : `Copy ${value}`}
      >
        {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
      </button>
    </span>
  );
}

export interface PageSizeOption {
  value: number;
  label: string;
}

export function Pagination({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
  pageSizes = [10, 25, 50, 100],
  className = '',
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  pageSizes?: number[];
  className?: string;
}): ReactNode {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className={`flex flex-wrap items-center justify-between gap-3 ${className}`}>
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
              {pageSizes.map((size) => (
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

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className = '',
  ariaLabel,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  className?: string;
  ariaLabel?: string;
}): ReactNode {
  return (
    <div
      className={`inline-flex items-center gap-0.5 rounded-lg border p-0.5 ${className}`}
      style={{ borderColor: 'var(--border)', background: 'var(--panel-2)' }}
      role="tablist"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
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
  className = '',
}: {
  label: ReactNode;
  value: ReactNode;
  mono?: boolean;
  className?: string;
}): ReactNode {
  return (
    <div className={`flex items-start justify-between gap-4 py-2 ${className}`}>
      <span className="flex-none text-[12px] t-subtle">{label}</span>
      <span className={`min-w-0 break-words text-right text-[12.5px] t-fg ${mono ? 'mono' : 'num'}`}>{value}</span>
    </div>
  );
}

export function ProgressBar({
  value,
  tone = 'accent',
  className = '',
}: {
  value: number;
  tone?: 'accent' | 'ok' | 'warn' | 'err';
  className?: string;
}): ReactNode {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const color = tone === 'ok' ? 'var(--ok)' : tone === 'warn' ? 'var(--warn)' : tone === 'err' ? 'var(--err)' : 'var(--accent)';
  return (
    <div
      className={`h-1.5 w-full overflow-hidden rounded-full ${className}`}
      style={{ background: 'var(--accent-soft)' }}
      role="progressbar"
      aria-valuenow={Math.round(clamped * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className="h-full rounded-full transition-[width] duration-500"
        style={{ width: `${clamped * 100}%`, background: color }}
      />
    </div>
  );
}

/** Small key/value tag used in metadata strips. */
export function MetaTag({ children, title }: { children: ReactNode; title?: string }): ReactNode {
  return (
    <span className="pill" title={title}>
      {children}
    </span>
  );
}

/** Tabs used inside log detail drawers. */
export function TabStrip<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}): ReactNode {
  return (
    <div className="flex gap-1 border-b" style={{ borderColor: 'var(--border)' }} role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={tab.value === value}
          className="-mb-px border-b-2 px-3 py-2 text-[12px] font-medium transition-colors"
          style={{
            borderColor: tab.value === value ? 'var(--fg)' : 'transparent',
            color: tab.value === value ? 'var(--fg)' : 'var(--fg-subtle)',
          }}
          onClick={() => onChange(tab.value)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/** Renders inside tables: compact boolean cell. */
export function BoolCell({ value }: { value: boolean }): ReactNode {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="dot" style={{ background: value ? 'var(--ok)' : 'var(--fg-subtle)' }} aria-hidden />
      <span className="text-[12px] t-muted">{value ? 'Yes' : 'No'}</span>
    </span>
  );
}