"""
Соединение с БД для Shark.

DATABASE_URL задаётся через .env:
  PostgreSQL:  postgresql+psycopg2://user:pass@localhost:5432/metrics
  SQLite:      sqlite:///./simpletest.db   (без Docker, для локального запуска)

Драйвер PostgreSQL указывается явно (psycopg2 из requirements.txt): в SQLAlchemy 2.1
голый «postgresql://» по умолчанию ведёт на psycopg v3, которого в зависимостях нет.
Старые URL вида «postgresql://...» нормализуются ниже, чтобы существующие .env не ломались.
"""

import os
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker, declarative_base

DATABASE_URL = os.getenv(
    "DATABASE_URL",
    "postgresql+psycopg2://simpletest:simpletest@localhost:5432/metrics",
)
from db.paths import MOCK, MOCK_DB_FILE
if MOCK:
    # Мок-режим — своя SQLite-база в data_mock/: настройки-заглушки (адреса, маркеры) не попадают в настоящую.
    DATABASE_URL = f"sqlite:///{MOCK_DB_FILE}"
if DATABASE_URL.startswith("postgresql://"):
    DATABASE_URL = "postgresql+psycopg2://" + DATABASE_URL[len("postgresql://"):]

_is_sqlite = DATABASE_URL.startswith("sqlite")

if _is_sqlite:
    engine = create_engine(
        DATABASE_URL,
        connect_args={"check_same_thread": False},
    )
else:
    engine = create_engine(
        DATABASE_URL,
        pool_pre_ping=True,   # авто-переконнект при обрыве
        pool_size=5,
        max_overflow=10,
    )

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def get_db():
    """FastAPI Dependency — сессия БД на запрос."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _apply_column_migrations():
    """Добавляет новые колонки в существующие таблицы (IF NOT EXISTS).
    create_all не трогает уже существующие таблицы — этот шаг необходим.
    """
    stmts = [
        "ALTER TABLE test_systems ADD COLUMN IF NOT EXISTS started_by              VARCHAR(255)",
        "ALTER TABLE test_systems ADD COLUMN IF NOT EXISTS started_at              TIMESTAMP",
        "ALTER TABLE test_metrics ADD COLUMN IF NOT EXISTS last_metadata_sent_at   TIMESTAMP",
        "ALTER TABLE test_metrics ADD COLUMN IF NOT EXISTS last_thresholds_sent_at TIMESTAMP",
        # Удалить устаревший единый топик (заменён на 3 отдельных)
        "DELETE FROM metrics_settings WHERE key = 'kafka_topic'",
    ]
    with engine.begin() as conn:
        for stmt in stmts:
            conn.execute(text(stmt))


def _fix_sqlite_generation_log():
    """SQLite: таблица generation_log, созданная с id BIGINT, пересоздаётся с INTEGER PRIMARY KEY (автонумерация).
    Строки переносятся как есть; индексы старой таблицы удаляются и создаются заново."""
    from db.metrics_models import GenerationLog
    with engine.begin() as conn:
        cols = conn.execute(text("PRAGMA table_info(generation_log)")).fetchall()
        id_col = next((c for c in cols if c[1] == "id"), None)
        if not id_col or str(id_col[2]).upper() == "INTEGER":
            return
        keep = [c[1] for c in cols if c[1] in GenerationLog.__table__.columns]
        names = ", ".join(keep)
        # Обязательные в новой схеме колонки: пустые значения старых строк — значения по умолчанию.
        fill = {"thresholds_sent": "COALESCE(thresholds_sent, 0)", "status": "COALESCE(status, 'error')",
                "sent_at": "COALESCE(sent_at, CURRENT_TIMESTAMP)"}
        source = ", ".join(fill.get(n, n) for n in keep)
        for (idx,) in conn.execute(text("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='generation_log' "
                                        "AND sql IS NOT NULL")).fetchall():
            conn.execute(text(f'DROP INDEX "{idx}"'))
        conn.execute(text("ALTER TABLE generation_log RENAME TO generation_log_old"))
        GenerationLog.__table__.create(bind=conn)
        conn.execute(text(f"INSERT INTO generation_log ({names}) SELECT {source} FROM generation_log_old"))
        conn.execute(text("DROP TABLE generation_log_old"))


def init_db():
    """Создать все таблицы если не существуют (идемпотентно).

    В multi-worker uvicorn воркеры стартуют параллельно и оба вызывают
    create_all. Первый успевает создать таблицы, второй получает IntegrityError
    на pg_catalog — это нормально, таблицы уже есть.

    Для SQLite колоночные миграции пропускаются (create_all создаёт схему сразу актуальной); отдельно чинится
    generation_log, созданный раньше с id BIGINT без автонумерации.
    """
    from db.metrics_models import Base as MetricsBase  # noqa: F401
    from sqlalchemy.exc import IntegrityError
    try:
        MetricsBase.metadata.create_all(bind=engine)
        if not _is_sqlite:
            _apply_column_migrations()
        else:
            _fix_sqlite_generation_log()
    except IntegrityError:
        # Race condition: другой воркер уже создал таблицы — всё OK
        pass
