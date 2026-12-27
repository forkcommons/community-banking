// The bank prime loan rate, for the 15-year table of a home equity line (12 CFR 1026.40(d)(12)(xi)).
// Source: Board of Governors of the Federal Reserve System, H.15 release, series MPRIME (bank prime loan rate, monthly), as served by
// https://fred.stlouisfed.org/graph/fredgraph.csv?id=MPRIME . Read on 2026-12-26. The value of January of each year.
export const PRIME_SOURCE = "Federal Reserve H.15, bank prime loan rate (series MPRIME), January of each year, read on 2026-12-26";
export const PRIME_SOURCE_ES = "Federal Reserve H.15, tasa preferencial bancaria (serie MPRIME), enero de cada año, leída el 2026-12-26";
export const PRIME: readonly (readonly [year: string, percent: string])[] = [["2012", "3.25"], ["2013", "3.25"], ["2014", "3.25"], ["2015", "3.25"], ["2016", "3.50"], ["2017", "3.75"], ["2018", "4.50"], ["2019", "5.50"], ["2020", "4.75"], ["2021", "3.25"], ["2022", "3.25"], ["2023", "7.50"], ["2024", "8.50"], ["2025", "7.50"], ["2026", "6.75"]];
