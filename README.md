# Healthcare API Assessment – Node.js Solution

This repository contains a complete, production‑ready script that:
- Fetches all patients from the paginated DemoMed API
- Handles rate limiting (429) and intermittent failures (500/503) with retries + jitter
- Normalizes inconsistent data (e.g., strings like `"120/80"`, `"101.2°F"`, `"TEMP_ERROR"`)
- Computes **risk scores** (Blood Pressure + Temperature + Age)
- Builds the three required alert lists
- **Submits** the results to the assessment API

## Quick Start

**Requirements:** Node.js 18+ (built‑in `fetch`).

1. Install dependencies (none required).
2. Copy `.env.example` to `.env` and set your key:
   ```bash
   cp .env.example .env
   # edit .env → API_KEY=ak_xxx  (paste the key from the assessment page)
   ```
3. Run in **dry run** mode (prints payload without submitting):
   ```bash
   node index.mjs --dry
   ```
4. Run and **submit**:
   ```bash
   node index.mjs
   ```

### Options
- `--limit <n>`  : Page size (default 5, max 20 per API docs)
- `--page <n>`   : Start page (default 1)
- `--dry`        : Do not POST the results, only print the JSON payload
- `--base <url>` : Override base URL (default: `https://assessment.ksensetech.com/api`)

## Files
- `index.mjs`       : Main script
- `.env.example`    : Sample environment config
- `README.md`       : This file

---

### Notes on Scoring (from prompt)

**Blood Pressure Risk** (use the higher stage if systolic vs diastolic disagree):
- Normal: Systolic < 120 **AND** Diastolic < 80 → 0
- Elevated: Systolic 120–129 **AND** Diastolic < 80 → 1
- Stage 1: Systolic 130–139 **OR** Diastolic 80–89 → 2
- Stage 2: Systolic ≥ 140 **OR** Diastolic ≥ 90 → 3
- Invalid/Missing → 0 and mark patient as data quality issue

**Temperature Risk**
- Normal (≤ 99.5°F) → 0
- Low Fever (99.6–100.9°F) → 1
- High Fever (≥ 101.0°F) → 2
- Invalid/Missing → 0 and mark data quality issue

**Age Risk**
- < 40 → 0
- 40–65 (inclusive) → 1
- > 65 → 2
- Invalid/Missing → 0 and mark data quality issue

**Totals**
- **High‑risk patients**: total score ≥ 4
- **Fever patients**: temperature ≥ 99.6°F
- **Data quality issues**: any invalid/missing field among BP, Temp, Age

---

### Implementation Details

- Retries with exponential backoff + jitter for HTTP 429 / 500 / 503.
- Pagination via `?page=1&limit=5` until `pagination.hasNext === false`.
- ID extraction supports `id`, `patientId`, or `patient_id` (first non‑empty string).
- Robust parsers accept:
  - BP as separate `systolic/diastolic` numbers, a combined string like `"120/80"`, or nested in `vitals.bp` etc.
  - Temperature in `temp`, `temperature`, `temperatureF`, `vitals.tempF` (strings like `"101.2°F"` normalized).
  - Age in `age`, numeric string, or derived from `dob` (YYYY‑MM‑DD).
- If **any** vital is invalid/missing for a patient, their ID is included in `data_quality_issues`.

Good luck!
