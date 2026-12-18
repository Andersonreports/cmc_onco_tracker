# Consolidated Excel (Run111.xlsx) – reverse-engineered mapping

Reference workbook: `docs/Run111.xlsx` (48 samples, run 108A, Surfseq 5000). Findings below were
verified programmatically against all 48 samples.

## Sheet overview

| Sheet | Layout | Formulas | Source of data |
|---|---|---|---|
| Standard AL | Header block rows 2-7, table header row 9, samples rows 10-57 (cols A-H, optional I note) | none | Wet Lab sample sheet (input of the whole process) |
| Sample-Info | 2-row merged header (rows 1-2), samples rows 3-50, cols A-M | none | Standard AL **+ external info** (see gaps) |
| Fastp | Title row 1, group header row 2 (E2:H2 BEFORE, I2:L2 AFTER), col header row 3, samples rows 4-51 | H and L (Total Data) | Fastp text-summary values per sample (external) |
| HS-Metrices | Rows = metrics (rows 5-54), columns B.. = samples (header row 4); rows 1-3 merged banners per 5-sample group | B37.. `=100-(B38*100)` ; row 55 static | Picard HsMetrics per sample (external) |
| Checklist | Header row 1, samples rows 2-49, cols A-O | **none (all static values)** | Pure join of the other sheets |

## Sample ordering
* Standard AL: sequencer/plate order (LIB-01..08 per pool).
* Sample-Info, Fastp, Checklist: **sorted ascending by numeric Gen_ID** (`spik_5318` ... `spik_5365`).
  Identical order in all three sheets.
* HS-Metrices columns: a *third* order (Picard output order: 706-LIB-01..06, 704-LIB-04, 703-LIB-07...).
  Must be matched by Sample_ID, never by position.
* Same 48 Sample_IDs in all five sheets, no duplicates.

## Standard AL -> Sample-Info (verified 48/48)
| Sample-Info | Source |
|---|---|
| A S.No | running 1..N in Sample-Info order |
| B Sample_ID | Standard AL col C "Sample ID-GS" (e.g. AND-TP-706-LIB-01) |
| C Sample_Name | Standard AL col B "Sample ID" (patient name) |
| D Description | Standard AL col H "Anderson ID" (e.g. MGL0000000208) |
| E Gen_ID | **not in Standard AL** |
| F Test | **not in Standard AL** (Standard AL col I only holds the note "Point Mutation testing" on 2 rows) |
| G Client | **not in Standard AL** |
| H Gender_TRF | **not in Standard AL** (blank for some samples) |
| I Gender_IGV | **not in Standard AL** (IGV visual check) |
| J ITDose status | empty in Run111 |
| K/L Repeat Expansion Results / Invalid Genotype | **not in Standard AL** |
| M Date | **not in Standard AL** |

## Fastp
* A S.No, B Sample_ID, C Sample_Name, D Genid = copied from Sample-Info (same row order).
* E/I NUMBER OF READS: text `"103.797322 M"` (before / after). F/J SIZE OF READS: text `"150bp"`.
  G/K Q30: text `"(96.632291%)"`. These look like values pasted from the fastp summary
  (total reads / read1 mean length / Q30 bases) – **raw fastp file format not established**.
* H (before) = `ROUND(VALUE(SUBSTITUTE(SUBSTITUTE(E4," M",""),".",""))*VALUE(SUBSTITUTE(F4,"bp",""))/10^9,2)&" GB"`
* L (after)  = same formula on **I** (reads) but multiplies by **F** (the BEFORE read size), not J.
  Verified: every row of Run111 does this and the Checklist "After Data" matches it (e.g. row 4:
  103320878 x 150 / 1e9 = 15.5 GB, whereas J4 = 144bp would give 14.88). Looks like an existing
  quirk/bug in the template; to be confirmed before reproducing.
* Formula note: removing the "." assumes exactly 6 decimals in the reads value.

## Checklist (verified 48/48, no formulas)
| Checklist | Source |
|---|---|
| A S.No | 1..N |
| B Anderson_ID | Sample-Info D (Description) |
| C Sample_Name | Sample-Info C |
| D Test | Sample-Info F |
| E TAT | empty in Run111 (no source found) |
| F Gen_ID | Sample-Info E |
| G Gender_TRF / H Gender_IGV | Sample-Info H / I (copied verbatim, blanks stay blank) |
| I Before Data | Fastp H (computed value) |
| J After Data | Fastp L (computed value) |
| K Q30 | Fastp K (AFTER Q30 string) |
| L 1X | HS-Metrices row 38 PCT_TARGET_BASES_1X for that Sample_ID |
| M 20X | HS-Metrices row 41 PCT_TARGET_BASES_20X |
| N itdose status | empty in Run111 (Sample-Info J) |
| O Repeat Expansion | Sample-Info K ("Results") |

## HS-Metrices
* Rows 5-54 = Picard HsMetrics fields in fixed order (GENOME_SIZE ... GC_DROPOUT); values are
  unrounded numbers as emitted by Picard. Row 37 PCT_TARGET_BASES_0X is the only formula
  (`=100-(X38*100)`). Row 55 "Tota Data Generated" (sic) = Fastp After Data (L) as static text.
* Row 4 holds Sample_ID; rows 1-3 are repeated banner text, merged in groups of 5 columns (B:F, G:K, L:P),
  later columns are unmerged copies.
* HS TOTAL_READS equals the Fastp AFTER read count (e.g. 103320878).

## Gaps that cannot be derived from the workbook / existing code
1. Source of Gen_ID, Test, Client, Gender_TRF, Gender_IGV, Repeat Expansion (Results + Invalid
   Genotype), Date, TAT, ITDose status.
2. Raw input format of the Fastp numbers and of the Picard HS metrics.
3. The Fastp "After Data" size-of-reads quirk (uses BEFORE size).
4. Why Sample-Info is sorted by Gen_ID (assumed, consistent for 48/48).
