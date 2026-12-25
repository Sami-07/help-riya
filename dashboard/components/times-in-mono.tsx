/** The words, with each time of day in the type that times have. */
export const TimesInMono = ({ children }: { children: string }) =>
  children.split(/(\b\d{2}:\d{2}\b)/).map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} className="font-mono">
        {part}
      </span>
    ) : (
      part
    ),
  );
