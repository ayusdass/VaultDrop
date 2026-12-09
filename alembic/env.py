from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from backend.config import load_database_url
from backend.models import Base


def run_migrations() -> None:
    database_url = load_database_url("DATABASE_MIGRATION_URL")
    if context.is_offline_mode():
        context.configure(url=database_url, target_metadata=Base.metadata, literal_binds=True)
        with context.begin_transaction():
            context.run_migrations()
        return

    engine = create_engine(database_url, poolclass=NullPool, hide_parameters=True)
    try:
        with engine.connect() as connection:
            context.configure(connection=connection, target_metadata=Base.metadata)
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


run_migrations()
