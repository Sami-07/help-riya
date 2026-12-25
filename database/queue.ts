export const DELIVERY_QUEUE = "deliveries";

export const MESSAGE_QUEUE = "messages";

export type DeliveryJob = { deliveryId: string };
/** The next check of a paused route, or the next step of its catch-up: the deliveries after this number. */
export type RouteJob = { routeId: string; catchUpAfter?: number };
