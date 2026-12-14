from typing import Generic, TypeVar

from pydantic import BaseModel

T = TypeVar("T")


class PageResult(BaseModel, Generic[T]):
    total: int
    page: int = 1
    size: int = 20
    items: list[T]


class MessageOut(BaseModel):
    message: str = "success"
