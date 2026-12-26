import type { MessageKind } from "database/client";
import { STUCK_LINK } from "database/message";
import { createElement as h, Fragment, type CSSProperties } from "react";
import {
  Body,
  Button,
  Container,
  Font,
  Head,
  Heading,
  Html,
  Link,
  Preview,
  render,
  Section,
  Text,
} from "react-email";

type Email = {
  kind: MessageKind;
  subject: string;
  /** Its last paragraph is the text of the button. */
  body: string;
  link: string;
  /** Where the app's stuck events are. */
  stuckLink: string;
};

// The dashboard's colours, in hex because email clients do not read oklch. It has no light look, so the light ones are
// the same greys turned around.
const LIGHT = {
  page: "#f6f7f8",
  card: "#ffffff",
  quiet: "#f2f3f5",
  border: "#e3e5e7",
  text: "#121416",
  muted: "#606369",
  button: "#121416",
  buttonText: "#ffffff",
  trouble: "#c10007",
  warn: "#a63f00",
  good: "#007a55",
};
const DARK: typeof LIGHT = {
  page: "#0b0c0e",
  card: "#161719",
  quiet: "#232528",
  border: "#2b2d30",
  text: "#f6f7f8",
  muted: "#9fa3a9",
  button: "#eaebed",
  buttonText: "#121416",
  trouble: "#ff6467",
  warn: "#ffb900",
  good: "#00d492",
};

const TONES = {
  failing: "warn",
  still_failing: "warn",
  stopped_trying: "trouble",
  working_again: "good",
  stuck_events: "trouble",
  paused_by_owner: "trouble",
} as const satisfies Record<MessageKind, keyof typeof LIGHT>;

const STYLES = `:root { color-scheme: light dark; supported-color-schemes: light dark; }
.page { background-color: ${LIGHT.page}; }
@media (prefers-color-scheme: dark) {
  .page { background-color: ${DARK.page} !important; }
  .card { background-color: ${DARK.card} !important; border-color: ${DARK.border} !important; }
  .quiet { background-color: ${DARK.quiet} !important; }
  .row { border-color: ${DARK.border} !important; }
  .text { color: ${DARK.text} !important; }
  .muted { color: ${DARK.muted} !important; }
  .button { background-color: ${DARK.button} !important; color: ${DARK.buttonText} !important; }
  .trouble { color: ${DARK.trouble} !important; }
  .warn { color: ${DARK.warn} !important; }
  .good { color: ${DARK.good} !important; }
}`;

// The dashboard's fonts, for the few email programs that load one. Gmail loads none, on the web or in its apps, but its
// web page has Roboto of its own. After that come the fonts of the reader's device.
const SANS =
  "'Schibsted Grotesk', Roboto, 'Helvetica Neue', Helvetica, Arial, sans-serif";
const MONO =
  "'JetBrains Mono', Menlo, 'Cascadia Mono', Consolas, 'Liberation Mono', monospace";
const WEB_FONTS = [
  {
    fontFamily: "JetBrains Mono",
    url: "https://fonts.gstatic.com/s/jetbrainsmono/v24/tDbv2o-flEEny0FZhsfKu5WU4zr3E_BX0PnT8RD8yKwBNntkaToggR7BYRbKPxDcwg.woff2",
  },
  // Font gives its family to every element, so the last one is the one for text.
  {
    fontFamily: "Schibsted Grotesk",
    url: "https://fonts.gstatic.com/s/schibstedgrotesk/v7/Jqz55SSPQuCQF3t8uOwiUL-taUTtap9Gayo.woff2",
  },
];
const TEXT: CSSProperties = {
  margin: "0 0 16px",
  color: LIGHT.text,
  fontFamily: SANS,
  fontSize: 15,
  lineHeight: "24px",
  // An app's reply can be one long word.
  wordBreak: "break-word",
};
const SMALL: CSSProperties = {
  ...TEXT,
  margin: 0,
  color: LIGHT.muted,
  fontSize: 13,
  lineHeight: "20px",
};

