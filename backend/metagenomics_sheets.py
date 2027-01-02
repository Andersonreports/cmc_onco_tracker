"""Read sample records from a Google Sheet. Read-only; nothing is saved to disk.

The sheet must be viewable by anyone with its link. Row 1 of each tab holds the
team headings, row 2 the column names, and samples start on row 3.
"""
import difflib
import functools
import io
import json
import re
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
import xml.etree.ElementTree as ET
import zipfile
from datetime import date, datetime, timedelta

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"

# A sample's stage is the furthest step with something filled in: (name, columns that mark it)
STAGES = [
    ("Registered", []),
    ("Received", ["received date"]),
    ("Extraction", ["dna extraction"]),
    ("Library Preparation", ["samples received after extraction", "date of library prep", "date of sequencing",
                  "date of transfering data", "raw data sent date"]),
    ("Analysis", ["raw data received"]),
    # Bioinfo has entered a result and no report is released yet. The other sheets use "report prepared date".
    ("Final Review", ["fastqc/fastp (q30 score after fastp)", "secondary analysis"]),
    ("Report Released", ["report release"]),
]
RECEIVED, EXTRACTION, ANALYSIS, FINAL_REVIEW = 1, 2, 4, 5  # positions in STAGES
DATE_COLUMNS = {"tat", "received date", "dna extraction", "samples received after extraction",
                "date of library prep", "date of sequencing", "date of transfering data",
                "raw data received", "raw data sent date"}
NOT_DONE = {"", "na", "n/a", "no", "-", "pending", "not done"}
CACHE_SECONDS = 60
ID_COLUMN = "Sample / Patient ID"


def column_number(ref):
    number = 0
    for letter in re.match(r"[A-Z]+", ref)[0]:
        number = number * 26 + ord(letter) - 64
    return number


def read_workbook(payload):
    """Return [(tab name, {row: {column: (value, kind)}})], kind being text, number, percent or date."""
    book = zipfile.ZipFile(io.BytesIO(payload))
    xml = lambda name: ET.fromstring(book.read(name))
    shared = []
    if "xl/sharedStrings.xml" in book.namelist():
        shared = ["".join(t.text or "" for t in item.iter(NS + "t"))
                  for item in xml("xl/sharedStrings.xml").findall(NS + "si")]
    styles = xml("xl/styles.xml")
    custom = {f.get("numFmtId"): f.get("formatCode") for f in styles.iter(NS + "numFmt")}
    kinds = []
    for style in styles.find(NS + "cellXfs"):
        fmt = style.get("numFmtId", "0")
        code = re.sub(r'"[^"]*"|\[[^\]]*\]', "", custom.get(fmt, "")).lower()
        if 14 <= int(fmt) <= 22 or "y" in code or "d" in code:
            kinds.append("date")
        else:
            kinds.append("percent" if fmt in ("9", "10") or "%" in code else "number")

    targets = {r.get("Id"): r.get("Target") for r in xml("xl/_rels/workbook.xml.rels")}
    tabs = []
    for sheet in xml("xl/workbook.xml").iter(NS + "sheet"):
        target = targets[sheet.get(REL + "id")].lstrip("/")
        rows = {}
        page = xml(target if target.startswith("xl/") else "xl/" + target)
        for row in page.iter(NS + "row"):
            for cell in row.findall(NS + "c"):
                kind = cell.get("t", "n")
                raw = cell.findtext(NS + "v")
                if kind == "inlineStr":
                    value, kind = "".join(t.text or "" for t in cell.iter(NS + "t")), "text"
                elif raw is None:
                    continue
                elif kind == "s":
                    value, kind = shared[int(raw)], "text"
                elif kind == "n":
                    value, kind = float(raw), kinds[int(cell.get("s", 0))]
                else:
                    value, kind = raw, "text"
                if str(value).strip():
                    ref = cell.get("r")
                    rows.setdefault(int(re.search(r"\d+", ref)[0]), {})[column_number(ref)] = (value, kind)
        fill_merged(rows, [m.get("ref") for m in page.iter(NS + "mergeCell")])
        tabs.append((sheet.get("name"), rows))
    return tabs


