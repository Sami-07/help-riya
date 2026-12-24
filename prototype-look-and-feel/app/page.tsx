import { Suspense } from "react";
import { PageLoading } from "@/components/page-loading";
import { Prototype } from "@/components/prototype";

export default function Page() {
  return (
    <Suspense fallback={<PageLoading />}>
      <Prototype />
    </Suspense>
  );
}
