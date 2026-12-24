import type { Config, Kind } from "./model.ts";
// docs/real-costs.md says which of these numbers have a source and which are our own choice.
export const CONFIGS: Record<Kind, Config> = {
  npo: {
    kind: "npo", name: "Larkspur Community Bank", short: "the nonprofit-owned bank", seed: 20261227, owner: "Larkspur Neighbors Fund",
    what: "A nonprofit, the Larkspur Neighbors Fund, owns all of this bank. It is a normal bank. It pays tax and serves everyone. Its profit stays in the bank or goes to the nonprofit.",
    people: { one: "Customer", many: "customers" }, accountCount: 7_600, capital: 27_000_000, deposits: 250_000_000,
    safeBonds: 80_000_000, cityBonds: 13_600_000, loans: 190_000_000, depositRate: 0.02, safeRate: 0.035, cityBondRate: 0.032,
    loanRate: 0.067, feesYear: 990_000, costYear: 6_920_000, lossYear: 240_000, allowance: 2_300_000, staff: 38,
  },
  city: {
    kind: "city", name: "Vista Verde Public Bank", short: "the city bank", seed: 20261224,
    what: "This one is an extra. The software is made for the other three. The city owns this bank and is its only depositor. It has no branches, no cash machines and no cards.",
    people: { one: "City fund", many: "city funds" }, accountCount: 8, capital: 25_000_000, deposits: 75_000_000,
    safeBonds: 46_000_000, cityBonds: 36_000_000, loans: 17_000_000, depositRate: 0.0357, safeRate: 0.0445, cityBondRate: 0.04,
    loanRate: 0.055, feesYear: 0, costYear: 3_000_000, lossYear: 170_000, allowance: 0, staff: 12,
  },
  bank: {
    kind: "bank", name: "Alder County Community Bank", short: "the community bank", seed: 20261225,
    what: "Local owners hold this bank. It serves families, farms and shops in and around Vista Verde.",
    people: { one: "Customer", many: "customers" }, accountCount: 4_800, capital: 18_900_000, deposits: 156_000_000,
    safeBonds: 38_000_000, cityBonds: 8_000_000, loans: 116_000_000, depositRate: 0.0187, safeRate: 0.036, cityBondRate: 0.032,
    loanRate: 0.0635, feesYear: 650_000, costYear: 4_850_000, lossYear: 110_000, allowance: 1_450_000, staff: 29,
  },
  cu: {
    kind: "cu", name: "Vista Verde Neighbors Credit Union", short: "the credit union", seed: 20261226,
    what: "The members own this credit union. Each member has one vote.",
    people: { one: "Member", many: "members" }, accountCount: 3_600, capital: 6_700_000, deposits: 42_900_000,
    safeBonds: 18_500_000, cityBonds: 0, loans: 26_000_000, depositRate: 0.01, safeRate: 0.037, cityBondRate: 0,
    loanRate: 0.066, feesYear: 380_000, costYear: 1_730_000, lossYear: 115_000, allowance: 200_000, staff: 10,
  },
};
