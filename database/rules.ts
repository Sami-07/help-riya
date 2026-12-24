export const rules = {
  replyWaitSeconds: 10,
  secondsBetweenTries: [10, 60, 300, 1800],
  failuresInARowBeforePause: 3,
  triesPerDelivery: 5,
  secondsBetweenChecks: 60,
  secondsBetweenLaterChecks: 300,
  laterChecksAfterSeconds: 30 * 60,
  checkingStopsAfterSeconds: 3 * 24 * 60 * 60,
  openTriesPerApp: 3,
  openTriesInTotal: 33,
};
