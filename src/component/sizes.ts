import { Array as Arr, type Option } from "effect";
import type { DropletSize } from "./digitalOceanApi/interface";

/** The cheapest size in the region with at least the CPUs and memory a worker asks for. Ties go to the smaller slug. */
export function cheapestSize(input: {
  readonly sizes: ReadonlyArray<DropletSize>;
  readonly region: string;
  readonly cpus: number;
  readonly memoryGib: number;
}): Option.Option<DropletSize> {
  const { sizes, region, cpus, memoryGib } = input;
  const fitting = sizes.filter((size) =>
    size.available && size.regions.includes(region) && size.vcpus >= cpus && size.memoryMib >= memoryGib * 1024);
  const sorted = [...fitting].sort((a, b) => a.priceHourly - b.priceHourly || a.slug.localeCompare(b.slug));
  return Arr.head(sorted);
}