def fill_merged(rows, ranges):
    """A cell merged down several rows applies to each of them. Headings are left alone."""
    for ref in ranges:
        first, _, last = ref.partition(":")
        column, top = column_number(first), int(re.search(r"\d+", first)[0])
        if not last or column_number(last) != column or top < 3 or column not in rows.get(top, {}):
            continue
        for number in range(top + 1, int(re.search(r"\d+", last)[0]) + 1):
            rows.setdefault(number, {})[column] = rows[top][column]


def run_number(cells):
    """"RUN134", "RUN 138 B" and the like, written the same way; "" if the row names no run."""
    for column in sorted(cells):
        match = re.fullmatch(r"\s*RUN[\s_-]*(\d+)\s*([A-Z]?)\s*", str(cells[column][0]), re.IGNORECASE)
        if match:
            return f"RUN {match[1]}{match[2].upper()}"
    return ""


def to_date(value, kind, swap):
    """A date from a date cell or from text typed as day-month-year, else None."""
    try:
        if kind == "date":
            found = date(1899, 12, 30) + timedelta(days=int(value))
            # A sheet set to US format reads a typed 05-03 (5 March) as May 3.
            if swap and found.day <= 12:
                found = date(found.year, found.day, found.month)
            return found
        match = re.fullmatch(r"(\d\d?)[-./](\d\d?)[-./](\d{4})", str(value).strip())
        return date(int(match[3]), int(match[2]), int(match[1])) if match else None
    except (ValueError, OverflowError):
        return None


def show(value, kind, is_date, swap):
    if is_date or kind == "date":
        found = to_date(value, kind, swap)
        if found:
            return found.strftime("%d-%m-%Y")
    if kind == "percent":
        return f"{value * 100:.2f}%"
    if isinstance(value, float):
        return str(int(value)) if value.is_integer() else f"{value:.10g}"
    return value.strip()


def category_of(test, config):
    return next((c for key, c in config.get("categories", {}).items() if key.lower() in test.lower()), "")


def type_name(value):
    """So that "Endometrial Tissue" and "ENDOMETRIAL  TISSUE" count as one."""
    return " ".join(value.upper().split())


def one_id(details):
    """Join the report sheet's "SAMPLE ID" and "Patient ID" columns into one.
    Returns the new details and the number; two different values are both kept."""
    names = {"sample id", "patient id"}
    values = [v for _, label, v in details if label.lower() in names and v.upper() not in ("", "-", "NA")]
    number = " / ".join(dict.fromkeys(values))
    joined, placed = [], False
    for group, label, value in details:
        if label.lower() not in names:
            joined.append([group, label, value])
        elif not placed:
            joined.append([group, ID_COLUMN, number])
            placed = True
    return joined, number


def reports_from(tabs, config):
    """Every sample in the report sheet. Tabs with an "Anderson ID" column in row 1 are read."""
    swap = config.get("swap_day_month", False)
    found = []
    for tab, rows in tabs:
        headers = {c: str(v).strip() for c, (v, _) in rows.get(1, {}).items()}
        columns = {" ".join(h.lower().split()): c for c, h in headers.items()}
        if "anderson id" not in columns:
            continue
        for number in sorted(n for n in rows if n > 1):
            cells = rows[number]
            get = lambda name: cells.get(columns.get(name), ("", "text"))
            text = lambda name: show(*get(name), False, swap)
            day = lambda *names: next((d.isoformat() for d in (to_date(*get(n), swap) for n in names) if d), "")
            if not (text("anderson id") or text("sample name")):
                continue
            released, link = text("report released"), text("report link")
            link = link if link.lower().startswith(("http://", "https://")) else ""
            done = released.lower() not in NOT_DONE or bool(link)
            test = text("category") or text("category os")
            received = day("sample received date")  # a registered date is not a received date
            raw, released_on = day("raw data received date"), day("report released")
            analysed, prepared = raw or day("report received data", "analysis date"), day("report prepared date")
            details, number_given = one_id([["Report sheet", headers[c], show(*cells.get(c, ("", "text")), False, swap)]
                                            for c in sorted(headers)])
            found.append({
                "id": f"r{len(found) + 1}",
                "tab": tab,
                "row": number,
                "sample_id": text("anderson id") or f"Row {number}",
                "sample_number": number_given,
                "name": text("sample name"),
                "client": text("panel name") or text("billed for"),
                "test": test,
                "sample_type": type_name(text("sample type given") or text("sample type")),
                "category": category_of(test, config),
                "stage": (len(STAGES) - 1 if done else FINAL_REVIEW if prepared else ANALYSIS if analysed
                          else RECEIVED if received else 0),
                "registered": day("registered date"),
                "prepared": prepared,
                "is_released": done,
                "released": released,
                "released_on": released_on,
                "report_link": link,
                "received": received,
                "due": day("expected report/raw data date"),
                "dates": [received, "", raw, released_on],
                "pool": "", "prep": "", "sequenced": "", "run": run_number(cells),
                "warnings": [],
                "details": details,
            })
    return found


