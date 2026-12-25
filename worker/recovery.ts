import type { Outage, Prisma } from "database/client";

/**
 * `recoveredAt` is when the last of the outage's senders that recovered got through an event that was sent after its own
 * last failure. It can be one that did not wait, and it can come after the outage when all that waited got stuck. An
 * event that the owner re-sent herself does not count, unless it waited in the outage. A sender that she turned off
 * cannot recover after the outage, and `isGivenUp` says that this is so for all of them.
 */
export async function findRecovery(
  prisma: Prisma.TransactionClient,
  { id, pausedAt, endedAt }: Outage,
) {
  const [found] = await prisma.$queryRaw<
    { recoveredAt: Date | null; areTurnedOff: boolean | null }[]
  >`
    with run as (
      select id as "deliveryId", "routeId", coalesce(cardinality("resentAt"), 0) as resend, state
      from "Delivery" where "outageId" = ${id}::uuid
      union all
      select earlier."deliveryId", delivery."routeId", earlier.resend, earlier.state
      from "EarlierRun" earlier join "Delivery" delivery on delivery.id = earlier."deliveryId"
      where earlier."outageId" = ${id}::uuid
    ), route as (
      select "routeId", bool_or(state = 'not_sent') as "wasTurnedOff" from run group by "routeId"
    ), failed as (
      select run."routeId", max(coalesce(one."finishedAt", one."startedAt")) as at
      from run join "Try" one on one."deliveryId" = run."deliveryId" and one.resend = run.resend
      where one.outcome = 'failure' and (one."pausedRoute" or one.kind = 'check')
      group by run."routeId"
    ), taken as (
      select min(one."finishedAt") as at
      from route
      left join failed on failed."routeId" = route."routeId"
      join "Try" one on one."routeId" = route."routeId" and one.outcome = 'success'
      left join run on run."deliveryId" = one."deliveryId" and run.resend = one.resend
      where one."startedAt" > coalesce(failed.at, ${pausedAt})
        and (one.resend = 0 or run."deliveryId" is not null)
        and (one."finishedAt" <= ${endedAt} or not route."wasTurnedOff")
      group by route."routeId"
    )
    select max(at) as "recoveredAt", (select bool_and("wasTurnedOff") from route) as "areTurnedOff" from taken`;
  const recoveredAt = found?.recoveredAt ?? null;
  return {
    recoveredAt,
    isGivenUp: recoveredAt === null && found?.areTurnedOff === true,
  };
}
