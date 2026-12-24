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
- `?look=refined` ("After, tidied"): the same screen, the same green, amber and red, and far fewer words. The three stacked blocks on Home (coloured left line, capital-letter label, paragraphs) become rows in a bordered list that lines up with the apps table under it. Each row has a status word with a dot (Stuck and Paused in red, Failing in amber, Recovered in green), a short title, one grey line of facts, and its buttons or numbers on the right. Schibsted Grotesk and JetBrains Mono replace Geist, and the greys have a little blue in them. The rows are `Rows` in `components/variant-a.tsx`, and the colours are in `app/globals.css`.

Tried and dropped: a version with no green, no coloured lines and no number boxes (2026-12-24, looked plain); a tinted background behind urgent blocks and an icon beside the headline (2026-12-25, decoration that said nothing).

Every control is a shadcn component: the hover pop-up on the amber failure marks (Tooltip), the menus (Select), the tick boxes (Checkbox), the tables (Table), the fold-out reply (Collapsible) and the link-style buttons (Button). The yellow prototype bar is the only part left on plain browser controls, because it is not part of the product.

Waiting shows one thing everywhere: the shadcn Spinner, which is the Lucide loader icon. It sits inside a button that is working ("Try now" becomes "Trying"), next to the "Sending again" status, and in the middle of the page while it loads (`?loading=1` shows that screen). Nothing else animates beyond what the shadcn components do by themselves.

Keyboard: no extra keyboard work is planned (decided 2026-12-25). What the shadcn components give by themselves stays: on Home every link and button is reachable with Tab and shows the same outline, Enter opens the side panel, and Esc closes it.

Logo options are at http://localhost:3220/logo (`app/logo/page.tsx`).

Three looks that changed the screen too much were tried first and dropped on 2026-12-24. They are still reachable by address: `?look=paper`, `?look=instrument`, `?look=signal`. Their code is in `components/looks/`.

## What is made up

Every event, customer, reply, payload field and header is invented. There is no database, no login and no real sending. "Re-send" waits 1.4 seconds and marks the event delivered.