@functools.lru_cache(maxsize=20000)
def id_key(value):
    return re.sub(r"[^A-Z0-9]", "", value.upper())


@functools.lru_cache(maxsize=20000)
def name_key(value):
    value = re.sub(r"\(.*?\)", "", value.upper()).strip()
    return re.sub(r"[^A-Z]", "", re.sub(r"^(MR|MRS|MS|MASTER|BABY|DR)\b\.?", "", value))


def cohort_of(tab):
    """The wet lab sheet's cohort for a sample found only in another sheet, going by its tab there."""
    name = tab.lower()
    return "Validation Samples" if "valid" in name else "Research Samples" if "research" in name else "Clinical Samples"


def combine(samples, others):
    """One list of all samples from both sheets, matched as is_same() says.

    Where several rows match, the name must pick out one row in each sheet; otherwise
    the rows are kept apart, so no report goes to the wrong sample."""
    matched = set()
    theirs = {sample["id"]: [r for r in others if is_same(sample, r)] for sample in samples}
    claims = {}  # {report row: the samples it matches}
    for sample in samples:
        for row in theirs[sample["id"]]:
            claims.setdefault(row["id"], []).append(sample)
    for sample in samples:
        candidates = theirs[sample["id"]]
        if not candidates:
            continue
        name = name_key(sample["name"])
        mine = {s["id"]: s for r in candidates for s in claims[r["id"]]}.values()
        if len(mine) > 1 or len(candidates) > 1:
            candidates = [r for r in candidates if name_key(r["name"]) == name]
            if len(candidates) != 1 or [name_key(s["name"]) for s in mine].count(name) != 1:
                sample["warnings"].append("This sample is on several rows and the name does not pick "
                                          "out one, so the report sheet row was not joined to it.")
                continue
        other = candidates[0]
        matched.add(other["id"])
        other["joined_to"] = sample["id"]
        if name_key(other["name"]) != name:
            sample["warnings"].append("The name in the report sheet differs for this Anderson ID.")
        # Not repeated when it is the sample number the raw data sheet already has.
        sample["details"] += [[g, label, "" if label == ID_COLUMN and v == sample["sample_number"] else v]
                              for g, label, v in other["details"]]
        sample["registered"] = sample["registered"] or other["registered"]
        sample["prepared"] = other["prepared"]
        if other["stage"] == FINAL_REVIEW and sample["stage"] < FINAL_REVIEW:
            sample["stage"] = FINAL_REVIEW
        if other["is_released"]:
            sample.update(stage=len(STAGES) - 1, released_on=other["released_on"],
                          report_link=other["report_link"])
            sample["dates"][-1] = other["released_on"]

    extra = [dict(r, tab=cohort_of(r["tab"]), source=r["tab"], only_in="report sheet")
             for r in others if r["id"] not in matched]
    return samples + extra


