import type { DeliveryState } from "database/client";
import { cn } from "cn";
import { TableCell, TableHead } from "@/components/ui/table";
import { StateWord } from "./state-word";

type App = { id: string; name: string };
export type Delivery = { state: DeliveryState; isSendingAgain: boolean };

/** With more, their columns do not fit on a laptop, so one column lists the apps of each event. */
const MOST_COLUMNS = Infinity;

export function AppHeads({ apps }: { apps: App[] }) {
  if (apps.length > MOST_COLUMNS)
    return <TableHead className="h-9 text-muted-foreground">Apps</TableHead>;
  return apps.map(({ id, name }) => (
    <TableHead
      key={id}
      className="h-9 max-w-40 truncate text-muted-foreground"
      title={name}
    >
      → {name}
    </TableHead>
  ));
}

export function AppCells({
  apps,
  deliveries,
}: {
  apps: App[];
  deliveries: Partial<Record<string, Delivery>>;
}) {
  if (apps.length > MOST_COLUMNS) {
    const sentTo = apps.flatMap(({ id, name }) => {
      const delivery = deliveries[id];
      return delivery ? [{ id, name, delivery }] : [];
    });
    return (
      <TableCell className="py-1.5 text-xs max-md:contents xl:min-w-88">
        <div className="flex flex-wrap gap-x-4 gap-y-1 max-md:contents">
          {sentTo.length === 0 && (
            <span className="text-muted-foreground max-md:hidden">
              not sent to any app
            </span>
          )}
          {sentTo.map(({ id, name, delivery }) => (
            <span
              key={id}
              className="flex max-w-80 items-center gap-2 max-md:order-1 max-md:col-start-2 max-md:max-w-none max-md:min-w-0 max-md:px-2 max-md:py-0.5"
            >
              <StateWord
                state={delivery.state}
                isSendingAgain={delivery.isSendingAgain}
              />
              <span
                className="min-w-0 truncate text-muted-foreground"
                title={name}
              >
                → {name}
              </span>
            </span>
          ))}
        </div>
      </TableCell>
    );
  }
  return apps.map(({ id, name }) => {
    const delivery = deliveries[id];
    return (
      <TableCell
        key={id}
        className={cn(
          "py-1.5 text-xs max-md:order-1 max-md:col-start-2 max-md:flex max-md:items-center max-md:gap-2 max-md:py-0.5",
          !delivery && "max-md:hidden",
        )}
      >
        {delivery ? (
          <StateWord
            state={delivery.state}
            isSendingAgain={delivery.isSendingAgain}
          />
        ) : (
          <span className="text-muted-foreground">not sent here</span>
        )}
        <span className="min-w-0 truncate text-muted-foreground md:hidden">
          → {name}
        </span>
      </TableCell>
    );
  });
}
