# PROTOTYPE: the look and feel

Throwaway code. It is never merged and nothing in it is production code.

It answers one question: [What is the look and feel?](https://github.com/Sami-07/help-riya/issues/17)

It starts from the layout chosen in [What does Riya see the morning after an outage?](https://github.com/Sami-07/help-riya/issues/16) (layout D of the branch `prototype/morning-after`) and tidies it.

## Run it

```
pnpm install
pnpm dev
```

Then open http://localhost:3220. The yellow bar at the bottom switches between the looks and between six states. The left and right arrow keys switch looks too.

## The looks

The yellow bar switches between two:

- `?look=stock` ("Before"): the layout as it was, with the stock font, greys and buttons of a new Next.js and shadcn project.
- `?look=refined` ("After, tidied"): the same layout with small fixes only. Schibsted Grotesk and JetBrains Mono in place of Geist, greys with a little blue in them, no green anywhere, no coloured line or capital-letter label on a block, a faint red or amber background behind a block that needs you or is happening now, one sentence in place of the four number boxes in the side panel, and plain grey failure labels once a failure is over. The changes are `refined:` classes in `components/variant-a.tsx` and `components/variant-b.tsx`, and the colours are in `app/globals.css`.

Three looks that changed the screen too much were tried first and dropped on 2026-12-24. They are still reachable by address: `?look=paper`, `?look=instrument`, `?look=signal`. Their code is in `components/looks/`.

## What is made up

Every event, customer, reply, payload field and header is invented. There is no database, no login and no real sending. "Re-send" waits 1.4 seconds and marks the event delivered.
