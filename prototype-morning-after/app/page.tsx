import { Suspense } from "react";
import { Prototype } from "@/components/prototype";

export default function Page() {
  return (
    <Suspense fallback={null}>
      <Prototype />
    </Suspense>
  );
}