def samples_from(tabs, config):
    swap = config.get("swap_day_month", False)
    samples = []
    for tab, rows in tabs:
        groups, group = {}, ""
        headers = {c: str(v).strip() for c, (v, _) in rows.get(2, {}).items()}
        for column in sorted(headers):
            group = str(rows.get(1, {}).get(column, (group,))[0]).strip()
            groups[column] = group
        names = {c: " ".join(h.lower().split()) for c, h in headers.items()}
        columns = {name: c for c, name in names.items()}
        if "anderson id" not in columns:
            continue

        for number in sorted(n for n in rows if n > 2):
            cells = rows[number]
            get = lambda name: cells.get(columns.get(name), ("", "text"))
            text = lambda name: show(*get(name), name in DATE_COLUMNS, swap)
            when = lambda name: to_date(*get(name), swap)
            if not (text("anderson id") or text("name")):
                continue

            stage, warnings, previous = 0, [], None
            for index, (_, markers) in enumerate(STAGES):
                for name in markers:
                    value, kind = get(name)
                    if name in DATE_COLUMNS:
                        found = when(name)
                        done = found is not None
                        if found:
                            title = headers[columns[name]]
                            if found > date.today():
                                warnings.append(f"{title} is in the future.")
                            if previous and found < previous[1]:
                                warnings.append(f"{title} is earlier than {previous[0]}.")
                            previous = (title, found)
                        elif str(value).strip().lower() not in NOT_DONE:
                            warnings.append(f"{headers[columns[name]]} is not a date.")
                    else:
                        done = str(value).strip().lower() not in NOT_DONE
                    if done:
                        stage = index

            test = text("test name")
            category = category_of(test, config)
            received, due = when("received date"), when("tat")
            # When each team handed the sample on: received, wet lab, NGS (raw data sent), report.
            # "" where the sheet has no date.
            handed = when("date of transfering data") or when("raw data sent date") or when("raw data received")
            dates = [received, when("dna extraction"), handed, when("report release")]
            release, released_on = text("report release"), when("report release")
            samples.append({
                "id": len(samples) + 1,
                "tab": tab,
                "row": number,
                "sample_id": text("anderson id") or f"Row {number}",
                "sample_number": text("sample number"),
                "name": text("name"),
                "client": text("panel name") or text("client infromation") or text("client information"),
                "test": test,
                "sample_type": type_name(text("sample type")),
                "category": category,
                "stage": stage,
                "registered": "",
                "prepared": "",
                "dates": [d.isoformat() if d else "" for d in dates],
                "pool": text("pool-id"),
                "prep": (when("date of library prep") or "") and when("date of library prep").isoformat(),
                "sequenced": (when("date of sequencing") or "") and when("date of sequencing").isoformat(),
                "run": run_number(cells),
                "received": received.isoformat() if received else "",
                "due": due.isoformat() if due else "",
                "warnings": warnings,
                "released_on": released_on.isoformat() if released_on else "",
                "report_link": release if release.lower().startswith(("http://", "https://")) else "",
                "details": [[groups[c], headers[c],
                             show(*cells.get(c, ("", "text")), names[c] in DATE_COLUMNS, swap)]
                            for c in sorted(headers)],
            })
    return samples


def register_from(tabs):
    """Every tab of the sample register, each with its own columns."""
    found = []
    for tab, rows in tabs:
        # A tab may start with a title line, with the column names on the line below it.
        top = 2 if len(rows.get(1, {})) == 1 and len(rows.get(2, {})) > 1 else 1
        headers = {c: str(v).strip() for c, (v, _) in rows.get(top, {}).items()}
        columns = sorted(headers)
        entries = [{"row": n, "cells": [show(*rows[n].get(c, ("", "text")), False, False) for c in columns]}
                   for n in sorted(rows) if n > top]
        found.append({"name": tab, "columns": [headers[c] for c in columns],
                      "rows": [e for e in entries if any(e["cells"][1:])]})  # not rows holding only a number
    return found


def plain(name):
    """A name for matching that keeps its numbers: "GUT 1" is not "GUT 2"."""
    return re.sub(r"[^A-Z0-9]", "", name.upper())


def same_sample(candidates, name):
    """Which of these samples, all under one ID, a register row with this name belongs to; None if none."""
    if len(candidates) == 1:
        return candidates[0]
    for key in (plain, name_key):
        found = [s for s in candidates if key(s["name"]) == key(name)]
        if found:
            return found[0]
    # Spelt differently: the closest name, provided any numbers in it agree.
    close = [s for s in candidates if re.findall(r"\d+", s["name"]) == re.findall(r"\d+", name)]
    return max(close, key=lambda s: difflib.SequenceMatcher(None, plain(s["name"]), plain(name)).ratio(), default=None)


