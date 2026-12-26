// Two-digit sectors of the North American Industry Classification System (NAICS). They say what kind of business a borrower is in.
export const NAICS: readonly [string, string][] = [
  ["11", "Agriculture, forestry, fishing and hunting"], ["21", "Mining, quarrying, and oil and gas extraction"], ["22", "Utilities"], ["23", "Construction"],
  ["31", "Manufacturing (31-33)"], ["32", "Manufacturing (31-33)"], ["33", "Manufacturing (31-33)"],
  ["42", "Wholesale trade"], ["44", "Retail trade (44-45)"], ["45", "Retail trade (44-45)"],
  ["48", "Transportation and warehousing (48-49)"], ["49", "Transportation and warehousing (48-49)"],
  ["51", "Information"], ["52", "Finance and insurance"], ["53", "Real estate and rental and leasing"],
  ["54", "Professional, scientific, and technical services"], ["55", "Management of companies and enterprises"],
  ["56", "Administrative and support and waste management and remediation services"], ["61", "Educational services"],
  ["62", "Health care and social assistance"], ["71", "Arts, entertainment, and recreation"], ["72", "Accommodation and food services"],
  ["81", "Other services (except public administration)"], ["92", "Public administration"],
];
export const naicsOk = (code: string): boolean => NAICS.some(([k]) => k === code);
/** The sector by its name, with the codes it covers: 31, 32 and 33 are one sector, as are 44 and 45, and 48 and 49. */
export const sectorName = (code: string | null | undefined): string => {
  const name = NAICS.find(([k]) => k === code)?.[1];
  if (!name) return code ? `${code} other sector` : "Not known";
  const range = /^(.*) \((\d\d-\d\d)\)$/.exec(name);
  return range ? `${range[2]} ${range[1]}` : `${code} ${name}`;
};
export const naicsName = (code: string | null | undefined): string => (code ? `${code} ${NAICS.find(([k]) => k === code)?.[1] ?? "other sector"}` : "Not known");
/** A made-up kind of business for a made-up practice customer, taken from its name. */
export function practiceSector(name: string): string {
  const words: [RegExp, string][] = [[/farm|orchard|ranch|dairy/i, "11"], [/build|roof|homes|construction|works co/i, "23"], [/brew|bakery|mill|print|paper|craft|metal/i, "31"], [/supply|wholesale/i, "42"],
    [/book|market|store|shop|motors|hardware|grocer/i, "45"], [/storage|apartment|property|center/i, "53"], [/law|design|office/i, "54"], [/dental|clinic|care|health/i, "62"], [/cafe|café|diner|kitchen|inn|lodge/i, "72"], [/solar|energy/i, "22"]];
  return words.find(([r]) => r.test(name))?.[1] ?? "81";
}
