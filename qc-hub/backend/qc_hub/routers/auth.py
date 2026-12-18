from fastapi import APIRouter, Depends

from .. import models, schemas
from ..deps import get_current_user

router = APIRouter(prefix="/api/auth", tags=["auth"])

# Roles that may open the VSWarehouse token monitor.
VSW_ROLES = ("admin", "primary_team", "primary_head", "bioinfo_head")

# There is no sign-in here: the Onco Tracker is the only login (see tracker_signin.py).


@router.get("/me", response_model=schemas.UserOut)
def me(user: models.User = Depends(get_current_user)):
    return schemas.UserOut.model_validate(user)
