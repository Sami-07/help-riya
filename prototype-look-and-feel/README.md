# PROTOTYPE: the look and feel

Throwaway code. It is never merged and nothing in it is production code.

It answers one question: [What is the look and feel?](https://github.com/Sami-07/help-riya/issues/17)

It starts from the layout chosen in [What does Riya see the morning after an outage?](https://github.com/Sami-07/help-riya/issues/16) (layout D of the branch `prototype/morning-after`) and draws it in three different looks.

## Run it

```
pnpm install
pnpm dev
```

Then open http://localhost:3220. The yellow bar at the bottom switches between the looks and between six states. The left and right arrow keys switch looks too.

## The looks

- `?look=stock`: the layout as it was, with the stock font, greys and buttons of a new Next.js and shadcn project. Kept for comparison.
- `?look=paper`: a calm note from a colleague. A serif for the sentences (Newsreader), Instrument Sans for the rest, warm dark background, and one colour, ochre, only where something is wrong. Code in `components/looks/paper.tsx`.
- `?look=instrument`: a measuring instrument. IBM Plex Sans and JetBrains Mono, blue-black, square and ruled, one orange. It adds a strip of the last 24 hours under the headline, one lane per app. Code in `components/looks/instrument.tsx`.
- `?look=signal`: the top of the page is a band that takes the colour of the state: dark when nothing needs you, yellow while an app fails, red when you are needed. Bricolage Grotesque and Schibsted Grotesk, round shapes. Code in `components/looks/signal.tsx`.

The colours and fonts of each look are in `app/globals.css`, as the shadcn theme variables. `components/looks/shared.tsx` holds the numbers and sentences the three looks share.

Each look redraws Home and the side panel of one failure. The Events page, one event's panel and the app page are the old ones, recoloured by the theme only.

## What is made up

Every event, customer, reply, payload field and header is invented. There is no database, no login and no real sending. "Re-send" waits 1.4 seconds and marks the event delivered.
