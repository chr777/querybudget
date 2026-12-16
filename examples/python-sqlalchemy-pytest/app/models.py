from __future__ import annotations

from sqlalchemy import ForeignKey
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    pass


class Author(Base):
    __tablename__ = "example_py_authors"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str]
    # Default lazy="select": touching author.books runs one query per author.
    books: Mapped[list[Book]] = relationship(back_populates="author", order_by="Book.id")


class Book(Base):
    __tablename__ = "example_py_books"

    id: Mapped[int] = mapped_column(primary_key=True)
    author_id: Mapped[int] = mapped_column(ForeignKey("example_py_authors.id"), index=True)
    title: Mapped[str]
    author: Mapped[Author] = relationship(back_populates="books")
