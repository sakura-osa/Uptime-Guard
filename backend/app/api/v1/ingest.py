from fastapi import APIRouter, Depends

from app.db.database import AsyncSession, get_db
from app.services.ingest import ingest_service

router = APIRouter()


@router.post("/")
async def ingest(data: dict, db: AsyncSession = Depends(get_db)):
    return await ingest_service(db, data)
