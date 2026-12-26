export const DELIVERY_QUEUE = "deliveries";

export const MESSAGE_QUEUE = "messages";

/** The delivery it was made for. It sends the one whose job ID is its own, which may be an older one by then. */
export type DeliveryJob = { deliveryId: string };
/** The next check of a paused route, or the next step of its catch-up: the deliveries after this number. */
export type RouteJob = {
  routeId: string;
  catchUpAfter?: number;
  /** The owner asked for this check, so it does not wait until the time that the app asked for. */
  isTryNow?: boolean;
};
