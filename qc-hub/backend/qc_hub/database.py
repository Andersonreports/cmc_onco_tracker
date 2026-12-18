from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import sessionmaker, declarative_base

from .config import org_database_url
from .tenancy import ORG_IDS, current_org

# One engine (and database file) per organization.
engines = {
    org: create_engine(org_database_url(org), connect_args={"check_same_thread": False})
    for org in ORG_IDS
}


@event.listens_for(Engine, "connect")
def _sqlite_pragmas(dbapi_conn, _record):
    """WAL lets readers and a writer run concurrently (several users + uploads at once);
    busy_timeout makes a competing writer wait instead of failing with 'database is locked'."""
    cur = dbapi_conn.cursor()
    cur.execute("PRAGMA journal_mode=WAL")
    cur.execute("PRAGMA synchronous=NORMAL")
    cur.execute("PRAGMA busy_timeout=15000")
    cur.execute("PRAGMA foreign_keys=OFF")
    cur.close()


_sessionmakers = {
    org: sessionmaker(autocommit=False, autoflush=False, bind=eng) for org, eng in engines.items()
}
Base = declarative_base()


def SessionLocal():
    """A session on the current organization's database."""
    return _sessionmakers[current_org.get()]()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
