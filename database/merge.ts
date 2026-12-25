import type {
  Merge,
  Prisma,
  PrismaClient,
  Repository,
} from "./generated/client.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAY_BE_RELATED_FOR_MS = 30 * MINUTE_MS;
const LOOK_BACK_MS = 24 * HOUR_MS;
const MOST_MERGES_SHOWN = 3;

type SeenRepository = {
  githubId: number | null;
  fullName: string;
  mainBranch: string;
  /** The time in the event, or null when it has none. */
  toldAt: number | null;
  isPush: boolean;
  merge: Pick<Merge, "author" | "message" | "githubDeliveryId"> | null;
};

/** Saves the repository a GitHub event is about, if it is new, and the merge, if the event is one. */
export async function saveRepository(
  tx: Prisma.TransactionClient,
  event: { id: string; accountId: string; receivedAt: Date },
  { merge, isPush, toldAt, ...seen }: SeenRepository,
) {
  const { id: eventId, accountId, receivedAt } = event;
  const repository = await nameRepository(tx, {
    ...seen,
    accountId,
    firstSeenAt: receivedAt,
    // Never in the future, or no later event could change the name.
    namedAt: new Date(Math.min(toldAt ?? Infinity, receivedAt.getTime())),
  });
  const { id: repositoryId, firstPushAt } = repository;
  if (isPush && (firstPushAt === null || firstPushAt > receivedAt))
    await tx.repository.updateMany({
      where: {
        id: repositoryId,
        OR: [{ firstPushAt: null }, { firstPushAt: { gt: receivedAt } }],
      },
      data: { firstPushAt: receivedAt },
    });
  if (merge)
    await tx.merge.createMany({
      data: { ...merge, repositoryId, eventId, receivedAt },
      skipDuplicates: true,
    });
}

type NamedRepository = Pick<
  Repository,
  "accountId" | "fullName" | "mainBranch" | "firstSeenAt" | "namedAt"
> & { githubId: number | null };

/** The repository with this ID, or with this name when the event has no ID, under the newest name we were told. */
async function nameRepository(
  tx: Prisma.TransactionClient,
  seen: NamedRepository,
) {
  const { accountId, githubId, fullName, namedAt } = seen;
  const byName = { accountId_fullName: { accountId, fullName } };
  const find = () =>
    tx.repository.findUnique({
      where:
        githubId === null
          ? byName
          : { accountId_githubId: { accountId, githubId } },
    });
  const keepsItsName = (known: Repository) =>
    known.fullName === fullName || namedAt < known.namedAt;

  // Without a lock for a repository we know, or all its events would wait for each other.
  const known = await find();
  if (known && keepsItsName(known)) return known;
  // Two events at once could otherwise both give the same name, and the second would not be saved.
  await tx.$executeRaw`select pg_advisory_xact_lock(hashtextextended(${accountId}, 0))`;
  const current = await find();
  if (current && keepsItsName(current)) return current;

  const holder = await tx.repository.findUnique({ where: byName });
  if (holder?.githubId === null && !current)
    return tx.repository.update({
      where: { id: holder.id },
      data: { githubId },
    });
  const isTakenSince =
    holder !== null && holder.githubId !== null && namedAt < holder.namedAt;
  if (holder && !isTakenSince)
    await tx.repository.update({
      where: { id: holder.id },
      data: {
        fullName: oldName(
          fullName,
          holder.githubId === null
            ? `ID ${holder.id}`
            : `GitHub ID ${String(holder.githubId)}`,
        ),
        namedAt,
      },
    });
  const name = isTakenSince
    ? {
        fullName: oldName(fullName, `GitHub ID ${String(githubId)}`),
        namedAt: holder.namedAt,
      }
    : { fullName, namedAt };
  return current
    ? tx.repository.update({ where: { id: current.id }, data: name })
    : tx.repository.create({ data: { ...seen, ...name } });
}

const oldName = (fullName: string, id: string) => `${fullName} (old, ${id})`;

/** The repositories the account can link an app to: every one it has received a GitHub event about. */
export function findRepositories(prisma: PrismaClient, accountId: string) {
  return prisma.repository.findMany({
    where: { accountId },
    orderBy: { fullName: "asc" },
    select: { id: true, fullName: true },
  });
}

