from pydantic import BaseModel, ConfigDict, Field


class TagsBase(BaseModel):
    label: str | None = Field(None, description="Tag label")
    is_enabled: bool = Field(True)
    owner_id: int | None = Field(None, description="group_id or entity_id")


class TagsCreate(TagsBase):
    pass


class TagsUpdate(BaseModel):
    label: str | None = None
    is_enabled: bool | None = None
    owner_id: int | None = None


class TagsOut(TagsBase):
    id: int

    model_config = ConfigDict(from_attributes=True)
