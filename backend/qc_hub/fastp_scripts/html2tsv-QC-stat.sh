#!/usr/bin/env bash
set -Eeuo pipefail

# Convert Fastp HTML reports in one folder into a single TSV summary.
# Usage: bash html2tsv-QC-stats-with-total-data.sh [HTML_FOLDER] [OUTPUT.tsv]

INPUT_DIR="${1:-.}"
OUTPUT_NAME="${2:-Fastp_QC_Total_Data.tsv}"

if [[ ! -d "$INPUT_DIR" ]]; then
  echo "ERROR: Folder not found: $INPUT_DIR" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "ERROR: python3 is required but was not found." >&2
  exit 1
fi

# Use a temporary working directory; original HTML files are not modified.
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

OUTPUT_PATH="$INPUT_DIR/$OUTPUT_NAME"

# Extract a value from the text-only version of a Fastp report.
# Handles both "label: value" and "label value" text layouts.
extract_value() {
  local text_file="$1"
  local label="$2"
  local occurrence="$3"  # first or last
  local line

  if [[ "$occurrence" == "first" ]]; then
    line="$(grep -iF "$label" "$text_file" | head -n 1 || true)"
  else
    line="$(grep -iF "$label" "$text_file" | tail -n 1 || true)"
  fi

  [[ -n "$line" ]] || return 1

  printf '%s\n' "$line" | awk -v label="$label" 'BEGIN{IGNORECASE=1}
    {
      if (index($0, ":") > 0) {
        sub(/^.*:/, "")
      } else {
        sub(".*" label "[[:space:]]*", "")
      }
      gsub(/^[[:space:]]+|[[:space:]]+$/, "")
      gsub(/&nbsp;/, " ")
      print
    }'
}

# Extract only the Q30 percentage from a Fastp Q30 metric.
# Example: "Q30 bases: 12.3 G (96.7%)" -> "96.7%"
parse_q30_percentage() {
  local text_file="$1"
  local occurrence="$2"  # first or last
  local line

  if [[ "$occurrence" == "first" ]]; then
    line="$(grep -iF 'Q30 bases' "$text_file" | head -n 1 || true)"
  else
    line="$(grep -iF 'Q30 bases' "$text_file" | tail -n 1 || true)"
  fi

  [[ -n "$line" ]] || return 1
  python3 - "$line" <<'PYQ30'
import re, sys
line = sys.argv[1]
pct = re.search(r'([0-9]+(?:\.[0-9]+)?)\s*%', line)
if not pct:
    raise SystemExit(1)
print(pct.group(1) + '%')
PYQ30
}

# Keep one read length when Fastp HTML repeats the same value for paired reads.
# Examples: "150bp, 150bp" -> "150bp" and "145 bp, 145 bp" -> "145 bp".
normalize_read_length() {
  local raw="$1"
  python3 - "$raw" <<'PYLEN'
import re, sys
value = sys.argv[1].strip()
match = re.search(r'([0-9]+(?:\.[0-9]+)?)\s*(bp)?', value, re.I)
if not match:
    raise SystemExit(f"Cannot understand read length: {value!r}")
number = match.group(1)
unit = match.group(2) or 'bp'
print(f"{number}{unit}")
PYLEN
}

# Convert a reads value (normally in M) and read length (bp) to GB.
# Formula: reads-in-millions * read-length-bp / 1000.
calculate_gb() {
  local reads="$1"
  local read_length="$2"
  python3 - "$reads" "$read_length" <<'PY'
import re, sys
reads_text, length_text = sys.argv[1], sys.argv[2]

def number_and_unit(value):
    value = value.strip().replace(',', '').replace(' ', '')
    match = re.fullmatch(r'([0-9]*\.?[0-9]+)([KkMmGg]?)', value)
    if not match:
        raise ValueError(f"Cannot understand reads value: {value!r}")
    number = float(match.group(1))
    unit = match.group(2).upper()
    multiplier = {'': 1, 'K': 1e-3, 'M': 1, 'G': 1e3}[unit]
    return number * multiplier

reads_millions = number_and_unit(reads_text)
length_match = re.search(r'[0-9]*\.?[0-9]+', length_text.replace(',', ''))
if not length_match:
    raise ValueError(f"Cannot understand read length: {length_text!r}")
read_length_bp = float(length_match.group())
print(f"{reads_millions * read_length_bp / 1000:.2f} GB")
PY
}

