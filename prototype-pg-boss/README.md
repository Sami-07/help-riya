# Prototype: pg-boss as the delivery worker's queue

**Throwaway. Never merged. Not the product.**

This answers one question from ticket 25, "Does pg-boss fit our retry rules when tried for real?": can pg-boss be the queue for the delivery worker, with our own tables as the record, so that the two never disagree and the retry and recovery rules work as decided?

The verdict and the evidence are in the resolution comment on that ticket. This folder is the code and the printed output behind it.

## What is real and what is not

- Real: pg-boss 12.43.0, Prisma 7.10.1, and the Supabase Postgres from the project's `.env`.
- Played: Riya's apps. `apps.ts` is a small HTTP server on this machine with a switch per app (working, slow, too slow, failing).
- Shortened: the waiting times, so a case takes seconds. Every case prints the decided value next to the shortened one. The time pg-boss takes to give up on a job whose worker died is not shortened.

## Files

- `prisma/schema.prisma`: our tables, in the scratch schema `prototype_wipe_me`.
- `rules.ts`: the steps that change a pair: save an event, pause, resume, test, and Riya's controls.
- `worker.ts`: the program that sends events on. Its own process, so a case can kill it.
- `apps.ts`: the server that plays Riya's apps and writes down every request.
- `run.ts`: the cases, each printing what the apps received and what the tables say.
- `results/`: the printed output of the last full run, one file per case.
- `../prototype-pg-boss-prisma8/check.ts`: the one check done with Prisma 8.0.1. Its output is in `result.txt` beside it.

## Run it

From this folder, with the project's `.env` one level up:

```
pnpm install
pnpm prisma generate
pnpm prisma db push
pnpm cases
```

`pnpm cases 4 5` runs only those cases. A full run takes about 20 minutes from a machine that is far from the database.

## Clean up

Both scratch schemas can be dropped when this is no longer needed:

```sql
drop schema prototype_wipe_me cascade;
drop schema prototype_wipe_me_pgboss cascade;
```
