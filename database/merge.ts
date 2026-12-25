import type { Merge, Prisma, PrismaClient } from "./generated/client.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAY_BE_RELATED_FOR_MS = 30 * MINUTE_MS;
const LOOK_BACK_MS = 24 * HOUR_MS;
const MOST_MERGES_SHOWN = 3;

type SeenRepository = {
  githubId: number;
  fullName: string;
  mainBranch: string;
  merge: Pick<Merge, "author" | "message" | "githubDeliveryId"> | null;
};

/** Saves the repository a GitHub event is about, if it is new, and the merge, if the event is one. */
export async function saveRepository(
  tx: Prisma.TransactionClient,
  event: { id: string; accountId: string; receivedAt: Date },
  { githubId, fullName, mainBranch, merge }: SeenRepository,
) {
  const { accountId, receivedAt } = event;
  const where = { accountId_githubId: { accountId, githubId } };
  // Not an upsert: its lock would make all events of a repository wait for each other.
  let repository = await tx.repository.findUnique({ where });
  if (!repository) {
    await tx.repository.createMany({
      data: {
        accountId,
        githubId,
        fullName,
        mainBranch,
        firstSeenAt: receivedAt,
      },
      skipDuplicates: true,
    });
    repository = await tx.repository.findUniqueOrThrow({ where });
  }
  if (repository.fullName !== fullName)
    await tx.repository.update({ where, data: { fullName } });
  if (merge)
    await tx.merge.createMany({
      data: {
        ...merge,
        repositoryId: repository.id,
        eventId: event.id,
        receivedAt,
      },
      skipDuplicates: true,
    });
}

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

/** What to show about the code merged before an outage of the account, counted back from the start that is shown with it. */
export async function findCodeLine(
  prisma: PrismaClient,
  accountId: string,
  outageId: string,
  start: "startedAt" | "failingSince",
) {
  const outage = await prisma.outage.findUnique({
    where: { id: outageId, app: { accountId } },
    include: { app: { include: { repository: true } } },
  });
  if (!outage) return null;
  const startedAt = outage[start];
  const { repository } = outage.app;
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

/** The words for the merges of the 24 hours before a start, the newest first, or for an app that is not linked. */
export function tellCode(
  startedAt: Date,
  repository: {
    firstSeenAt: Date;
    merges: Pick<Merge, "author" | "message" | "receivedAt">[];
  } | null,
) {
  if (repository === null)
    return {
      form: "not_linked" as const,
      line: "Link this app to its code to see what shipped before this",
      earlier: [],
    };
  const { firstSeenAt, merges } = repository;
  const [newest, ...others] = merges.map(({ author, message, receivedAt }) => {
    const title = firstLine(message).replace(/^(.{100}).+$/su, "$1…");
    const by = `by ${firstLine(author)}`;
    return {
      msBefore: startedAt.getTime() - receivedAt.getTime(),
      title,
      titleAndAuthor: title ? `'${title}' ${by}` : by,
    };
  });
  const knownForMs = startedAt.getTime() - firstSeenAt.getTime();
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
  if (newest.msBefore > MAY_BE_RELATED_FOR_MS)
    return {
      form: "last" as const,
      line: `Last code merged: ${span(newest.msBefore)} before this started.`,
      earlier: [],
    };
  return {
    form: "may_be_related" as const,
    line: `Code merged ${span(newest.msBefore)} before this started${newest.title ? ":" : ""} ${newest.titleAndAuthor}. It may be related.`,
    earlier: others
      .filter(({ msBefore }) => msBefore <= MAY_BE_RELATED_FOR_MS)
      .map(
        ({ titleAndAuthor, msBefore }) =>
          `Earlier: ${titleAndAuthor}, ${span(msBefore)} before.`,
      ),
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