shopt -s nullglob
html_files=("$INPUT_DIR"/*.html "$INPUT_DIR"/*.HTML)
if (( ${#html_files[@]} == 0 )); then
  echo "ERROR: No .html reports found in: $INPUT_DIR" >&2
  exit 1
fi

# Two-level TSV header: Genid, BEFORE FASTP group, and AFTER FASTP group.
# TSV cannot create merged/colored cells, but Excel will display these as two header rows.
printf 'Genid\tBEFORE FASTP\t\t\t\tAFTER FASTP\t\t\t\n' > "$OUTPUT_PATH"
printf '\tNUMBER OF READS\tSIZE OF READS\tQ30\tTOTAL DATA GENERATED\tNUMBER OF READS\tSIZE OF READS\tQ30\tTOTAL DATA GENERATED\n' >> "$OUTPUT_PATH"

processed=0
failed=0

for html_file in "${html_files[@]}"; do
  sample="$(basename "$html_file")"
  sample="${sample%.*}"
  # Remove the Fastp suffix so the output contains only the Genid.
  sample="${sample%_fastp}"
  text_file="$TMP_DIR/report.txt"

  # Strip HTML tags, as in the original workflow.
  sed -e 's/<[^>]*>/ /g' "$html_file" > "$text_file"

  if ! reads_before="$(extract_value "$text_file" 'total reads' first)" || \
     ! length_before="$(extract_value "$text_file" 'mean length before filtering' first)" || \
     ! reads_after="$(extract_value "$text_file" 'total reads' last)" || \
     ! length_after="$(extract_value "$text_file" 'mean length after filtering' last)"; then
    echo "WARNING: Required Fastp metrics not found in: $html_file (skipped)" >&2
    ((failed+=1))
    continue
  fi

  # Fastp may show the same read length twice (e.g. 150bp, 150bp).
  # Store it once in the TSV: one Before size and one After size.
  if ! length_before="$(normalize_read_length "$length_before")" || \
     ! length_after="$(normalize_read_length "$length_after")"; then
    echo "WARNING: Could not normalize read length for: $html_file (skipped)" >&2
    ((failed+=1))
    continue
  fi

  if ! q30_before="$(parse_q30_percentage "$text_file" first)" || \
     ! q30_after="$(parse_q30_percentage "$text_file" last)"; then
    echo "WARNING: Q30 metric could not be parsed in: $html_file (skipped)" >&2
    ((failed+=1))
    continue
  fi
  q30_pct_before="$q30_before"
  q30_pct_after="$q30_after"

  if ! total_before="$(calculate_gb "$reads_before" "$length_before")" || \
     ! total_after="$(calculate_gb "$reads_after" "$length_after")"; then
    echo "WARNING: Could not calculate total data for: $html_file (skipped)" >&2
    ((failed+=1))
    continue
  fi

  # Q30 percentages are written as plain values (e.g. 96.37%), without brackets.
  q30_pct_before="${q30_pct_before//\(/}"
  q30_pct_before="${q30_pct_before//\)/}"
  q30_pct_after="${q30_pct_after//\(/}"
  q30_pct_after="${q30_pct_after//\)/}"

  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$sample" "$reads_before" "$length_before" "$q30_pct_before" "$total_before" \
    "$reads_after" "$length_after" "$q30_pct_after" "$total_after" >> "$OUTPUT_PATH"

  ((processed+=1))
done

if (( processed == 0 )); then
  echo "ERROR: No reports could be processed. Check the Fastp HTML format and metric labels." >&2
  rm -f "$OUTPUT_PATH"
  exit 1
fi

echo "Completed: $OUTPUT_PATH"
echo "Processed: $processed report(s); skipped: $failed report(s)."
