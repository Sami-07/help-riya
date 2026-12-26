import { Prisma } from "./generated/client.ts";

const named = {
  app: { index: "App_accountId_name_key", words: "an app" },
  sender: { index: "Sender_accountId_name_key", words: "a sender" },
};

/** Its message is what she reads. */
export class NameTaken extends Error {
  constructor(what: keyof typeof named, name: string) {
    super(
      `You already have ${named[what].words} named ${name}. Choose another name.`,
    );
  }
}

/** For the `catch` of a save: turns the database's refusal of a name that the account has already into `NameTaken`. */
export const tellNameTaken =
  (what: keyof typeof named, name: string) =>
  (error: unknown): never => {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002" &&
      error.message.includes(named[what].index)
    )
      throw new NameTaken(what, name.trim());
    throw error;
  };
