export const DELIVERY_QUEUE = "deliveries";

export type DeliveryJob = { deliveryId: string };
/** The next check of a paused route, or the next step of its catch-up: the deliveries after one number, up to another. */
export type RouteJob = {
  routeId: string;
  catchUpAfter?: number;
  catchUpTo?: number;
};
