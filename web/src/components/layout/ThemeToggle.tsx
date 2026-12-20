import type { ReactNode } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme, type ThemePreference } from '../../lib/theme';

const OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string; icon: ReactNode }> = [
  { value: 'system', label: 'System theme', icon: <Monitor className="h-3.5 w-3.5" aria-hidden /> },
  { value: 'light', label: 'Light theme', icon: <Sun className="h-3.5 w-3.5" aria-hidden /> },
  { value: 'dark', label: 'Dark theme', icon: <Moon className="h-3.5 w-3.5" aria-hidden /> },
];

/**
 * F-04: explicit three-state theme control. `aria-pressed` conveys the active choice,
 * and every button carries its own accessible label/tooltip instead of a hover-only icon.
 */
export function ThemeToggle({ className = '' }: { className?: string }): ReactNode {
  const { preference, setPreference } = useTheme();
  return (
    <div
      className={`inline-flex flex-none items-center gap-0.5 rounded-lg border p-0.5 ${className}`}
      role="group"
      aria-label="Theme preference"
      style={{ borderColor: 'var(--border)', background: 'var(--panel-2)' }}
    >
      {OPTIONS.map((option) => {
        const active = preference === option.value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={preference === option.value}
            aria-label={option.label}
            title={option.label}
            className="rounded-[0.4rem] p-1.5 transition-colors"
            style={{
              background: active ? 'var(--panel-strong)' : 'transparent',
              color: active ? 'var(--fg)' : 'var(--fg-subtle)',
              boxShadow: active ? '0 1px 2px rgba(0,0,0,.12)' : 'none',
            }}
            onClick={() => setPreference(option.value)}
          >
            {option.icon}
          </button>
        );
      })}
    </div>
  );
}
