# PROTOTYPE: the morning-after screen

Throwaway code. It is never merged and nothing in it is production code.

It answers one question: [What does Riya see the morning after an outage?](https://github.com/Sami-07/help-riya/issues/16)

## Run it

```
pnpm install
pnpm dev
```

Then open http://localhost:3210. The yellow bar at the bottom switches between four layouts (A, B, C, D) and six states. The left and right arrow keys switch layouts too.

## The answer

Layout **D** was chosen on 2026-12-24: the big sentence and the story of the night on top (from A), and the table of apps with a 24-hour bar per sender below it (from B). Dark only.

- `components/variant-a.tsx`: A, one narrow column. Its top part (`Briefing`) is reused by D.
- `components/variant-b.tsx`: B, side menu and table. D is `<VariantB briefing />`.
- `components/variant-c.tsx`: C, a list on the left and the detail on the right. Not chosen.
- `lib/night.ts`: all the data. It is made up, built the same way on every load, and kept in memory only.
- `screens/`: pictures of D in each state.

## What is made up

Every event, customer, reply, payload field and header is invented. There is no database, no login and no real sending. "Re-send" waits 1.4 seconds and marks the event delivered.