/** The HTML of a message, with the same words as its text. */
export function renderEmail({ kind, subject, body, link, stuckLink }: Email) {
  const [, label, heading] = /^\[(.+?)\] (.*)$/.exec(subject) ?? [];
  const paragraphs = body.split("\n\n");
  const buttonText = paragraphs.pop();
  const tone = TONES[kind];
  return render(
    h(
      Html,
      { lang: "en" },
      h(
        Head,
        null,
        h("meta", {
          name: "viewport",
          content: "width=device-width, initial-scale=1",
        }),
        h("meta", { name: "color-scheme", content: "light dark" }),
        h("meta", { name: "supported-color-schemes", content: "light dark" }),
        ...WEB_FONTS.map(({ fontFamily, url }) =>
          h(Font, {
            fontFamily,
            fallbackFontFamily: "Arial",
            webFont: { url, format: "woff2" },
            // One file holds all the weights.
            fontWeight: "400 600",
          }),
        ),
        h("style", null, STYLES),
      ),
      h(Preview, null, paragraphs[0] ?? subject),
      h(
        Body,
        // Body would put an inline colour on a cell that takes no class, and that cell would stay light in dark mode.
        { className: "page", style: { margin: 0, fontFamily: SANS } },
        h(
          Section,
          { className: "page", style: { backgroundColor: LIGHT.page } },
          h(
            Container,
            { style: { maxWidth: 600, padding: "24px 12px" } },
            h(
              Text,
              {
                className: "text",
                style: {
                  ...TEXT,
                  margin: "0 12px 16px",
                  fontSize: 18,
                  fontWeight: 600,
                  letterSpacing: "-0.025em",
                },
              },
              "Catchup",
            ),
            h(
              Section,
              {
                className: "card",
                style: {
                  backgroundColor: LIGHT.card,
                  border: `1px solid ${LIGHT.border}`,
                  borderRadius: 8,
                  // Without it the table draws its corners square.
                  borderCollapse: "separate",
                  padding: 24,
                },
              },
              h(
                Text,
                {
                  className: tone,
                  style: {
                    ...TEXT,
                    margin: "0 0 4px",
                    color: LIGHT[tone],
                    fontSize: 14,
                    lineHeight: "20px",
                    // The dashboard has 500 here and on the button, which Arial would show as 400.
                    fontWeight: 600,
                  },
                },
                h("span", { "aria-hidden": true }, "● "),
                label,
              ),
              h(
                Heading,
                {
                  className: "text",
                  style: {
                    ...TEXT,
                    fontSize: 20,
                    lineHeight: "28px",
                    fontWeight: 600,
                    letterSpacing: "-0.025em",
                  },
                },
                heading,
              ),
              ...paragraphs
                .flatMap((text) => text.split("\n"))
                .map((text) => line(text, stuckLink)),
              h(
                Button,
                {
                  href: link,
                  className: "button",
                  style: {
                    marginTop: 8,
                    padding: "10px 16px",
                    borderRadius: 8,
                    backgroundColor: LIGHT.button,
                    color: LIGHT.buttonText,
                    fontSize: 14,
                    fontWeight: 600,
                    wordBreak: "break-word",
                  },
                },
                // Button puts its text in a span, where Font's rule for every element would win.
                h("span", { style: { fontFamily: SANS } }, buttonText),
              ),
            ),
            h(
              Text,
              {
                className: "muted",
                style: { ...SMALL, margin: "16px 12px 0" },
              },
              "You get this email because this app is in your Catchup account.",
            ),
          ),
        ),
      ),
    ),
  );
}

/** "6 from Stripe", "5 from Shopify", one under the other. */
function countsTable(counts: string[]) {
  const cell: CSSProperties = {
    ...TEXT,
    borderTop: `1px solid ${LIGHT.border}`,
    fontSize: 14,
    lineHeight: "20px",
    padding: "6px 0",
  };
  const mostDigits = Math.max(...counts.map((text) => text.indexOf(" ")));
  // A digit in MONO is about 8.4 pixels wide at this size.
  const width = Math.max(24, mostDigits * 9);
  return h(
    "table",
    {
      width: "100%",
      cellPadding: 0,
      cellSpacing: 0,
      style: { margin: "0 0 16px" },
    },
    h(
      "tbody",
      null,
      ...counts.map((text) => {
        const space = text.indexOf(" ");
        return h(
          "tr",
          null,
          h(
            "td",
            {
              className: "row text",
              width,
              style: {
                ...cell,
                fontFamily: MONO,
                fontWeight: 600,
                // Outlook on Windows ignores nowrap, and Gmail's apps can break a word that is set to normal.
                whiteSpace: "nowrap",
                wordBreak: "normal",
              },
            },
            text.slice(0, space),
          ),
          h(
            "td",
            {
              className: "row text",
              style: { ...cell, padding: "6px 0 6px 8px" },
            },
            text.slice(space + 1),
          ),
        );
      }),
    ),
  );
}

function line(text: string, stuckLink: string) {
  const [, replyIs, reply] =
    /^(Last reply from the app:) (.*)$/.exec(text) ?? [];
  if (reply)
    return h(
      Section,
      {
        className: "quiet",
        style: {
          margin: "0 0 16px",
          borderRadius: 8,
          backgroundColor: LIGHT.quiet,
          padding: "10px 12px",
        },
      },
      h(Text, { className: "muted", style: SMALL }, replyIs),
      h(
        Text,
        {
          className: "text",
          style: { ...TEXT, margin: 0, fontSize: 14, lineHeight: "20px" },
        },
        reply,
      ),
    );
  // "14 events are waiting: 6 from Stripe, 5 from Shopify."
  const [, before, counts] =
    /^(\d+ events? (?:is|are) waiting:|That is) (\d+ from .*)\.$/.exec(text) ??
    [];
  if (counts)
    return h(
      Fragment,
      null,
      // Alone on a line of its own "That is" would read like a sentence that broke off.
      before === "That is"
        ? h(
            Text,
            { className: "muted", style: { ...SMALL, margin: "0 0 4px" } },
            before,
          )
        : h(
            Text,
            { className: "text", style: { ...TEXT, margin: "0 0 4px" } },
            before,
          ),
      countsTable(counts.split(/, (?=\d+ from )/)),
    );
  return h(
    Text,
    { className: "text", style: TEXT },
    ...text.split(STUCK_LINK).map((part, index) =>
      index % 2 === 0
        ? part
        : h(
            Link,
            {
              href: stuckLink,
              className: "text",
              style: {
                color: LIGHT.text,
                fontFamily: SANS,
                textDecoration: "underline",
              },
            },
            part,
          ),
    ),
  );
}
