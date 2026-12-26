import { expect, test } from "vitest";
import {
  countRows,
  firstTarget,
  goesWithoutQuestion,
  isTicked,
  resendTo,
  setTick,
  type Counted,
  type Ticks,
} from "./ticks";

const apps = [
  { id: "orders", name: "Orders app" },
  { id: "inventory", name: "Inventory app" },
];
type State = Counted["deliveries"][number]["state"];

/** An event of Stripe with the state it has for each app. A "!" means that Stripe is turned off there. */
const event = (states: Partial<Record<string, State | `${State}!`>>) => ({
  sender: "Stripe",
  deliveries: Object.fromEntries(
    Object.entries(states).flatMap(([appId, told]) => {
      const states: State[] = ["waiting", "delivered", "stuck", "not_sent"];
      const state = states.find((one) => told?.startsWith(one));
      return state
        ? [[appId, { appId, state, isRouteOn: !told?.endsWith("!") }]]
        : [];
    }),
  ),
});
const delivered = event({ orders: "delivered", inventory: "delivered" });
const waiting = event({ orders: "waiting", inventory: "waiting" });

test("a tick stays when newer events push its event off the screen", () => {
  let ticks: Ticks<{ id: string }> = { isAll: false, rows: [] };
  for (const id of ["a", "b", "c", "b"]) ticks = setTick(ticks, { id }, true);
  ticks = setTick(ticks, { id: "a" }, false);
  expect(ticks.rows).toEqual([{ id: "c" }, { id: "b" }]);
  expect(["a", "b", "c", "d"].map((id) => isTicked(ticks, id))).toEqual([
    ...[false, true, true, false],
  ]);
});

test("after Select all every event is ticked but the ones that are unticked again", () => {
  let ticks: Ticks<{ id: string }> = { isAll: true, rows: [] };
  for (const id of ["a", "b"]) ticks = setTick(ticks, { id }, false);
  ticks = setTick(ticks, { id: "a" }, true);
  expect(ticks).toEqual({ isAll: true, rows: [{ id: "b" }] });
  expect(["a", "b", "c"].map((id) => isTicked(ticks, id))).toEqual([
    ...[true, false, true],
  ]);
});

test("the button counts only the ticked events that will be sent, to one app and to every app", () => {
  const counted = countRows(
    [
      delivered,
      waiting,
      event({ orders: "waiting", inventory: "stuck" }),
      event({ orders: "delivered" }),
    ],
    undefined,
  );
  expect(counted.ticked).toBe(4);
  const number = (appId?: string) =>
    resendTo(counted, apps, appId, undefined).number;
  expect(number("orders")).toBe(2);
  expect(number("inventory")).toBe(2);
  expect(number()).toBe(3);
});

test.each([
  [
    [event({ orders: "not_sent!", inventory: "delivered" })],
    "orders",
    undefined,
    "Can't re-send. You turned off Stripe → Orders app.",
  ],
  [
    [event({ orders: "not_sent!", inventory: "stuck!" }), waiting],
    undefined,
    undefined,
    "Can't re-send. You turned off Stripe → Orders app and Stripe → Inventory app.",
  ],
  [[waiting], "orders", undefined, "Can't re-send. It is still on the way."],
  [
    [event({ orders: "delivered" }), event({ orders: "stuck" })],
    "inventory",
    undefined,
    "Can't re-send. They do not go to Inventory app.",
  ],
  [
    [event({ orders: "stuck", inventory: "delivered" })],
    "inventory",
    "stuck" as const,
    "Can't re-send. It is not Stuck for Inventory app.",
  ],
])(
  "the button says why it cannot re-send: %#",
  (rows, appId, state, whyNone) => {
    expect(resendTo(countRows(rows, state), apps, appId, state)).toEqual({
      number: 0,
      whyNone,
    });
  },
);

test("the menu starts with the app of the filter, then with that of the outage, then with the first one", () => {
  expect(firstTarget({ appId: "orders" }, "inventory", apps)).toBe("orders");
  expect(firstTarget({}, "inventory", apps)).toBe("inventory");
  expect(firstTarget({}, undefined, apps)).toBe("orders");
  expect(firstTarget({}, undefined, [])).toBe("");
});

test("only one ticked event that goes to one app is re-sent without a question", () => {
  expect(goesWithoutQuestion(1, [{ count: 1 }])).toBe(true);
  // Two of the three are still on their way, and she has to read that they are left out.
  expect(goesWithoutQuestion(3, [{ count: 1 }])).toBe(false);
  expect(goesWithoutQuestion(1, [{ count: 1 }, { count: 1 }])).toBe(false);
  expect(goesWithoutQuestion(1, [])).toBe(false);
});

test("a button that always asks does so for one event to one app too", () => {
  expect(goesWithoutQuestion(1, [{ count: 1 }], true)).toBe(false);
  expect(goesWithoutQuestion(1, [{ count: 1 }], false)).toBe(true);
});
