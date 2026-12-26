"use client";

import type { Selection } from "database/resend";
import {
  createContext,
  useContext,
  useState,
  useTransition,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cancelResend, countResendable, resendCounted } from "@/lib/actions";
import { count } from "@/lib/count";
import { goesWithoutQuestion } from "@/lib/ticks";
import { WorkingButton } from "./working-button";

type Question = Exclude<Awaited<ReturnType<typeof countResendable>>, string>;

const list = new Intl.ListFormat("en-GB");
const inIndia = (number: number) => number.toLocaleString("en-IN");

const KeepNote = createContext<((note: string | undefined) => void) | null>(
  null,
);

/** Keeps the answer to a re-send in view. The row with the button goes away once none of its events is stuck. */
export function KeepResendNote({ children }: { children: ReactNode }) {
  const [note, setNote] = useState<string>();
  return (
    <KeepNote value={setNote}>
      {note && (
        <p role="alert" className="text-sm text-trouble">
          {note}
        </p>
      )}
      {children}
    </KeepNote>
  );
}

/**
 * Asks how many events go to each app, and then sends exactly those. Without `alwaysAsks` one event alone goes out
 * without the question.
 */
export function ResendSelected({
  number,
  ticked = number,
  selection,
  onSent,
  alwaysAsks = false,
  size = "sm",
  children = `Re-send ${number.toLocaleString("en-IN")}`,
}: {
  /** The events that go to one app or more. */
  number: number;
  /** All that she ticked, also the ones that cannot go. */
  ticked?: number;
  selection: Selection;
  onSent?: () => void;
  alwaysAsks?: boolean;
} & Pick<ComponentProps<typeof Button>, "size" | "children">) {
  const [question, setQuestion] = useState<Question>();
  const [isOpen, setIsOpen] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [isCounting, startCounting] = useTransition();
  const [isSending, startSending] = useTransition();
  const keepNote = useContext(KeepNote);
  const { apps = [] } = question ?? {};
  const asked = apps.reduce((sum, app) => sum + app.count, 0);
  const leavesSomeOut = asked === 0 || apps.some(({ count }) => count < ticked);
  const paused = apps.flatMap(({ app }) =>
    app.isPausedByOwner ? [app.name] : [],
  );
  const aboutPaused =
    paused.length > 0
      ? ` You paused ${list.format(paused)}. We send ${paused.length === 1 ? "it" : "them"} nothing until you press Resume.`
      : "";

  const ask = () => {
    startCounting(async () => {
      setProblem(undefined);
      keepNote?.(undefined);
      try {
        const answer = await countResendable(selection);
        if (typeof answer === "string") setProblem(answer);
        else {
          setQuestion(answer);
          if (!alwaysAsks && goesWithoutQuestion(ticked, answer.apps))
            send(answer.id, 1);
          else setIsOpen(true);
        }
      } catch {
        setProblem("No answer came back. Try again.");
      }
    });
  };
  const close = () => {
    setIsOpen(false);
    if (!question) return;
    // The worker clears the ones that this does not reach.
    cancelResend(question.id).catch(() => undefined);
  };
  const send = (questionId: string, asked: number) => {
    startSending(async () => {
      setProblem(undefined);
      try {
        const resent = await resendCounted(questionId);
        onSent?.();
        const note = `${inIndia(resent)} of ${inIndia(asked)} re-sent. The other ${inIndia(asked - resent)} had been re-sent already or had changed in the meantime.${aboutPaused}`;
        if (resent === asked) setIsOpen(false);
        else if (keepNote) {
          setIsOpen(false);
          keepNote(note);
        } else {
          setQuestion(undefined);
          setProblem(note);
        }
      } catch {
        setProblem(
          "No answer came back, so some of these may not be re-sent. Look at the list before you try again.",
        );
      }
    });
  };

  return (
    <>
      {number > 0 && (
        <WorkingButton
          size={size}
          isWorking={isCounting || (isSending && !isOpen)}
          workingText={ticked === 1 && !alwaysAsks ? "Re-sending" : "Counting"}
          onClick={ask}
        >
          {children}
        </WorkingButton>
      )}
      {problem && !isOpen && (
        <span role="alert" className="text-trouble">
          {problem}
        </span>
      )}
      <Dialog
        open={isOpen}
        onOpenChange={(open) => {
          if (!open && !isSending) close();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="pr-8 leading-snug break-words">
              {asked > 0
                ? `Re-send ${list.format(apps.map((one) => `${count(one.count, "event")} to ${one.app.name}`))}?`
                : problem
                  ? "Not all of them were re-sent"
                  : "None of these can be re-sent"}
            </DialogTitle>
            <DialogDescription>
              {asked > 0 &&
                "Each one goes back into normal sending with a fresh 5 tries. It keeps the same event ID, so the app can skip any it has already handled. "}
              {!problem &&
                leavesSomeOut &&
                "Events that are still on their way, or turned off for an app, are left out."}
              {!problem && aboutPaused}
            </DialogDescription>
          </DialogHeader>
          {problem && (
            <p role="alert" className="text-trouble">
              {problem}
            </p>
          )}
          <DialogFooter>
            <DialogClose
              disabled={isSending}
              render={<Button variant="outline" />}
            >
              {asked > 0 ? "Cancel" : "Close"}
            </DialogClose>
            {asked > 0 && (
              <WorkingButton
                isWorking={isSending}
                workingText="Re-sending"
                onClick={() => {
                  if (question) send(question.id, asked);
                }}
              >
                {/* With more apps the sum counts an event once for each. */}
                Re-send {apps.length === 1 && count(asked, "event")}
              </WorkingButton>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
