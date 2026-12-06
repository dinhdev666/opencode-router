import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Check, Eye, EyeOff } from 'lucide-react';

export function Field({
  label,
  htmlFor,
  hint,
  error,
  required,
  children,
  className = '',
  action,
}: {
  label?: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  children: ReactNode;
  className?: string;
  action?: ReactNode;
}): ReactNode {
  return (
    <div className={className}>
      {(label || action) && (
        <div className="flex items-center justify-between gap-2">
          {label ? (
            htmlFor ? (
              <label className="label" htmlFor={htmlFor}>
                {label}
                {required ? <span className="t-err">*</span> : null}
              </label>
            ) : (
              // No control id to point at (e.g. a segmented control): a <label> would
              // reference a missing element, so render the same visual as plain text.
              <span className="label">
                {label}
                {required ? <span className="t-err">*</span> : null}
              </span>
            )
          ) : (
            <span />
          )}
          {action}
        </div>
      )}
      {children}
      {error ? <p className="field-error mt-1">{error}</p> : hint ? <p className="hint mt-1">{hint}</p> : null}
    </div>
  );
}

export interface TextInputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  mono?: boolean;
}

export function TextInput({ invalid, mono, className = '', ...rest }: TextInputProps): ReactNode {
  return (
    <input
      className={`input ${mono ? 'input-mono' : ''} ${className}`}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  mono?: boolean;
}

export function TextArea({ invalid, mono, className = '', ...rest }: TextAreaProps): ReactNode {
  return (
    <textarea
      className={`textarea ${mono ? 'input-mono' : ''} ${className}`}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean;
}

export function Select({ invalid, className = '', children, ...rest }: SelectProps): ReactNode {
  return (
    <select className={`select ${className}`} aria-invalid={invalid || undefined} {...rest}>
      {children}
    </select>
  );
}

/** Labelled select with the same validation surface as <Field>. */
export function SelectField({
  label,
  hint,
  error,
  value,
  onChange,
  children,
  id,
  disabled,
  className = '',
}: {
  label: string;
  hint?: string;
  error?: string | null;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  id?: string;
  disabled?: boolean;
  className?: string;
}): ReactNode {
  const generated = useId();
  const inputId = id ?? generated;
  return (
    <Field label={label} htmlFor={inputId} hint={hint} error={error} className={className}>
      <Select id={inputId} value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled} invalid={Boolean(error)}>
        {children}
      </Select>
    </Field>
  );
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  label,
  description,
  id,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  description?: ReactNode;
  id?: string;
}): ReactNode {
  const generated = useId();
  const buttonId = id ?? generated;
  return (
    <div className="flex items-start justify-between gap-4">
      {(label || description) && (
        <div className="min-w-0">
          {label ? (
            <label htmlFor={buttonId} className="block text-[13px] font-medium t-fg">
              {label}
            </label>
          ) : null}
          {description ? <p className="hint mt-0.5">{description}</p> : null}
        </div>
      )}
      <button
        id={buttonId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={typeof label === 'string' ? label : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="relative mt-0.5 h-[1.35rem] w-[2.35rem] flex-none rounded-full border transition-colors disabled:opacity-40"
        style={{
          background: checked ? 'var(--accent)' : 'var(--panel-2)',
          borderColor: checked ? 'var(--accent)' : 'var(--border-strong)',
        }}
      >
        <span
          className="absolute top-1/2 h-[0.95rem] w-[0.95rem] -translate-y-1/2 rounded-full transition-all"
          style={{
            left: checked ? 'calc(100% - 1.05rem)' : '0.15rem',
            background: checked ? 'var(--accent-fg)' : 'var(--fg-subtle)',
            boxShadow: '0 1px 2px rgba(0,0,0,.3)',
          }}
        />
      </button>
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  indeterminate = false,
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: ReactNode;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}): ReactNode {
  // `indeterminate` is a DOM property only: without it assistive tech (and the native
  // checkbox) report a plain unchecked box while the visual shows a mixed state.
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <label className={`inline-flex cursor-pointer items-center gap-2 ${disabled ? 'opacity-40' : ''}`}>
      <span className="relative inline-flex">
        <input
          ref={inputRef}
          type="checkbox"
          className="peer sr-only"
          checked={checked}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-checked={indeterminate ? 'mixed' : checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span
          className="flex h-[1.05rem] w-[1.05rem] items-center justify-center rounded-[0.3rem] border transition-colors"
          style={{
            background: checked || indeterminate ? 'var(--accent)' : 'var(--panel-2)',
            borderColor: checked || indeterminate ? 'var(--accent)' : 'var(--border-strong)',
          }}
          aria-hidden
        >
          {checked ? (
            <Check className="h-3 w-3" style={{ color: 'var(--accent-fg)' }} strokeWidth={3} />
          ) : indeterminate ? (
            <span className="h-[2px] w-2 rounded-full" style={{ background: 'var(--accent-fg)' }} />
          ) : null}
        </span>
      </span>
      {label ? <span className="text-[13px] t-muted">{label}</span> : null}
    </label>
  );
}

/** Password input with a show/hide toggle. */
export function PasswordInput({
  value,
  onChange,
  placeholder = '••••••••',
  autoFocus,
  invalid,
  id,
  autoComplete = 'current-password',
  onEnter,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  invalid?: boolean;
  id?: string;
  autoComplete?: string;
  onEnter?: () => void;
}): ReactNode {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <TextInput
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        placeholder={placeholder}
        invalid={invalid}
        className="pr-20"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && onEnter) onEnter();
        }}
      />
      <button
        type="button"
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        className="absolute right-1.5 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium t-subtle hover:t-fg"
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? <EyeOff className="h-3.5 w-3.5" aria-hidden /> : <Eye className="h-3.5 w-3.5" aria-hidden />}
        {visible ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}