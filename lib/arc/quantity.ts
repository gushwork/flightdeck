/** Pure: Kubernetes' way of writing CPU and memory amounts → plain numbers. */
const CPU_UNITS: Record<string, number> = { "": 1000, m: 1, u: 1e-3, n: 1e-6 };
const MEMORY_UNITS: Record<string, number> = {
  "": 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, m: 1e-3,
};

function quantity(text: string | undefined, units: Record<string, number>): number {
  const m = /^(\d+(?:\.\d+)?)([A-Za-z]*)$/.exec(text ?? "");
  const unit = m ? units[m[2]] : undefined;
  return m && unit !== undefined ? Number(m[1]) * unit : 0;
}

/** "500m", "2" or "1234567n" → thousandths of a vCPU. */
export const cpuToMilli = (text: string | undefined): number => Math.round(quantity(text, CPU_UNITS));
/** "1Gi", "131072Ki" or "500M" → bytes. */
export const memoryToBytes = (text: string | undefined): number => Math.round(quantity(text, MEMORY_UNITS));
