import { Mark } from "@/components/logo";

const OPTIONS = [
  { name: "A. Green dot", says: "Green is the colour for delivered everywhere else in the product.", dot: "var(--good-dot)", inWord: false },
  { name: "B. Amber dot", says: "Amber is the colour for waiting. The piece is still on its way.", dot: "var(--warn)", inWord: false },
  { name: "C. The mark is the letter", says: "The same mark as A, used as the C of the name, so the name needs no separate icon.", dot: "var(--good-dot)", inWord: true },
];

export default function Page() {
  return (
    <main data-look="refined" className="mx-auto w-full max-w-5xl space-y-6 px-6 py-10">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Logo for Catchup</h1>
        <p className="mt-1 text-muted-foreground">A letter C with its missing piece arriving: the event that was late and still got delivered.</p>
      </div>
      {OPTIONS.map(({ name, says, dot, inWord }) => (
        <section key={name} className="rounded-lg border">
          <div className="border-b px-4 py-3">
            <h2 className="font-semibold">{name}</h2>
            <p className="text-sm text-muted-foreground">{says}</p>
          </div>
          <div className="grid items-center gap-x-8 gap-y-6 p-6 sm:grid-cols-[auto_1fr_auto_auto_auto]">
            <Mark size={112} dot={dot} />
            {inWord ? (
              <div className="flex items-center text-3xl font-semibold tracking-tight">
                <Mark size={30} dot={dot} />
                <span className="-ml-0.5">atchup</span>
              </div>
            ) : (
              <div className="flex items-center gap-2.5 text-3xl font-semibold tracking-tight">
                <Mark size={36} dot={dot} />
                Catchup
              </div>
            )}
            <div className="flex items-end gap-4">
              <Mark size={32} dot={dot} />
              <Mark size={24} dot={dot} />
              <Mark size={16} dot={dot} />
            </div>
            <div className="flex gap-3">
              <span className="grid size-12 place-items-center rounded-xl bg-white text-black">
                <Mark size={34} dot={dot} />
              </span>
              <span className="grid size-12 place-items-center rounded-xl border bg-card">
                <Mark size={34} dot={dot} />
              </span>
            </div>
            <div className={`flex items-center rounded-md bg-white px-4 py-3 text-lg font-semibold tracking-tight text-black ${inWord ? "" : "gap-2"}`}>
              <Mark size={inWord ? 19 : 24} dot="currentColor" />
              {inWord ? "atchup" : "Catchup"}
            </div>
          </div>
        </section>
      ))}
    </main>
  );
}
