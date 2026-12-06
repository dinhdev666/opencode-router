import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', extra = ''): string {
  const parts = ['btn', `btn-${variant}`];
  if (size === 'sm') parts.push('btn-sm');
  if (size === 'lg') parts.push('btn-lg');
  if (size === 'icon') parts.push('btn-icon');
  if (extra) parts.push(extra);
  return parts.join(' ');
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  children,
  className = '',
  disabled,
  type = 'button',
  ...rest
}: ButtonProps): ReactNode {
  return (
    <button
      type={type}
      className={buttonClass(variant, size, className)}
      disabled={Boolean(disabled) || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <LoaderCircle className="spin h-3.5 w-3.5" aria-hidden /> : icon}
      {children}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: Extract<ButtonSize, 'sm' | 'md'>;
  label: string;
  icon: ReactNode;
  loading?: boolean;
}

export function IconButton({
  variant = 'ghost',
  size = 'md',
  label,
  icon,
  loading = false,
  className = '',
  disabled,
  type = 'button',
  ...rest
}: IconButtonProps): ReactNode {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={buttonClass(variant, 'icon', `${size === 'sm' ? 'btn-sm' : ''} ${className}`.trim())}
      disabled={Boolean(disabled) || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <LoaderCircle className="spin h-3.5 w-3.5" aria-hidden /> : icon}
    </button>
  );
}
