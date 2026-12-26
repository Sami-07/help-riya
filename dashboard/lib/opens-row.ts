/** Whether a click on a row opens it. With a key held she wants a new tab or window, which only the link itself gives. */
export const opensRow = ({
  isOnControl,
  hasMarkedText,
  ctrlKey,
  metaKey,
  shiftKey,
}: {
  isOnControl: boolean;
  hasMarkedText: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) => !(isOnControl || hasMarkedText || ctrlKey || metaKey || shiftKey);
