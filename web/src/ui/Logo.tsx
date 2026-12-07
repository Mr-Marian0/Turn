export const APP_NAME = 'Turn';
export const APP_VERSION = __APP_VERSION__;
export const APP_AUTHOR = __APP_AUTHOR__;

/** Brand coral, taken from the official logo. */
export const BRAND_COLOR = '#f0845c';

/**
 * The Turn mark: one line that forks into two arrows (a conversation that branches).
 * Drawn on a 24×24 grid so it sits next to the other 24-unit icons.
 */
export function TurnMark({ size = 20, color = `var(--brand, ${BRAND_COLOR})`, className }: { size?: number; color?: string; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 -2.75 24 24" aria-hidden focusable="false">
      <path
        d="M0 9.25H3.6C6.9 9.25 7.6 4 11.2 4H18M3.6 9.25C6.9 9.25 7.6 14.5 11.2 14.5H18"
        fill="none"
        stroke={color}
        strokeWidth="2.9"
        strokeLinejoin="round"
      />
      <path d="M17.6 0.3 23.4 4 17.6 7.7z M17.6 10.8 23.4 14.5 17.6 18.2z" fill={color} stroke={color} strokeWidth="0.6" strokeLinejoin="round" />
    </svg>
  );
}
