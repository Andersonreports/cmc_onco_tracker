"""One-off: copy received dates entered before IT's database had a
received_date column from the local overlay file into IT's database.

    python migrate_received_dates.py           # show what would be copied
    python migrate_received_dates.py --apply   # copy them

Run it on the server that holds tracker_local_fields.json (REPORTS_OVERLAY_PATH).
Saving a record copies its date across and removes it from the local file, so
running it twice is harmless. A record whose received date is already filled
in on IT's side keeps that date.
"""
from __future__ import annotations

import sys

import reports_client as rc


def main(apply: bool) -> int:
    local = rc._overlay_all()
    raw = {rc.report_id(rec): rec for rec in rc._records(rc._post(rc.PATH_LIST, {"sample_data": {}}))}

    todo = []
    for rid, entry in local.items():
        date = rc._date_norm((entry or {}).get("received_date"))
        if not date:
            continue
        rec = raw.get(rid)
        if rec is None:
            print(f"  skip {rid}: no longer in IT's database")
            continue
        if rc._sql_date_in(rec.get("received_date")):
            print(f"  skip {rid} ({rec.get('gen_id')}): IT already has "
                  f"{rc._sql_date_in(rec.get('received_date'))}, local copy was {date}")
            continue
        todo.append((rid, rec.get("gen_id") or "", date))

    for rid, gen_id, date in todo:
        print(f"  {'copy' if apply else 'would copy'} {rid} ({gen_id}): {date}")
    if not apply:
        print(f"{len(todo)} received date(s) to copy. Re-run with --apply to copy them.")
        return 0

    done = 0
    for rid, _gen_id, date in todo:
        row = rc.get_report(rid)
        if row is None:
            print(f"  failed {rid}: could not read it back")
            continue
        row["received_date"] = date
        row["last_updated_by"] = row.get("last_updated_by") or "Received-date migration"
        rc.update_report(rid, row)
        done += 1
    print(f"Copied {done} of {len(todo)} received date(s).")
    return 0 if done == len(todo) else 1


if __name__ == "__main__":
    sys.exit(main("--apply" in sys.argv[1:]))
