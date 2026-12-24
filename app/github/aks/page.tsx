import { Suspense } from "react";
import { AksRunners } from "@/components/github/aks-runners";

export default function AksRunnersPage() {
  // The open tab is in the address.
  return (
    <Suspense>
      <AksRunners />
    </Suspense>
  );
}
