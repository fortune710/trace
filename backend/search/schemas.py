"""Response shape of the search endpoint."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel

Match = Literal["exact", "prefix", "substring", "typo"]


class ProjectResult(BaseModel):
    id: UUID
    name: str
    match: Match


class AgentResult(BaseModel):
    id: UUID
    name: str
    review_category: str
    match: Match


class FindingResult(BaseModel):
    id: UUID
    review_id: UUID
    project_id: UUID
    project_name: str
    title: str
    severity: str
    status: str
    source_location: str | None
    match: Match


class SkillAgent(BaseModel):
    id: UUID
    name: str


class SkillResult(BaseModel):
    skill_id: str
    name: str
    source: str
    agents: list[SkillAgent]
    match: Match


class SearchResponse(BaseModel):
    """Every type is always present, as an empty list when nothing matched."""

    projects: list[ProjectResult] = []
    agents: list[AgentResult] = []
    findings: list[FindingResult] = []
    skills: list[SkillResult] = []
