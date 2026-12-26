export const rules = {
  // Must never be above Vercel's own "4.5 MB". Its docs give no byte count, so this is the smaller reading on purpose.
  largestEventBytes: 4_500_000,
  replyWaitSeconds: 10,
  secondsBetweenTries: [10, 60, 300, 1800],
  failuresInARowBeforePause: 3,
  triesPerDelivery: 5,
  secondsBetweenChecks: 60,
  secondsBetweenLaterChecks: 300,
  laterChecksAfterSeconds: 30 * 60,
  checkingStopsAfterSeconds: 3 * 24 * 60 * 60,
  // Each step has to be saved well within the 5 seconds a save may take.
  deliveriesPerCatchUpStep: 1_000,
  // The dashboard turns a route off in such steps. When it stops in the middle, the worker does the rest.
  secondsBeforeWorkerClears: 30,
  openTriesPerApp: 3,
  openTriesInTotal: 33,
  secondsPerMinuteOfWait: 60,
  secondsBetweenReminders: 24 * 60 * 60,
  secondsBetweenStuckMessages: 24 * 60 * 60,
  ownerPauseMessageAfterSeconds: 60 * 60,
  // Of one account. The seconds are counted from the first of them.
  emailsPerAccount: 20,
  emailCountStartsAgainAfterSeconds: 24 * 60 * 60,
  secondsBetweenLooksForMessages: 10,
  // Longer than a request to Resend can take, so the same email is not asked for twice at once.
  askResendAgainAfterSeconds: 30,
  // Resend forgets an idempotency key after 24 hours, and would then send the email a second time.
  stopAskingResendAfterSeconds: 23 * 60 * 60,
  // All events of a very large account would take longer than one query may.
  eventsCountedAtOnce: 10_000,
  resendQuestionClearedAfterSeconds: 24 * 60 * 60,
  testAppSlowSeconds: 5,
  testAppTooSlowSeconds: 15,
  // We never wait less than our usual minute, so a shorter one would show nothing.
  testAppWaitsSeconds: [90, 180, 600],
  // An open page reads them all again every 5 seconds.
  testAppLinesAtMost: 1_000,
  eventsListedAtMost: 1_000,
  // A send is over within 10 seconds, whatever the receiver does.
  testSendStoppedAfterSeconds: 15,
};
