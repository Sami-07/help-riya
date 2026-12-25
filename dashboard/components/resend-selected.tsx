"use client";

import type { Selection } from "database/resend";
import { useState, useTransition } from "react";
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
import { countResendable, resendEvents } from "@/lib/actions";
import { count } from "@/lib/count";
import { WorkingButton } from "./working-button";

type Question = Awaited<ReturnType<typeof countResendable>> & {
  selection: Selection;
};

const list = new Intl.ListFormat("en-GB");

/** Asks how many events go to each app, and then sends exactly those. */
export function ResendSelected({
  number,
  selection,
  onSent,
}: {
  number: number;
  selection: Selection;
  onSent: () => void;
}) {
  const [question, setQuestion] = useState<Question>();
  const [isOpen, setIsOpen] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [isCounting, startCounting] = useTransition();
  const [isSending, startSending] = useTransition();
  const { apps = [], finishedUpTo } = question ?? {};
  const asked = apps.reduce((sum, app) => sum + app.count, 0);

  const ask = () => {
    startCounting(async () => {
      setProblem(undefined);
      try {
        const counted = await countResendable(selection);
        setQuestion({ ...counted, selection });
        setIsOpen(true);
      } catch {
        setProblem("No answer came back. Try again.");
      }
    });
  };
  const send = () => {
    if (!question || !finishedUpTo) return;
    startSending(async () => {
      setProblem(undefined);
      try {
        const resent = await resendEvents(question.selection, finishedUpTo);
        if (resent === asked) {
          setIsOpen(false);
          onSent();
        } else {
          setQuestion(undefined);
          setProblem(
            `${count(resent, "event")} re-sent. The other ${String(asked - resent)} had changed in the meantime.`,
          );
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
          size="sm"
          isWorking={isCounting}
          workingText="Counting"
          onClick={ask}
        >
          Re-send {number.toLocaleString("en-IN")}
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
          if (!isSending) setIsOpen(open);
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
                "Events that are still on their way, or turned off for an app, are left out."}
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
                onClick={send}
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