def mark_released(sample, name, category, released_on):
    """A release date in the register releases the sample, unless the row may be about other work:
    a different name, a different category of test, or a date before this sample was received."""
    if (not released_on or sample["stage"] == len(STAGES) - 1 or name_key(name) != name_key(sample["name"])
            or (category and sample["category"] and category != sample["category"])
            or released_on < sample["received"]):
        return
    sample.update(stage=len(STAGES) - 1, released_on=released_on, released_by_register=True)
    sample["dates"] = sample["dates"][:-1] + [released_on]


def register_samples(register, known, config):
    """Put every register row on its sample, and return the samples that only the register has.

    Rows are matched as is_same() says, and the row's columns are added to that sample's details.
    A row that matches nothing becomes a new sample, unless it is cancelled. A second heading line
    starts a different kind of table (test results), so reading of that tab stops there."""
    known, found = list(known), []

    for sheet in register:
        columns = {" ".join(c.lower().split()): i for i, c in enumerate(sheet["columns"])}
        # In the validation tab, "CATEGORY OS" holds the extraction kit, not the test.
        titles = ["Extraction kit" if "valid" in sheet["name"].lower() and c.lower() == "category os" else c
                  for c in sheet["columns"]]
        for row in sheet["rows"]:
            def text(*names):
                return next((row["cells"][columns[n]] for n in names if n in columns and row["cells"][columns[n]]), "")

            def day(*names):
                dates = (to_date(text(n), "text", False) for n in names)
                return next((d.isoformat() for d in dates if d), "")

            sample_id = text("anderson id / patient no.", "anderson id", "patient no.")
            key, name = id_key(sample_id), text("sample / patient name", "sample name", "name")
            if plain(name) in ("NAME", "SAMPLENAME", "PATIENTNAME"):
                break
            if len(key) < 6 or not any(c.isdigit() for c in key):
                key = ""
            registered = day("reg date", "reg / billed date")
            details = [["Register sheet", title, value] for title, value in zip(titles, row["cells"])]
            number = text("patient id / barcode num", "barcode num", "patient id")
            row_ids = {"sample_id": sample_id if key else "", "sample_number": number, "name": name}
            candidates = [s for s in known if is_same(row_ids, s)]
            sample = same_sample(candidates, name) if candidates else None
            if sample:
                theirs = "" if sample["sample_id"].startswith("Row ") else id_key(sample["sample_id"])
                if key and theirs != key:
                    # Matched on number and name: the report sheet has no Anderson ID here, or another patient's.
                    if theirs:
                        sample["warnings"].append(f"The Anderson ID is {sample['sample_id']} in the report sheet "
                                                  f"but {sample_id} in the register.")
                    sample["sample_id"] = sample_id
                sample["details"] = sample["details"] + details  # a new list: report rows share the old one
                if text("panel name") and not sample.get("has_panel"):  # PANEL NAME is the client
                    sample.update(client=text("panel name"), has_panel=True)
                sample["registered"] = sample["registered"] or registered
                mark_released(sample, name, category_of(text("category", "billed for / investigation", "investigation"), config),
                              day("report released / reported", "report released", "reported"))
                continue

            status = text("report released / reported", "report released", "reported").strip()
            if "cancel" in status.lower() or not (name or key):
                continue
            # The CATEGORY column names the test, and PANEL NAME the client.
            test = text("category", "billed for / investigation", "investigation", "billed for")
            released_on = day("report released / reported", "report released", "reported")
            done = bool(released_on) or status.lower() not in NOT_DONE | {"validation"}
            received = day("received date", "recived date")
            extracted = day("ext date")
            raw = day("raw data received date")
            analysed = raw or day("report received date", "analysis date")
            prepared = day("report prepared date")
            found.append({
                "id": f"g{len(found) + 1}",
                "tab": cohort_of(sheet["name"]),
                "source": sheet["name"],
                "only_in": "register sheet",
                "row": row["row"],
                "sample_id": sample_id if key else f"Row {row['row']}",
                "sample_number": text("sample id", "patient id / barcode num", "barcode num"),
                "name": name,
                "client": text("panel name"),
                "test": test,
                "sample_type": type_name(text("sample type")),
                "category": category_of(test, config),
                "stage": (len(STAGES) - 1 if done else FINAL_REVIEW if prepared else ANALYSIS if analysed
                          else EXTRACTION if extracted else RECEIVED if received else 0),
                "registered": registered,
                "prepared": prepared,
                "is_released": done,
                "released": status,
                "released_on": released_on,
                "report_link": "",
                "received": received,
                "due": day("expected report / raw data date", "tat"),
                "dates": [received, extracted, raw, released_on],
                "pool": "", "prep": "", "sequenced": "", "run": "",
                "warnings": [],
                "details": details,
            })
            known.append(found[-1])
    return found