export async function linkRepository(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
  repositoryId: string,
) {
  await prisma.app.update({
    where: { id: appId, accountId },
    data: { repository: { connect: { id: repositoryId, accountId } } },
  });
}

export async function unlinkRepository(
  prisma: PrismaClient,
  accountId: string,
  appId: string,
) {
  await prisma.app.update({
    where: { id: appId, accountId },
    data: { repositoryId: null },
  });
}

/** What to show about the code merged before an outage of the account, counted back from its first failed try. */
export async function findCodeLine(
  prisma: PrismaClient,
  accountId: string,
  outageId: string,
) {
  const outage = await prisma.outage.findUnique({
    where: { id: outageId, app: { accountId } },
    include: { app: { include: { repository: true } } },
  });
  if (!outage) return null;
  const { startedAt, app } = outage;
  const { repository } = app;
  if (!repository)
    return {
      ...tellCode(startedAt, null),
      /** To pick from. */
      repositories: await findRepositories(prisma, accountId),
    };
  const merges = await prisma.merge.findMany({
    where: {
      repositoryId: repository.id,
      receivedAt: {
        gte: new Date(startedAt.getTime() - LOOK_BACK_MS),
        lte: startedAt,
      },
    },
    orderBy: { receivedAt: "desc" },
    take: MOST_MERGES_SHOWN,
  });
  return tellCode(startedAt, { ...repository, merges });
}

/** The same for the page of an app, while the app is not Working. One that is can still have events of its outage to send. */
export async function findAppCodeLine(
  prisma: PrismaClient,
  app: { accountId: string; state: string; outages: { id: string }[] },
) {
  const [openOutage] = app.outages;
  return app.state !== "working" && openOutage
    ? findCodeLine(prisma, app.accountId, openOutage.id)
    : null;
}

/** The words for the merges of the 24 hours before an outage, the newest first, or for an app that is not linked. */
export function tellCode(
  startedAt: Date,
  repository: {
    /** Since when we are told about merges, or null when we never were. */
    firstPushAt: Date | null;
    merges: Pick<Merge, "author" | "message" | "receivedAt">[];
  } | null,
) {
  if (repository === null)
    return {
      form: "not_linked" as const,
      line: "Link this app to its code to see what shipped before this",
      earlier: [],
    };
  const { firstPushAt, merges } = repository;
  const [newest, ...others] = merges.map(({ author, message, receivedAt }) => {
    const title = firstLine(message).replace(/^(.{100}).+$/su, "$1…");
    const by = `by ${firstLine(author)}`;
    return {
      msBefore: startedAt.getTime() - receivedAt.getTime(),
      title,
      titleAndAuthor: title ? `'${title}' ${by}` : by,
    };
  });
  if (!newest && !firstPushAt)
    return {
      form: "not_known" as const,
      line: "GitHub has not told us about any push to this repository yet, so we don't know what was merged before.",
      earlier: [],
    };
  const knownForMs = startedAt.getTime() - Number(firstPushAt);
  if (!newest && knownForMs < LOOK_BACK_MS)
    return {
      form: "not_known" as const,
      line: `GitHub first told us about this repository ${knownForMs < 0 ? "after this started, so we don't know what was merged before." : `${span(knownForMs)} before this started. No code was merged in between.`}`,
      earlier: [],
    };
  if (!newest)
    return {
      form: "none" as const,
      line: "No code merged in the 24 hours before this.",
      earlier: [],
    };
  const earlier = others.map(
    ({ titleAndAuthor, msBefore }) =>
      `Earlier: ${titleAndAuthor}, ${span(msBefore)} before.`,
  );
  if (newest.msBefore > MAY_BE_RELATED_FOR_MS)
    return {
      form: "last" as const,
      line: `Last code merged: ${span(newest.msBefore)} before this started.`,
      earlier,
    };
  return {
    form: "may_be_related" as const,
    line: `Code merged ${span(newest.msBefore)} before this started${newest.title ? ":" : ""} ${newest.titleAndAuthor}. It may be related.`,
    earlier,
  };
}

const firstLine = (text: string) => text.trim().split(/[\r\n]/)[0] ?? "";

function span(ms: number) {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return many(minutes, "minute");
  return many(Math.floor(minutes / 60), "hour");
}

function many(count: number, thing: string) {
  return `${String(count)} ${thing}${count === 1 ? "" : "s"}`;
}
