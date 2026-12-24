/** Server-only: list prices of Azure VM sizes, from Azure's public price list (no sign-in; only the size and region are sent). */
import { memoize } from "@/lib/github/client";
import { VM_SIZE_RE } from "@/lib/runner/fleet-plan";
import type { VmPrice } from "./types";

const API = "https://prices.azure.com/api/retail/prices";
const DAY_MS = 24 * 60 * 60_000;
const TIMEOUT_MS = 10_000;
const REGION_RE = /^[a-z0-9]{2,40}$/;

export interface PriceItem {
  productName: string;
  skuName: string;
  retailPrice: number;
  unitOfMeasure: string;
}

/** The Linux prices; Azure lists Windows, Spot and Low Priority under the same size. */
export function pickPrices(items: PriceItem[]): VmPrice {
  const linux = items.filter((i) => i.unitOfMeasure === "1 Hour" && !i.productName.includes("Windows") && !i.skuName.includes("Low Priority"));
  const price = (spot: boolean) => linux.find((i) => i.skuName.includes("Spot") === spot)?.retailPrice ?? null;
  return { regular: price(false), spot: price(true) };
}

export async function getVmPrice(size: string, region: string): Promise<VmPrice> {
  if (!VM_SIZE_RE.test(size) || !REGION_RE.test(region)) throw new Error("That is not a valid size or region.");
  return memoize(`vm-price:${region}/${size}`, DAY_MS, async () => {
    const filter = `armSkuName eq '${size}' and armRegionName eq '${region}' and priceType eq 'Consumption'`;
    const res = await fetch(`${API}?$filter=${encodeURIComponent(filter)}`, { signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) throw new Error(`Azure's price list answered HTTP ${res.status}.`);
    return pickPrices(((await res.json()) as { Items: PriceItem[] }).Items);
  });
}
