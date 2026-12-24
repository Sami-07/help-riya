export function Mark({ size, dot = "var(--good-dot)" }: { size: number; dot?: string }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden>
      <path d="M22.43 8.34A10 10 0 1 0 22.43 23.66" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />
      <circle cx="26.5" cy="16" r="2.75" fill={dot} />
    </svg>
  );
}