# The pages of the register's tabs, each joined to the other two sheets.
# Headings of the other sheets that say which sample it is; the register already does.
IDENTITY = {"s.no", "anderson id", "sample name", "name", "sample number", "sample / patient id", "billed for",
            "client infromation", "client information", "test name", "category", "category os"}
# The other sheets' headings for something the register has a column for, and the register's heading.
SAME_AS = {"sample type given": "sample type", "sample received date": "received date",
           "dna extraction": "ext date", "tat": "expected report / raw data date",
           "expected report/raw data date": "expected report / raw data date",
           "raw data received": "raw data received date", "report received data": "report received date",
           "report release": "report released / reported", "report released": "report released / reported",
           "registered date": "reg date", "reg / billed date": "reg date",
           "recived date": "received date", "reported": "report released / reported"}
# Every sheet and team has its own remarks. Each gets a column of its own, last in its set.
REMARKS = {"remarks", "remark"}
REMARK_TITLES = {"received": "Remarks (Received)", "client": "Remarks (Raw data sheet)", "wet": "Remarks (Wet lab)",
                 "ngs": "Remarks (NGS)", "bio": "Remarks (Bioinfo)", "report": "Remarks (Report)"}
TEAMS = [("wet", "Extraction team"), ("ngs", "Library preparation team"), ("bio", "Analysis team")]


def heading(label):
    return " ".join(label.lower().split())


def is_same(entry, sample):
    """Whether a row of another sheet is this sample. Two of Anderson ID, patient number and name must
    agree: the report sheet has rows with no Anderson ID, and some with another patient's.
    Where neither row has an ID or a number, the full name is all there is to go by."""
    key, number = id_key(entry["sample_id"]), entry["sample_number"].strip()
    same_id = len(key) >= 6 and key == id_key(sample["sample_id"])
    same_number = len(number) >= 6 and number in re.split(r"[\s/]+", sample["sample_number"])
    same_name = bool(name_key(entry["name"])) and name_key(entry["name"]) == name_key(sample["name"])
    unnumbered = lambda s: not id_key(s["sample_number"]) and (len(id_key(s["sample_id"])) < 6 or s["sample_id"].startswith("Row "))
    if unnumbered(entry) and unnumbered(sample):
        return bool(plain(entry["name"])) and plain(entry["name"]) == plain(sample["name"])
    return same_id + same_number + same_name >= 2


def tab_entries(sheet):
    """The rows of one register tab, with what the page's search and filters need."""
    places = {heading(c): i for i, c in reversed(list(enumerate(sheet["columns"])))}
    entries = []
    for row in sheet["rows"]:
        text = lambda *names: next((row["cells"][places[n]] for n in names if n in places and row["cells"][places[n]]), "")
        entries.append({"id": f"t{row['row']}", "no": text("s.no"), "sample_id": text("anderson id / patient no.", "anderson id", "patient no."),
                        "sample_number": text("patient id / barcode num", "barcode num", "patient id"),
                        "name": text("sample / patient name", "sample name", "patient name", "name"), "client": text("panel name"),
                        "test": text("category", "billed for / investigation", "investigation", "billed for"),
                        "sample_type": type_name(text("sample type")), "cells": row["cells"]})
    return entries


PINNED = {"s.no", "anderson id / patient no.", "patient no.", "sample / patient name", "name"}  # the fixed columns of these pages


