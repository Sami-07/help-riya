/** The mark is the C of the name. */
export function Logo() {
  return (
    <span
      role="img"
      aria-label="Catchup"
      className="flex items-center text-lg font-semibold tracking-tight"
    >
      <svg viewBox="0 0 32 32" width={20} height={20} fill="none" aria-hidden>
        <path
          d="M22.43 8.34A10 10 0 1 0 22.43 23.66"
          stroke="currentColor"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <circle cx="26.5" cy="16" r="2.75" fill="var(--good-dot)" />
      </svg>
      <span className="-ml-[3px]" aria-hidden>
        atchup
      </span>
    </span>
  );
}