def validation_page(tabs):
    """The register's validation tabs as they are laid out: several tables, each with its own title and
    columns. A title with no column names under it is a further group of the table above."""
    tables, rows = [], []
    for tab, lines in tabs:
        if "valid" not in tab.lower():
            continue
        title, columns, started = tab, {}, False
        for number in sorted(lines):
            cells = lines[number]
            first = str(cells.get(1, ("",))[0]).strip()
            if heading(first) in ("s.no", "s. no", "sno"):
                columns = {c: str(v).strip() for c, (v, _) in sorted(cells.items())}
                tables.append({"tab": tab, "title": title, "columns": list(columns.values())})
                started = True
            elif len(cells) == 1 and first and cells[1][1] == "text":
                title, started = first, False
            elif columns:
                if not started:
                    tables.append({"tab": tab, "title": title, "columns": list(columns.values())})
                    started = True
                values = [show(*cells.get(c, ("", "text")), False, False) for c in columns]
                entry = tab_entries({"columns": tables[-1]["columns"], "rows": [{"row": number, "cells": values}]})[0]
                rows.append(dict(entry, tab=title, table=len(tables) - 1))
    return {"columns": [], "tables": tables, "rows": rows}


def closest(entry, names, found):
    """Of several report rows for one sample, those that agree with it on the most columns."""
    if len(found) < 2:
        return found
    own = {(SAME_AS.get(n, n), id_key(v)) for n, v in zip(names, entry["cells"]) if id_key(v)}
    scores = [len(own & {(SAME_AS.get(heading(label), heading(label)), id_key(v)) for _, label, v in r["details"]})
              for r in found]
    return [r for r, score in zip(found, scores) if score == max(scores)]


def joined_page(register, samples, reports, tab, last=None):
    """A register tab (up to the column named last, if given), then the raw data sheet's columns by team,
    then the report sheet's. Something in several sheets is one column, which takes its value from the
    first sheet that has one. Call before combine(), which adds to the details."""
    sheet = next((t for t in register if t["name"].lower().startswith(tab)), None)
    if not sheet:
        return {"columns": [], "rows": []}
    names = [heading(c) for c in sheet["columns"]]
    end = names.index(last) + 1 if last in names else len(names)
    shown = [i for i in range(end) if names[i] not in PINNED | REMARKS] + [i for i, n in enumerate(names) if n in REMARKS]
    means = lambda label: SAME_AS.get(heading(label), heading(label))

    def team_of(group):
        name = group.lower()
        return next((team for team, word in (("wet", "wet"), ("ngs", "ngs"), ("bio", "bio")) if word in name), "client")

    # Each column as (team, title of its group, its own title, what it means).
    columns = [("client", "Sample details", REMARK_TITLES["received"], "received remarks") if names[i] in REMARKS
               else ("client", "Sample details", sheet["columns"][i], means(names[i])) for i in shown]
    known = {c[3] for c in columns}
    for team, title in [("client", "Raw data sheet"), *TEAMS]:
        for sample in samples:
            for group, label, _ in sample["details"]:
                if team_of(group) != team or not label or heading(label) in IDENTITY | REMARKS or means(label) in known:
                    continue
                if team == "client" and last:
                    continue  # with only part of the tab asked for, only the teams' columns are added
                known.add(means(label))
                columns.append((team, title, label, means(label)))
        columns.append((team, title, REMARK_TITLES[team], f"{team} remarks"))

    entries = tab_entries(sheet)
    theirs = [closest(e, names, [r for r in reports if is_same(e, r)]) for e in entries]
    for report in (r for found in theirs for r in found):
        for _, label, _ in report["details"]:
            if heading(label) not in IDENTITY | REMARKS and means(label) not in known:
                known.add(means(label))
                columns.append(("report", "Report sheet", label, means(label)))
    columns.append(("report", "Report sheet", REMARK_TITLES["report"], "report remarks"))

    def joined(values):
        """A sample that was repeated has several rows; their different values are all kept."""
        return " / ".join(dict.fromkeys(v for v in values if v.lower() not in ("", "-", "na", "n/a")))

    rows = []
    for entry, found in zip(entries, theirs):
        mine = [s for s in samples if is_same(entry, s)]
        raw, given = {}, {}
        for group, label, value in (d for s in mine for d in s["details"]):
            raw.setdefault(f"{team_of(group)} remarks" if heading(label) in REMARKS else means(label), []).append(value)
        raw["run number"] = [s["run"] for s in mine]  # kept in a remarks cell there
        for _, label, value in (d for r in found for d in r["details"]):
            given.setdefault("report remarks" if heading(label) in REMARKS else means(label), []).append(value)
        own = [entry["cells"][i] for i in shown]
        cells = []
        for place, (_, _, _, meaning) in enumerate(columns):
            mine_here = own[place] if place < len(own) else ""
            others = "" if meaning in IDENTITY else joined(raw.get(meaning, [])) or joined(given.get(meaning, []))
            cells.append(mine_here if joined([mine_here]) else others or mine_here)
        rows.append(dict(entry, cells=cells, run=" / ".join(dict.fromkeys(s["run"] for s in mine if s["run"]))))
    return {"columns": [list(c[:3]) for c in columns], "rows": rows}


def export_url(link):
    match = re.search(r"/spreadsheets/d/([\w-]+)", link)
    if not match:
        raise ValueError("A url in sheets.json is not a Google Sheets link.")
    return f"https://docs.google.com/spreadsheets/d/{match[1]}/export?format=xlsx"


def download(url):
    with urllib.request.urlopen(url, timeout=30) as response:
        return read_workbook(response.read())


class SheetSource:
    def __init__(self, config_path):
        self.config = json.loads(config_path.read_text(encoding="utf-8"))
        self.url = export_url(self.config["url"])
        self.report_url = export_url(self.config["report_url"]) if self.config.get("report_url") else ""
        self.register_url = export_url(self.config["register_url"]) if self.config.get("register_url") else ""
        self.lock = threading.Lock()  # held while the sheets are being read
        self.tried = 0.0
        self.state = {"stages": [name for name, _ in STAGES], "samples": [], "reports": [], "pages": {},
                      "categories": list(dict.fromkeys(self.config.get("categories", {}).values())),
                      "read_at": "", "error": ""}

    def get(self, force=False):
        """The latest samples. Only the first read and a forced one make the caller wait;
        otherwise an old copy is returned at once and replaced in the background."""
        if force or not self.tried:
            asked = time.monotonic()
            with self.lock:
                if self.tried <= asked:  # not already read by someone else while we waited
                    self.read()
        elif time.monotonic() - self.tried > CACHE_SECONDS and self.lock.acquire(blocking=False):
            threading.Thread(target=self.read_and_release, daemon=True).start()
        return dict(self.state, refreshing=self.lock.locked())

    def read_and_release(self):
        try:
            self.read()
        finally:
            self.lock.release()

    def read(self):
        """Read the sheets. If that fails, keep the last good copy."""
        try:
            with ThreadPoolExecutor(3) as pool:
                raw = pool.submit(download, self.url)
                report = pool.submit(download, self.report_url) if self.report_url else None
                register = pool.submit(download, self.register_url) if self.register_url else None
                samples = samples_from(raw.result(), self.config)
                entries = register_from(register.result()) if register else []
                others = reports_from(report.result(), self.config) if report else []
            # Replaced in one step, so a request never sees half of an update.
            pages = {"its": joined_page(entries, samples, others, "16s", last="sample type"),
                     "wgs": joined_page(entries, samples, others, "wgs"),
                     "shotgun": joined_page(entries, samples, others, "shortgun"),
                     "outsource": joined_page(entries, samples, others, "outsource"),
                     "research": joined_page(entries, samples, others, "research"),
                     "validation": validation_page(register.result()) if register else {"columns": [], "rows": []}}
            combined = combine(samples, others)
            extra = register_samples(entries, combined, self.config)
            # The Released list is made of report sheet rows, which take the client found for their sample.
            clients = {s["id"]: s["client"] for s in combined}
            for r in others:
                r["client"] = clients.get(r.get("joined_to", r["id"]), r["client"])
            self.state = dict(self.state, samples=combined + extra, pages=pages,
                              reports=[r for r in others if r["is_released"]]
                              + [dict(r, tab=r["source"]) for r in extra if r["is_released"]]
                              # and samples the other sheets hold open, listed with the register's columns
                              + [dict(r, tab="Register sheet", details=[d for d in r["details"] if d[0] == "Register sheet"])
                                 for r in combined if r.get("released_by_register")],
                              read_at=datetime.now().isoformat(timespec="seconds"), error="")
        except Exception as error:  # network, sharing or layout problem
            self.state = dict(self.state, error=f"Could not read the sheet ({type(error).__name__}: {error})")
        self.tried = time.monotonic()
